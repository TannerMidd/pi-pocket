/**
 * Snapshots of owned stores (Tier B): whole-store copies made off the server's thread by `VACUUM INTO` in a child
 * process (`owned-store-snapshot-worker.ts`), sealed manifests, ledger pins, and retention.
 *
 * A snapshot is one consistent cut of `store.sqlite` alone. Its manifest takes the store's facts from the copy itself
 * (never sampled from the live store), and `durableSeq` is only the ledger's count when the snapshot registered. The
 * intents the copy holds are pinned in `pocket.store-op-ledger.<module>` before the manifest is sealed: while the copy
 * runs, the ledger keeps its whole window (`inFlightSnapshots`), and the pins are registered in a turn of the store's
 * `withDurable` queue, so an op that Durable applies meanwhile is pinned at once, and one it applies later by its own
 * commit. A restore of the snapshot then never applies an op twice (`IntentJournal.reconcile`).
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
    closeSync,
    createReadStream,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    statfsSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@earendil-works/chord";
import { ownedStoreObject, type OwnedStoreSnapshotManifest } from "./api/owned-store.ts";
import { describe, HttpError } from "./errors.ts";
import { startOwnProcess } from "./own-process.ts";
import type { DurableBarrier, PauseRunner } from "./owned-store-intents.ts";
import { snapshotsFolder, storeFile, storesFolder } from "./owned-store-paths.ts";
import type { StoreEntry } from "./owned-store-registry.ts";

/** What the worker reads from a copy. */
export interface SnapshotFacts {
    readonly storeLastSeq: number;
    readonly tables: Readonly<Record<string, number>>;
    readonly pendingIntentOps: readonly { readonly op: string; readonly opSeq: number }[];
    readonly maxAppliedOpSeq: number;
    readonly integrity: string;
    readonly bytes: number;
    readonly sha256: string;
}

/** Copies `source` to `destination` and reads the copy's facts. */
export type SnapshotWorker = (
    source: string,
    destination: string,
    object: string,
) => Promise<SnapshotFacts>;

/** How long a copy may take: a 2 GiB store copies in seconds, but a busy disk is slow. */
const WORKER_LIMIT_MS = 10 * 60_000;
/** The host's own snapshots kept per module, besides the owner's and the ones an Undo or a restore needs. */
const RETAIN = 3;
/** Free disk room a snapshot leaves, besides the copy. */
const SPARE_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_ID = /^snap_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The worker as a child process of Pi Pocket's own (`own-process.ts`). */
export const childSnapshotWorker: SnapshotWorker = (source, destination, object) =>
    new Promise((resolve, reject) => {
        const child = startOwnProcess(
            new URL("./owned-store-snapshot-worker.ts", import.meta.url),
            [source, destination, object],
            { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), WORKER_LIMIT_MS);

        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timer);

            if (code !== 0) {
                reject(
                    new Error(`the snapshot process ended with ${code}: ${err.trim().slice(-400)}`),
                );

                return;
            }

            try {
                resolve(JSON.parse(out.trim().split("\n").pop() ?? "") as SnapshotFacts);
            } catch (error) {
                reject(error);
            }
        });
    });

/** The key that seals manifests, made once per data folder; only this Pi Pocket can seal them. */
export function sealKey(dataDir: string): Buffer {
    const path = join(storesFolder(dataDir), ".seal-key");

    mkdirSync(storesFolder(dataDir), { recursive: true, mode: 0o700 });

    try {
        return readFileSync(path);
    } catch {
        // Not made yet.
    }

    const key = randomBytes(32);

    try {
        writeFileSync(path, key, { flag: "wx", mode: 0o600 });

        return key;
    } catch {
        return readFileSync(path);
    }
}

