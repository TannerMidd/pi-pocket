/**
 * The files in a session's folder, for `@` mentions in the message box. In a git repository the list is git's: the
 * tracked files and the untracked ones it does not ignore. Elsewhere it is a walk of the folder that skips hidden,
 * dependency, and OS system or app-data folders. Only unrestricted tabs share a cached list. Each list carries a
 * version so a browser that has the newest one hears only that, and is compressed on demand. Browsers match the list
 * themselves as people type: typing never waits on the network.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
    type Dirent,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    statSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { git } from "./git.ts";
import { folders } from "./folders.ts";
import { openNoFollowSync } from "./no-follow.ts";
import { type ReadableFile, withUploadBytes } from "./upload-content.ts";

const gzip = promisify(gzipCallback);
const exec = promisify(execFile);

/** The most files a list holds. Past it, the files nearest the folder's top are kept. */
export const MAX_FILES = 100_000;
/**
 * The most files a walk outside git finds, and how long it may take. The count stops it first on a local disk, so an
 * unchanged folder gives the same list (and version) each time; the time is for slow ones.
 */
const WALK_FILES = 50_000;
const WALK_MS = 3_000;
/** A separate work budget for restricted reads, including denied and absent candidates. */
const SCAN_ENTRIES = 2 * MAX_FILES;
/** A list is fresh for ten times what it took to make, within these bounds: a slow walk is not repeated every keystroke. */
const FRESH_MIN_MS = 2_000;
const FRESH_MAX_MS = 60_000;
/** How many folders' lists are kept. */
const KEEP = 16;
/** Folders a walk outside git skips: dependencies and build caches, which can hold more files than everything else. */
const SKIP = new Set([
    "node_modules",
    "__pycache__",
    "bower_components",
    "venv",
    "site-packages",
    "target",
    "dist-newstyle",
]);
/** Apple media library packages whose internals hold huge databases or trigger macOS privacy prompts. */
const DARWIN_BUNDLE = /\.(?:photoslibrary|photolibrary|musiclibrary|tvlibrary|aplibrary)$/i;
const WIN32_HOME_SKIP = ["AppData", "Application Data", "Local Settings"];
const WIN32_ROOT_SKIP = new Set([
    "windows",
    "programdata",
    "$recycle.bin",
    "system volume information",
    "recovery",
]);
const LINUX_ROOT_SKIP = new Set(["/proc", "/sys", "/dev", "/run"]);

function normalizeDarwin(path: string): string {
    return (
        posix
            .resolve(path)
            .replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "")
            .toLowerCase() || "/"
    );
}

/**
 * Whether a walk outside git skips folder `name` inside `cwd`/`dir`: hidden and dependency folders
 * everywhere, plus OS library, app-data, system, and virtual folders that hold huge or protected trees.
 */
export function skipWalkDirectory(
    cwd: string,
    dir: string,
    name: string,
    platform: string = process.platform,
    home = homedir(),
): boolean {
    if (name.startsWith(".") || SKIP.has(name)) {
        return true;
    }

    if (platform === "darwin") {
        if (DARWIN_BUNDLE.test(name)) {
            return true;
        }

        const full = normalizeDarwin(posix.resolve(cwd, dir, name));

        if (full === "/library" || full === "/system") {
            return true;
        }

        return home !== "" && full === normalizeDarwin(posix.resolve(home, "Library"));
    }

    if (platform === "win32") {
        const full = win32.resolve(cwd, dir, name).toLowerCase();

        if (
            home !== "" &&
            WIN32_HOME_SKIP.some((folder) => full === win32.resolve(home, folder).toLowerCase())
        ) {
            return true;
        }

        const parsed = win32.parse(full);

        return (
            parsed.root !== "" &&
            win32.dirname(full) === parsed.root.toLowerCase() &&
            WIN32_ROOT_SKIP.has(parsed.base)
        );
    }

    if (platform === "linux") {
        const full = posix.resolve(cwd, dir, name);

        return LINUX_ROOT_SKIP.has(full);
    }

    return false;
}

