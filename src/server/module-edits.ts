/**
 * The owner's edits of Pi Pocket's own modules, in `extensions/.edits/<module>/` of the data folder. An edit is no second
 * module: the loader installs it in the place of the installed one, under its file name, so its routes, tools, stored
 * data, settings, and switch stay. The installed files never change.
 *
 * - `draft/` has the files that Pi changed, by their installed names. Nothing runs from it, and saving it does nothing.
 * - `revisions/<digest>/` is a whole module: the draft over the installed files. It is made once and checked against its
 *   name before each load. Only the owner's tap, or a later call for a module they allowed before, selects one.
 * - Which revision runs is in config.json (`ModuleEditChoice`), with the versions before it, so that Undo is exact.
 *
 * What makes the installed version run instead: a revision whose files are not what its name says, one that does not
 * load at a start, a start that did not finish (`STARTING`), an update that changed a file which the edit changes too,
 * and `PI_POCKET_NO_EDITS`. Such an edit is held: it stays on disk, and applying it again is the way on.
 */
import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    type Dirent,
    existsSync,
    fstatSync,
    closeSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { editRefusal } from "./api/module-edits.ts";
import type { ConfigStore, ModuleEditChoice, ModuleReach } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { MAX_FILE_BYTES, MAX_FILES, MAX_FOLDERS } from "./extension-web.ts";
import type { WebAccess } from "./host.ts";
import { openNoFollowSync } from "./no-follow.ts";
import { pathKey } from "./path-key.ts";

/** In `.edits/`: a start, or a new edit, that has not shown yet that the server lives with it. */
const STARTING = ".starting";
const STATUS = ".status.json";
/** Beside a revision's files, and not part of its digest: what it was made from. */
const ABOUT = "edit.json";
/** How long the server must run with an edit before a crash is no longer taken for the edit's. */
const SETTLED_MS = 10_000;
/** The versions that Undo goes back through, and what else is kept on disk. */
const MAX_UNDO = 5;
const MAX_ASIDE = 5;

export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** What a revision is made from. `base`: the digest of each installed file then. */
interface About {
    summary: string;
    madeAt: number;
    files: string[];
    base: Record<string, string>;
}

/** A revision that the loader may run in the place of the installed module. */
export interface ModuleEdit {
    readonly revision: string;
    readonly directory: string;
    /** The digest of each file, by its path in the revision: only these bytes are served to a browser. */
    readonly hashes: ReadonlyMap<string, string>;
    readonly files: readonly string[];
    readonly summary: string;
    /** Whether a change is, or may be, in what the server runs. Else it is in the browser's part alone. */
    readonly server: boolean;
    readonly runtimes: readonly ("web" | "portable")[];
}

/** How a module's edit stands, for the owner and for Pi. */
export interface ModuleEditInfo {
    /**
     * `running`: the edited version runs. `held`: it was chosen, and the installed one runs. `failed`: the last version
     * did not stay, and `revision` runs, or the installed one. `original`: the installed one runs, and the owner allowed
     * edits of it.
     */
    state: "running" | "held" | "failed" | "original";
    revision?: string;
    summary?: string;
    /** The files it changes, by their installed names. */
    files: string[];
    /** Whether Undo has an edited version to go back to; without one, it goes back to the installed version. */
    undo: boolean;
    /** It waits for one of the owner's tabs to say that its browser part loaded. */
    trial?: true;
    /** Where its browser part runs, as far as its code shows. */
    runtimes?: readonly ("web" | "portable")[];
    /** Files changed both by this edit and by an update. SHA-256 by installed path; null means absent. */
    conflicts?: {
        path: string;
        base: string | null;
        installed: string | null;
        held: string;
        /** Omitted when the draft could not be read safely. */
        draft?: string | null;
    }[];
    /** Why it is held, or why the last version did not stay. */
    error?: string;
}

const ORDER: readonly WebAccess[] = ["owner", "steer", "view"];
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const nameOf = (file: string) => file.replace(/\.ts$/, "");

