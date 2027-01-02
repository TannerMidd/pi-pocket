/**
 * A change of several files of one drop-in that is on, made aside and put live in one step (`apply_customization`, kind
 * `extension_staged`). A save in the drop-in folder goes live by itself, file by file. Nothing here does:
 *
 * - `.staged/<name>/files/` has the whole drop-in as it will be, and `base.json` the digest of each live file it was
 *   made from. No watch follows it, and nothing runs from it. The loader imports it from memory (`reload.ts`), and only
 *   once both parts are found good are the files put in place.
 * - `.staged/<name>/applying/` is there only while the files are put in place. A start that finds it puts the files
 *   from before back, so a crash leaves no half of a version.
 * - `.staged/<name>/applied/` is the same folder once that is done: the files from before the last change, for its Undo.
 * - `.staged/<name>/entry.json` is the identity of `<name>.ts` as the host put it in place last, for `hostPut`.
 *
 * One that is new or off goes the same way once the owner turned that very version on (`Staged.first`). A start that finds
 * its `applying/` also turns it off again, before any of its code can run.
 *
 * The live files stay what a start loads. It covers what `dropInDigest` covers of the drop-in's own files: its code and
 * web files, without links. Shared helpers are inputs only: their digests stay separate, never in the write set.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    closeSync,
    existsSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { checkNames, counts, fromGallery } from "./dropin-digest.ts";
import { describe, HttpError } from "./errors.ts";
import { sharedHelper } from "./extension-document-imports.ts";
import { MAX_FILE_BYTES, MAX_FILES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES, moduleTree } from "./module-edits.ts";
import { openNoFollowSync } from "./no-follow.ts";
import { keepRestore } from "./owned-store-disclosure.ts";
import { checkGroupOverlap, folder as safeFolder, found, load } from "./staged-group-paths.ts";

const FOLDER = ".staged";
const CODE = /\.[cm]?[jt]s$/i;

export type Digests = Record<string, string>;

/** A whole version of a drop-in, in memory, and what must be live when it goes live. */
export interface Staged {
    readonly file: string;
    readonly files: ReadonlyMap<string, Buffer>;
    readonly digests: Digests;
    readonly base: Digests;
    /** Server imports only. Not a browser asset, staged edit, or file to put back. */
    readonly shared: ReadonlyMap<string, Buffer>;
    readonly sharedDigests: Digests;
    /** The files that it adds, changes, or removes. */
    readonly changes: readonly string[];
    /** It takes the last staged change back. */
    readonly undo: boolean;
    /** The drop-in is new or off until this goes live; with `undo`, it was so before that. */
    readonly first: boolean;
    /** An immutable download, not the owner's editable draft. */
    readonly fromPackage?: true;
    /** On Undo: what the depth hooks kept with the change it takes back (`Applied.extra`, `loader-hooks.ts`). */
    readonly recorded?: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
}

/** What `applying/` and `applied/` say of the change. The files from before are beside it, in `files/`. */
interface Applied {
    schema: 1;
    before: Digests;
    after: Digests;
    sharedDigests?: Digests;
    undo: boolean;
    /** It also turned the drop-in on, which was new or off. */
    first?: true;
    /** A local draft cannot introduce an npm receipt. Keep this distinction through Undo. */
    npm?: boolean;
    beforeNpm?: boolean;
    /** What depth hooks keep with the change, by hook name (`LoaderHooks.extraDigests`). Absent with no hooks. */
    extra?: Record<string, Readonly<Record<string, JsonValue>>>;
}

/** Match the receipt to the host's installed journal, not just to files named in the receipt itself.
 * Older releases wrote the same before/after hashes without the source flags. */
export function recordedNpm(
    directory: string,
    module: string,
    digest: string,
    before = false,
): boolean {
    try {
        const folder = safeFolder(directory, [FOLDER, module, "applied"]);
        const applied: Applied = JSON.parse(load(join(folder, "change.json")).toString());
        const path = `${module}.npm.json`;

        return (
            applied.schema === 1 &&
            (before
                ? applied.beforeNpm !== false && applied.before[path] === digest
                : applied.npm !== false && applied.after[path] === digest)
        );
    } catch {
        return false;
    }
}