export type FileFilter = {
    /** The canonical workspace encloses no protected roots. Git can discover names, but each still needs `allow`. */
    ordinaryTree?: boolean;
    /** Whether a file can be listed. Both callbacks take absolute paths. */
    allow: (path: string) => boolean | Promise<boolean>;
    /** The same for many at once, which costs one look at the folder's process. */
    allowEach?: (paths: string[]) => Promise<boolean[]>;
    /** Empty to prune, known basenames to probe without enumerating, or undefined to enumerate. */
    children: (
        dir: string,
    ) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
};

export type FileList = {
    /** Paths relative to the folder, with `/` between parts. */
    files: string[];
    /** True when the folder has more files than the list holds. */
    truncated: boolean;
    /** Changes whenever the list does. */
    version: string;
};

/** A list as it is sent: its JSON, and the same compressed when a browser first asks for that. */
export type FileListing = FileList & { json: string; gzipped(): Promise<Buffer> };

type Entry = { at: number; freshFor: number; listing: Promise<FileListing> };

/** The files git lists in `cwd`, or undefined when it is not in a repository (or git is not installed, or failed). */
async function gitFiles(cwd: string, timeoutMs = 10_000): Promise<string | undefined> {
    try {
        // Past this much, a walk (which stops at its own limits) does instead.
        const out = await git(
            cwd,
            ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            { timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        );

        // A folder git ignores entirely, inside a repository, is still worth a walk.
        return out === "" ? undefined : out;
    } catch {
        return undefined;
    }
}

/** How many entries past what fits a walk reads of one folder: room for its subfolders. */
const DIR_EXTRA = 1000;

/**
 * At most `limit` entries of a folder, read as they come: a folder of a million files costs no more than `limit`.
 * `more` says some were left. Stops early, with `more`, past `deadline`.
 */
async function readSome(
    path: string,
    limit: number,
    deadline = Number.POSITIVE_INFINITY,
): Promise<{ entries: Dirent[]; more: boolean }> {
    const entries: Dirent[] = [];
    const dir = await opendir(path, { bufferSize: 256 });
    let scanned = 0;

    // Leaving the loop early closes the folder.
    for await (const entry of dir) {
        if (++scanned > SCAN_ENTRIES || Date.now() > deadline) {
            return { entries, more: true };
        }

        if (entries.length >= limit) {
            return { entries, more: true };
        }

        entries.push(entry);
    }

    return { entries, more: false };
}

/** The files under `cwd`, nearest first, without skipped folders: at most `max`, found within `ms`. In a helper. */
export async function walkFiles(
    cwd: string,
    max: number,
    ms: number,
): Promise<{ files: string[]; truncated: boolean }> {
    const deadline = Date.now() + ms;
    const home = homedir();
    const files: string[] = [];
    const queue = [""];
    let truncated = false;

    for (let index = 0; index < queue.length; index++) {
        if (files.length >= max || Date.now() > deadline) {
            return { files, truncated: true };
        }

        const dir = queue[index]!;
        let read;

        try {
            read = await readSome(
                dir === "" ? cwd : `${cwd}/${dir}`,
                max - files.length + DIR_EXTRA,
                deadline,
            );
        } catch {
            continue;
        }

        if (read.more) {
            truncated = true;
        }

        read.entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        for (const entry of read.entries) {
            const path = dir === "" ? entry.name : `${dir}/${entry.name}`;

            // Linked folders are not followed: they can lead back up, or anywhere. The queue holds no more than fits.
            if (entry.isDirectory()) {
                if (
                    !skipWalkDirectory(cwd, dir, entry.name, process.platform, home) &&
                    queue.length - index <= max
                ) {
                    queue.push(path);
                }
            } else if (files.length < max) {
                files.push(path);
            } else {
                return { files, truncated: true };
            }
        }
    }

    return { files, truncated };
}

/** At most `max` of `files`, the ones nearest the top first when some must go. */
function nearest(files: string[], max: number): { files: string[]; truncated: boolean } {
    if (files.length <= max) {
        return { files, truncated: false };
    }

    const depth = (path: string) => {
        let count = 0;

        for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
            count++;
        }

        return count;
    };

    const kept = files
        .map((path) => ({ path, depth: depth(path) }))
        .sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : 1))
        .slice(0, max)
        .map((each) => each.path)
        .sort();

    return { files: kept, truncated: true };
}

