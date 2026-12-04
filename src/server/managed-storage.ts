import { lstatSync, mkdirSync, opendirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

export type ManagedStore = "uploads" | "background" | "worktrees";
type FolderScope = {
    version: 1;
    dataPath: string;
    dataId: string;
    store: ManagedStore;
    rootId: string;
    name: string;
};

export type ManagedFolderProof =
    | { state: "unknown" | "changed" }
    | (FolderScope & ({ state: "absent" } | { state: "verified"; childId: string }));

const stores: ManagedStore[] = ["uploads", "background", "worktrees"];
/** Unknown existing folders past this startup budget cannot be collected or issued from. */
const STARTUP_ENTRIES = 8192;

class UnexpectedFolder extends Error {}

function refused(): Error {
    return new UnexpectedFolder("Not the expected managed storage folder.");
}

/**
 * Some platforms (Android) report the change time as the birth time, which moves with each new child.
 * A device counts a birth time only after it shows one apart from the change time. `raw` keeps the birth time as seen.
 */
function observe(
    path: string,
    births: Set<bigint>,
    requirePersistent = false,
): { id: string; raw: string } | undefined {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });

    if (stat === undefined) {
        return undefined;
    }

    if (!stat.isDirectory() || realpathSync.native(path) !== path) {
        throw refused();
    }

    if (stat.birthtimeNs !== 0n && stat.birthtimeNs !== stat.ctimeNs) {
        births.add(stat.dev);
    }

    const birth = births.has(stat.dev) ? stat.birthtimeNs : 0n;
    const id = `${stat.dev}:${stat.ino}:${birth}`;

    if (stat.ino === 0n || (requirePersistent && !persistent(id))) {
        throw new Error("Managed folder identity unavailable.");
    }

    return { id, raw: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

function identity(
    path: string,
    births: Set<bigint>,
    requirePersistent = false,
): string | undefined {
    return observe(path, births, requirePersistent)?.id;
}

/** Device and inode alone can be reused. Never persist an identity without a birth time. */
function persistent(id: unknown): id is string {
    return typeof id === "string" && /^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(id);
}

function observeChild(
    scope: FolderScope,
    path: string,
    pin: string | undefined,
    births: Set<bigint>,
): ManagedFolderProof {
    if (pin === undefined) {
        return lstatSync(path, { throwIfNoEntry: false })
            ? { state: "unknown" }
            : { ...scope, state: "absent" };
    }

    const childId = identity(path, births, true);

    if (childId === undefined) {
        return { ...scope, state: "absent" };
    }

    if (!persistent(pin)) {
        return { state: "unknown" };
    }

    return pin === childId ? { ...scope, state: "verified", childId } : { state: "changed" };
}

function validName(store: ManagedStore, name: string): boolean {
    return store === "worktrees"
        ? name !== "" && name !== "." && name !== ".." && basename(name) === name
        : /^[1-9]\d*$/.test(name) && Number.isSafeInteger(Number(name));
}

/** Pin existing folders only at startup. Later, trust a new child only at its creation site. */
export class ManagedStorage {
    readonly canonicalDataDir: string;
    readonly #dataDir: string;
    readonly #ids = new Map<string, string>();
    readonly #births = new Set<bigint>();
    /** What each pin without a birth time saw as one when it was taken. */
    readonly #raw = new Map<string, string>();

    constructor(dataDir: string) {
        this.#dataDir = dataDir;
        this.canonicalDataDir = realpathSync.native(dataDir);
        const seen = observe(this.canonicalDataDir, this.#births);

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
                const dir = opendirSync(this.root(store));

                try {
                    for (let i = 0; i < STARTUP_ENTRIES; i++) {
                        const entry = dir.readSync();

                        if (entry === null) {
                            break;
                        }

                        if (entry.isDirectory() && validName(store, entry.name)) {
                            try {
                                this.#pin(join(path, entry.name));
                            } catch {
                                // An unverified child stays out of the trusted set.
                            }
                        }
                    }
                } finally {
                    dir.closeSync();
                }
            } catch {
                // An inaccessible store must not prevent startup or be adopted on first use.
                this.#ids.delete(path);
            }
        }
    }

    #pin(path: string): void {
        const seen = observe(path, this.#births);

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
                this.#matches(path, identity(path, this.#births));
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
                identity(this.canonicalDataDir, this.#births, requirePersistent),
            )
        ) {
            throw refused();
        }
    }

    root(store: ManagedStore, requirePersistent = false): string {
        this.#verifyData(requirePersistent);
        const path = join(this.canonicalDataDir, store);

        if (!this.#matches(path, identity(path, this.#births, requirePersistent))) {
            throw refused();
        }

        return path;
    }

    folder(store: ManagedStore, name: string, create = false): string | undefined {
        if (!validName(store, name)) {
            throw refused();
        }

        const path = join(this.root(store), name);
        const id = identity(path, this.#births);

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
            const proof = observeChild(scope, path, this.#ids.get(path), this.#births);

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

    /** Called only after git creates a new Pocket worktree. */
    recordWorktree(name: string): void {
        if (!validName("worktrees", name)) {
            throw refused();
        }

        this.#pin(join(this.root("worktrees"), name));
    }
}
