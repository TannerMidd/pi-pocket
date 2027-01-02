/**
 * The single-writer registry of owned stores (Tier B). Chord takes no file lock (spike `7-two-writers.ts`), so Pi Pocket
 * is the lock: only the server process opens a store for writing (`lock.ts` allows one server per data folder), and
 * this registry keeps one Chord store and one Chord host per canonical file path. A new version of a module never opens
 * the file again: its tables reach the open host through `host.reload`. Snapshot children read the file read-only.
 *
 * The host serves one internal `local` object per store, `pocket.ext.<module>.store` (stored data: Chord names every SQL
 * table after it). Its factory is the host's own: it declares the module's table definitions and the reserved
 * `_pocket_*` tables, and runs no module code but the migration steps of the module's own `evolveTable` history.
 *
 * Migrations are fenced (`StoreGate.exclusive`): no read or write of the store runs from the pre-migration snapshot
 * through the eager probe, which makes Chord migrate at once (it migrates lazily on the next `host.get`) and checks every
 * table's version. A probe that fails puts the snapshot back, so no write can be lost between them.
 */
import {
    chmodSync,
    copyFileSync,
    fsyncSync,
    closeSync,
    openSync,
    renameSync,
    rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
    createHost,
    defineFacet,
    hostKind,
    int,
    local,
    method,
    obj,
    openStore,
    sqliteBackend,
    type ChordStore,
    type Host,
    type Principal,
    type StoreSelf,
    type Table,
    type Tx,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { ownedStoreObject, type OwnedQueryDef, type OwnedTable } from "./api/owned-store.ts";
import { describe, HttpError } from "./errors.ts";
import {
    AppliedOpsTable,
    IntentJournal,
    IntentsTable,
    QuarantinedIntentsTable,
    type DurableBarrier,
    type DurableSide,
    type IntentOps,
    type PauseRunner,
    type ReconcileReport,
    type ReservedTables,
} from "./owned-store-intents.ts";
import { noLink, prepareStoreFolder } from "./owned-store-paths.ts";
import { isStorageFull, QuotaGuard, quotaBytesOf, StoreQuotaError } from "./owned-store-quota.ts";

const context = BACKGROUND_CONTEXT;
const PocketServer = hostKind("pocket.server");
/** The Chord plugin that serves a store's object. */
const PLUGIN = "pocket.owned-store";

/** A module's store spec after `checkStoreSpec` (`owned-store.ts`). */
export interface CheckedStoreSpec {
    readonly module: string;
    readonly purpose: string;
    readonly tables: readonly OwnedTable[];
    readonly queries: Readonly<Record<string, OwnedQueryDef>>;
    readonly quotaMiB: number | undefined;
    readonly durableIntents: boolean;
}

/**
 * A bind that failed after it took its pre-migration snapshot: the migration itself failed. A new bind of the same version
 * would only fail again and take one more snapshot each time, so the version keeps this error until the module loads
 * again.
 */
export class MigrationFailed extends HttpError {}

/** The live attempt of a store's object: its `self` and its table handles. */
export interface LiveObject {
    readonly self: StoreSelf;
    readonly tables: ReadonlyMap<
        string,
        { readonly def: OwnedTable; readonly table: Table<never, never> }
    >;
    readonly reserved: ReservedTables;
}

/**
 * Shared turns for reads and writes, one exclusive turn for a migration, a restore or a reopen. First come, first
 * served: an exclusive turn that waits holds back the shared turns asked after it.
 */
export class StoreGate {
    #shared = 0;
    #exclusive = false;
    readonly #waiting: { exclusive: boolean; start: () => void }[] = [];

    /** Whether an exclusive turn runs now. */
    get exclusiveNow(): boolean {
        return this.#exclusive;
    }

    async shared<T>(work: () => Promise<T>): Promise<T> {
        await this.#enter(false);

        try {
            return await work();
        } finally {
            this.#shared--;
            this.#next();
        }
    }

    async exclusive<T>(work: () => Promise<T>): Promise<T> {
        await this.#enter(true);

        try {
            return await work();
        } finally {
            this.#exclusive = false;
            this.#next();
        }
    }

    #enter(exclusive: boolean): Promise<void> {
        return new Promise((start) => {
            this.#waiting.push({ exclusive, start });
            this.#next();
        });
    }

    #next(): void {
        while (this.#waiting.length > 0 && !this.#exclusive) {
            const first = this.#waiting[0]!;

            if (first.exclusive) {
                if (this.#shared > 0) {
                    return;
                }

                this.#exclusive = true;
            } else {
                this.#shared++;
            }

            this.#waiting.shift();
            first.start();
        }
    }
}