type WalkEntry = { name: string; dir: boolean };

/** Up to `limit` entries of a folder, or each of `names` that is there, else undefined. In a helper. */
export async function readListed(
    dir: string,
    limit: number,
    names?: readonly string[],
): Promise<(WalkEntry | undefined)[]> {
    if (names === undefined) {
        return (await readSome(dir, limit)).entries.map((entry) => ({
            name: entry.name,
            dir: entry.isDirectory(),
        }));
    }

    return names.map((name) => {
        try {
            return { name, dir: lstatSync(join(dir, name)).isDirectory() };
        } catch {
            return undefined;
        }
    });
}

/** A partial directory is never opened. Even a missing candidate consumes one unit of scan work. */
async function* candidates(
    root: string,
    dir: string,
    known: readonly string[] | undefined,
): AsyncGenerator<WalkEntry | undefined> {
    if (known === undefined) {
        yield* await folders.read(root, "listed", dir, SCAN_ENTRIES + 1);
    } else {
        // One that is no plain name, or named twice, is work without a result.
        const names = known.map((name, index) =>
            !name ||
            basename(name) !== name ||
            name === "." ||
            name === ".." ||
            known.indexOf(name) !== index
                ? undefined
                : name,
        );
        const there = await folders.read(
            root,
            "listed",
            dir,
            0,
            names.map((name) => name ?? ""),
        );

        for (const [index, name] of names.entries()) {
            yield name === undefined ? undefined : there[index];
        }
    }
}

/** Check only these candidates, without asking git to discover any files. NULs preserve every filename. */
async function ignoredFiles(dir: string, names: string[], deadline: number): Promise<Set<string>> {
    const command = exec(
        "git",
        [
            "-C",
            dir,
            "--no-literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "check-ignore",
            "-z",
            "--stdin",
        ],
        {
            timeout: Math.max(1, deadline - Date.now()),
            env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        },
    );

    // Git may exit before consuming stdin; the command promise reports its error.
    command.child.stdin!.on("error", () => {});
    command.child.stdin!.end(names.map((name) => `./${name}\0`).join(""));

    try {
        const { stdout } = await command;

        return new Set(stdout.split("\0").map((path) => path.slice(2)));
    } catch (error) {
        if ((error as { code?: number }).code === 1) {
            return new Set();
        }

        throw error;
    }
}

/** A bounded breadth-first walk. A denied name spends scan work, never a result slot. */
async function filteredFiles(cwd: string, max: number, filter: FileFilter) {
    const files: string[] = [];
    const deadline = Date.now() + WALK_MS;
    const root = resolve(cwd);
    const home = homedir();

    if ((await filter.children(root))?.length === 0) {
        return { files, truncated: false };
    }

    const repository =
        (
            await git(root, ["rev-parse", "--is-inside-work-tree"], { timeoutMs: WALK_MS }).catch(
                () => "",
            )
        ).trim() === "true";
    const visibleLimit = repository ? max : Math.min(max, WALK_FILES);
    const queue = [""];
    let scanned = 0;

    for (let i = 0; i < queue.length; i++) {
        if (Date.now() > deadline) {
            return { files, truncated: true };
        }

        const prefix = queue[i]!;
        const dir = join(root, prefix);
        const known = await filter.children(dir);

        if (known?.length === 0) {
            continue;
        }

        // Git does not recurse into another worktree (including a checked-out submodule).
        if (
            repository &&
            prefix !== "" &&
            known === undefined &&
            (await folders.read(root, "listed", dir, 1, [".git"]))[0] !== undefined
        ) {
            continue;
        }

        const fileStart = files.length;
        const folderStart = queue.length;
        const batch: WalkEntry[] = [];

        const flush = async (): Promise<boolean> => {
            const ignored =
                repository && batch.length !== 0
                    ? await ignoredFiles(
                          dir,
                          batch.map((entry) => entry.name),
                          deadline,
                      )
                    : undefined;

            for (const entry of batch) {
                if (ignored?.has(entry.name)) {
                    continue;
                }

                const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;

                if (entry.dir) {
                    queue.push(path);
                } else if (files.length < visibleLimit) {
                    files.push(path);
                } else {
                    return false;
                }
            }

            batch.length = 0;

            return true;
        };

        try {
            for await (const entry of candidates(root, dir, known)) {
                if (++scanned > SCAN_ENTRIES || Date.now() > deadline) {
                    await flush();

                    return { files, truncated: true };
                }

                if (!entry || (repository && entry.name === ".git")) {
                    continue;
                }

                if (entry.dir) {
                    if (
                        !repository &&
                        skipWalkDirectory(root, prefix, entry.name, process.platform, home)
                    ) {
                        continue;
                    }

                    if ((await filter.children(join(dir, entry.name)))?.length === 0) {
                        continue;
                    }
                } else if (!(await filter.allow(join(dir, entry.name)))) {
                    continue;
                }

                batch.push(entry);

                if (batch.length === 512 && !(await flush())) {
                    return { files, truncated: true };
                }
            }

            if (!(await flush())) {
                return { files, truncated: true };
            }
        } catch (error) {
            if (Date.now() >= deadline || (error as { killed?: boolean }).killed === true) {
                return { files, truncated: true };
            }

            if (
                ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(
                    (error as NodeJS.ErrnoException).code ?? "",
                )
            ) {
                continue;
            }

            throw error;
        } finally {
            sortFrom(files, fileStart);
            sortFrom(queue, folderStart);
        }
    }

    return { files, truncated: false };
}