function npmOrigin(directory: string, change: Staged) {
    const module = nameOf(change.file);
    const path = `${module}.npm.json`;
    const before = change.base[path];
    const after = change.digests[path];
    const beforeNpm = !!before && recordedNpm(directory, module, before);

    return {
        ...(before && { beforeNpm }),
        ...(after && {
            npm:
                change.fromPackage === true ||
                (change.undo
                    ? recordedNpm(directory, module, after, true)
                    : beforeNpm && before === after),
        }),
    };
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const refuse = (message: string) => new HttpError(409, message);
const nameOf = (file: string) => file.slice(0, -".ts".length);

/** Which file is at `path`: another one in its place, even with the same bytes, has another identity. */
export function fileIdentity(path: string): string {
    const stat = lstatSync(path, { bigint: true });

    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

const HOST_ENTRY = "entry.json";

/** Keep which file the host just put in place as the entry. Without it, the entry counts as replaced by a hand. */
function recordEntry(directory: string, file: string, folder: string): void {
    const path = join(folder, HOST_ENTRY);

    try {
        rmSync(path, { force: true });

        const live = join(directory, file);

        if (existsSync(live)) {
            const digest = sha(readFileSync(live));

            put(path, JSON.stringify({ schema: 1, entry: fileIdentity(live), digest }));
        }
    } catch {
        // The change itself is good.
    }
}

/**
 * True when the live entry `file` is the very file that the host put in place last, unchanged: an apply (a card, "Let Pi
 * update this app"), its Undo, or a change that went back. A file that a hand put in its place is not, even with the
 * same bytes.
 */
export function hostPut(directory: string, file: string): boolean {
    try {
        const saved = parse<{ entry: string; digest: string }>(
            join(directory, FOLDER, nameOf(file), HOST_ENTRY),
        );
        const live = join(directory, file);

        return saved.entry === fileIdentity(live) && saved.digest === sha(readFileSync(live));
    } catch {
        return false;
    }
}

export const digestsOf = (files: ReadonlyMap<string, Uint8Array>): Digests =>
    Object.fromEntries([...files].map(([path, bytes]) => [path, sha(bytes)]));
export const differences = (one: Digests, other: Digests) =>
    [...new Set([...Object.keys(one), ...Object.keys(other)])]
        .filter((path) => one[path] !== other[path])
        .sort();
const at = (folder: string, path: string) => join(folder, ...path.split("/"));

/** Keep a browser name like desk.client.js, but never another entry, its siblings, or Gallery metadata. */
export function siblingOf(directory: string, file: string, path: string): boolean {
    if (path === file) {
        return true;
    }

    const prefix = `${nameOf(file)}.`;

    if (!path.startsWith(prefix) || /(?:\.ts|\.gallery\.json)$/i.test(path)) {
        return false;
    }

    for (let dot = path.indexOf(".", prefix.length); dot !== -1; dot = path.indexOf(".", dot + 1)) {
        if (lstatSync(join(directory, path.slice(0, dot) + ".ts"), { throwIfNoEntry: false })) {
            return false;
        }
    }

    return true;
}

/** A drop-in's own files in `folder`, as `dropInDigest` counts them. */
export function read(folder: string, file: string): Map<string, Buffer> {
    if (fromGallery(folder, file)) {
        throw refuse("A drop-in from the gallery cannot be staged.");
    }

    try {
        return moduleTree(folder, nameOf(file), counts, (path) => siblingOf(folder, file, path));
    } catch (error) {
        throw refuse(
            `${file} cannot be staged: ${describe(error)}. Check that the live files are in place before beginning again.`,
        );
    }
}

/**
 * As for a turn-on, pin the eligible root helpers, including ones a new import can reach. A version has just one
 * budget for the two sets. Never follow a link, read a growing file past the limit, or give the browser these bytes.
 */
export function stageHelpers(
    directory: string,
    files: ReadonlyMap<string, Uint8Array>,
): Pick<Staged, "shared" | "sharedDigests"> {
    const shared = new Map<string, Buffer>();
    let room = MAX_TOTAL_BYTES;

    for (const contents of files.values()) {
        room -= contents.byteLength;
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !sharedHelper(entry.name)) {
            continue;
        }

        const fd = openNoFollowSync(join(directory, entry.name));

        try {
            const stats = fstatSync(fd);

            if (!stats.isFile() || stats.nlink !== 1) {
                throw refuse("Use regular files, not links, for shared helpers.");
            }

            if (
                files.size + shared.size >= MAX_FILES ||
                stats.size > Math.min(room, MAX_FILE_BYTES)
            ) {
                throw refuse("The drop-in with its shared helpers is too large to stage.");
            }

            const bytes = Buffer.alloc(stats.size);

            if (readSync(fd, bytes) !== stats.size || fstatSync(fd).size !== stats.size) {
                throw refuse("A shared helper changed while it was read: begin again.");
            }

            room -= stats.size;
            shared.set(entry.name, bytes);
        } finally {
            closeSync(fd);
        }
    }

    return { shared, sharedDigests: digestsOf(shared) };
}

function checkHelpers(expected: Digests, found: Digests): void {
    if (differences(expected, found).length > 0) {
        throw refuse(
            "Shared helpers changed since this version was made. Begin again before applying it.",
        );
    }
}

/** The folder of a drop-in's staged change: a folder of its own, with no link on the way. */
function folderOf(directory: string, file: string, create = false): string {
    let folder = directory;

    for (const part of [FOLDER, nameOf(file)]) {
        folder = join(folder, part);

        if (create && !existsSync(folder)) {
            mkdirSync(folder, { mode: 0o700 });
        }

        if (existsSync(folder) && realpathSync.native(folder) !== folder) {
            throw refuse(`${folder} is a link: put a folder there`);
        }
    }

    return folder;
}

function plain(path: string): string {
    if (realpathSync.native(path) !== path) {
        throw refuse("A staged folder or record is a link: put the file or folder itself there.");
    }

    return path;
}

function parse<T extends object>(path: string): T {
    const value: unknown = JSON.parse(readFileSync(plain(path), "utf8"));

    if (
        typeof value !== "object" ||
        value === null ||
        (value as { schema?: unknown }).schema !== 1
    ) {
        throw refuse(`${path} is not what Pi Pocket wrote`);
    }

    return value as T;
}

/** Write a file and wait until it is on the disk: what is put live next leans on it. */
export function put(path: string, bytes: Uint8Array | string, mode = 0o600): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

    const fd = openSync(path, "wx", mode);

    try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }

    chmodSync(path, mode);
}