/** What `next` has that `allowed` does not, in words. */
export function wider(allowed: ModuleReach, next: ModuleReach): string[] {
    const more: string[] = [];

    const past = (access: WebAccess, limit: WebAccess | undefined) =>
        ORDER.indexOf(access) > ORDER.indexOf(limit ?? "owner");

    const who = (access: WebAccess) =>
        access === "view" ? "full-account guests and viewers" : "full-account guests";

    for (const [route, access] of Object.entries(next.routes)) {
        if (past(access, allowed.routes[route])) {
            more.push(`${who(access)} can call ${route}`);
        }
    }

    if (next.client !== undefined && past(next.client, allowed.client)) {
        more.push(`its browser part loads for ${who(next.client)}`);
    }

    if (next.transcript && !allowed.transcript) {
        more.push("a chosen view can read transcript history and live tool data");
    }

    if (next.screens && !allowed.screens) {
        more.push(
            "chosen screen replacements can read search results, filenames, settings and form text, and navigate reviews",
        );
    }

    if (next.editor && !allowed.editor) {
        more.push("a chosen editor can read unsent drafts");
    }

    if (next.page && !allowed.page) {
        more.push("it has pages for anyone with a link");
    }

    if (next.pip && !allowed.pip) {
        more.push("PiP gets its tools");
    }

    for (const tool of next.tools) {
        if (!allowed.tools.includes(tool)) {
            more.push(`Pi gets the tool ${tool}`);
        }
    }

    for (const command of next.commands) {
        if (!allowed.commands.includes(command)) {
            more.push(`whoever can steer a session can run ${command}`);
        }
    }

    if (next.facet !== undefined && allowed.facet === undefined) {
        more.push("its agent entry runs in each session's agent process");
    }

    for (const service of next.facet?.services ?? []) {
        if (!allowed.facet?.services.includes(service)) {
            more.push(`its agent entry uses the service ${service}`);
        }
    }

    if (next.facet?.subagents && !allowed.facet?.subagents) {
        more.push("its agent entry runs in subagents too");
    }

    if (next.provides !== undefined && next.provides !== allowed.provides) {
        more.push(`it provides the service ${next.provides}`);
    }

    if (next.quotaMiB !== undefined && next.quotaMiB > (allowed.quotaMiB ?? 0)) {
        more.push(`its store may hold ${next.quotaMiB} MiB`);
    }

    return more;
}

/**
 * The files of a module in `directory`, by path, never through a link: `<name>.*` beside it, and all of `<name>/`.
 * `counts`: leave out the files whose name it refuses. A staged drop-in supplies its stricter sibling rule and
 * needs independent files: even a hard link in a draft could edit a live file.
 */
export function moduleTree(
    directory: string,
    name: string,
    counts: (name: string) => boolean = () => true,
    stagedSibling?: (file: string) => boolean,
): Map<string, Buffer> {
    const found = new Map<string, Buffer>();
    let folders = 0;
    let bytes = 0;

    const take = (path: string) => {
        const fd = openNoFollowSync(join(directory, ...path.split("/")));

        try {
            const stats = fstatSync(fd);

            if (stagedSibling && stats.nlink !== 1) {
                throw new Error(`${path} is a link: put the file itself there`);
            }

            if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
                throw new Error(
                    `${path} is not a file of ${MAX_FILE_BYTES / 1024 / 1024} MB at most`,
                );
            }

            const content = readFileSync(fd);

            bytes += content.length;

            if (found.size >= MAX_FILES || bytes > MAX_TOTAL_BYTES) {
                throw new Error(`${name} is too large to edit in place`);
            }

            found.set(path, content);
        } finally {
            closeSync(fd);
        }
    };

    const entries = (path: string): Dirent[] =>
        readdirSync(join(directory, path), { withFileTypes: true }).sort((a, b) =>
            a.name < b.name ? -1 : 1,
        );

    const walk = (folder: string) => {
        if (++folders > MAX_FOLDERS) {
            throw new Error(`${name} has too many folders`);
        }

        for (const entry of entries(folder)) {
            const path = `${folder}/${entry.name}`;

            if (entry.name.startsWith(".") || entry.name === "node_modules") {
                continue;
            }

            if (entry.isSymbolicLink()) {
                throw new Error(`${path} is a link: put the file itself there`);
            } else if (entry.isDirectory()) {
                walk(path);
            } else if (counts(entry.name)) {
                take(path);
            }
        }
    };

    for (const entry of entries("")) {
        // 1 path key: a case variant of the module's name is the module (Neon round 6).
        const own =
            pathKey(entry.name) === pathKey(name) ||
            (stagedSibling?.(entry.name) ?? pathKey(entry.name).startsWith(pathKey(`${name}.`)));

        if (!own || entry.name.endsWith(".test.ts")) {
            continue;
        }

        if (entry.isSymbolicLink()) {
            throw new Error(`${entry.name} is a link: put the file or folder itself there`);
        } else if (entry.isDirectory()) {
            if (pathKey(entry.name) === pathKey(name)) {
                walk(entry.name);
            }
        } else if (counts(entry.name)) {
            take(entry.name);
        }
    }

    return found;
}

