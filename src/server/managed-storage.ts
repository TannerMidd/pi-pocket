import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    opendirSync,
    openSync,
    realpathSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { folders } from "./folders.ts";
import {
    externalWorktreeRootName,
    inspectWorktreeRootRegistry,
    isSameOrInside,
    MAX_MANAGED_WORKTREE_ROOTS,
    MAX_REGISTRY_BYTES,
    type ManagedWorktreeRootRecord,
    profileTagForDataDir,
    type RootSight,
    seeFolder,
    type Seen,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
    type WorktreeRootRegistry,
} from "./worktree-storage.ts";

export type ManagedStore = "uploads" | "background" | "worktrees";
type FolderScope = {
    version: 1;
    dataPath: string;
    dataId: string;
    store: ManagedStore;
    rootId: string;
    name: string;
};

type ExternalWorktreeScope = {
    version: 2;
    dataPath: string;
    dataId: string;
    store: "worktrees";
    rootPath: string;
    rootId: string;
    name: string;
};

export type ManagedFolderProof =
    | { state: "unknown" | "changed" }
    | (FolderScope & ({ state: "absent" } | { state: "verified"; childId: string }))
    | (ExternalWorktreeScope & ({ state: "absent" } | { state: "verified"; childId: string }));

type EnsureRootOptions = {
    rootPath: string;
    kind: "project-volume" | "override";
    expectedDev?: bigint;
    allowCreate?: boolean;
};

export type ManagedWorktreeRootStatus = {
    path: string;
    kind: "data-dir" | "project-volume" | "override";
    state: "verified" | "unavailable" | "untrusted";
    reason?: string;
};

type ExternalRootEntry = {
    record: ManagedWorktreeRootRecord;
    /** Its disk answered once since the start: what it said then counts as what was there at the start. */
    answered: boolean;
    state: "verified" | "unavailable" | "untrusted";
    reason?: string;
};

type LiveRegistryCheck =
    | { status: "never-initialized" }
    | { status: "intact"; registry: WorktreeRootRegistry; fingerprint: string }
    | { status: "invalid"; reason: string; ioError?: boolean };

/** What a worktree root shows while nothing is known of its disk. */
const DISK_SILENT = "This disk does not answer.";
/** How long the last look at an external disk counts. What acts on it looks right before. */
const SIGHT_MS = 10_000;

const stores: ManagedStore[] = ["uploads", "background", "worktrees"];
/** Unknown existing folders past this startup budget cannot be collected or issued from. */
const STARTUP_ENTRIES = 8192;

/** The folders in one of Pocket's own, up to the budget. */
function listFolders(path: string): string[] {
    const names: string[] = [];
    const dir = opendirSync(path);

    try {
        for (let i = 0; i < STARTUP_ENTRIES; i++) {
            const entry = dir.readSync();

            if (entry === null) {
                break;
            }

            if (entry.isDirectory()) {
                names.push(entry.name);
            }
        }
    } finally {
        dir.closeSync();
    }

    return names;
}

class UnexpectedFolder extends Error {}

function refused(): Error {
    return new UnexpectedFolder("Not the expected managed storage folder.");
}

/**
 * Some platforms (Android) report the change time as the birth time, which moves with each new child.
 * A device counts a birth time only after it shows one apart from the change time. `raw` keeps the birth time as seen.
 */
function identify(
    seen: Seen,
    births: Set<bigint>,
    requirePersistent = false,
): { id: string; raw: string } | undefined {
    if (seen.kind === "absent") {
        return undefined;
    }

    if (seen.kind === "error") {
        throw Object.assign(new Error(seen.message), { code: seen.code });
    }

    if (seen.kind !== "folder") {
        throw refused();
    }

    const { dev, ino, born, changed } = seen;

    if (born !== 0n && born !== changed) {
        births.add(dev);
    }

    const id = `${dev}:${ino}:${births.has(dev) ? born : 0n}`;

    if (ino === 0n || (requirePersistent && !persistent(id))) {
        throw new Error("Managed folder identity unavailable.");
    }

    return { id, raw: `${dev}:${ino}:${born}` };
}

/** Device and inode alone can be reused. Never persist an identity without a birth time. */
function persistent(id: unknown): id is string {
    return typeof id === "string" && /^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(id);
}

function validName(store: ManagedStore, name: string): boolean {
    return store === "worktrees"
        ? name !== "" && name !== "." && name !== ".." && basename(name) === name
        : /^[1-9]\d*$/.test(name) && Number.isSafeInteger(Number(name));
}

/**
 * Pin existing folders only at startup. Later, trust a new child only at its creation site.
 *
 * The checks answer at once, as what removes a folder checks and claims it in one step. Pocket's own data folder is read
 * for that. A worktree root on another disk never is, since a disk that does not answer would hold the whole server:
 * `look` reads it in a helper first, and a check uses what that saw a moment ago. With nothing that new, it refuses.
 */