/**
 * Copy the live files of a drop-in to its staged folder, to be changed there. A copy that nobody changed yet is made
 * again; one with changes stays, and is refused. `fresh`: there is no such drop-in yet, so the folder starts empty.
 */
export function beginStage(
    directory: string,
    file: string,
    fresh = false,
): { folder: string; files: string[] } {
    checkGroupOverlap(directory, [file]);

    if (fresh) {
        checkFree(directory, file);
    }

    const live = read(directory, file);
    const { sharedDigests } = stageHelpers(directory, live);

    // What cannot go live from here is said now, not after the work.
    if (!fresh) {
        checkFiles(file, live, sharedDigests);
    }

    const folder = folderOf(directory, file, true);
    const files = join(folder, "files");

    if (existsSync(files)) {
        checkDraft(directory, files, file);

        const changed = existsSync(join(folder, "base.json"))
            ? differences(
                  parse<{ files: Digests }>(join(folder, "base.json")).files,
                  digestsOf(moduleTree(files, nameOf(file))),
              )
            : ["base.json"];

        if (changed.length > 0) {
            throw refuse(
                `${files} already has changes that are not live: ${changed.join(", ")}. Go on with them, or move that folder away first.`,
            );
        }
    }

    rmSync(files, { recursive: true, force: true });
    rmSync(join(folder, "base.json"), { force: true });
    mkdirSync(files, { mode: 0o700 });

    for (const [path, bytes] of live) {
        put(at(files, path), bytes);
    }

    put(
        join(folder, "base.json"),
        JSON.stringify({ schema: 1, files: digestsOf(live), sharedDigests }, null, 2),
    );

    return { folder: files, files: [...live.keys()] };
}