/** Preserve native Git order (including tracked after untracked) until the result limit requires `nearest`. */
async function fromGit(output: string, root: string, max: number, filter?: FileFilter) {
    const files = new Set<string>();
    const deadline = Date.now() + WALK_MS;
    const listed = output.split("\0").slice(0, -1);
    // Each batch waits for the check's process, which gives other requests a turn.
    const batch = filter === undefined ? listed.length : filter.allowEach === undefined ? 1 : 256;

    for (let start = 0; start < listed.length; start += batch) {
        if (filter !== undefined && (start >= SCAN_ENTRIES || Date.now() > deadline)) {
            return { files: nearest([...files], max).files, truncated: true };
        }

        const names = listed.slice(start, start + batch);
        const paths = names.map((name) => join(root, name));
        const allowed =
            filter === undefined
                ? undefined
                : await (filter.allowEach?.(paths) ??
                      Promise.all(paths.map((each) => filter.allow(each))));

        for (const [index, name] of names.entries()) {
            if (allowed === undefined || allowed[index]) {
                // A conflicted file is listed once per stage.
                files.add(name);
            }
        }
    }

    return nearest([...files], max);
}

/** Keep the unrestricted walk's order: siblings sorted by name, directories visited breadth first. */
function sortFrom(paths: string[], start: number): void {
    if (paths.length > start + 1) {
        const sorted = paths.slice(start).sort();

        for (const path of sorted) {
            paths[start++] = path;
        }
    }
}

/** The files in `cwd`, filtered before computing the version of a restricted listing. */
export async function listFiles(
    cwd: string,
    max = MAX_FILES,
    filter?: FileFilter,
): Promise<FileList> {
    const root = resolve(cwd);
    const ordinary =
        filter === undefined ||
        (filter.ordinaryTree && (await filter.children(root)) === undefined);
    const listed = ordinary ? await gitFiles(root, filter && WALK_MS) : undefined;
    const { files, truncated } =
        listed !== undefined
            ? await fromGit(listed, root, max, filter)
            : filter !== undefined
              ? await filteredFiles(root, ordinary ? Math.min(max, WALK_FILES) : max, filter)
              : await folders.read(root, "walkFiles", root, Math.min(max, WALK_FILES), WALK_MS);

    const version = createHash("sha1")
        .update(files.join("\0"))
        .update(truncated ? "+" : "")
        .digest("base64url")
        .slice(0, 16);

    return { files, truncated, version };
}

/** Lists of files by folder, made at most once at a time per folder and kept while fresh. */
export class FileLists {
    readonly #lists = new Map<string, Entry>();
    readonly #now: () => number;