export interface RegistryOptions {
    readonly dataDir: string;
    readonly durable: DurableSide;
    readonly barrier: DurableBarrier;
    readonly ops: IntentOps;
    readonly log?: (line: string) => void;
    /** The owner's quota of a module, in MiB, if the owner set one. */
    readonly ownerQuotaMiB?: (module: string) => number | undefined;
    /** Test points of the intent journal. */
    readonly pause?: PauseRunner;
}

/** A module's store: its files, its Chord store and host, its gate and its journal. */
export class StoreEntry {
    readonly module: string;
    readonly gate = new StoreGate();
    readonly journal: IntentJournal;
    readonly #options: RegistryOptions;
    readonly #contract;
    readonly #path: string;
    #db: NodeSqliteDatabase | undefined;
    #store: ChordStore | undefined;
    #host: Host<Principal> | undefined;
    #quota: QuotaGuard | undefined;
    #live: LiveObject | undefined;
    #spec: CheckedStoreSpec | undefined;
    /** Listeners of commits, kept across reopens and restores. */
    readonly #listeners = new Set<(seq: number) => void>();
    #unlisten: (() => void) | undefined;
    /** Why the store serves no module now (an intent nobody here can apply), if it does not. */
    blocked: string | undefined;
    /** What the last open's reconcile did. */
    lastReconcile: ReconcileReport | undefined;
    /** Goes up at each open of the files: a closed store that opened in between may have new commits. */
    opens = 0;
    /** The migration fence: calls of every version but `owner` wait until `release` runs. */
    #fence: { owner: object; released: Promise<void>; release: () => void } | undefined;