/**
 * Throw when anything has the name of a drop-in that is not there yet: a draft of someone's, a link, or a file that does
 * not count. In any case, as some disks make no difference.
 */
function checkFree(directory: string, file: string): void {
    const name = nameOf(file).toLowerCase();
    const taken = readdirSync(directory).find(
        (each) => each.toLowerCase() === name || each.toLowerCase().startsWith(`${name}.`),
    );

    if (taken !== undefined) {
        throw refuse(
            `${taken} is in the drop-in folder already, and is not replaced. Check what is there before choosing another name.`,
        );
    }
}

/** Each file is one that this can put live, and names only the others. */
export function checkFiles(
    file: string,
    files: ReadonlyMap<string, Buffer>,
    sharedDigests: Digests,
): void {
    const covered = new Set([...files.keys(), ...Object.keys(sharedDigests)]);

    if (!covered.has(file)) {
        throw refuse(`There is no file ${file}`);
    }

    for (const [path, bytes] of files) {
        if (CODE.test(extname(path))) {
            checkNames(path, bytes, covered, nameOf(file));
        }
    }
}

/**
 * What waits in the staged folder of a drop-in that is new or off. It only reads: none of it ran, and nothing says what
 * it adds to the app. The files may be the live ones as they are.
 */
export function readFirst(directory: string, file: string): Staged {
    const change = readStage(directory, file, true);

    checkLive(directory, change);

    return change;
}

/** All that the owner's yes to a version holds for, as one digest: its files, those it replaces and its read-only inputs. */
export function versionOf({
    digests,
    base,
    sharedDigests,
}: Pick<Staged, "digests" | "base" | "sharedDigests">): string {
    const sorted = (each: Digests) => Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1));

    return sha(Buffer.from(JSON.stringify([sorted(digests), sorted(base), sorted(sharedDigests)])));
}

/** A shared helper placed in the draft is an attempted edit. Never install or discard it on another Begin. */
function checkDraft(directory: string, from: string, file: string): void {
    const stray = readdirSync(plain(from)).find(
        (each) =>
            !each.startsWith(".") && each !== nameOf(file) && !siblingOf(directory, file, each),
    );

    if (stray?.startsWith(`${nameOf(file)}.`) && stray.endsWith(".ts")) {
        throw refuse(
            `The staged folder already has changes: ${stray} would be another drop-in. It is not one of the drop-in's own files. Put it in ${nameOf(file)}/ instead.`,
        );
    }

    if (stray !== undefined) {
        throw refuse(
            `The staged folder already has changes: ${stray} is not one of the drop-in's own files. Only change this drop-in's files.`,
        );
    }
}

/** A completed stage (including its Undo) or an untouched Begin is not a competing edit. */
export function checkIndividualStage(directory: string, file: string): void {
    const stage = safeFolder(directory, [FOLDER, nameOf(file)]);
    const files = safeFolder(directory, [FOLDER, nameOf(file), "files"]);

    if (found(join(stage, "applying"))) {
        throw refuse("A staged change of this drop-in is incomplete.");
    }

    if (found(files)) {
        checkDraft(directory, files, file);

        const base = JSON.parse(load(join(stage, "base.json"), true).toString());
        const tree = moduleTree(files, nameOf(file), undefined, (path) =>
            siblingOf(directory, file, path),
        );

        if (base.schema !== 1 || differences(base.files, digestsOf(tree)).length) {
            throw refuse("A separate staged edit of this drop-in is pending.");
        }
    }
}