export class ManagedStorage {
    readonly canonicalDataDir: string;
    readonly #dataDir: string;
    readonly #ids = new Map<string, string>();
    readonly #births = new Set<bigint>();
    /** What each pin without a birth time saw as one when it was taken. */
    readonly #raw = new Map<string, string>();
    readonly #externalRoots = new Map<string, ExternalRootEntry>();
    readonly #pinnedExternalRoots = new Set<string>();
    /** What the last look at each external root saw, and at what is in it, by path. */
    readonly #sights = new Map<string, { at: number; sight: RootSight }>();
    readonly #seen = new Map<string, { at: number; seen: Seen }>();
    /** One new root at a time: each adds to the same registry. */
    #ensuring: Promise<unknown> = Promise.resolve();
    #registrySeenOnDisk = false;
    #registryUnreadable = false;

    constructor(dataDir: string) {
        this.#dataDir = dataDir;
        this.canonicalDataDir = realpathSync.native(dataDir);
        const seen = identify(seeFolder(this.canonicalDataDir), this.#births);

        if (!seen) {
            throw refused();
        }

        this.#ids.set(this.canonicalDataDir, seen.id);
        this.#raw.set(this.canonicalDataDir, seen.raw);

        for (const store of stores) {
            const path = join(this.canonicalDataDir, store);

            try {
                this.#verifyData();

                if (!lstatSync(path, { throwIfNoEntry: false })) {
                    mkdirSync(path, { mode: 0o700 });
                }

                this.#pin(path);
                this.#pinChildren(this.root(store), store, listFolders(this.root(store)));
            } catch {
                // An inaccessible store must not prevent startup or be adopted on first use.
                this.#ids.delete(path);
            }
        }

        this.#loadExternalWorktreeRoots();
    }

    #pinChildren(rootPath: string, store: ManagedStore, names: string[]): void {
        for (const name of names) {
            if (validName(store, name)) {
                try {
                    this.#pin(join(rootPath, name));
                } catch {
                    // An unverified child stays out of the trusted set.
                }
            }
        }
    }

    /** What is at a path: from the last look for one on another disk, which throws when there is none that new. */
    #see(path: string): Seen {
        const outside = [path, dirname(path)].some((each) => this.#externalRoots.has(each));

        if (!outside || isSameOrInside(this.canonicalDataDir, path)) {
            return seeFolder(path);
        }

        const last = this.#seen.get(path);

        if (last === undefined || Date.now() - last.at > SIGHT_MS) {
            throw new Error(DISK_SILENT);
        }

        return last.seen;
    }

    #identity(path: string, requirePersistent = false): string | undefined {
        return identify(this.#see(path), this.#births, requirePersistent)?.id;
    }