    constructor(module: string, options: RegistryOptions, path: string) {
        this.module = module;
        this.#options = options;
        this.#path = path;
        this.#contract = local(ownedStoreObject(module), {
            version: 1,
            params: {},
            members: { probe: method(obj({}), int()) },
        });
        this.journal = new IntentJournal(
            {
                module,
                reservedTx: (work) => this.#reservedTx(work),
                reserved: () => this.live().reserved,
                shared: (work) => this.gate.shared(work),
                exclusive: () => this.gate.exclusiveNow,
            },
            options.durable,
            options.barrier,
            options.ops,
            { log: options.log, pause: options.pause },
        );
    }

    get open(): boolean {
        return this.#store !== undefined;
    }

    /** The canonical path of the store file. */
    get path(): string {
        return this.#path;
    }

    /** The spec the host serves now. */
    get spec(): CheckedStoreSpec | undefined {
        return this.#spec;
    }

    get quotaBytes(): number {
        return this.#quota?.quotaBytes ?? quotaBytesOf(this.#spec?.quotaMiB, this.#ownerQuota());
    }

    get lastSeq(): number {
        return this.#store?.lastSeq ?? 0;
    }

    /** The recorded version of each table of the module, by table name (reserved tables left out). */
    tableVersions(): Record<string, number> {
        const versions: Record<string, number> = {};
        const prefix = `${ownedStoreObject(this.module)}:`;

        for (const [name, record] of this.#store?.tables ?? []) {
            if (name.startsWith(prefix) && !name.startsWith(`${prefix}_pocket_`)) {
                versions[name.slice(prefix.length)] = record.version;
            }
        }

        return versions;
    }

    live(): LiveObject {
        if (this.#live === undefined || this.#store === undefined) {
            throw new HttpError(503, `The store of ${this.module} is not open.`);
        }

        return this.#live;
    }

    /**
     * Holds every call of a version other than `owner` (`pass`) from now until the returned function runs: a change that
     * binds a new version holds the old one from its snapshot until the change goes live or is taken back, so that no
     * write lands in between and is lost to the rollback. A later fence takes the place of an earlier one.
     */
    fence(owner: object): () => void {
        const { promise, resolve } = Promise.withResolvers<void>();
        const fence = {
            owner,
            released: promise,
            release: () => {
                if (this.#fence === fence) {
                    this.#fence = undefined;
                }

                resolve();
            },
        };

        this.#fence?.release();
        this.#fence = fence;

        return fence.release;
    }

    /** Whether a fence holds the calls of `caller` now. */
    fenced(caller: object): boolean {
        return this.#fence !== undefined && this.#fence.owner !== caller;
    }

    /** Resolves once no fence holds the calls of `caller`. */
    async pass(caller: object): Promise<void> {
        while (this.#fence !== undefined && this.#fence.owner !== caller) {
            await this.#fence.released;
        }
    }

    /** The Chord store, for commit listeners. */
    chord(): ChordStore {
        if (this.#store === undefined) {
            throw new HttpError(503, `The store of ${this.module} is not open.`);
        }

        return this.#store;
    }

    /** Calls `listener` with the store's last seq after its commits (and once after a restore). */
    onCommitted(listener: (seq: number) => void): () => void {
        this.#listeners.add(listener);

        return () => {
            this.#listeners.delete(listener);
        };
    }

    #announce(seq: number): void {
        for (const listener of [...this.#listeners]) {
            try {
                listener(seq);
            } catch (error) {
                this.#options.log?.(`A watch of ${this.module} failed: ${describe(error)}`);
            }
        }
    }

    /** Opens the files with the host's own object only (reserved tables), and reconciles intents. Exclusive turn. */
    async openFiles(): Promise<void> {
        if (this.#store !== undefined) {
            return;
        }

        // Again: the owner may have deleted the folder since (`DELETE /data`).
        const path = prepareStoreFolder(this.#options.dataDir, this.module);

        if (path !== this.#path) {
            throw new HttpError(
                409,
                `The store folder of ${this.module} moved: restart Pi Pocket.`,
            );
        }

        for (const file of [path, `${path}-wal`, `${path}-shm`]) {
            noLink(file);
        }

        const db = await openNodeSqliteDatabase(path);

        try {
            chmodSync(path, 0o600);

            const quota = new QuotaGuard(
                db,
                quotaBytesOf(this.#spec?.quotaMiB, this.#ownerQuota()),
            );

            await quota.backstop();
            await db.exec(`PRAGMA synchronous = ${this.#spec?.durableIntents ? "FULL" : "NORMAL"}`);

            const store = await openStore(sqliteBackend(db), context);
            const host = createHost<Principal>({
                address: PocketServer({}),
                principal: { kind: "server" },
                store,
                onError: (error) =>
                    this.#options.log?.(`The store of ${this.module}: ${describe(error)}`),
            });

            this.#db = db;
            this.#store = store;
            this.opens++;
            this.#unlisten = store.onCommitted(
                (seq) => this.#announce(seq),
                (error) =>
                    this.#options.log?.(`A watch of ${this.module} failed: ${describe(error)}`),
            );
            this.#host = host;
            this.#quota = quota;

            const loaded = await host.load([this.#facet(undefined)], context);

            if (loaded.failed.length > 0) {
                throw loaded.failed[0]!.error;
            }

            await this.#probe(undefined);

            // In the same try: a store whose intents were not decided closes again, and the next open decides them.
            this.journal.reset();
            this.lastReconcile = await this.journal.reconcile();
            this.blocked = this.lastReconcile.blocked;
        } catch (error) {
            await this.#closeFiles();

            throw error;
        }
    }

    /**
     * Serves `spec`'s tables (exclusive turn). A version that goes up first gets `snapshot()` (the pre-migration
     * snapshot) and then the eager probe; a probe that fails puts the snapshot back and serves the spec before.
     */
    async bind(
        spec: CheckedStoreSpec,
        snapshot: () => Promise<{ id: string; file: string }>,
    ): Promise<{ snapshotId?: string }> {
        await this.openFiles();

        const store = this.chord();
        let migrates = false;

        for (const def of spec.tables) {
            const recorded = store.table(this.#sqlName(def.name))?.version;

            if (recorded !== undefined && recorded > def.version) {
                throw new HttpError(
                    409,
                    `The store of ${this.module} has version ${recorded} of table ${def.name}, newer than this version's ${def.version}. Restore a snapshot from before the migration, or use the newer version.`,
                );
            }

            migrates ||= recorded !== undefined && recorded < def.version;
        }

        const taken = migrates ? await snapshot() : undefined;
        const before = this.#spec;

        try {
            await this.#serve(spec);
        } catch (error) {
            const why = describe(error);

            this.#options.log?.(`The store of ${this.module} did not take the new version: ${why}`);

            if (taken === undefined) {
                await this.#serve(before).catch(() => {});

                throw new HttpError(
                    409,
                    `The store of ${this.module} refused this version: ${why}`,
                );
            }

            try {
                await this.swapIn(taken.file, before);
            } catch (back) {
                throw new MigrationFailed(
                    500,
                    `The migration of the store of ${this.module} failed (${why}), and the store did not go back to snapshot ${taken.id}: ${describe(back)}`,
                );
            }

            throw new MigrationFailed(
                409,
                `The migration of the store of ${this.module} failed, and the store is back as it was before it: ${why}`,
            );
        }

        return taken === undefined ? {} : { snapshotId: taken.id };
    }

    /**
     * Puts the file `file` in the store's place (exclusive turn): closes the store, removes the `-wal` and `-shm`
     * files, copies the file over and syncs it, opens it again, reconciles its intents, and serves `spec`.
     */
    async swapIn(file: string, spec: CheckedStoreSpec | undefined): Promise<ReconcileReport> {
        const path = this.#path;

        await this.#closeFiles();

        const temporary = join(dirname(path), `.restore-${process.pid}-${Date.now()}.sqlite`);

        try {
            copyFileSync(file, temporary);
            syncFile(temporary);
            rmSync(`${path}-wal`, { force: true });
            rmSync(`${path}-shm`, { force: true });
            renameSync(temporary, path);
            syncFile(dirname(path));
        } finally {
            rmSync(temporary, { force: true });
        }

        this.#spec = spec;
        await this.openFiles();

        if (spec !== undefined) {
            await this.#serve(spec);
        }

        this.#announce(this.lastSeq);

        return (
            this.lastReconcile ?? {
                rolledForwardOps: [],
                alreadyAppliedOps: [],
                skippedAgedOutOps: [],
            }
        );
    }

    /** Serves `spec`'s tables again (exclusive turn), with no snapshot: a change that did not migrate is taken back. */
    async serve(spec: CheckedStoreSpec): Promise<void> {
        await this.openFiles();
        await this.#serve(spec);
    }

    /**
     * A store Chord stopped (`storage_failed`, as `SQLITE_FULL` does) opens again, and so does one that an open left
     * closed (a reconcile that failed) while it has a spec to serve. It reconciles its intents before it serves the
     * spec (`openFiles`); when that fails, it stays closed, and the next call tries again. A store closed on purpose
     * (`close`) has no spec and stays closed.
     */
    async reopenIfStopped(): Promise<boolean> {
        if (!this.#stopped()) {
            return false;
        }

        return this.gate.exclusive(async () => {
            if (!this.#stopped()) {
                return false;
            }

            const spec = this.#spec;

            this.#options.log?.(`The store of ${this.module} stopped; Pi Pocket opens it again.`);
            await this.#closeFiles();

            try {
                await this.openFiles();

                const check = await this.#db?.get<{ integrity_check: string }>(
                    "PRAGMA quick_check",
                );

                if (check?.integrity_check !== "ok") {
                    this.#options.log?.(
                        `The store of ${this.module} reopened with integrity: ${String(check?.integrity_check)}`,
                    );
                }

                if (spec !== undefined) {
                    await this.#serve(spec);
                }
            } catch (error) {
                // Closed with its spec kept: the next call opens it again.
                await this.#closeFiles();
                this.#spec = spec;

                throw error;
            }

            return true;
        });
    }

    /** Whether the store must open again: Chord stopped it, or an open failed while it had a spec to serve. */
    #stopped(): boolean {
        if (this.#store === undefined) {
            return this.#spec !== undefined;
        }

        try {
            this.#store.assertUsable();

            return false;
        } catch {
            return true;
        }
    }

    /**
     * The owner retries or discards a quarantined intent, or discards a waiting one (exclusive turn, store open):
     * `IntentJournal.settleQuarantined`.
     */
    async settleQuarantined(
        op: string,
        action: "retry" | "discard",
    ): Promise<ReconcileReport | undefined> {
        const report = await this.journal.settleQuarantined(op, action);

        if (report !== undefined) {
            this.lastReconcile = report;
            this.blocked = report.blocked;
        }

        return report;
    }

    /** The owner changed the quota. */
    async setQuota(): Promise<void> {
        await this.#quota?.backstop(quotaBytesOf(this.#spec?.quotaMiB, this.#ownerQuota()));
    }

    /**
     * One quota-checked Chord transaction over the live object. `estimate()` is read after `work` staged its writes.
     * A `SQLITE_FULL` that slips past the check stops the store: it opens again and the caller gets 507.
     */
    async transaction<T>(
        work: (tx: Tx, live: LiveObject) => Promise<T>,
        estimate: () => number,
        ctx = context,
    ): Promise<T> {
        try {
            const live = this.live();

            return await live.self.tx(async (tx) => {
                const result = await work(tx, live);

                await this.#quota!.admit(this.lastSeq, estimate());

                return result;
            }, ctx);
        } catch (error) {
            if (error instanceof StoreQuotaError || !isStorageFull(error)) {
                throw error;
            }

            throw new StoreQuotaError(
                `The store of ${this.module} reached its quota during a commit; the commit was not saved.`,
            );
        }
    }

    /** The bytes the store's data takes. */
    async usedBytes(): Promise<number> {
        return this.#quota === undefined ? 0 : this.#quota.used(this.lastSeq);
    }

    /** Closes the store. The entry stays the only one of its file: it can open it again. */
    async close(): Promise<void> {
        await this.#closeFiles();
        this.#spec = undefined;
    }

    async #serve(spec: CheckedStoreSpec | undefined): Promise<void> {
        const host = this.#host;

        if (host === undefined) {
            throw new HttpError(503, `The store of ${this.module} is not open.`);
        }

        await this.#db?.exec(`PRAGMA synchronous = ${spec?.durableIntents ? "FULL" : "NORMAL"}`);

        const report = await host.reload([this.#facet(spec)], context);

        if (report.failed.length > 0) {
            throw report.failed[0]!.error;
        }

        await this.#probe(spec);
        this.#spec = spec;
        await this.#quota?.backstop(quotaBytesOf(spec?.quotaMiB, this.#ownerQuota()));
    }

    /** The eager probe: Chord activates the object now (and runs its migrations), then every version must match. */
    async #probe(spec: CheckedStoreSpec | undefined): Promise<void> {
        const api = (await this.#host!.get(this.#contract, {}, context)) as unknown as {
            probe(args: object, ctx: typeof context): Promise<number>;
        };

        await api.probe({}, context);

        for (const def of spec?.tables ?? []) {
            const record = this.#store!.table(this.#sqlName(def.name));

            if (record?.version !== def.version || record.state !== "ready") {
                throw new Error(
                    `table ${def.name} is at version ${String(record?.version)} (${String(record?.state)}), not ${def.version}`,
                );
            }
        }
    }

    #facet(spec: CheckedStoreSpec | undefined) {
        return {
            name: PLUGIN,
            facet: defineFacet((h) => {
                h.serve(this.#contract, (_params: unknown, self: StoreSelf) => {
                    const reserved: ReservedTables = {
                        intents: self.table(IntentsTable),
                        applied: self.table(AppliedOpsTable),
                        quarantined: self.table(QuarantinedIntentsTable),
                    };
                    const tables = new Map<
                        string,
                        LiveObject["tables"] extends ReadonlyMap<string, infer V> ? V : never
                    >();

                    for (const def of spec?.tables ?? []) {
                        tables.set(def.name, {
                            def,
                            table: self.table(def) as Table<never, never>,
                        });
                    }

                    const candidate: LiveObject = { self, tables, reserved };

                    // A reload stages the factory against a recording `self`: only a live attempt becomes the store's.
                    self.onLive(() => {
                        this.#live = candidate;
                    });

                    return {
                        probe: async () => {
                            this.#live = candidate;

                            return this.#store?.lastSeq ?? 0;
                        },
                    };
                });
            }),
        };
    }

    async #reservedTx<T>(work: (tx: Tx, tables: ReservedTables) => Promise<T>): Promise<T> {
        const live = this.live();

        return live.self.tx((tx) => work(tx, live.reserved), context);
    }

    async #closeFiles(): Promise<void> {
        const host = this.#host;
        const store = this.#store;

        this.#unlisten?.();
        this.#unlisten = undefined;
        this.#host = undefined;
        this.#store = undefined;
        this.#db = undefined;
        this.#live = undefined;
        this.#quota = undefined;
        await host?.close(context).catch(() => {});
        await store?.close(context).catch(() => {});
    }

    #sqlName(table: string): string {
        return `${ownedStoreObject(this.module)}:${table}`;
    }

    #ownerQuota(): number | undefined {
        return this.#options.ownerQuotaMiB?.(this.module);
    }
}