/** A verified npm release takes the same path as a draft. Never replace an owner's pending work. */
export function packageStage(
    directory: string,
    file: string,
    files: ReadonlyMap<string, Buffer>,
    base: Digests,
    first: boolean,
): Staged {
    checkGroupOverlap(directory, [file]);
    checkIndividualStage(directory, file);
    const removing = files.size === 0;
    const { sharedDigests } = stageHelpers(directory, files);
    const change = staged(
        directory,
        file,
        files,
        base,
        { undo: removing, first: first || removing },
        sharedDigests,
    );

    checkLive(directory, change);

    return { ...change, fromPackage: true };
}

/**
 * A direct save that the owner's card approved becomes a staged change (Astra 5): its files go to the staged folder, and
 * the files of the version that runs (`running`, as they were when it loaded) go back in place. Then the normal staged
 * apply tries it, puts it live in 1 step, and keeps what ran for its Undo. The saved files are in the draft first, so a
 * crash between the steps loses nothing. Returns the staged change.
 */
export function stageSaved(
    directory: string,
    file: string,
    running: ReadonlyMap<string, Buffer>,
): Staged {
    checkGroupOverlap(directory, [file]);

    const saved = read(directory, file);
    const folder = folderOf(directory, file, true);
    const files = join(folder, "files");

    if (existsSync(files)) {
        throw refuse(`${files} has a draft already: apply it, or move it away first.`);
    }

    const { sharedDigests } = stageHelpers(directory, running);

    rmSync(join(folder, "base.json"), { force: true });
    mkdirSync(files, { mode: 0o700 });

    for (const [path, bytes] of saved) {
        put(at(files, path), bytes);
    }

    put(
        join(folder, "base.json"),
        JSON.stringify({ schema: 1, files: digestsOf(running), sharedDigests }, null, 2),
    );

    // One version's files in place: a file that the other has not goes, each other file is written again.
    const place = (from: ReadonlyMap<string, Buffer>, to: ReadonlyMap<string, Buffer>) => {
        for (const path of from.keys()) {
            if (!to.has(path)) {
                rmSync(at(directory, path), { force: true });
            }
        }

        for (const [path, bytes] of to) {
            const live = at(directory, path);
            const temp = `${live}.${randomUUID()}.tmp`;

            mkdirSync(dirname(live), { recursive: true, mode: 0o700 });
            writeFileSync(temp, bytes, { mode: 0o600 });
            renameSync(temp, live);
        }

        recordEntry(directory, file, folder);
    };

    // The version that runs goes back in place.
    place(saved, running);

    try {
        return readStage(directory, file);
    } catch (error) {
        // It cannot be a staged change: the saved files go back in place, and the new draft goes (Opus R3).
        place(running, saved);
        rmSync(files, { recursive: true, force: true });
        rmSync(join(folder, "base.json"), { force: true });

        throw error;
    }
}

/** What waits in the staged folder, whole. Throws, in words for Pi, when it cannot go live. */
export function readStage(directory: string, file: string, first = false): Staged {
    checkGroupOverlap(directory, [file]);

    const folder = folderOf(directory, file);
    const from = join(folder, "files");

    if (!existsSync(from) || !existsSync(join(folder, "base.json"))) {
        throw refuse(`Nothing is staged for ${file}: begin first. Only edit the returned draft.`);
    }

    checkDraft(directory, from, file);

    // All of them: what would not go live must not be left behind without a word.
    let files: Map<string, Buffer>;

    try {
        files = moduleTree(from, nameOf(file), undefined, (path) =>
            siblingOf(directory, file, path),
        );
    } catch (error) {
        throw refuse(describe(error));
    }

    const other = [...files.keys()].find((path) => !counts(path.split("/").at(-1)!));

    if (other !== undefined) {
        throw refuse(`${other} is neither code nor a web file: take it out of the staged folder`);
    }

    const base = parse<{ files: Digests; sharedDigests?: Digests }>(join(folder, "base.json"));

    return staged(directory, file, files, base.files, { undo: false, first }, base.sharedDigests);
}