function syncPath(path: string): void {
    let fd: number | undefined;

    try {
        fd = openSync(path, "r");
        fsyncSync(fd);
    } catch {
        // Not every system syncs a folder.
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

/** SHA-256 of a file, read as a stream: a large snapshot never holds the server. */
export async function fileDigest(path: string): Promise<string> {
    const hash = createHash("sha256");

    for await (const chunk of createReadStream(path)) {
        hash.update(chunk as Buffer);
    }

    return hash.digest("hex");
}

/** Snapshots of every store of one data folder. */
export class OwnedStoreSnapshots {
    readonly #dataDir: string;
    readonly #key: Buffer;
    readonly #barrier: DurableBarrier;
    readonly #worker: SnapshotWorker;
    readonly #log: (line: string) => void;
    readonly #digest: (module: string) => string;
    readonly #pause: PauseRunner | undefined;

    constructor(options: {
        readonly dataDir: string;
        readonly key: Buffer;
        readonly barrier: DurableBarrier;
        readonly worker?: SnapshotWorker;
        readonly log?: (line: string) => void;
        /** A digest of the module version whose store is copied (`manifest.moduleDigest`). */
        readonly digest?: (module: string) => string;
        /** Test points (`snapshot-captured`). */
        readonly pause?: PauseRunner;
    }) {
        this.#dataDir = options.dataDir;
        this.#key = options.key;
        this.#barrier = options.barrier;
        this.#worker = options.worker ?? childSnapshotWorker;
        this.#log = options.log ?? (() => {});
        this.#digest = options.digest ?? (() => "");
        this.#pause = options.pause;
    }

    /**
     * Takes a snapshot of an open store. Needs no gate turn: under the migration fence no write runs; without it, the
     * copy is still one cut, and the pins cover the ops that commit meanwhile. `owner`: the owner asked for it, and
     * retention keeps it. `keep`: snapshots the caller still needs (an Undo's), which the pruning after it keeps.
     */
    async take(
        entry: StoreEntry,
        options: { readonly owner?: boolean; readonly keep?: readonly string[] } = {},
    ): Promise<{ id: string; file: string; manifest: OwnedStoreSnapshotManifest }> {
        const path = entry.path;

        if (path === undefined || !entry.open) {
            throw new HttpError(503, `The store of ${entry.module} is not open.`);
        }

        const folder = snapshotsFolder(this.#dataDir, entry.module);

        this.#checkRoom(folder, path);

        const id = `snap_${uuidv7()}`;
        const file = join(folder, `${id}.sqlite`);
        const temporary = join(folder, `.${id}.tmp`);

        entry.journal.inFlightSnapshots++;

        try {
            // Ops whose Durable commit is done finish their step 3 first, when they can: fewer pending intents.
            this.#barrier.flush();
            await entry.journal.drain(2000);

            const facts = await this.#worker(path, temporary, ownedStoreObject(entry.module));

            if (facts.integrity !== "ok") {
                throw new Error(`the copy failed its check: ${facts.integrity}`);
            }

            await this.#pause?.("snapshot-captured", { module: entry.module, snapshotId: id });

            const durableSeq = await entry.journal.registerSnapshotPins(id, facts.pendingIntentOps);
            const unsealed = {
                id,
                createdAt: Date.now(),
                module: entry.module,
                moduleDigest: this.#digest(entry.module),
                storeLastSeq: facts.storeLastSeq,
                durableSeq,
                maxAppliedOpSeq: facts.maxAppliedOpSeq,
                pendingIntentOps: facts.pendingIntentOps,
                tableVersionsBefore: facts.tables,
                bytes: facts.bytes,
                sha256: facts.sha256,
                ...(options.owner === true ? { takenBy: "owner" as const } : {}),
            };
            const manifest: OwnedStoreSnapshotManifest = {
                ...unsealed,
                seal: this.#seal(unsealed),
            };

            syncPath(temporary);
            renameSync(temporary, file);
            this.#write(join(folder, `${id}.json`), manifest);
            syncPath(folder);

            return { id, file, manifest };
        } catch (error) {
            rmSync(temporary, { force: true });

            throw new HttpError(
                500,
                `The snapshot of the store of ${entry.module} failed: ${describe(error)}`,
            );
        } finally {
            entry.journal.inFlightSnapshots--;
            await this.prune(entry, options.keep).catch((error: unknown) =>
                this.#log(`Old snapshots of ${entry.module} stay: ${describe(error)}`),
            );
        }
    }

    /** A copy of an open store for the owner's export: no pins, no manifest. The caller removes the file. */
    async copy(entry: StoreEntry, destination: string): Promise<SnapshotFacts> {
        if (entry.path === undefined || !entry.open) {
            throw new HttpError(503, `The store of ${entry.module} is not open.`);
        }

        this.#checkRoom(snapshotsFolder(this.#dataDir, entry.module), entry.path);

        return this.#worker(entry.path, destination, ownedStoreObject(entry.module));
    }

    /** A copy of a store file that no module holds open (the module is off). */
    async copyFile(module: string, destination: string): Promise<SnapshotFacts> {
        const path = storeFile(this.#dataDir, module);

        if (!existsSync(path)) {
            throw new HttpError(404, `${module} has no store.`);
        }

        return this.#worker(path, destination, ownedStoreObject(module));
    }

    /** The snapshots of a module whose seal holds, newest first. */
    list(module: string): OwnedStoreSnapshotManifest[] {
        const folder = snapshotsFolder(this.#dataDir, module);
        let names: string[];

        try {
            names = readdirSync(folder);
        } catch {
            return [];
        }

        return names
            .filter(
                (name) => SNAPSHOT_ID.test(name.replace(/\.json$/, "")) && name.endsWith(".json"),
            )
            .flatMap((name) => {
                const manifest = this.#read(join(folder, name));

                return manifest === undefined ||
                    manifest.module !== module ||
                    !existsSync(join(folder, `${manifest.id}.sqlite`))
                    ? []
                    : [manifest];
            })
            .sort((a, b) => b.createdAt - a.createdAt);
    }

    /** A snapshot whose seal and bytes hold, or a refusal. */
    async verified(
        module: string,
        id: string,
    ): Promise<{ manifest: OwnedStoreSnapshotManifest; file: string }> {
        if (!SNAPSHOT_ID.test(id)) {
            throw new HttpError(400, "Not a snapshot id.");
        }

        const folder = snapshotsFolder(this.#dataDir, module);
        const manifest = this.#read(join(folder, `${id}.json`));
        const file = join(folder, `${id}.sqlite`);

        if (manifest === undefined || manifest.module !== module || manifest.id !== id) {
            throw new HttpError(404, `${module} has no snapshot ${id} with a valid seal.`);
        }

        if (!existsSync(file) || statSync(file).size !== manifest.bytes) {
            throw new HttpError(409, `The file of snapshot ${id} is missing or changed.`);
        }

        if ((await fileDigest(file)) !== manifest.sha256) {
            throw new HttpError(409, `The file of snapshot ${id} changed since it was taken.`);
        }

        return { manifest, file };
    }

    /** Keeps `id` (a staged change's Undo needs it) until another takes its place; `undefined` keeps none. */
    protect(module: string, id: string | undefined): void {
        this.#write(join(snapshotsFolder(this.#dataDir, module), "protected.json"), {
            ids: id === undefined ? [] : [id],
        });
    }

    protectedIds(module: string): string[] {
        try {
            const value = JSON.parse(
                readFileSync(
                    join(snapshotsFolder(this.#dataDir, module), "protected.json"),
                    "utf8",
                ),
            ) as { ids?: unknown };

            return Array.isArray(value.ids) ? value.ids.filter((id) => typeof id === "string") : [];
        } catch {
            return [];
        }
    }

    /**
     * Deletes the host's own snapshots but the newest, and their pins. It keeps the owner's, the protected one (the
     * Undo of the change that went live), and `needed` (what a running Undo or restore reads).
     */
    async prune(entry: StoreEntry, needed: readonly string[] = []): Promise<void> {
        const keep = new Set([...this.protectedIds(entry.module), ...needed]);
        const old = this.list(entry.module)
            .filter((manifest) => manifest.takenBy !== "owner" && !keep.has(manifest.id))
            .slice(RETAIN)
            .map((manifest) => manifest.id);

        if (old.length === 0) {
            return;
        }

        // Pins go first: a snapshot that stays without its pins could be restored as an unpinned one.
        await entry.journal.dropSnapshotPins(old);

        const folder = snapshotsFolder(this.#dataDir, entry.module);

        for (const id of old) {
            rmSync(join(folder, `${id}.json`), { force: true });
            rmSync(join(folder, `${id}.sqlite`), { force: true });
        }
    }

    #checkRoom(folder: string, path: string): void {
        const size = [path, `${path}-wal`].reduce((sum, file) => {
            try {
                return sum + statSync(file).size;
            } catch {
                return sum;
            }
        }, 0);
        const stats = statfsSync(folder);

        if (Number(stats.bavail) * Number(stats.bsize) < size + SPARE_BYTES) {
            throw new HttpError(507, "The disk has no room for a snapshot of this store.");
        }
    }

    #seal(manifest: Omit<OwnedStoreSnapshotManifest, "seal">): string {
        return createHmac("sha256", this.#key).update(JSON.stringify(manifest)).digest("hex");
    }

    /** A manifest whose seal holds, else undefined. */
    #read(path: string): OwnedStoreSnapshotManifest | undefined {
        try {
            const manifest = JSON.parse(readFileSync(path, "utf8")) as OwnedStoreSnapshotManifest;
            const { seal, ...unsealed } = manifest;

            return typeof seal === "string" && seal === this.#seal(unsealed) ? manifest : undefined;
        } catch {
            return undefined;
        }
    }

    #write(path: string, value: unknown): void {
        const temporary = `${path}.${process.pid}.tmp`;

        writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
        syncPath(temporary);
        renameSync(temporary, path);
    }
}
