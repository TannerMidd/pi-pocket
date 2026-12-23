/**
 * A conversation's folder on this machine, as people reach it through the app: which files a person may load or read,
 * the file viewer, the files for `@` mentions, Changes, its git branch, uploads, and new folders from the folder picker. The
 * operations people call directly check who may do them; `conversationPath` and `uploadDirectory` leave seeing the
 * conversation to their callers.
 */
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import {
    type Branches,
    branchesIn,
    gitDirOf,
    type Head,
    headOf,
    isRemoteBranch,
    localName,
    switchBranch,
    validBranchName,
} from "./branches.ts";
import {
    attachPiEdits,
    type Changes,
    diffOf,
    editFacts,
    type RepoChanges,
    repoChangesIn,
    revertFile,
} from "./changes.ts";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import type { ReadableFile, UploadContent } from "./upload-content.ts";
import { uploadDirectory } from "./upload-references.ts";
import { filePolicy } from "./file-policy.ts";
import { FileLists, type FileListing, type FileView, viewFile } from "./files.ts";
import {
    directPlaces,
    ENTRIES_READ,
    isAnchored,
    joinPlaces,
    MATCHES_CHECKED,
    MATCHES_SHOWN,
    PATH_LONGEST,
    repositoryRoot,
    sameEnding,
    type ToolPlaces,
    toolPlaces,
    usedPlaces,
} from "./find-file.ts";
import { displayPath, expandHome } from "./paths.ts";
import { type ClientEntry, sharedEntry } from "./projection.ts";

/** How many sessions' Pi edits are kept between looks at Changes (`#edits`). */
const EDITS_KEPT = 64;

/** A path as the viewer names it: whole, and as people read it in the session. */
export type ShownPath = { path: string; display: string };

/**
 * What a path in a message leads to when it names no file: the files that end the same way (`whole`: with all of what
 * was written; `more`: how many are not listed), or nothing, with the nearest folder there is.
 */
export type NotFound =
    | { kind: "matches"; whole: boolean; matches: ShownPath[]; more: number }
    | { kind: "missing"; folder?: ShownPath };

/** What a session's tool calls named: `all` for the owner, `shared` from what everyone else sees of the calls. */
type SessionPlaces = { last: number; all: ToolPlaces; shared: ToolPlaces };

/** The whole path a file is at when a link led to it, or undefined. Links above `cwd`, or its folder, do not count. */
async function linkTarget(path: string, cwd: string): Promise<string | undefined> {
    const inside = relative(cwd, path);
    const base = inside.startsWith("..") || isAbsolute(inside) ? dirname(path) : cwd;
    const [target, top] = await Promise.all([realpath(path), realpath(base)]);
    // A disk that ignores case, or how an accent is written, gives a name back as it is stored.
    const same = (each: string) => each.normalize("NFC").toLowerCase();

    return same(target) === same(join(top, relative(base, path))) ? undefined : target;
}

export class Workspace {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();