/** The version from before the last staged change, to put that back. */
export function readUndo(directory: string, file: string, withdrawing = false): Staged {
    if (!withdrawing) {
        checkGroupOverlap(directory, [file]);
    }

    const folder = join(folderOf(directory, file), "applied");

    if (!existsSync(folder)) {
        throw refuse(`There is no staged change of ${file} to take back.`);
    }

    const { before, after, undo, first, sharedDigests, extra } = parse<Applied>(
        join(folder, "change.json"),
    );

    if (undo) {
        throw refuse(`The last staged change of ${file} was taken back already.`);
    }

    const files = read(plain(join(folder, "files")), file);

    if (differences(before, digestsOf(files)).length > 0) {
        throw refuse(`The files from before in ${folder} changed: they are not put back.`);
    }

    const change = staged(
        directory,
        file,
        files,
        after,
        { undo: true, first: first === true, withdrawing },
        sharedDigests,
    );

    return extra === undefined ? change : keepRestore({ ...change, recorded: extra });
}

function staged(
    directory: string,
    file: string,
    files: ReadonlyMap<string, Buffer>,
    base: Digests,
    { undo, first, withdrawing = false }: { undo: boolean; first: boolean; withdrawing?: boolean },
    expected: Digests | undefined,
): Staged {
    // On a failed live start, the recorded inputs identify the exact approved version. No code loads here.
    // Check today's helpers at putLive, not before turning that version off. A manual Undo checks both times.
    const { shared, sharedDigests } =
        withdrawing && undo && first && expected !== undefined
            ? { shared: new Map<string, Buffer>(), sharedDigests: expected }
            : stageHelpers(directory, files);

    if (expected !== undefined) {
        checkHelpers(expected, sharedDigests);
    }

    // A new file has no prior entry. Old metadata without a shared set grants no shared imports.
    if (!(undo && first && files.size === 0)) {
        checkFiles(file, files, expected ?? {});
    }

    const digests = digestsOf(files);
    const changes = differences(base, digests);

    if (changes.length === 0 && !first) {
        throw refuse(
            `The staged files of ${file} are the same as the live ones. No new version to apply. To choose existing views on request, use kind extension with file ${file} and a summary.`,
        );
    }

    checkWrites(directory, file, changes);

    return {
        file,
        files,
        digests,
        base,
        changes,
        undo,
        first,
        shared: expected === undefined ? new Map() : shared,
        sharedDigests,
    };
}

/** Throw when the live files are not those that the change was made from. */
export function checkLive(directory: string, change: Staged): void {
    checkHelpers(
        change.sharedDigests,
        stageHelpers(directory, checkOwn(directory, change)).sharedDigests,
    );
}

/** The live files this change owns, even when it cannot put them back because a shared input changed. */
export function checkOwn(directory: string, { file, base }: Staged): Map<string, Buffer> {
    if (Object.keys(base).length === 0) {
        checkFree(directory, file);
    }

    const live = read(directory, file);
    const drift = differences(base, digestsOf(live));

    if (drift.length > 0) {
        throw refuse(
            `The live files changed since: ${drift.join(", ")}. Nothing was changed. Keep newer work. To start over, put only the draft files/ aside, begin again and bring the change over.`,
        );
    }

    return live;
}

/** Throw when the staged folder is not what was read from it. */
export function checkStage(directory: string, change: Staged): void {
    if (change.fromPackage) {
        checkIndividualStage(directory, change.file);

        return;
    }

    let same = false;

    try {
        const now = change.undo
            ? readUndo(directory, change.file)
            : readStage(directory, change.file, change.first);

        same =
            now.first === change.first &&
            differences(now.digests, change.digests).length === 0 &&
            // An Undo also puts back what the hooks kept with its change: an owned store's snapshot.
            JSON.stringify(now.recorded ?? null) === JSON.stringify(change.recorded ?? null) &&
            now.shared.size === change.shared.size &&
            differences(now.sharedDigests, change.sharedDigests).length === 0 &&
            differences(now.base, change.base).length === 0;
    } catch {
        // Gone, or no longer a version: changed.
    }

    if (!same) {
        throw refuse(
            `The staged files of ${change.file} changed meanwhile. Check the draft and newer work before another Apply.`,
        );
    }
}