    constructor(now: () => number = Date.now) {
        this.#now = now;
    }

    /**
     * Unrestricted callers share an in-flight or cached list. One with a filter is made anew, unless `share` names who
     * may share it: it then holds the session, the person, and the folder, and the caller checks each name again.
     */
    get(cwd: string, filter?: FileFilter, share?: string): Promise<FileListing> {
        if (filter !== undefined && share === undefined) {
            return this.#make(cwd, filter);
        }

        const key = filter === undefined ? cwd : `\0${share}`;
        const kept = this.#lists.get(key);
        const now = this.#now();

        if (kept !== undefined && now - kept.at < kept.freshFor) {
            return kept.listing;
        }

        const entry: Entry = {
            at: now,
            freshFor: Number.POSITIVE_INFINITY,
            listing: this.#make(cwd, filter),
        };

        this.#lists.delete(key);
        this.#lists.set(key, entry);

        for (const oldest of this.#lists.keys()) {
            if (this.#lists.size <= KEEP) {
                break;
            }

            this.#lists.delete(oldest);
        }

        // Fresh from when it is done, for ten times what it took; a failure is not kept.
        entry.listing.then(
            () => {
                entry.freshFor = Math.min(
                    FRESH_MAX_MS,
                    Math.max(FRESH_MIN_MS, (this.#now() - now) * 10),
                );
                entry.at = this.#now();
            },
            () => this.#lists.get(key) === entry && this.#lists.delete(key),
        );

        return entry.listing;
    }

    async #make(cwd: string, filter?: FileFilter): Promise<FileListing> {
        const list = await listFiles(cwd, MAX_FILES, filter);
        const json = JSON.stringify(list);
        let compressed: Promise<Buffer> | undefined;

        return { ...list, json, gzipped: () => (compressed ??= gzip(json, { level: 6 })) };
    }
}

/** How much of a file the viewer shows, and of a folder. */
const VIEW_BYTES = 512 * 1024;
const VIEW_ENTRIES = 1000;
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;

/** A file as the viewer shows it: text, an image (loaded through the image route), a folder's entries, binary, or other (a pipe, a device). */
export type FileView =
    | { kind: "text"; size: number; text: string; truncated: boolean }
    | { kind: "image" | "binary" | "other"; size: number }
    | { kind: "folder"; entries: { name: string; dir: boolean }[]; truncated: boolean };

function viewBytes(file: string, buffer: Buffer, size = buffer.length): FileView {
    if (IMAGE_EXTENSIONS.test(file)) {
        return { kind: "image", size };
    }

    const bytes = buffer.subarray(0, VIEW_BYTES);

    if (bytes.subarray(0, 8000).includes(0)) {
        return { kind: "binary", size };
    }

    return { kind: "text", size, text: bytes.toString("utf8"), truncated: size > bytes.length };
}

/** What the viewer shows of a path on this machine. In a helper. */
export async function readView(path: string, limit: number): Promise<FileView> {
    const info = statSync(path);

    if (info.isDirectory()) {
        const { entries, more } = await readSome(path, limit);

        return {
            kind: "folder",
            entries: entries.map((entry) => ({ name: entry.name, dir: entry.isDirectory() })),
            truncated: more,
        };
    }

    // A pipe or a device would never finish reading: only regular files are opened.
    if (!info.isFile()) {
        return { kind: "other", size: info.size };
    }

    if (IMAGE_EXTENSIONS.test(path)) {
        return { kind: "image", size: info.size };
    }

    const fd = openSync(path, "r");

    try {
        const buffer = Buffer.alloc(Math.min(info.size, VIEW_BYTES));

        return viewBytes(
            path,
            buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)),
            info.size,
        );
    } finally {
        closeSync(fd);
    }
}