    /** Refuse a local file or Git action for a session on a workspace URI. */
    requireLocal(id: ConversationId): void {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }
    }

    /**
     * The looks at what a conversation's folder changed that are under way, per reach (its folder only, or its
     * repository). Every tab that shows a session asks (the top bar's count), often together as Pi moves on; those that
     * ask while a look is under way share it, as each reads the new history for Pi's edits and runs git. One asked after
     * it ends looks again, so what it says is never older than the question.
     */
    readonly #changesUnderWay = new Map<string, Promise<Changes>>();

    /**
     * In-flight repository Git scans keyed strictly by `(cwd, onlyHere)` so concurrent sessions in the same folder
     * with the same visibility scope share one Git pass without sharing across permission boundaries or caching past
     * completion.
     */
    readonly #repoChangesUnderWay = new Map<string, Promise<RepoChanges | undefined>>();

    /**
     * What Changes needs of each session's history (`editFacts`) and the newest entry it read, for the sessions looked
     * at last: entries never change, so a look reads only those added since, not the whole history each time.
     */
    readonly #edits = new Map<ConversationId, { last: number; entries: ClientEntry[] }>();

    /** The lists `locate` searches. A person's own is kept for a short time too, as each name in it is checked again. */
    readonly #searched = new FileLists();

    /** The files and folders each session's tool calls named, and the newest entry read for them (`#toolPlaces`). */
    readonly #places = new Map<ConversationId, SessionPlaces>();

    /** Reads for `#places` under way: looks at the same time share one. */
    readonly #placesUnderWay = new Map<ConversationId, Promise<SessionPlaces>>();

    /**
     * Where each folder's repository keeps its files, for a minute: views ask on every update. A folder in none is
     * asked about again after a few seconds, so one Pi has just run `git init` in shows its branch soon.
     */
    readonly #gitDirs = new Map<string, { gitDir: string | undefined; at: number }>();

    #gitDir(cwd: string): string | undefined {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            // View metadata has no local repository; explicit local Git actions stay guarded.
            return undefined;
        }

        const known = this.#gitDirs.get(cwd);

        if (
            known !== undefined &&
            Date.now() - known.at < (known.gitDir === undefined ? 5000 : 60_000)
        ) {
            return known.gitDir;
        }

        const gitDir = gitDirOf(cwd);

        this.#gitDirs.set(cwd, { gitDir, at: Date.now() });

        return gitDir;
    }

    /** Whether a folder is in a git repository. */
    inRepository(cwd: string): boolean {
        return this.#gitDir(cwd) !== undefined;
    }

    /** What a conversation's folder has checked out, for its view: its repository's HEAD file, read as it is now. */
    head(id: ConversationId): Head | undefined {
        const gitDir = this.#gitDir(this.#app.cwdOf(id));

        return gitDir === undefined ? undefined : headOf(gitDir);
    }

    /** The branches of a session's repository, for the branch sheet: for people who can steer, as Changes is. */
    async branches(id: ConversationId, user: User): Promise<Branches> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        const cwd = this.#app.cwdOf(id);

        if (this.#gitDir(cwd) === undefined) {
            throw new HttpError(404, "This session's folder is not in a git repository.");
        }

        return branchesIn(cwd).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
    }

    /**
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). It changes the files under Pi, so as with moving the session to
     * another folder it takes the right to drive, someone not invited to one session only, and Pi not working; Pi is
     * told with its next message.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown },
    ): Promise<{ branch: string }> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        await this.#app.requireDriver(id, user);

        const track = typeof request.track === "string" ? request.track : undefined;
        const name =
            typeof request.name === "string" ? request.name.trim() : track && localName(track);
        const cwd = this.#app.cwdOf(id);

        if (track !== undefined && !(await isRemoteBranch(cwd, track))) {
            throw new HttpError(400, `${track} is not a remote branch here.`);
        }

        if (!name || !(await validBranchName(cwd, name))) {
            throw new HttpError(400, `${name ? `“${name}”` : "That"} cannot be a branch name.`);
        }

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before switching branches.",
            );
        }

        const before = this.head(id);

        await switchBranch(cwd, {
            name,
            create: request.create === true,
            ...(track ? { track } : {}),
        }).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
        const from = before !== undefined && "branch" in before ? ` from ${before.branch}` : "";
        const what =
            request.create === true || track !== undefined
                ? `made the branch ${name}${track ? `, following ${track},` : ""} and switched to it${from}`
                : `switched the branch${from} to ${name}`;

        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);

        return { branch: name };
    }

    /** A folder to work in, as its whole path: a 404 when it is not there, so the folder picker can offer to make it. */
    checkDirectory(path: string): string {
        if (this.#app.workspaceScheme(path.trim()) !== undefined) {
            throw new HttpError(
                400,
                "Use the registered workspace resolver for remote workspace URIs.",
            );
        }

        const trimmed = path.trim();
        // On Windows, bare `D:` resolves to that drive's current folder rather than its root.
        const target =
            trimmed === ""
                ? "~"
                : process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)
                  ? `${trimmed}\\`
                  : trimmed;
        const absolute = resolve(expandHome(target));
        let found;

        try {
            found = statSync(absolute);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ENOTDIR") {
                throw new HttpError(400, `${absolute} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new HttpError(400, `${absolute} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new HttpError(400, `Could not open ${absolute}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(absolute, { throwIfNoEntry: false }) === undefined
                ? new HttpError(404, `${absolute} isn't there.`)
                : new HttpError(400, `${absolute} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new HttpError(400, `${absolute} is a file, not a folder.`);
        }

        return absolute;
    }

    /**
     * Make a folder to start a session in or move one to, with any folders missing above it, for someone who may browse
     * folders (`/api/fs`): who can steer, and was not invited to one session. A folder already there is fine: it is the
     * one asked for. Returns its path.
     */
    makeFolder(user: User, path: string): string {
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        const written = path.trim();

        if (written === "" || written.includes("\0")) {
            throw new HttpError(400, "Name the folder to make.");
        }

        const expanded = expandHome(written);

        if (!isAbsolute(expanded)) {
            throw new HttpError(400, "Give the folder's whole path, from / or ~.");
        }

        const absolute = resolve(expanded);

        try {
            mkdirSync(absolute, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new HttpError(
                409,
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${absolute} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${absolute} is a broken link, or inside one.`
                      : `Could not make ${absolute}: ${describe(error)}`,
            );
        }

        // Made, or a folder already: either way it must be a folder now.
        return this.checkDirectory(absolute);
    }

    /** A path as a conversation means it: absolute, `~/…`, or relative to the conversation's working directory. */
    conversationPath(id: ConversationId, path: string): string {
        this.requireLocal(id);

        return resolve(this.#app.cwdOf(id), expandHome(path.trim()));
    }

    #policy(id: ConversationId, unrestrictedWorkspace: boolean) {
        const inherited = this.#app.sessionMeta(id)?.inheritedUploads;

        return filePolicy({
            dataDir: this.#app.dataDir,
            canonicalDataDir: this.#app.canonicalDataDir,
            managedStorage: this.#app.managedStorage,
            agentDir: getAgentDir(),
            cwd: this.#app.cwdOf(id),
            unrestrictedWorkspace,
            session: String(id),
            inherited,
            content: this.#app.sessionMeta(id)?.inheritedUploadContent,
            ancestors: new Set(
                (Array.isArray(inherited) && inherited.length > 0 ? this.#lineage(id) : []).map(
                    String,
                ),
            ),
        });
    }

    /** Can this source pass on a particular upload? No owner or workspace exception. The caller verifies issuance. */
    uploadGrant(
        id: ConversationId,
    ): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined> {
        return this.#app.sessionMeta(id) === undefined
            ? async () => undefined
            : this.#policy(id, false).grant;
    }

    #requestPolicy(user: User, id: ConversationId) {
        this.#app.requireSee(user, id);
        this.requireLocal(id);

        if (this.#app.sessionMeta(this.#app.rootOf(id)) === undefined) {
            throw new HttpError(404, "No such session");
        }

        return user.role === "owner" && user.sessions === undefined
            ? undefined
            : this.#policy(id, user.role === "guest" && user.sessions === undefined);
    }

    /** The same path boundary applies to previews, downloads, the viewer and file mentions. Routes check their roles. */
    conversationFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.#file(id, path, this.#requestPolicy(user, id));
    }

    #file(
        id: ConversationId,
        path: string,
        policy: ReturnType<typeof filePolicy> | undefined,
    ): ReadableFile {
        // A listing returns literal names, including spaces. Read the same name that was authorized and displayed.
        const file = resolve(this.#app.cwdOf(id), expandHome(path));
        const result = policy === undefined ? file : policy.file(file);

        if (result === undefined) {
            throw new HttpError(404, "Image not found");
        }

        return result;
    }

    readableFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.conversationFile(user, id, path);
    }

    /** This session and the sessions it was forked from, nearest first. */
    #lineage(id: ConversationId): ConversationId[] {
        const lineage = new Set([id]);

        // A removed session in between still links its fork to the sessions before it (`session-cleanup.ts`).
        for (let from = this.#app.forkedFrom(id); from !== undefined;) {
            const parent = from.id as unknown as ConversationId;

            if (
                !Number.isSafeInteger(parent) ||
                Number(parent) <= 0 ||
                lineage.has(parent) ||
                !this.#app.knownForkParent(parent)
            ) {
                return [id];
            }

            lineage.add(parent);
            from = this.#app.forkedFrom(parent);
        }

        return [...lineage];
    }

    /** File mentions prune inaccessible directories and count only visible files. */
    async fileList(id: ConversationId, user: User): Promise<FileListing> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        return this.#files.get(this.#app.cwdOf(id), this.#requestPolicy(user, id));
    }

    /**
     * A file or folder for the viewer, as a person who can steer may load it through the session (`conversationFile`):
     * its text, or that it is an image, a folder's entries, or binary.
     */
    async viewFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<{ path: string; display: string } & FileView> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        try {
            const policy = this.#requestPolicy(user, id);
            const file = this.#file(id, path, policy);
            const name = typeof file === "string" ? file : file.path;

            return {
                path: name,
                display: displayPath(name, this.#app.cwdOf(id)),
                ...(await viewFile(file, policy?.allow)),
            };
        } catch (error) {
            if (error instanceof HttpError && error.status !== 404) {
                throw error;
            }

            if (error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new HttpError(404, `${path} is not there.`);
            }

            throw new HttpError(409, describe(error));
        }
    }

    /**
     * What a path in a message means, for the viewer: the first of `directPlaces` that is there, else the only one of
     * `usedPlaces`, else the only file in the project that ends with the whole path. With several, or only a part of
     * the path the same, it says which, and with none the nearest folder. A file is opened by `viewFile`, so its own
     * checks hold for the path it comes to. `target`: where a link led, for the owner.
     */
    async findFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<(ShownPath & FileView & { target?: string }) | NotFound> {
        const found = await this.locate(id, user, path);

        if (typeof found !== "string") {
            return found;
        }

        const file = await this.viewFile(id, user, found);

        if (this.#requestPolicy(user, id) !== undefined) {
            return file;
        }

        const cwd = this.#app.cwdOf(id);
        const target = await linkTarget(found, cwd).catch(() => undefined);

        return target === undefined ? file : { ...file, target: displayPath(target, cwd) };
    }

    /** `findFile`, without reading the file: its whole path. Each place is one this person may open, or none at all. */
    async locate(id: ConversationId, user: User, path: string): Promise<string | NotFound> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        const policy = this.#requestPolicy(user, id);
        const cwd = this.#app.cwdOf(id);
        const shown = (each: string) => ({ path: each, display: displayPath(each, cwd) });

        /** What is at a whole path for this person; a place they may not open is as one that is not there. */
        const at = async (place: string): Promise<"file" | "folder" | undefined> => {
            const file = policy === undefined ? place : policy.file(place);

            if (file === undefined) {
                return undefined;
            }

            try {
                const info = await stat(typeof file === "string" ? file : file.path);

                return info.isDirectory() ? "folder" : "file";
            } catch {
                return undefined;
            }
        };

        // A long path is only looked at as it is.
        const direct =
            path.length > PATH_LONGEST ? [resolve(cwd, expandHome(path))] : directPlaces(path, cwd);

        for (const place of direct) {
            if ((await at(place)) !== undefined) {
                return place;
            }
        }

        // The rest looks in many places for each part of the path: a long one would hold up the server.
        if (path.length > PATH_LONGEST) {
            throw new HttpError(400, "That path is too long to look for.");
        }

        // Only now what the session used. Anyone but the owner gets what follows from the calls they see.
        if (!isAnchored(path)) {
            const used = await this.#toolPlaces(id);
            const places = usedPlaces(
                path,
                policy === undefined ? used.all : used.shared,
                this.#familyFolders(id, user),
            );
            // By the real path: one file can be named through a link and without it.
            const there = new Map<string, string>();

            for (const place of places) {
                if ((await at(place)) !== undefined) {
                    const real = await realpath(place).catch(() => place);

                    there.set(real, there.get(real) ?? place);
                }
            }

            const found = [...there.values()];

            if (found.length === 1) {
                return found[0]!;
            }

            if (found.length > 1) {
                return {
                    kind: "matches",
                    whole: true,
                    matches: found.slice(0, MATCHES_SHOWN).map(shown),
                    more: Math.max(0, found.length - MATCHES_SHOWN),
                };
            }
        }

        // Someone invited to this session only reaches its folder: there is nothing to list above it.
        const top = user.sessions === undefined ? (repositoryRoot(cwd) ?? cwd) : cwd;
        // The policy knows only of `cwd` that nothing private is in it: above it, git's own list is not used.
        const filter = policy && top !== cwd ? { ...policy, ordinaryTree: false } : policy;
        const listing = await this.#searched.get(
            top,
            filter,
            [id, user.id, user.role, user.sessions === undefined, top].join("\0"),
        );
        const { whole, paths } = sameEnding(listing.files, path);
        const there: string[] = [];

        // Git still lists a tracked file that was deleted, and a list can be a moment old.
        for (const each of paths.slice(0, MATCHES_CHECKED)) {
            const place = join(top, each);

            if ((await at(place)) !== undefined) {
                there.push(place);
            }
        }

        const more = Math.max(0, paths.length - MATCHES_CHECKED);
        // `/a.ts`, `./a.ts`, and `../a.ts` name one place: another file is only ever offered for them.
        const certain = whole && !isAnchored(path);

        // The only one in a list that was cut short may have others beyond it.
        if (certain && there.length === 1 && more === 0 && !listing.truncated) {
            return there[0]!;
        }

        if (there.length > 0) {
            return {
                kind: "matches",
                whole: certain,
                matches: there.slice(0, MATCHES_SHOWN).map(shown),
                more: more + Math.max(0, there.length - MATCHES_SHOWN),
            };
        }

        let nearest: { folder: string; missing: number } | undefined;

        for (const place of direct) {
            let missing = 1;

            for (
                let folder = dirname(place);
                dirname(folder) !== folder;
                folder = dirname(folder)
            ) {
                if (nearest !== undefined && missing >= nearest.missing) {
                    break;
                }

                if ((await at(folder)) === "folder") {
                    nearest = { folder, missing };
                    break;
                }

                missing++;
            }
        }

        const folder = nearest?.folder ?? ((await at(cwd)) === "folder" ? cwd : undefined);

        return { kind: "missing", ...(folder === undefined ? {} : { folder: shown(folder) }) };
    }

    /** The files and folders this session's newest tool calls named, read from storage since the last look. */
    #toolPlaces(id: ConversationId): Promise<SessionPlaces> {
        const underWay = this.#placesUnderWay.get(id);

        if (underWay !== undefined) {
            return underWay;
        }

        const pending = this.#readToolPlaces(id).finally(() => this.#placesUnderWay.delete(id));

        this.#placesUnderWay.set(id, pending);

        return pending;
    }

    async #readToolPlaces(id: ConversationId): Promise<SessionPlaces> {
        const none = { files: [], folders: [] };
        const known = this.#places.get(id) ?? { last: 0, all: none, shared: none };
        const cwd = this.#app.cwdOf(id);
        const { entries, last } = await this.#app.transcripts.entriesAfter(
            id,
            known.last,
            false,
            ENTRIES_READ,
        );
        const next = {
            last,
            all: joinPlaces(known.all, toolPlaces(entries, cwd)),
            shared: joinPlaces(known.shared, toolPlaces(entries.map(sharedEntry), cwd, false)),
        };

        this.#places.delete(id);
        this.#places.set(id, next);

        if (this.#places.size > EDITS_KEPT) {
            this.#places.delete(this.#places.keys().next().value!);
        }

        return next;
    }

    /** The local folders of the sessions linked with this one that this person sees: a worker's worktree, say. */
    #familyFolders(id: ConversationId, user: User): string[] {
        return this.#app
            .linkedFamilyIds(id, user)
            .map((each) => each as unknown as ConversationId)
            .filter((each) => each !== id && this.#app.canSee(user, each))
            .map((each) => this.#app.cwdOf(each))
            .filter((cwd) => this.#app.workspaceScheme(cwd) === undefined);
    }

    /**
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     */
    async revertChange(id: ConversationId, user: User, path: string): Promise<void> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        await this.#app.requireDriver(id, user);

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before undoing a file.",
            );
        }

        const kind = await revertFile(this.#app.cwdOf(id), path, user.sessions !== undefined).catch(
            (error: unknown) => {
                throw new HttpError(409, describe(error));
            },
        );
        const what =
            kind === "new" || kind === "added"
                ? `deleted ${path}, which was new since the last commit`
                : `undid the uncommitted changes to ${path}`;

        this.#forgetChanges(id);
        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);
    }

    /** What changed in a session's folder: Pi's edits, and the uncommitted changes of its git repository. */
    async changes(id: ConversationId, user: User): Promise<Changes> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        // Someone invited to this session only sees the files in its folder, here as in `conversationFile`.
        const onlyHere = user.sessions !== undefined;
        const key = `${id}:${onlyHere}`;
        const underWay = this.#changesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        const cwd = this.#app.cwdOf(id);
        const pending = (async () => {
            const [snapshot, entries] = await Promise.all([
                this.#repoChanges(cwd, onlyHere),
                this.#editEntries(id),
            ]);

            return attachPiEdits(snapshot, cwd, entries);
        })().finally(() => {
            if (this.#changesUnderWay.get(key) === pending) {
                this.#changesUnderWay.delete(key);
            }
        });

        this.#changesUnderWay.set(key, pending);

        return pending;
    }

    #repoChanges(cwd: string, onlyHere: boolean): Promise<RepoChanges | undefined> {
        const key = `${cwd}\0${onlyHere}`;
        const underWay = this.#repoChangesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        let pending: Promise<RepoChanges | undefined> | undefined;

        const release = () => {
            if (pending !== undefined && this.#repoChangesUnderWay.get(key) === pending) {
                this.#repoChangesUnderWay.delete(key);
            }
        };

        // Close coalescing before HEAD/status reads so later requests never join a stale snapshot.
        pending = repoChangesIn(cwd, onlyHere, release).finally(release);
        this.#repoChangesUnderWay.set(key, pending);

        return pending;
    }

    /** A session's history as far as Changes reads it, oldest first, read from storage since the last look. */
    async #editEntries(id: ConversationId): Promise<ClientEntry[]> {
        const read = await this.#app.transcripts.entriesAfter(
            id,
            this.#edits.get(id)?.last ?? 0,
            false,
        );
        // Another look may have read some of them meanwhile: keep each entry once, in order.
        const known = this.#edits.get(id) ?? { last: 0, entries: [] };
        const added = read.entries.flatMap((entry) => {
            const facts = entry.id > known.last ? editFacts(entry) : undefined;

            return facts === undefined ? [] : [facts];
        });
        const next = {
            last: Math.max(known.last, read.last),
            entries: added.length === 0 ? known.entries : [...known.entries, ...added],
        };

        this.#edits.delete(id);
        this.#edits.set(id, next);

        if (this.#edits.size > EDITS_KEPT) {
            this.#edits.delete(this.#edits.keys().next().value!);
        }

        return next.entries;
    }

    /** Looks under way began before a file was undone: one asked from now on looks again. */
    #forgetChanges(id: ConversationId): void {
        this.#changesUnderWay.delete(`${id}:true`);
        this.#changesUnderWay.delete(`${id}:false`);
        this.#repoChangesUnderWay.clear();
    }

    /** The diff of one changed file in a session's repository. */
    async changeDiff(id: ConversationId, user: User, path: string): Promise<string> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        try {
            return await diffOf(this.#app.cwdOf(id), path, user.sessions !== undefined);
        } catch (error) {
            throw new HttpError(404, describe(error));
        }
    }

    uploadDirectory(id: ConversationId): string {
        return uploadDirectory(this.#app, id);
    }
}