/**
 * Put the files in place, all in one go: the caller checked the live ones just before, and waits for nothing until it
 * says `done` or `takeBack`. When one of them cannot be written, those from before are put back, and it throws.
 */
export function putLive(
    directory: string,
    change: Staged,
    extra?: Applied["extra"],
): { done: () => void; takeBack: () => void } {
    const { file, files, digests, base, changes, undo, first } = change;

    checkGroupOverlap(directory, [file]);
    checkWrites(directory, file, changes);

    const folder = folderOf(directory, file, true);
    const applying = join(folder, "applying");
    const applied = join(folder, "applied");

    if (existsSync(applying)) {
        throw refuse(
            `An earlier staged change of ${file} was not put back whole: see ${applying}. A restart tries that again.`,
        );
    }

    const making = join(folder, `.${randomUUID()}`);
    const next = new Map<string, string>();

    try {
        mkdirSync(join(making, "files"), { recursive: true, mode: 0o700 });

        for (const path of Object.keys(base)) {
            const live = at(directory, path);

            put(join(making, "files", ...path.split("/")), readFileSync(live), modeOf(live));
        }

        for (const path of changes.filter((each) => files.has(each))) {
            const live = at(directory, path);
            const temp = join("new", String(next.size));

            put(join(making, temp), files.get(path)!, modeOf(live));
            next.set(path, temp);
        }

        put(
            join(making, "change.json"),
            JSON.stringify({
                schema: 1,
                before: base,
                after: digests,
                sharedDigests: change.sharedDigests,
                undo,
                ...npmOrigin(directory, change),
                ...(first && !undo ? { first } : {}),
                ...(extra === undefined ? {} : { extra }),
            } satisfies Applied),
        );
        // The copies took a moment: another program can have saved a file since.
        checkLive(directory, change);
        renameSync(making, applying);
    } catch (error) {
        rmSync(making, { recursive: true, force: true });

        throw error;
    }

    const takeBack = () => {
        const kept = putBack(directory, applying);

        if (kept.length > 0) {
            throw new Error(`these files changed meanwhile and stay: ${kept.join(", ")}`);
        }
    };

    try {
        for (const path of changes) {
            const live = at(directory, path);
            const temp = next.get(path);

            if (temp === undefined) {
                unlinkSync(live);
            } else {
                mkdirSync(dirname(live), { recursive: true });
                renameSync(join(applying, temp), live);
            }
        }

        if (changes.includes(file)) {
            recordEntry(directory, file, folder);
        }

        checkHelpers(change.sharedDigests, stageHelpers(directory, files).sharedDigests);

        if (differences(digests, digestsOf(read(directory, file))).length > 0) {
            throw refuse(`The live files of ${file} changed meanwhile.`);
        }

        removeEmpty(directory, file, digests);
    } catch (error) {
        takeBack();

        throw error;
    }

    return {
        takeBack,
        // From here a start keeps the new files. It needs no room on the disk.
        done: () => {
            rmSync(applied, { recursive: true, force: true });
            renameSync(applying, applied);
            rmSync(join(applied, "new"), { recursive: true, force: true });

            if (!undo && !change.fromPackage) {
                rmSync(join(folder, "files"), { recursive: true, force: true });
                rmSync(join(folder, "base.json"), { force: true });
            }
        },
    };
}

/** How a file may be used stays; a new one gets the usual. */
function modeOf(path: string): number {
    try {
        return statSync(path).mode & 0o777;
    } catch {
        return 0o644;
    }
}