function syncFile(path: string): void {
    let fd: number | undefined;

    try {
        fd = openSync(path, "r");
        fsyncSync(fd);
    } catch {
        // A folder cannot be synced on every system (Windows): the rename is still atomic.
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

/** Every store of the app, one entry per module and one module per file. */
export class OwnedStoreRegistry {
    readonly options: RegistryOptions;
    readonly #entries = new Map<string, StoreEntry>();
    /** Canonical store paths, by the module that holds each. */
    readonly #paths = new Map<string, string>();

    constructor(options: RegistryOptions) {
        this.options = options;
    }

    get(module: string): StoreEntry | undefined {
        return this.#entries.get(module);
    }

    /** The entry of `module` (not opened). A second module on the same file is refused when it opens. */
    entry(module: string): StoreEntry {
        let entry = this.#entries.get(module);

        if (entry === undefined) {
            const path = prepareStoreFolder(this.options.dataDir, module);
            const holder = this.#paths.get(path);

            if (holder !== undefined && holder !== module) {
                throw new HttpError(
                    409,
                    `${module} and ${holder} name the same store file: only one writer may open it.`,
                );
            }

            entry = new StoreEntry(module, this.options, path);
            this.#paths.set(path, module);
            this.#entries.set(module, entry);
        }

        return entry;
    }

    modules(): string[] {
        return [...this.#entries.keys()];
    }

    async closeAll(): Promise<void> {
        await Promise.allSettled([...this.#entries.values()].map((entry) => entry.close()));
    }
}