/** What the viewer shows of `file`. Throws when it is not there, and when its folder does not answer. */
export async function viewFile(file: ReadableFile, allow?: FileFilter["allow"]): Promise<FileView> {
    if (typeof file !== "string") {
        return withUploadBytes(file, async (bytes) => viewBytes(file.path, bytes));
    }

    const path = resolve(file);
    const view = await folders.read(
        dirname(path),
        "view",
        path,
        allow === undefined ? VIEW_ENTRIES : SCAN_ENTRIES,
    );

    if (view.kind !== "folder") {
        return view;
    }

    const deadline = Date.now() + WALK_MS;
    const entries: { name: string; dir: boolean }[] = [];
    let { truncated } = view;

    for (const entry of view.entries) {
        if (allow !== undefined) {
            if (Date.now() > deadline) {
                truncated = true;
                break;
            }

            if (!(await allow(join(path, entry.name)))) {
                continue;
            }
        }

        if (entries.length >= VIEW_ENTRIES) {
            truncated = true;
            break;
        }

        entries.push(entry);
    }

    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

    return { kind: "folder", entries, truncated };
}

/** What a file is, before its parts are read: `id` tells it from another put at the same path. */
export type FileHead = { id: string; size: number; mtimeMs: number; head: Buffer };

/** How much of a file one read takes. */
const PART_BYTES = 1024 * 1024;

/** Run `use` with a regular file open; `follow`: also one that a link leads to. */
function withOpen<T>(path: string, follow: boolean, use: (fd: number) => T): T {
    if (!(follow ? statSync(path) : lstatSync(path)).isFile()) {
        throw new Error(`${path} is not a file.`);
    }

    const fd = follow ? openSync(path, "r") : openNoFollowSync(path);

    try {
        return use(fd);
    } finally {
        closeSync(fd);
    }
}

function partOf(fd: number, from: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);

    return buffer.subarray(0, readSync(fd, buffer, 0, length, from));
}

const idOf = (fd: number) => {
    const { dev, ino } = fstatSync(fd, { bigint: true });

    return `${String(dev)}:${String(ino)}`;
};

/** In a helper. */
export function readHead(path: string, follow: boolean): FileHead {
    return withOpen(path, follow, (fd) => {
        const { size, mtimeMs } = fstatSync(fd);

        return { id: idOf(fd), size, mtimeMs, head: partOf(fd, 0, 1024) };
    });
}

/** In a helper. */
export function readPart(
    path: string,
    follow: boolean,
    id: string,
    from: number,
    length: number,
): Buffer {
    return withOpen(path, follow, (fd) => {
        if (idOf(fd) !== id) {
            throw new Error(`${path} was replaced while it was read.`);
        }

        return partOf(fd, from, length);
    });
}

/** The bytes of a file, part by part, so that each read has a time limit. */
export async function* fileParts(
    path: string,
    { id, size }: FileHead,
    follow: boolean,
): AsyncGenerator<Buffer> {
    for (let from = 0; from < size;) {
        const part = Buffer.from(
            await folders.read(
                dirname(path),
                "filePart",
                path,
                follow,
                id,
                from,
                Math.min(PART_BYTES, size - from),
            ),
        );

        if (part.length === 0) {
            throw new Error(`${path} became shorter while it was read.`);
        }

        from += part.length;
        yield part;
    }
}

export const fileHead = (path: string, follow: boolean) =>
    folders.read(dirname(path), "fileHead", path, follow);

/**
 * The files `@` mentions in a message name, as the message box writes them: `@src/app.ts`, or `@"my file.txt"` with
 * spaces. Each comes with the paths it may mean, best first: as written, then without the punctuation that may end a
 * sentence after it ("look at @app.ts."). One in a quote ("> …" lines, a passage Reply quoted) is the passage's, not a
 * file the person asks to send along.
 */
export function mentionedPaths(text: string): { written: string; candidates: string[] }[] {
    const found: { written: string; candidates: string[] }[] = [];
    const own = text
        .split("\n")
        .filter((line) => !/^ {0,3}>/.test(line))
        .join("\n");

    for (const match of own.matchAll(/(?:^|[\s([{])@(?:"([^"\n]+)"|([^\s"]+))/g)) {
        const written = match[1] ?? match[2]!;

        if (found.some((each) => each.written === written)) {
            continue;
        }

        const trimmed = match[1] === undefined ? written.replace(/[.,;:!?)\]}'`]+$/, "") : written;

        found.push({
            written,
            candidates: trimmed === written || trimmed === "" ? [written] : [written, trimmed],
        });
    }

    return found;
}