/** Even an old or damaged journal must not turn another entry or a shared input into a write. */
export function checkWrites(directory: string, file: string, paths: readonly string[]): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.ts$/.test(file) || paths.length > MAX_FILES * 2) {
        throw refuse("Not a staged drop-in change.");
    }

    for (const path of paths) {
        const parts = path.split("/");

        if (
            parts.some(
                (part) =>
                    !part ||
                    part.startsWith(".") ||
                    part.toLowerCase() === "node_modules" ||
                    /[:\\]/.test(part),
            ) ||
            (parts.length === 1 ? !siblingOf(directory, file, path) : parts[0] !== nameOf(file))
        ) {
            throw refuse("A staged change can write only the drop-in's own files.");
        }
    }
}

/** Put the files from before a change back. One that is neither from before nor from the change stays: its path. */
function putBack(directory: string, applying: string): string[] {
    const { before, after } = parse<Applied>(join(applying, "change.json"));
    const kept: string[] = [];
    const changes = differences(before, after);

    checkWrites(directory, `${basename(dirname(applying))}.ts`, changes);

    for (const path of changes) {
        const live = at(directory, path);

        // Even a parent of a missing folder may have become a link since the crash.
        let parent = dirname(live);

        while (parent !== directory && lstatSync(parent, { throwIfNoEntry: false }) === undefined) {
            parent = dirname(parent);
        }

        plain(parent);

        const found = lstatSync(live, { throwIfNoEntry: false });
        const now = found === undefined ? undefined : found.isFile() ? sha(readFileSync(live)) : "";

        if (now === before[path]) {
            continue;
        }

        if (now !== undefined && now !== after[path]) {
            kept.push(path);
        } else if (before[path] === undefined) {
            unlinkSync(live);
        } else {
            const from = plain(at(join(applying, "files"), path));
            const temp = join(applying, randomUUID());

            put(temp, readFileSync(from), modeOf(from));
            mkdirSync(dirname(live), { recursive: true });
            renameSync(temp, live);

            if (path === `${basename(dirname(applying))}.ts`) {
                recordEntry(directory, path, dirname(applying));
            }
        }
    }

    removeEmpty(directory, `${basename(dirname(applying))}.ts`, before);
    rmSync(applying, { recursive: true, force: true });

    return kept;
}

/** A drop-in that has no files any more leaves no empty folders: its name is free again. Any other file stays. */
function removeEmpty(directory: string, file: string, files: Digests): void {
    const own = join(directory, nameOf(file));

    if (
        Object.keys(files).length > 0 ||
        !lstatSync(own, { throwIfNoEntry: false })?.isDirectory()
    ) {
        return;
    }

    const folders = readdirSync(own, { recursive: true, withFileTypes: true })
        .filter((each) => each.isDirectory())
        .map((each) => join(each.parentPath, each.name));

    // The deepest first.
    for (const folder of [own, ...folders].sort((a, b) => b.length - a.length)) {
        try {
            rmdirSync(folder);
        } catch {
            // Something else is in it.
        }
    }
}

/**
 * Before the modules load: a change that a crash cut off goes back. What it did, for the owner. One that turned its
 * drop-in on goes off first (`turnOff`): the files from before were never allowed to run.
 */
export function recoverStages(directory: string, turnOff: (file: string) => void): string[] {
    const root = join(directory, FOLDER);
    const said: string[] = [];

    for (const name of existsSync(root) ? readdirSync(root) : []) {
        const file = `${name}.ts`;

        try {
            const applying = join(folderOf(directory, file), "applying");

            if (!existsSync(applying)) {
                continue;
            }

            const { first } = parse<Applied>(join(applying, "change.json"));

            if (first) {
                turnOff(file);
            }

            const kept = putBack(directory, applying);

            said.push(
                `A staged change of ${file} was cut off, so ${first ? "it is off, and " : ""}its files from before are back.${kept.length > 0 ? ` These were edited since and stay: ${kept.join(", ")}.` : ""}`,
            );
        } catch (error) {
            said.push(
                `A staged change of ${file} was cut off, and its files could not be put back: ${describe(error)}`,
            );
        }
    }

    return said;
}