    #observeChild<T extends FolderScope | ExternalWorktreeScope>(
        scope: T,
        path: string,
        pin: string | undefined,
    ): ManagedFolderProof {
        if (pin === undefined) {
            const seen = this.#see(path);

            return seen.kind === "absent" ? { ...scope, state: "absent" } : { state: "unknown" };
        }

        const childId = this.#identity(path, true);

        if (childId === undefined) {
            return { ...scope, state: "absent" };
        }

        if (!persistent(pin)) {
            return { state: "unknown" };
        }

        return pin === childId ? { ...scope, state: "verified", childId } : { state: "changed" };
    }

    #loadExternalWorktreeRoots(): void {
        const disk = inspectWorktreeRootRegistry(this.canonicalDataDir);

        if (disk.status === "absent") {
            return;
        }

        this.#registrySeenOnDisk = true;

        if (disk.status === "invalid") {
            this.#registryUnreadable = true;

            return;
        }

        for (const record of disk.registry.roots) {
            if (isSameOrInside(this.canonicalDataDir, record.path)) {
                this.#externalRoots.set(record.path, {
                    record,
                    answered: true,
                    state: "untrusted",
                    reason: "Registered external root overlaps Pocket's data folder.",
                });
                continue;
            }

            // Not looked at here: the start never waits for a disk (`look`).
            this.#externalRoots.set(record.path, {
                record,
                answered: false,
                state: "unavailable",
                reason: DISK_SILENT,
            });
        }
    }

    #pin(path: string): void {
        const seen = identify(this.#see(path), this.#births);

        if (seen === undefined) {
            throw refused();
        }

        if (this.#ids.has(path)) {
            if (!this.#matches(path, seen.id)) {
                throw refused();
            }

            return;
        }

        this.#ids.set(path, seen.id);
        this.#raw.set(path, seen.raw);
    }

    /** A pin taken before its device showed a birth time gains it, when it is the one the pin saw. */
    #matches(path: string, id: string | undefined): boolean {
        const pin = this.#ids.get(path);

        if (pin === undefined || id === undefined) {
            return false;
        }

        if (pin === id) {
            return true;
        }

        if (pin.endsWith(":0") && persistent(id) && this.#raw.get(path) === id) {
            this.#ids.set(path, id);

            return true;
        }

        return false;
    }

    /** Upgrade the pins of a scope before they are read as they are. A changed folder is left to the checks. */
    #refresh(...paths: string[]): void {
        for (const path of paths) {
            try {
                this.#matches(path, this.#identity(path));
            } catch {
                // The checks that follow refuse it.
            }
        }
    }

    #verifyData(requirePersistent = false): void {
        if (
            realpathSync.native(this.#dataDir) !== this.canonicalDataDir ||
            !this.#matches(
                this.canonicalDataDir,
                this.#identity(this.canonicalDataDir, requirePersistent),
            )
        ) {
            throw refused();
        }
    }

    root(store: ManagedStore, requirePersistent = false): string {
        this.#verifyData(requirePersistent);
        const path = join(this.canonicalDataDir, store);

        if (!this.#matches(path, this.#identity(path, requirePersistent))) {
            throw refused();
        }

        return path;
    }

    folder(store: ManagedStore, name: string, create = false): string | undefined {
        if (!validName(store, name)) {
            throw refused();
        }

        const path = join(this.root(store), name);
        const id = this.#identity(path);

        if (id !== undefined) {
            if (!this.#matches(path, id)) {
                throw refused();
            }
        } else if (!create) {
            return undefined;
        } else {
            if (this.#ids.has(path)) {
                throw refused();
            }

            mkdirSync(path, { mode: 0o700 });
            this.root(store);
            this.#pin(path);
        }

        return path;
    }

    /** Observe process pins without adding any. Only the observation at authorization is saved. */
    capture(store: ManagedStore, name: string): ManagedFolderProof {
        try {
            if (!stores.includes(store) || typeof name !== "string" || !validName(store, name)) {
                return { state: "unknown" };
            }

            const dataPath = this.canonicalDataDir;

            this.#refresh(dataPath, join(dataPath, store), join(dataPath, store, name));
            const dataId = this.#ids.get(dataPath);
            const rootId = this.#ids.get(join(dataPath, store));

            if (!persistent(dataId) || !persistent(rootId)) {
                return { state: "unknown" };
            }

            const path = join(this.root(store, true), name);
            const scope: FolderScope = { version: 1, dataPath, dataId, store, rootId, name };
            const proof = this.#observeChild(scope, path, this.#ids.get(path));

            this.root(store, true);

            return proof;
        } catch (error) {
            const changed =
                error instanceof UnexpectedFolder ||
                (error as NodeJS.ErrnoException)?.code === "ENOENT";

            return { state: changed ? "changed" : "unknown" };
        }
    }

    verifiedFolder(
        store: ManagedStore,
        name: string,
        proof: ManagedFolderProof | undefined,
    ): string | undefined {
        if (
            (proof?.state !== "verified" && proof?.state !== "absent") ||
            proof.version !== 1 ||
            proof.dataPath !== this.canonicalDataDir ||
            proof.store !== store ||
            !stores.includes(store) ||
            proof.name !== name ||
            typeof name !== "string" ||
            !persistent(proof.dataId) ||
            !persistent(proof.rootId) ||
            (proof.state === "verified" ? !persistent(proof.childId) : "childId" in proof)
        ) {
            throw refused();
        }

        const root = join(this.canonicalDataDir, store);

        this.#refresh(this.canonicalDataDir, root, join(root, name));
        const pin = this.#ids.get(join(root, name));

        if (
            this.#ids.get(this.canonicalDataDir) !== proof.dataId ||
            this.#ids.get(root) !== proof.rootId ||
            (proof.state === "verified" && pin !== undefined && pin !== proof.childId)
        ) {
            throw refused();
        }

        let folder;

        try {
            folder = this.folder(store, name);

            if (folder === undefined) {
                // A missing ancestor must not count as an absent child.
                this.root(store);
            }
        } catch {
            throw refused();
        }

        if (folder !== undefined && proof.state !== "verified") {
            throw refused();
        }

        return folder;
    }

    uploadFolder(id: number, create = false): string | undefined {
        return this.folder("uploads", String(id), create);
    }

    /**
     * Common live registry verification distinguishing never-initialized from missing, unreadable,
     * malformed, or changed (unexpected extra, missing, or altered records). Never adopts unknown records.
     */
    #checkLiveRegistry(): LiveRegistryCheck {
        if (this.#registryUnreadable) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry could not be read at startup.",
            };
        }

        const disk = inspectWorktreeRootRegistry(this.canonicalDataDir);

        if (disk.status === "invalid") {
            return {
                status: "invalid",
                reason: disk.reason,
                ...(disk.ioError ? { ioError: true } : {}),
            };
        }

        if (disk.status === "absent") {
            if (!this.#registrySeenOnDisk && this.#externalRoots.size === 0) {
                return { status: "never-initialized" };
            }

            return {
                status: "invalid",
                reason: "Managed worktree root registry is missing.",
            };
        }

        if (!this.#registrySeenOnDisk && this.#externalRoots.size === 0) {
            return {
                status: "invalid",
                reason: "Unexpected managed worktree root registry appeared after startup.",
            };
        }

        if (disk.registry.roots.length !== this.#externalRoots.size) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry changed since startup.",
            };
        }

        for (const rec of disk.registry.roots) {
            const known = this.#externalRoots.get(rec.path);

            if (
                known === undefined ||
                known.record.rootId !== rec.rootId ||
                known.record.token !== rec.token ||
                known.record.kind !== rec.kind ||
                known.record.createdAt !== rec.createdAt
            ) {
                return {
                    status: "invalid",
                    reason: "Managed worktree root registry changed since startup.",
                };
            }
        }

        return { status: "intact", registry: disk.registry, fingerprint: disk.fingerprint };
    }

    /**
     * Point-of-use revalidation of a registered external root: verifies dataDir, full live registry
     * consistency, live marker/UID/mode/dev:ino:birth via `verifyExternalWorktreeRoot`, and process pin.
     * Never throws; isolates I/O errors per root. Promotes a startup-`unavailable` root at most once when
     * the exact registered volume returns intact.
     */
    #inspectExternalRoot(
        rootPath: string,
        entry: ExternalRootEntry,
        requirePersistent = false,
        cachedRegistryCheck?: LiveRegistryCheck,
    ):
        | { ok: true }
        | { ok: false; state: "unavailable" | "untrusted"; reason: string; ioError?: boolean } {
        try {
            this.#verifyData(requirePersistent);
        } catch (error) {
            const ioError =
                !(error instanceof UnexpectedFolder) &&
                (error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";

            return {
                ok: false,
                state: "untrusted",
                reason: "Managed data folder could not be verified.",
                ...(ioError ? { ioError: true } : {}),
            };
        }

        if (entry.state === "untrusted") {
            return {
                ok: false,
                state: "untrusted",
                reason: entry.reason ?? "Registered external worktree root is untrusted.",
            };
        }

        const registryCheck = cachedRegistryCheck ?? this.#checkLiveRegistry();

        if (registryCheck.status !== "intact") {
            return {
                ok: false,
                state: "untrusted",
                reason:
                    registryCheck.status === "invalid"
                        ? registryCheck.reason
                        : "Managed worktree root registry is missing.",
                ...(registryCheck.status === "invalid" && registryCheck.ioError
                    ? { ioError: true }
                    : {}),
            };
        }

        const last = this.#sights.get(rootPath);

        if (last === undefined || Date.now() - last.at > SIGHT_MS) {
            return { ok: false, state: "unavailable", reason: DISK_SILENT, ioError: true };
        }

        const verified = last.sight;

        if (!verified.ok) {
            if (verified.code === "missing") {
                return {
                    ok: false,
                    state: "unavailable",
                    reason: "Registered worktree root is currently unavailable (drive or folder offline).",
                };
            }

            const ioError = verified.reason.startsWith("Could not inspect");

            return {
                ok: false,
                state: "untrusted",
                reason: verified.reason,
                ...(ioError ? { ioError: true } : {}),
            };
        }

        if (!this.#pinnedExternalRoots.has(rootPath)) {
            try {
                this.#pin(rootPath);
                this.#pinChildren(
                    rootPath,
                    "worktrees",
                    verified.children.flatMap(([name, { kind }]) =>
                        kind === "folder" ? [name] : [],
                    ),
                );
                this.#pinnedExternalRoots.add(rootPath);
                entry.state = "verified";
                delete entry.reason;
            } catch (error) {
                this.#ids.delete(rootPath);
                this.#pinnedExternalRoots.delete(rootPath);

                return {
                    ok: false,
                    state: "untrusted",
                    reason: "External worktree root could not be pinned safely.",
                    ...(!(error instanceof UnexpectedFolder) ? { ioError: true } : {}),
                };
            }
        }

        try {
            if (requirePersistent) {
                this.#refresh(rootPath);
            }

            if (!this.#matches(rootPath, this.#identity(rootPath, requirePersistent))) {
                return {
                    ok: false,
                    state: "untrusted",
                    reason: "Managed worktree root identity changed since startup.",
                };
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
                return {
                    ok: false,
                    state: "unavailable",
                    reason: "Registered worktree root is currently unavailable (drive or folder offline).",
                };
            }

            return {
                ok: false,
                state: "untrusted",
                reason: "Managed worktree root could not be verified.",
                ...(!(error instanceof UnexpectedFolder) ? { ioError: true } : {}),
            };
        }

        return { ok: true };
    }

    #verifyExternalRoot(
        rootPath: string,
        requirePersistent = false,
        cachedRegistryCheck?: LiveRegistryCheck,
    ): void {
        const entry = this.#externalRoots.get(rootPath);

        if (entry === undefined) {
            throw refused();
        }

        const check = this.#inspectExternalRoot(
            rootPath,
            entry,
            requirePersistent,
            cachedRegistryCheck,
        );

        if (!check.ok) {
            if (check.ioError) {
                throw new Error(check.reason);
            }

            throw new UnexpectedFolder(check.reason);
        }
    }

    #defaultWorktreeRootStatus(): ManagedWorktreeRootStatus {
        const defaultPath = join(this.canonicalDataDir, "worktrees");

        try {
            return { path: this.root("worktrees"), kind: "data-dir", state: "verified" };
        } catch {
            return {
                path: defaultPath,
                kind: "data-dir",
                state: "untrusted",
                reason: "Managed worktrees folder could not be verified.",
            };
        }
    }

    #externalRootStatus(
        path: string,
        entry: ExternalRootEntry,
        cachedRegistryCheck?: LiveRegistryCheck,
    ): ManagedWorktreeRootStatus {
        const check = this.#inspectExternalRoot(path, entry, false, cachedRegistryCheck);

        return check.ok
            ? { path, kind: entry.record.kind, state: "verified" }
            : { path, kind: entry.record.kind, state: check.state, reason: check.reason };
    }

    /**
     * Look at external roots in a helper, for the checks right after: the root of each of these paths and what is at the
     * path, or every root. Never throws. A root whose disk does not answer counts as unavailable until a look sees it.
     */
    async look(...paths: string[]): Promise<void> {
        const wanted = new Map<string, Set<string>>();

        if (paths.length === 0) {
            for (const root of this.#externalRoots.keys()) {
                wanted.set(root, new Set());
            }
        }

        for (const path of paths) {
            const root = this.#externalRoots.has(path) ? path : dirname(path);

            if (this.#externalRoots.has(root)) {
                const names = wanted.get(root) ?? new Set();

                if (root !== path) {
                    names.add(basename(path));
                }

                wanted.set(root, names);
            }
        }

        await Promise.all([...wanted].map(([root, names]) => this.#lookAt(root, [...names])));
    }

    async #lookAt(root: string, names: string[]): Promise<void> {
        const entry = this.#externalRoots.get(root)!;

        if (entry.state === "untrusted") {
            return;
        }

        let sight: RootSight;

        try {
            sight = await folders.read(
                root,
                "managedRoot",
                this.canonicalDataDir,
                entry.record,
                // The first time, all that is in it.
                this.#pinnedExternalRoots.has(root) ? names : STARTUP_ENTRIES,
            );
        } catch {
            this.#sights.delete(root);

            return;
        }

        this.#saw(root, sight);

        const check = this.#inspectExternalRoot(root, entry);

        if (!entry.answered) {
            entry.answered = true;

            // What is wrong at the start stays wrong until the next one. A disk that is away can come back.
            if (!check.ok && check.state === "untrusted") {
                Object.assign(entry, { state: check.state, reason: check.reason });
            }
        }
    }

    #saw(root: string, sight: RootSight): void {
        const at = Date.now();

        for (const [path, last] of this.#seen) {
            if (at - last.at > SIGHT_MS) {
                this.#seen.delete(path);
            }
        }

        this.#sights.set(root, { at, sight });

        if (sight.ok) {
            this.#seen.set(root, { at, seen: sight.root });

            for (const [name, seen] of sight.children) {
                this.#seen.set(join(root, name), { at, seen });
            }
        }
    }

    worktreeRoots(): ManagedWorktreeRootStatus[] {
        const list: ManagedWorktreeRootStatus[] = [this.#defaultWorktreeRootStatus()];
        const cachedRegistryCheck =
            this.#externalRoots.size === 0 ? undefined : this.#checkLiveRegistry();

        for (const [path, entry] of this.#externalRoots) {
            list.push(this.#externalRootStatus(path, entry, cachedRegistryCheck));
        }

        return list;
    }

    worktreeRootPaths(): string[] {
        return [join(this.canonicalDataDir, "worktrees"), ...this.#externalRoots.keys()];
    }

    /**
     * Live-verified snapshot of registered external roots for placement/preview helpers.
     * Returns `null` when the on-disk registry is unreadable, missing after initialization, malformed,
     * or differs from this process's known roots so preview can never rely on stale cached records.
     */
    worktreeRootRegistry(): WorktreeRootRegistry | null {
        const check = this.#checkLiveRegistry();

        if (check.status === "never-initialized") {
            return {
                version: 1,
                profileId: profileTagForDataDir(this.canonicalDataDir),
                roots: [],
            };
        }

        if (check.status === "intact") {
            return {
                version: 1,
                profileId: check.registry.profileId,
                roots: check.registry.roots.map((rec) => ({ ...rec })),
            };
        }

        return null;
    }

    worktreeRootState(worktreePath: string): ManagedWorktreeRootStatus | undefined {
        const resolved = this.resolveWorktreePath(worktreePath);

        if (resolved === undefined) {
            return undefined;
        }

        if (!resolved.external) {
            return this.#defaultWorktreeRootStatus();
        }

        const entry = this.#externalRoots.get(resolved.rootPath);

        if (entry === undefined) {
            return undefined;
        }

        return this.#externalRootStatus(resolved.rootPath, entry);
    }

    resolveWorktreePath(
        worktreePath: string,
    ): { rootPath: string; name: string; external: boolean } | undefined {
        const name = basename(worktreePath);

        if (!validName("worktrees", name)) {
            return undefined;
        }

        const defaultPath = join(this.canonicalDataDir, "worktrees");

        if (
            worktreePath === join(this.#dataDir, "worktrees", name) ||
            worktreePath === resolve(this.#dataDir, "worktrees", name) ||
            worktreePath === join(defaultPath, name)
        ) {
            return { rootPath: defaultPath, name, external: false };
        }

        const parent = dirname(worktreePath);

        if (this.#externalRoots.has(parent) && join(parent, name) === worktreePath) {
            return { rootPath: parent, name, external: true };
        }

        return undefined;
    }

    /**
     * Verify `worktreePath` under its managed root (built-in or registered external).
     * Throws when outside all managed roots, when the root is unavailable/changed, or when an existing
     * child does not match its pin. Returns `undefined` only when the root is verified and the child is absent.
     */
    worktreeFolder(worktreePath: string): string | undefined {
        const resolved = this.resolveWorktreePath(worktreePath);

        if (resolved === undefined) {
            throw refused();
        }

        if (!resolved.external) {
            return this.folder("worktrees", resolved.name);
        }

        this.#verifyExternalRoot(resolved.rootPath);
        const path = join(resolved.rootPath, resolved.name);
        const id = this.#identity(path);

        if (id === undefined) {
            return undefined;
        }

        if (!this.#matches(path, id)) {
            throw refused();
        }

        return path;
    }

    /** `again`: Pi Pocket made the folder anew where an earlier one of its own was. */
    recordWorktree(worktreePathOrName: string, again = false): void {
        if (isAbsolute(worktreePathOrName)) {
            const resolved = this.resolveWorktreePath(worktreePathOrName);

            if (resolved === undefined) {
                throw refused();
            }

            if (again) {
                this.#ids.delete(join(resolved.rootPath, resolved.name));
            }

            if (resolved.external) {
                this.#verifyExternalRoot(resolved.rootPath);
                this.#pin(join(resolved.rootPath, resolved.name));

                return;
            }

            this.#pin(join(this.root("worktrees"), resolved.name));

            return;
        }

        if (!validName("worktrees", worktreePathOrName)) {
            throw refused();
        }

        this.#pin(join(this.root("worktrees"), worktreePathOrName));
    }

    captureWorktree(worktreePath: string): ManagedFolderProof {
        const resolved = this.resolveWorktreePath(worktreePath);

        if (resolved === undefined) {
            return { state: "unknown" };
        }

        if (!resolved.external) {
            return this.capture("worktrees", resolved.name);
        }

        try {
            const dataPath = this.canonicalDataDir;
            const path = join(resolved.rootPath, resolved.name);

            this.#verifyExternalRoot(resolved.rootPath, true);
            this.#refresh(dataPath, resolved.rootPath, path);
            const dataId = this.#ids.get(dataPath);
            const rootId = this.#ids.get(resolved.rootPath);

            if (!persistent(dataId) || !persistent(rootId)) {
                return { state: "unknown" };
            }

            const scope: ExternalWorktreeScope = {
                version: 2,
                dataPath,
                dataId,
                store: "worktrees",
                rootPath: resolved.rootPath,
                rootId,
                name: resolved.name,
            };
            const proof = this.#observeChild(scope, path, this.#ids.get(path));

            this.#verifyExternalRoot(resolved.rootPath, true);

            return proof;
        } catch (error) {
            const changed =
                error instanceof UnexpectedFolder ||
                (error as NodeJS.ErrnoException)?.code === "ENOENT";

            return { state: changed ? "changed" : "unknown" };
        }
    }

    verifiedWorktreeFolder(
        worktreePath: string,
        proof: ManagedFolderProof | undefined,
    ): string | undefined {
        const resolved = this.resolveWorktreePath(worktreePath);

        if (resolved === undefined) {
            throw refused();
        }

        if (!resolved.external) {
            return this.verifiedFolder("worktrees", resolved.name, proof);
        }

        if (
            (proof?.state !== "verified" && proof?.state !== "absent") ||
            proof.version !== 2 ||
            proof.dataPath !== this.canonicalDataDir ||
            proof.store !== "worktrees" ||
            proof.rootPath !== resolved.rootPath ||
            proof.name !== resolved.name ||
            !persistent(proof.dataId) ||
            !persistent(proof.rootId) ||
            (proof.state === "verified" ? !persistent(proof.childId) : "childId" in proof)
        ) {
            throw refused();
        }

        const path = join(resolved.rootPath, resolved.name);

        try {
            this.#verifyExternalRoot(resolved.rootPath, true);
        } catch {
            throw refused();
        }

        this.#refresh(this.canonicalDataDir, resolved.rootPath, path);
        const pin = this.#ids.get(path);

        if (
            this.#ids.get(this.canonicalDataDir) !== proof.dataId ||
            this.#ids.get(resolved.rootPath) !== proof.rootId ||
            (proof.state === "verified" && pin !== undefined && pin !== proof.childId)
        ) {
            throw refused();
        }

        let folder: string | undefined;

        try {
            folder = this.worktreeFolder(worktreePath);

            if (folder === undefined) {
                this.#verifyExternalRoot(resolved.rootPath);
            }
        } catch {
            throw refused();
        }

        if (folder !== undefined && proof.state !== "verified") {
            throw refused();
        }

        return folder;
    }

    /**
     * Verify a candidate sibling path (either the original worktree path or its same-root isolated path) against a
     * persistent `state: "verified"` proof. Confirms live dataDir, live root (including registry/marker for external
     * roots), matching `dataId`/`rootId`, and exact `dev:ino:birth` (`childId`). Returns `undefined` ONLY when the
     * root is verified intact and `candidatePath` is absent; throws on offline/untrusted roots or identity mismatch.
     */
    verifyWorktreeAt(
        candidatePath: string,
        proof: ManagedFolderProof | undefined,
    ): string | undefined {
        if (
            proof?.state !== "verified" ||
            proof.store !== "worktrees" ||
            proof.dataPath !== this.canonicalDataDir ||
            !persistent(proof.dataId) ||
            !persistent(proof.rootId) ||
            !persistent(proof.childId)
        ) {
            throw refused();
        }

        const resolved = this.resolveWorktreePath(candidatePath);

        if (resolved === undefined || resolved.name === WORKTREE_ROOT_MARKER) {
            throw refused();
        }

        if (proof.version === 1) {
            if (resolved.external) {
                throw refused();
            }
        } else if (!resolved.external || resolved.rootPath !== proof.rootPath) {
            throw refused();
        }

        const verifyRoot = (): string => {
            if (proof.version === 1) {
                return this.root("worktrees", true);
            }

            this.#verifyExternalRoot(resolved.rootPath, true);

            return resolved.rootPath;
        };

        let root: string;

        try {
            root = verifyRoot();
        } catch {
            throw refused();
        }

        this.#refresh(this.canonicalDataDir, root);

        if (
            this.#ids.get(this.canonicalDataDir) !== proof.dataId ||
            this.#ids.get(root) !== proof.rootId
        ) {
            throw refused();
        }

        const candidate = join(root, resolved.name);
        const childId = this.#identity(candidate, true);

        if (childId === undefined) {
            // Re-verify the root so a drive going offline mid-check never looks like an absent folder.
            try {
                verifyRoot();
            } catch {
                throw refused();
            }

            return undefined;
        }

        if (childId !== proof.childId) {
            throw refused();
        }

        return candidate;
    }

    /**
     * Create and register a new profile-owned external managed worktree root (or verify an already
     * registered one). Never adopts unknown existing folders, never recreates a missing registered
     * root, and never overwrites an unreadable registry.
     */
    ensureExternalWorktreeRoot(options: EnsureRootOptions): Promise<string> {
        const mine = this.#ensuring.then(() => this.#ensureRoot(options));

        this.#ensuring = mine.catch(() => {});

        return mine;
    }

    async #ensureRoot(options: EnsureRootOptions): Promise<string> {
        this.#verifyData();
        const { rootPath, kind, expectedDev, allowCreate = true } = options;

        if (!isAbsolute(rootPath) || isSameOrInside(this.canonicalDataDir, rootPath)) {
            throw refused();
        }

        const existing = this.#externalRoots.get(rootPath);

        if (existing !== undefined) {
            await this.look(rootPath);
            this.#verifyExternalRoot(rootPath);
            const live = this.#see(rootPath);

            if (expectedDev !== undefined && (live.kind !== "folder" || live.dev !== expectedDev)) {
                throw refused();
            }

            return rootPath;
        }

        if (!allowCreate) {
            throw new Error(
                "Only the owner can initialize a new managed worktree folder on this drive.",
            );
        }

        const preCheck = this.#checkLiveRegistry();

        if (preCheck.status === "invalid") {
            throw new UnexpectedFolder(
                `${preCheck.reason} Refusing to overwrite the registry or create a new managed root.`,
            );
        }

        if (this.#externalRoots.size >= MAX_MANAGED_WORKTREE_ROOTS) {
            throw new Error(
                `Maximum number of managed worktree roots (${MAX_MANAGED_WORKTREE_ROOTS}) reached.`,
            );
        }

        if (basename(rootPath) !== externalWorktreeRootName(this.canonicalDataDir)) {
            throw refused();
        }

        const profileId = profileTagForDataDir(this.canonicalDataDir);
        const baseRoots = preCheck.status === "intact" ? preCheck.registry.roots : [];
        const serializeJson = (value: unknown) =>
            Buffer.from(`${JSON.stringify(value, null, "\t")}\n`, "utf8");
        const registrySizeError = () =>
            new Error(
                `Managed worktree root registry exceeds the maximum supported size (${MAX_REGISTRY_BYTES} bytes).`,
            );
        const minNextBytes = serializeJson({
            version: 1,
            profileId,
            roots: [
                ...baseRoots,
                { path: rootPath, rootId: "1:1:0", token: "0".repeat(64), kind, createdAt: 0 },
            ],
        } satisfies WorktreeRootRegistry).byteLength;

        if (minNextBytes > MAX_REGISTRY_BYTES) {
            throw registrySizeError();
        }

        const token = randomBytes(32).toString("hex");
        const createdAt = Date.now();
        // On the other disk, in a helper, which undoes its own work when it fails.
        const root = await folders.read(
            dirname(rootPath),
            "makeManagedRoot",
            rootPath,
            {
                version: 1,
                profileId,
                dataPath: this.canonicalDataDir,
                token,
                kind,
                createdAt,
            },
            expectedDev,
        );
        const registryFile = join(this.canonicalDataDir, WORKTREE_ROOT_REGISTRY);
        const tmp = join(
            this.canonicalDataDir,
            `.${WORKTREE_ROOT_REGISTRY}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
        );
        let tmpWritten = false;

        try {
            const observed = identify(root, this.#births);

            if (observed === undefined) {
                throw refused();
            }

            const record: ManagedWorktreeRootRecord = {
                path: rootPath,
                rootId: observed.id,
                token,
                kind,
                createdAt,
            };
            const nextRegistry: WorktreeRootRegistry = {
                version: 1,
                profileId,
                roots: [...baseRoots, record],
            };
            const registryBytes = serializeJson(nextRegistry);

            if (registryBytes.byteLength > MAX_REGISTRY_BYTES) {
                throw registrySizeError();
            }

            const createFlags =
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_WRONLY |
                (constants.O_NOFOLLOW ?? 0);

            const fd = openSync(tmp, createFlags, 0o600);

            tmpWritten = true;

            try {
                writeFileSync(fd, registryBytes);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }

            this.#verifyData();
            const postCheck = this.#checkLiveRegistry();

            if (
                postCheck.status !== preCheck.status ||
                (preCheck.status === "intact" &&
                    postCheck.status === "intact" &&
                    postCheck.fingerprint !== preCheck.fingerprint)
            ) {
                throw new UnexpectedFolder(
                    "Managed worktree root registry changed while initializing a new root; refusing to overwrite it.",
                );
            }

            if (preCheck.status === "never-initialized") {
                try {
                    // Atomic create-only publish: refuses to clobber a concurrently created registry.
                    linkSync(tmp, registryFile);
                    unlinkSync(tmp);
                    tmpWritten = false;
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException | undefined)?.code;

                    if (code === "EEXIST") {
                        throw new UnexpectedFolder(
                            "Managed worktree root registry was created concurrently; refusing to overwrite it.",
                        );
                    }

                    if (
                        (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP") &&
                        lstatSync(registryFile, { throwIfNoEntry: false }) === undefined
                    ) {
                        renameSync(tmp, registryFile);
                        tmpWritten = false;
                    } else {
                        throw error;
                    }
                }
            } else {
                renameSync(tmp, registryFile);
                tmpWritten = false;
            }

            this.#registrySeenOnDisk = true;
            this.#externalRoots.set(rootPath, { record, answered: true, state: "verified" });
            this.#saw(rootPath, { ok: true, root, children: [] });
            this.#pin(rootPath);
            this.#pinnedExternalRoots.add(rootPath);

            return rootPath;
        } catch (error) {
            if (tmpWritten) {
                try {
                    unlinkSync(tmp);
                } catch {}
            }

            this.#externalRoots.delete(rootPath);
            await folders.read(dirname(rootPath), "dropManagedRoot", rootPath).catch(() => {});

            throw error;
        }
    }
}