/** What only a browser reads. Others (`.json`, `.md`, `.cjs`) can be the server's too. */
const BROWSER_ONLY = /\.(js|css|svg|png|jpe?g|gif|webp|woff2?)$/i;
const RELATIVE = /\b(?:from|import|require|new\s+URL)\s*\(?\s*["'`](\.{1,2}\/[^"'`\n]*)["'`]/g;

/** Whether one of `files` can run in the server: by its kind, or as something that the server's part imports. */
function runsInServer(
    tree: ReadonlyMap<string, Buffer>,
    name: string,
    files: readonly string[],
): boolean {
    const reached = new Set<string>();
    const next = [...tree.keys()].filter((path) => !BROWSER_ONLY.test(path));

    for (let path = next.pop(); path !== undefined; path = next.pop()) {
        if (reached.has(path)) {
            continue;
        }

        reached.add(path);

        for (const [, target] of tree.get(path)!.toString("utf8").matchAll(RELATIVE)) {
            const to = posix.join(posix.dirname(path), target!.replace(/[?#].*$/, ""));

            if (tree.has(to)) {
                next.push(to);
            }
        }
    }

    return files.some((path) => reached.has(path) || !path.startsWith(`${name}/`));
}

const CODE = /\.[cm]?[jt]s$/i;
const SPECIFIER =
    /\b(?:from|import|require|new\s+URL)\s*\(?\s*["'`]((?:\.{0,2}\/|file:)[^"'`\n]*)["'`]/g;

/**
 * Refuse a changed file that names code outside of the module, as a drop-in's may not either: the app's own files change
 * with each update. What its installed version names stays allowed.
 */
function checkImports(
    tree: ReadonlyMap<string, Buffer>,
    installed: ReadonlyMap<string, Buffer>,
    files: readonly string[],
): void {
    for (const path of files.filter((each) => CODE.test(each))) {
        const names = (text = "") => [...text.matchAll(SPECIFIER)].map((match) => match[1]!);
        const known = new Set(names(installed.get(path)?.toString("utf8")));
        const outside = names(tree.get(path)!.toString("utf8")).find(
            (name) =>
                !known.has(name) &&
                !(
                    name.startsWith(".") &&
                    tree.has(posix.join(posix.dirname(path), name.replace(/[?#].*$/, "")))
                ),
        );

        if (outside !== undefined) {
            throw new HttpError(
                409,
                `${path} uses ${outside.slice(0, 200)}, which is not one of its own files: import only the module's own files and packages by name`,
            );
        }
    }
}

/** What a browser module that also runs without a page (in native Desktop) does not name. When in doubt, it is not one. */
const NEEDS_PAGE =
    /\b(?:document|window|navigator|localStorage|sessionStorage|html)\b|["'`](?:preact|htm)\b/;

/** Where the browser part of a version runs: `portable` without a page too. None when it has no browser part. */
function runtimesOf(tree: ReadonlyMap<string, Buffer>, name: string): ("web" | "portable")[] {
    const parts = [...tree].filter(
        ([path]) => /\.m?js$/i.test(path) && !runsInServer(tree, name, [path]),
    );

    if (parts.length === 0) {
        return [];
    }

    return parts.some(([, content]) => NEEDS_PAGE.test(content.toString("utf8")))
        ? ["web"]
        : ["web", "portable"];
}

const hashesOf = (tree: ReadonlyMap<string, Uint8Array>) =>
    new Map([...tree].map(([path, content]) => [path, sha(content)]));

/** Bind the installed files too: an edit can hide the only file that changed in an update. Older names omit them. */
function revisionOf(hashes: ReadonlyMap<string, string>, base?: Record<string, string>): string {
    const sorted = (entries: [string, string][]) => entries.sort(([a], [b]) => (a < b ? -1 : 1));
    const files = sorted([...hashes]);

    return sha(JSON.stringify(base ? [files, sorted(Object.entries(base))] : files)).slice(0, 32);
}

function matchesRevision(
    revision: string,
    hashes: ReadonlyMap<string, string>,
    base: About["base"],
) {
    return revisionOf(hashes, base) === revision || revisionOf(hashes) === revision;
}

export class ModuleEdits {
    readonly #folder: string;
    readonly #builtIn: string;
    readonly #config: ConfigStore;
    readonly #off: boolean;
    /** What runs in the place of an installed module, by file. */
    readonly #running = new Map<string, ModuleEdit>();
    /** What the installed version of each module reaches, once it loaded in this process. */
    readonly #installed = new Map<string, ModuleReach>();
    /** Why the last version of a module's edit did not stay. */
    readonly #errors = new Map<string, string>();
    #settling: NodeJS.Timeout | undefined;
    /** Told after each change of what stands. */
    changed: () => void = () => {};

    constructor(
        folder: string,
        builtIn: string,
        config: ConfigStore,
        off = Boolean(process.env.PI_POCKET_NO_EDITS),
    ) {
        this.#folder = folder;
        this.#builtIn = builtIn;
        this.#config = config;
        this.#off = off;
    }

    #of(file: string, ...path: string[]): string {
        return join(this.#folder, nameOf(file), ...path);
    }

    draft(file: string): string {
        return this.#of(file, "draft");
    }

    // ─── What runs ───────────────────────────────────────────────────────────

    /**
     * Before the modules load: find each chosen revision, check it, and move it to the files of this Pi Pocket. A start
     * that finds the mark of one that did not finish runs the installed versions of the modules it names.
     */
    open(): void {
        const chosen = Object.entries(this.#config.moduleEdits);

        if (chosen.length === 0) {
            return;
        }

        const crashed = this.#unfinished();

        for (const [file, choice] of chosen) {
            if (choice.revision === undefined || choice.held !== undefined || this.#off) {
                continue;
            }

            if (crashed?.includes(file)) {
                this.hold(file, "Pi Pocket stopped soon after it loaded this edit");

                continue;
            }

            try {
                const edit = this.#onBase(file, choice.revision);

                if (edit.revision !== choice.revision) {
                    this.#config.setModuleEdit(file, { ...choice, revision: edit.revision });
                }

                this.#running.set(file, edit);
            } catch (error) {
                this.hold(file, describe(error));
            }
        }

        if (this.#running.size > 0) {
            this.#starting([...this.#running.keys()]);
        }

        this.#tell();
    }

    /** The edited version of a module that runs, or loads next. */
    running(file: string): ModuleEdit | undefined {
        return this.#running.get(file);
    }

    choice(file: string): ModuleEditChoice | undefined {
        return this.#config.moduleEdits[file];
    }

    /** The installed version runs in the place of the edit, which stays on disk. */
    hold(file: string, why: string): void {
        this.#running.delete(file);

        const choice = this.choice(file);

        if (choice !== undefined && !this.#off) {
            this.#config.setModuleEdit(file, { ...choice, held: why.slice(0, 2000) });
        }

        this.#tell();
    }

    /** What a module's edit may reach: what its installed version does, and no more. */
    allowed(file: string): ModuleReach | undefined {
        const choice = this.choice(file);

        // A held version's old ceiling cannot stand in for the version that replaced it.
        return (
            this.#installed.get(file) ?? (choice?.held === undefined ? choice?.reach : undefined)
        );
    }

    /** The installed version of a module loaded, and reaches this. */
    installed(file: string, reach: ModuleReach): void {
        this.#installed.set(file, reach);
    }

    /**
     * Throw when a version reaches further than `allowed`, or gives up what the app needs to come back. The owner's yes
     * to a change is not one to new people or tools: those go into a drop-in, whose own card says what it is.
     */
    check(allowed: ModuleReach, next: ModuleReach): void {
        if (allowed.client !== undefined && next.client === undefined) {
            throw new Error("it no longer has its browser module: keep the call of web.client");
        }

        const more = wider(allowed, next);

        if (more.length > 0) {
            throw new Error(
                `it reaches further than the installed version: ${more.join("; ")}. Put that part into a drop-in of its own`,
            );
        }
    }

    /**
     * Refuse a document that Undo could not read any more. The installed version, and each version that Undo goes back
     * to, must read what this one writes: a kind that they have keeps its version, and a new kind has the module's name.
     */
    checkDocument(file: string, kind: string, version: number): void {
        const choice = this.choice(file);
        const before = [
            this.#builtIn,
            ...[choice?.revision, ...(choice?.undo ?? [])]
                .filter((each) => each !== undefined)
                .map((each) => this.#of(file, "revisions", each)),
        ];
        let known = false;

        for (const directory of before) {
            let tree: Map<string, Buffer>;

            try {
                tree = moduleTree(directory, nameOf(file));
            } catch {
                continue;
            }

            for (const content of tree.values()) {
                const text = content.toString("utf8");
                const at = [`"${kind}"`, `'${kind}'`]
                    .map((each) => text.indexOf(each))
                    .find((each) => each !== -1);

                if (at === undefined) {
                    continue;
                }

                known = true;
                const said = /\bversion:\s*(\d+)/.exec(text.slice(at, at + 2000))?.[1];

                if (Number(said ?? 1) !== version) {
                    throw new Error(
                        `the document ${kind} has version ${version} here and ${said ?? "another"} in the version before, which could not read it after an Undo: keep its version, or add a document of its own named x.${nameOf(file)}.<name>`,
                    );
                }
            }
        }

        if (!known && !kind.startsWith(`x.${nameOf(file)}.`)) {
            throw new Error(
                `the document ${kind} is not this module's: name a new one x.${nameOf(file)}.<name>`,
            );
        }
    }

    // ─── A new version ───────────────────────────────────────────────────────

    /** Make a revision of what the draft holds now. It runs nothing. Throws, in words for Pi, when it cannot be one. */
    prepare(file: string, summary: string): ModuleEdit {
        const refused = editRefusal(file);

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        if (this.#off) {
            throw new HttpError(409, "PI_POCKET_NO_EDITS is set: this server runs no edits.");
        }

        const draft = this.draft(file);
        let changes: Map<string, Buffer>;

        if (!existsSync(draft)) {
            throw new HttpError(
                409,
                `There is no draft for ${file}. Write the files that you change to ${draft}/, with their names in ${this.#builtIn}, such as ${file} or ${nameOf(file)}/index.js. Leave out the others.`,
            );
        }

        const stray = readdirSync(draft).find(
            (each) =>
                !each.startsWith(".") &&
                each !== nameOf(file) &&
                !each.startsWith(`${nameOf(file)}.`),
        );

        if (stray !== undefined) {
            throw new HttpError(
                409,
                `${stray} in the draft is not one of the module's files: put a new file in ${nameOf(file)}/`,
            );
        }

        try {
            changes = moduleTree(draft, nameOf(file));
        } catch (error) {
            throw new HttpError(409, describe(error));
        }

        return this.#make(file, changes, summary);
    }

    /** Put `changes` over the installed files, as a revision. */
    #make(file: string, changes: ReadonlyMap<string, Buffer>, summary: string): ModuleEdit {
        const name = nameOf(file);
        const installed = moduleTree(this.#builtIn, name);
        const base = hashesOf(installed);
        const files = [...changes]
            .filter(([path, content]) => base.get(path) !== sha(content))
            .map(([path]) => path)
            .sort();

        if (files.length === 0) {
            throw new HttpError(409, `The draft of ${file} is the same as the installed version.`);
        }

        // It says who may have the module's names, before any code runs: only the installed one counts.
        if (files.includes(`${name}/plugin.json`)) {
            throw new HttpError(
                409,
                `${name}/plugin.json cannot change: leave it out of the draft`,
            );
        }

        const tree = new Map([...installed, ...changes]);

        checkImports(tree, installed, files);

        const hashes = hashesOf(tree);
        const about: About = { summary, madeAt: Date.now(), files, base: Object.fromEntries(base) };
        const revision = revisionOf(hashes, about.base);
        const target = this.#of(file, "revisions", revision);

        try {
            // Preparation (including a second look for a pending card) never rewrites a previous revision.
            const saved = this.#read(file, revision);

            return { ...saved, summary, files, server: runsInServer(tree, name, files) };
        } catch {
            // Not there, or not what its name says: made again.
        }

        const aside = this.#of(file, "revisions", `.${randomUUID()}`);

        try {
            for (const [path, content] of tree) {
                const to = join(aside, ...path.split("/"));

                mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
                writeFileSync(to, content);
                // A person who opens it sees that it is not the place to edit. The digest is what protects it.
                chmodSync(to, 0o400);
            }

            writeFileSync(join(aside, ABOUT), JSON.stringify(about, null, 2));
            rmSync(target, { recursive: true, force: true });
            renameSync(aside, target);
        } finally {
            rmSync(aside, { recursive: true, force: true });
        }

        return this.#read(file, revision);
    }

    /** A revision on disk, once its files are what its name says. */
    #read(file: string, revision: string): ModuleEdit {
        if (!/^[0-9a-f]{32}$/.test(revision)) {
            throw new Error("that is not a version of the edit");
        }

        const directory = this.#of(file, "revisions", revision);
        const tree = moduleTree(directory, nameOf(file));
        const hashes = hashesOf(tree);
        const { files, summary, base } = this.#about(file, revision);

        if (!matchesRevision(revision, hashes, base)) {
            throw new Error("its files changed since the owner allowed them");
        }

        // Node gives a module its real address, and the loader's import rules go by that.
        return {
            revision,
            directory: realpathSync.native(directory),
            hashes,
            files,
            summary,
            server: runsInServer(tree, nameOf(file), files),
            runtimes: runtimesOf(tree, nameOf(file)),
        };
    }

    #about(file: string, revision: string): About {
        return JSON.parse(
            readFileSync(this.#of(file, "revisions", revision, ABOUT), "utf8"),
        ) as About;
    }

    /**
     * A revision for the files that are installed now. After an update, its changes go over the new files. When the
     * update changed one of the same files, only a person can say what holds.
     */
    #onBase(file: string, revision: string): ModuleEdit {
        const edit = this.#read(file, revision);
        const { base, files, summary } = this.#about(file, revision);
        const now = hashesOf(moduleTree(this.#builtIn, nameOf(file)));
        const moved = [...new Set([...now.keys(), ...Object.keys(base)])].filter(
            (path) => now.get(path) !== base[path],
        );

        if (moved.length === 0) {
            return edit;
        }

        const both = files.filter((path) => moved.includes(path));

        if (both.length > 0) {
            throw new Error(
                `an update of Pi Pocket changed ${both.join(", ")} too. Bring the changes in the draft to the new files, then apply it again`,
            );
        }

        const tree = moduleTree(edit.directory, nameOf(file));

        return this.#make(file, new Map(files.map((path) => [path, tree.get(path)!])), summary);
    }

    /** An update invalidates the earlier approval. Never infer permission from status text or a readable draft. */
    reapplying(file: string, next: ModuleEdit): string | undefined {
        const choice = this.choice(file);

        if (choice?.held === undefined || choice.revision === undefined) {
            return undefined;
        }

        try {
            const { base, files } = this.#about(file, choice.revision);
            const current = this.#about(file, next.revision).base;

            return files.some((path) => base[path] !== current[path]) ? choice.revision : undefined;
        } catch {
            return choice.revision;
        }
    }

    /** The card is for one draft, installed base and (on reapplication) held revision. It grants nothing else. */
    confirms(file: string, next: ModuleEdit, held?: string): boolean {
        const choice = this.choice(file);

        if (held !== undefined && (choice?.held === undefined || choice.revision !== held)) {
            return false;
        }

        try {
            return this.prepare(file, next.summary).revision === next.revision;
        } catch {
            return false;
        }
    }

    // ─── Choosing ────────────────────────────────────────────────────────────

    /**
     * Choose `edit`, just as it installs. Returns how to take that back, when it does not install after all. `reach` is
     * what the owner allows for the module from now on.
     */
    select(file: string, edit: ModuleEdit, reach: ModuleReach, by: string): () => void {
        const before = this.choice(file);
        const was = this.#running.get(file);
        // The installed version is the end of the list, and is not in it. A held one never ran right: not in it either.
        const undo =
            was === undefined || was.revision === edit.revision
                ? (before?.undo ?? [])
                : [...(before?.undo ?? []), was.revision].slice(-MAX_UNDO);

        this.#config.setModuleEdit(file, {
            revision: edit.revision,
            undo: was === undefined ? [] : undo,
            previousHeld: before?.held !== undefined ? before.revision : before?.previousHeld,
            reach,
            by,
            at: Date.now(),
            ...(reach.client === undefined ? {} : { trial: true }),
        });
        this.#running.set(file, edit);
        this.#errors.delete(file);
        this.#starting([file]);

        return () => {
            this.#config.setModuleEdit(file, before);
            this.#put(file, was);
        };
    }

    /** The owner said yes to edits of a module, and none of them runs yet: the next one needs no new card. */
    allow(file: string, reach: ModuleReach, by: string): void {
        if (this.choice(file) === undefined) {
            this.#config.setModuleEdit(file, { undo: [], reach, by, at: Date.now() });
        }
    }

    /** What Undo goes back to: an earlier version that still fits, or the installed one (undefined). */
    before(file: string): ModuleEdit | undefined {
        for (const revision of [...(this.choice(file)?.undo ?? [])].reverse()) {
            try {
                return this.#onBase(file, revision);
            } catch {
                // Gone, changed, or for files that an update changed: the one before it.
            }
        }

        return undefined;
    }

    /**
     * Go back to `edit`, or to the installed version, just as that installs. `keep`: the owner's yes stays (the version
     * went by itself, and Pi mends it). Returns how to take it back.
     */
    back(file: string, edit: ModuleEdit | undefined, keep: boolean): () => void {
        const choice = this.choice(file);
        const was = this.#running.get(file);

        if (choice === undefined) {
            return () => {};
        }

        const { revision: _, held: _held, trial: _trial, ...rest } = choice;
        const at = edit === undefined ? -1 : choice.undo.lastIndexOf(edit.revision);

        this.#config.setModuleEdit(
            file,
            edit === undefined && !keep
                ? undefined
                : {
                      ...rest,
                      ...(edit === undefined ? {} : { revision: edit.revision }),
                      undo: edit === undefined ? [] : choice.undo.slice(0, Math.max(at, 0)),
                  },
        );
        this.#put(file, edit);

        return () => {
            this.#config.setModuleEdit(file, choice);
            this.#put(file, was);
        };
    }

    #put(file: string, edit: ModuleEdit | undefined): void {
        if (edit === undefined) {
            this.#running.delete(file);
        } else {
            this.#running.set(file, edit);
        }
    }

    /** One of the owner's tabs loaded the browser part of what runs. */
    loaded(file: string): void {
        const choice = this.choice(file);

        if (choice?.trial === true) {
            const { trial: _, ...rest } = choice;

            this.#config.setModuleEdit(file, rest);
            this.#tell();
        }
    }

    /** Say why a version did not stay, until the next one does. */
    failed(file: string, why: string | undefined): void {
        if (why === undefined) {
            this.#errors.delete(file);
        } else {
            this.#errors.set(file, why.slice(0, 2000));
        }

        this.#tell();
    }

    /**
     * After Undo: the draft has what runs now, as the next edit starts from there. What it had is kept beside it. Without
     * an edit there is no draft.
     */
    resetDraft(file: string): void {
        const draft = this.draft(file);

        if (existsSync(draft)) {
            const aside = this.#of(file, "aside");

            mkdirSync(aside, { recursive: true, mode: 0o700 });
            renameSync(draft, join(aside, String(Date.now())));

            for (const old of readdirSync(aside).sort().slice(0, -MAX_ASIDE)) {
                rmSync(join(aside, old), { recursive: true, force: true });
            }
        }

        const edit = this.#running.get(file);

        for (const path of edit?.files ?? []) {
            const to = join(draft, ...path.split("/"));

            mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
            writeFileSync(to, readFileSync(join(edit!.directory, ...path.split("/"))));
        }
    }

    /** Remove the revisions that nothing leads to any more. Not those of the last hour: a card may wait for one. */
    prune(file: string, previousHeld = this.choice(file)?.previousHeld): void {
        const choice = this.choice(file);
        // Keep the last held source through reapplication and its Undo, but never run it as an Undo target.
        const keep = new Set([choice?.revision, previousHeld, ...(choice?.undo ?? [])]);
        const folder = this.#of(file, "revisions");

        for (const each of existsSync(folder) ? readdirSync(folder) : []) {
            const path = join(folder, each);

            if (!keep.has(each) && Date.now() - statSync(path).mtimeMs > 60 * 60_000) {
                rmSync(path, { recursive: true, force: true });
            }
        }
    }

    /** Compare bytes, never import a held version or a draft. Also works for holds saved before this status existed. */
    #conflicts(
        file: string,
        revision: string,
        { files, base }: About,
    ): ModuleEditInfo["conflicts"] {
        const name = nameOf(file);
        const installed = hashesOf(moduleTree(this.#builtIn, name));
        const both = files.filter((path) => installed.get(path) !== base[path]);

        if (!both.length) {
            return undefined;
        }

        const held = hashesOf(moduleTree(this.#of(file, "revisions", revision), name));

        if (!matchesRevision(revision, held, base)) {
            return undefined;
        }

        let draft: Map<string, string> | undefined;

        try {
            const folder = this.draft(file);

            draft = existsSync(folder) ? hashesOf(moduleTree(folder, name)) : new Map();
        } catch {
            // The conflict still matters when the draft cannot be read. prepare() will refuse an unsafe draft.
        }

        return both.map((path) => ({
            path,
            base: base[path] ?? null,
            installed: installed.get(path) ?? null,
            held: held.get(path)!,
            ...(draft && { draft: draft.get(path) ?? null }),
        }));
    }

    info(file: string): ModuleEditInfo | undefined {
        const choice = this.choice(file);

        if (choice === undefined) {
            return undefined;
        }

        const edit = this.#running.get(file);
        let about: Pick<About, "files" | "summary"> | undefined = edit && {
            files: [...edit.files],
            summary: edit.summary,
        };

        let conflicts: ModuleEditInfo["conflicts"];

        if (about === undefined && choice.revision !== undefined) {
            try {
                const saved = this.#about(file, choice.revision);

                about = saved;

                if (choice.held !== undefined && !this.#off) {
                    conflicts = this.#conflicts(file, choice.revision, saved);
                }
            } catch {
                // Its folder is gone: held, and it says why.
            }
        }

        const error = this.#off
            ? "PI_POCKET_NO_EDITS is set"
            : (this.#errors.get(file) ?? choice.held);

        return {
            state: this.#errors.has(file)
                ? "failed"
                : edit
                  ? "running"
                  : choice.revision === undefined
                    ? "original"
                    : "held",
            ...(choice.revision === undefined ? {} : { revision: choice.revision }),
            ...(about === undefined ? {} : { summary: about.summary }),
            files: about?.files ?? [],
            ...(conflicts && { conflicts }),
            undo: choice.undo.length > 0,
            ...(edit === undefined ? {} : { runtimes: edit.runtimes }),
            ...(edit && choice.trial ? { trial: true as const } : {}),
            ...(error === undefined ? {} : { error }),
        };
    }

    // ─── What a start, and Pi, read ──────────────────────────────────────────

    /** The modules that a start which did not finish had edits of. */
    #unfinished(): string[] | undefined {
        try {
            const files: unknown = JSON.parse(readFileSync(join(this.#folder, STARTING), "utf8"));

            return Array.isArray(files) ? files.map(String) : undefined;
        } catch {
            return undefined;
        }
    }

    /** Mark these edits until the server has run with them for a while, or stops as it should. */
    #starting(files: string[]): void {
        const all =
            this.#settling === undefined ? files : [...files, ...(this.#unfinished() ?? [])];

        clearTimeout(this.#settling);

        try {
            mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
            writeFileSync(join(this.#folder, STARTING), JSON.stringify([...new Set(all)]));
        } catch {
            // No room for the mark: the edit works, and a crash is not told apart.
        }

        this.#settling = setTimeout(() => this.settle(), SETTLED_MS);
        this.#settling.unref();
    }

    /** The server lives with its edits, or stops as it should. */
    settle(): void {
        clearTimeout(this.#settling);
        this.#settling = undefined;
        rmSync(join(this.#folder, STARTING), { force: true });
    }

    /** Write how each edit stands, for Pi, and tell the loader. */
    #tell(): void {
        const modules: Record<string, ModuleEditInfo> = {};

        for (const file of Object.keys(this.#config.moduleEdits)) {
            modules[file] = this.info(file)!;
        }

        const target = join(this.#folder, STATUS);
        const aside = `${target}.${randomUUID()}.tmp`;
        const about =
            "Written by Pi Pocket: how each edit of a built-in module stands. Edit the files in <module>/draft/, then call apply_customization.";

        try {
            mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
            writeFileSync(
                aside,
                `${JSON.stringify({ about, updatedAt: new Date().toISOString(), modules }, null, 2)}\n`,
                { mode: 0o600 },
            );
            renameSync(aside, target);
        } catch {
            rmSync(aside, { force: true });
        }

        this.changed();
    }

    /** After a change that the loader made: say how things stand. */
    tell(): void {
        this.#tell();
    }
}
