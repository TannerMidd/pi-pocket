/**
 * `web.store(...)`, an extension's own SQLite store (Tier B, depth Track 2), and the app's service behind it.
 * `extension-web.ts` calls `registerOwnedStoreOnWeb` for each module version only while the `ownedStores` depth flag is
 * on, and `app.ts` calls `createOwnedStores` once at start under the same flag.
 *
 * Each module version that calls `web.store(spec)` gets a binding. A version loaded at once (a start, a saved drop-in)
 * starts its binding once it is live (the loader's `onLoadPublish`), never while it loads: a version that fails a later
 * check leaves the store to the version before. Its tables are then served, and a version that raises a table version
 * first gets a fenced snapshot and the eager probe. A staged version (`part.staged`) waits for the loader's
 * `onBeforeStageActivate` hook, which runs after the tab's trial: it binds the version before its files go live and
 * refuses the change when that fails; the snapshot id goes into the applied change (`extraDigests`), and its Undo puts
 * the snapshot back before the old version binds. From that hook until the change goes live or is taken back, the
 * migration fence (`StoreEntry.fence`) holds every call of the version before, so that the rollback loses no write.
 * Until the hook, a staged version's own calls are refused: nothing of it may touch the store before its trial passed.
 */
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    ownedStoreObject,
    type OwnedQueryDef,
    type OwnedStore,
    type OwnedStoreSpec,
    type StoreOpLedgerDoc,
} from "./api/owned-store.ts";
import type { PocketApp } from "./app.ts";
import { checkDropInStore, dropInStoreLines } from "./dropin-store-review.ts";
import { bindDataWeb } from "./data-web.ts";
import { describe, HttpError } from "./errors.ts";
import type { DepthWebPart, WebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import type { LoaderHook, StageEvent } from "./loader-hooks.ts";
import { npmHooks } from "./npm-hooks.ts";
import { STORE_PART_KEY, storeReviewHook } from "./npm-store-review.ts";
import { checkStoreSpec, ownedStoreHandle, type StoreBindingLike } from "./owned-store.ts";
import {
    STORE_HOOK,
    storedVersions,
    undoRestoresStore,
    undoStoreLines,
} from "./owned-store-disclosure.ts";
import { storeMirrorDoc, storeOpLedgerDoc } from "./owned-store-docs.ts";
import {
    DurableBarrier,
    IntentOps,
    type DurableSide,
    type JournalPause,
    type StorePause,
} from "./owned-store-intents.ts";
import { storeFile, storeFolder, storesFolder } from "./owned-store-paths.ts";
import { HARD_CAP_MIB, quotaBytesOf } from "./owned-store-quota.ts";
import { OwnedStoreRecovery } from "./owned-store-recovery.ts";
import {
    MigrationFailed,
    OwnedStoreRegistry,
    type CheckedStoreSpec,
    type StoreEntry,
} from "./owned-store-registry.ts";
import { OwnedStoreSnapshots, sealKey } from "./owned-store-snapshot.ts";

/** The name of this track's loader and npm hooks. */
const HOOK = STORE_HOOK;

/** One module version's store. */
export class StoreBinding implements StoreBindingLike {
    readonly module: string;
    readonly file: string;
    readonly spec: CheckedStoreSpec;
    readonly part: WebPart;
    readonly disposers = new Set<() => void>();
    disposed = false;
    /** The pre-migration snapshot this version's bind took, if it migrated. */
    snapshotId: string | undefined;
    /** A staged version whose change has not bound it yet: only that change starts its store. */
    waiting = false;
    readonly #service: OwnedStoresService;
    readonly #begun = Promise.withResolvers<void>();
    #ready: Promise<StoreEntry> | undefined;

    constructor(service: OwnedStoresService, seam: DepthWebPart, spec: CheckedStoreSpec) {
        this.#service = service;
        this.module = seam.module;
        this.file = seam.file;
        this.part = seam.part;
        this.spec = spec;
    }

    get started(): boolean {
        return this.#ready !== undefined;
    }

    /**
     * Starts the bind (once): `run` (a staged change's), or the service's own. When the service's own bind fails before
     * its pre-migration snapshot (an open, the disk), the next call binds again. A failed migration (`MigrationFailed`)
     * keeps its error until the module loads again: each new bind would take one more snapshot and fail the same way.
     * A staged change's bind that fails refuses its change, and nothing binds it again.
     */
    start(run?: () => Promise<StoreEntry>): Promise<StoreEntry> {
        if (this.#ready === undefined) {
            this.waiting = false;

            const ready = run === undefined ? this.#service.bind(this) : run();

            this.#ready = ready;
            ready.catch((error: unknown) => {
                this.#service.log(`The store of ${this.module} was not opened: ${describe(error)}`);

                if (
                    run === undefined &&
                    this.#ready === ready &&
                    !(error instanceof MigrationFailed)
                ) {
                    this.#ready = undefined;
                }
            });
            this.#begun.resolve();
        }

        return this.#ready;
    }

    /** The store once this version is bound. A staged version waits for its change (a watch it set up meanwhile). */
    ready(): Promise<StoreEntry> {
        if (this.waiting) {
            return this.#begun.promise.then(() => this.#ready ?? this.start());
        }

        return this.start();
    }

    quotaBytes(): number {
        return quotaBytesOf(this.spec.quotaMiB, this.#service.ownerQuotaMiB(this.module));
    }

    dispose(): void {
        this.disposed = true;

        for (const dispose of [...this.disposers]) {
            dispose();
        }
    }
}

/** `OwnedStores.state`. */
export interface OwnedStoreState {
    readonly ledger: StoreOpLedgerDoc;
    /** `pocket.store-mirror.<module>`, the target of `kv.patch`. */
    readonly mirror: {
        readonly namespaces: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
    };
    readonly pendingIntents: readonly { readonly op: string; readonly opSeq: number }[];
    readonly quarantinedIntents: readonly {
        readonly op: string;
        readonly opSeq: number;
        readonly reason: string;
    }[];
    /** Ops of `_pocket_applied_ops`, by `opSeq`. */
    readonly appliedOps: readonly string[];
    readonly tableVersions: Readonly<Record<string, number>>;
}

/** The app's owned stores (`app.depth.ownedStores`). */
export interface OwnedStores {
    readonly registry: OwnedStoreRegistry;
    readonly snapshots: OwnedStoreSnapshots;
    readonly recovery: OwnedStoreRecovery;
    /** The executors of `withDurable` ops: the knots and records tracks register theirs here. */
    readonly ops: IntentOps;
    /** The binding of the module's live version, if it has a store. */
    liveBinding(module: string): StoreBinding | undefined;
    ownerQuotaMiB(module: string): number | undefined;
    setOwnerQuota(module: string, quotaMiB: number | undefined): Promise<void>;
    /** What a module's store holds, read by the host only (also while the module is off). For the owner and tests. */
    state(module: string): Promise<OwnedStoreState>;
    /** Holds the protocol of `module` at `point` until `pause` settles. Returns how to take it out. For tests. */
    pauseAt(
        module: string,
        point: JournalPause,
        pause: (at: StorePause) => Promise<void> | void,
    ): () => void;
    /** Drops the ledger pins of a snapshot: it then counts as a backup from elsewhere. For tests. */
    forgetPins(module: string, snapshotId: string): Promise<void>;
    /** Resolves once the start's reconcile of stores with leftover intents is done. */
    readonly swept: Promise<void>;
    /** The server stops: close every store. */
    close(): Promise<void>;
}

class OwnedStoresService implements OwnedStores {
    readonly registry: OwnedStoreRegistry;
    readonly snapshots: OwnedStoreSnapshots;
    readonly recovery: OwnedStoreRecovery;
    readonly ops = new IntentOps();
    readonly #app: PocketApp;
    readonly #barrier: DurableBarrier;
    readonly #unhook: (() => void)[] = [];
    readonly #bindings = new Map<string, Set<StoreBinding>>();
    /** Staged versions that wait for `onBeforeStageActivate`, by module. */
    readonly #staged = new Map<string, StoreBinding>();
    /**
     * The staged version whose change goes live now, by module: `extraDigests` keeps its snapshot, for that change
     * only. Each `onBeforeStageActivate` and each rollback clears it: a change that failed leaves no snapshot behind.
     */
    readonly #activating = new Map<
        string,
        { binding: StoreBinding; change: StageEvent["change"] }
    >();
    readonly #pauses = new Map<string, Set<(at: StorePause) => Promise<void> | void>>();
    /** The migration fence of the change that goes live now, by module (`StoreEntry.fence`). */
    readonly #fences = new Map<string, { owner: object; release: () => void }>();
    readonly #durable: DurableSide;
    readonly swept: Promise<void>;
    #closed = false;

    constructor(app: PocketApp) {
        this.#app = app;

        const log = (line: string) => this.log(line);
        const durable: DurableSide = {
            harness: () =>
                new Promise((resolve, reject) => {
                    const look = () => {
                        // Set once `Harness.open` resolved; modules load before that.
                        const harness = (app as { harness?: PocketApp["harness"] }).harness;

                        if (harness !== undefined) {
                            resolve(harness);
                        } else if (this.#closed) {
                            reject(new HttpError(503, "Pi Pocket is stopping."));
                        } else {
                            setTimeout(look, 100).unref?.();
                        }
                    };

                    look();
                }),
        };

        const pause = async (point: JournalPause, at: StorePause) => {
            for (const each of [...(this.#pauses.get(`${at.module}\n${point}`) ?? [])]) {
                await each(at);
            }
        };

        this.#durable = durable;
        this.#barrier = new DurableBarrier(() => app.sqliteDatabase()?.db, {
            log,
            // The checkpoint runs on a thread of its own: it never holds the event loop (F bug 5).
            path: () => app.sqliteDatabase()?.path,
        });
        this.registry = new OwnedStoreRegistry({
            dataDir: app.dataDir,
            durable,
            barrier: this.#barrier,
            ops: this.ops,
            log,
            ownerQuotaMiB: (module) => this.ownerQuotaMiB(module),
            pause,
        });
        this.snapshots = new OwnedStoreSnapshots({
            dataDir: app.dataDir,
            key: sealKey(app.dataDir),
            barrier: this.#barrier,
            log,
            digest: (module) => specDigest(this.liveBinding(module)?.spec),
            pause,
        });
        this.recovery = new OwnedStoreRecovery(
            this.registry,
            this.snapshots,
            (module) => this.liveBinding(module)?.spec,
        );
        this.#unhook.push(
            app.loaderHooks.register(HOOK, this.#hooks()),
            npmHooks.register(HOOK, storeReviewHook(app.dataDir)),
        );
        this.swept = this.#sweep().catch((error: unknown) =>
            this.log(`Owned stores with leftover intents were not reconciled: ${describe(error)}`),
        );
    }

    /**
     * At start, once Durable is open: each store that holds intents is opened with the host's own object and reconciled,
     * also when its module is off (no module code runs). A store whose module is off closes again.
     */
    async #sweep(): Promise<void> {
        await this.#durable.harness();

        let modules: string[];

        try {
            modules = readdirSync(storesFolder(this.#app.dataDir));
        } catch {
            return;
        }

        for (const module of modules) {
            const rows = this.#readStore(module, (db, table) =>
                db.prepare(`SELECT count(*) AS n FROM ${table("_pocket_intents")}`).get(),
            ) as { n: number } | undefined;

            if (this.#closed || rows === undefined || rows.n === 0) {
                continue;
            }

            const entry = this.registry.entry(module);

            await entry.gate.exclusive(async () => {
                await entry.openFiles();

                if (entry.spec === undefined && !this.#bound(module)) {
                    await entry.close();
                }
            });
        }
    }

    /** Whether a version of `module` declared a store in this process. */
    #bound(module: string): boolean {
        return [...(this.#bindings.get(module) ?? [])].some((binding) => !binding.disposed);
    }

    /** Runs `read` on a read-only connection to the module's store file; undefined without one. */
    #readStore<T>(
        module: string,
        read: (db: DatabaseSync, table: (name: string) => string) => T,
    ): T | undefined {
        let path: string;

        try {
            path = storeFile(this.#app.dataDir, module);
        } catch {
            return undefined;
        }

        if (!existsSync(path)) {
            return undefined;
        }

        const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
        const table = (name: string) =>
            `"${`${ownedStoreObject(module)}:${name}`.replaceAll('"', '""')}"`;

        try {
            return read(db, table);
        } catch {
            return undefined;
        } finally {
            db.close();
        }
    }

    async state(module: string): Promise<OwnedStoreState> {
        await this.swept;

        const harness = await this.#durable.harness();
        const ledger = (await harness.snapshot(storeOpLedgerDoc(module), BACKGROUND_CONTEXT)) ?? {
            lastOpSeq: 0,
            lastDurableSeq: 0,
            recent: [],
            evictedThroughOpSeq: 0,
            pinned: {},
            awaitingPin: {},
        };
        const mirror = await harness.snapshot(storeMirrorDoc(module), BACKGROUND_CONTEXT);
        const rows = <T>(sql: (table: (name: string) => string) => string) =>
            this.#readStore(module, (db, table) => db.prepare(sql(table)).all() as T[]) ?? [];

        return {
            ledger,
            mirror: { namespaces: mirror?.namespaces ?? {} },
            pendingIntents: rows<{ op: string; opSeq: number }>(
                (table) => `SELECT op, opSeq FROM ${table("_pocket_intents")} ORDER BY opSeq, op`,
            ).map(({ op, opSeq }) => ({ op, opSeq: Number(opSeq) })),
            quarantinedIntents: rows<{ op: string; opSeq: number; reason: string }>(
                (table) =>
                    `SELECT op, opSeq, reason FROM ${table("_pocket_quarantined_intents")} ORDER BY opSeq, op`,
            ).map(({ op, opSeq, reason }) => ({ op, opSeq: Number(opSeq), reason })),
            appliedOps: rows<{ op: string }>(
                (table) => `SELECT op FROM ${table("_pocket_applied_ops")} ORDER BY opSeq, op`,
            ).map(({ op }) => op),
            tableVersions: storedVersions(this.#app.dataDir, module),
        };
    }

    pauseAt(
        module: string,
        point: JournalPause,
        pause: (at: StorePause) => Promise<void> | void,
    ): () => void {
        const key = `${module}\n${point}`;
        const set = this.#pauses.get(key) ?? new Set();

        set.add(pause);
        this.#pauses.set(key, set);

        return () => {
            set.delete(pause);
        };
    }

    async forgetPins(module: string, snapshotId: string): Promise<void> {
        await this.registry.entry(module).journal.dropSnapshotPins([snapshotId]);
    }

    log(line: string): void {
        this.#app.log(line);
    }

    /** A drop-in opens only the store that its files declare literally (what its card showed). */
    checkDropIn(seam: DepthWebPart, spec: CheckedStoreSpec): void {
        checkDropInStore(this.#app.dataDir, seam, spec);
    }

    declare(seam: DepthWebPart, spec: CheckedStoreSpec): StoreBinding {
        const binding = new StoreBinding(this, seam, spec);
        const all = this.#bindings.get(binding.module) ?? new Set();

        all.add(binding);
        this.#bindings.set(binding.module, all);
        seam.part.depth.set(STORE_PART_KEY, binding);

        // Nothing binds while the version loads: a version that fails a later check leaves the store as it was.
        binding.waiting = true;

        if (seam.part.staged !== undefined) {
            this.#staged.set(binding.module, binding);
        }

        return binding;
    }

    disposed(binding: StoreBinding): void {
        binding.dispose();
        this.#bindings.get(binding.module)?.delete(binding);

        if (this.#staged.get(binding.module) === binding) {
            this.#staged.delete(binding.module);
        }

        // A change whose version went away without a rollback or a publication: nothing holds the store any more.
        if (this.#fences.get(binding.module)?.owner === binding) {
            this.#release(binding.module);
        }
    }

    /** Holds the calls of every version of `module` but `owner` until the change goes live or is taken back. */
    #fence(module: string, owner: object): () => void {
        const release = this.registry.entry(module).fence(owner);
        const fence = { owner, release };

        this.#fences.get(module)?.release();
        this.#fences.set(module, fence);

        return () => {
            if (this.#fences.get(module) === fence) {
                this.#fences.delete(module);
            }

            release();
        };
    }

    /**
     * A staged change went live: its fence goes. An Undo that put a snapshot back no longer needs it kept, but only
     * now: an Undo that is taken back leaves the change it would undo, and that one's Undo needs the snapshot.
     */
    #published(stage: StageEvent): void {
        this.#release(stage.module);

        if (stage.change.undo && undoRestoresStore(stage.change)) {
            this.snapshots.protect(stage.module, undefined);
        }
    }

    #release(module: string): void {
        const fence = this.#fences.get(module);

        this.#fences.delete(module);
        fence?.release();
    }

    liveBinding(module: string): StoreBinding | undefined {
        for (const binding of this.#bindings.get(module) ?? []) {
            if (!binding.disposed && this.#app.webs.live(binding.file) === binding.part) {
                return binding;
            }
        }

        return undefined;
    }

    /** Serves `binding`'s spec, in the store's exclusive turn. */
    async bind(binding: StoreBinding): Promise<StoreEntry> {
        if (this.#closed) {
            throw new HttpError(503, "Pi Pocket is stopping.");
        }

        const entry = this.registry.entry(binding.module);

        await entry.gate.exclusive(async () => {
            const { snapshotId } = await entry.bind(binding.spec, () => this.snapshots.take(entry));

            binding.snapshotId = snapshotId;
        });

        return entry;
    }

    ownerQuotaMiB(module: string): number | undefined {
        try {
            const value = JSON.parse(
                readFileSync(join(storeFolder(this.#app.dataDir, module), "owner.json"), "utf8"),
            ) as { quotaMiB?: unknown };

            return typeof value.quotaMiB === "number" ? value.quotaMiB : undefined;
        } catch {
            return undefined;
        }
    }

    async setOwnerQuota(module: string, quotaMiB: number | undefined): Promise<void> {
        if (
            quotaMiB !== undefined &&
            (!Number.isInteger(quotaMiB) || quotaMiB < 1 || quotaMiB > HARD_CAP_MIB)
        ) {
            throw new HttpError(400, `A quota is a whole number of MiB from 1 to ${HARD_CAP_MIB}.`);
        }

        const folder = storeFolder(this.#app.dataDir, module);
        const path = join(folder, "owner.json");

        mkdirSync(folder, { recursive: true, mode: 0o700 });
        writeFileSync(`${path}.tmp`, JSON.stringify(quotaMiB === undefined ? {} : { quotaMiB }), {
            mode: 0o600,
        });
        renameSync(`${path}.tmp`, path);

        const entry = this.registry.get(module);

        if (entry?.open) {
            await entry.gate.exclusive(() => entry.setQuota());
        }
    }

    async close(): Promise<void> {
        this.#closed = true;

        for (const unhook of this.#unhook.splice(0)) {
            unhook();
        }

        await this.#barrier.close();
        await this.registry.closeAll();
    }

    #hooks(): LoaderHook {
        return {
            onBeforeStageActivate: async (stage) => {
                // From the snapshot until the change goes live or is taken back, the version before waits.
                const binding = this.#staged.get(stage.module);

                const recorded = stage.change.recorded?.[HOOK]?.snapshotId;

                // No store on either side: nothing to hold.
                if (
                    (binding === undefined || binding.disposed) &&
                    !(stage.change.undo && typeof recorded === "string")
                ) {
                    return this.#beforeActivate(stage);
                }

                const release = this.#fence(stage.module, binding ?? {});

                try {
                    const rollback = await this.#beforeActivate(stage);

                    return async () => {
                        try {
                            await rollback?.();
                        } finally {
                            release();
                        }
                    };
                } catch (error) {
                    release();

                    throw error;
                }
            },
            onLoadPublish: ({ part }) => {
                // A version loaded at once (a start, a save) binds once it is live, not before.
                const binding = part.depth.get(STORE_PART_KEY);

                if (binding instanceof StoreBinding && !binding.started && !binding.disposed) {
                    void binding.start().catch(() => {});
                }
            },
            onAfterStagePublish: (stage) => this.#published(stage),
            onStageWithdraw: (stage) => this.#published(stage),
            // An Undo card says what the Undo does to the store; a new version's, what it declares.
            reviewLines: (stage) =>
                stage.change.undo
                    ? undoStoreLines(stage.module, stage.change)
                    : dropInStoreLines(this.#app.dataDir, stage),
            extraDigests: (stage) => {
                const activating = this.#activating.get(stage.module);

                this.#activating.delete(stage.module);

                // Only the snapshot of the change that goes live: its Undo takes back that change, and no other.
                const binding =
                    activating?.change === stage.change ? activating.binding : undefined;

                if (binding?.snapshotId === undefined) {
                    return undefined;
                }

                // Its Undo needs the snapshot: retention keeps it until another change takes its place.
                this.snapshots.protect(stage.module, binding.snapshotId);

                return { snapshotId: binding.snapshotId };
            },
            onModuleDispose: async ({ module, reason }) => {
                if (reason !== "off" || this.liveBinding(module) !== undefined) {
                    return;
                }

                // Turned off: the file is free again (for the owner's export, restore or removal).
                const entry = this.registry.get(module);

                if (entry !== undefined) {
                    await entry.gate.exclusive(() => entry.close());
                }
            },
        };
    }

    async #beforeActivate(stage: StageEvent): Promise<(() => Promise<void>) | undefined> {
        // What a change before this one left: this change records only its own snapshot.
        this.#activating.delete(stage.module);

        try {
            const rollback = await this.#activate(stage);

            return async () => {
                this.#activating.delete(stage.module);
                await rollback?.();
            };
        } catch (error) {
            this.#activating.delete(stage.module);

            throw error;
        }
    }

    async #activate(stage: StageEvent): Promise<(() => Promise<void>) | undefined> {
        const binding = this.#staged.get(stage.module);

        this.#staged.delete(stage.module);

        const recorded = stage.change.recorded?.[HOOK]?.snapshotId;

        if (binding === undefined && stage.change.undo && typeof recorded === "string") {
            return this.#restoreWithout(stage.module, recorded);
        }

        if (binding === undefined || binding.disposed) {
            return undefined;
        }

        this.#activating.set(stage.module, { binding, change: stage.change });

        const before = this.liveBinding(stage.module)?.spec;
        const entry = this.registry.entry(stage.module);

        if (stage.change.undo && typeof recorded === "string" && !binding.started) {
            // Undo of a change that migrated: the store goes back to the snapshot before it, then the old version binds.
            let previous: { file: string } | undefined;

            await binding.start(() =>
                entry.gate.exclusive(async () => {
                    const { file } = await this.snapshots.verified(stage.module, recorded);

                    await entry.openFiles();
                    // The snapshot it puts back stays while it reads it.
                    previous = await this.snapshots.take(entry, { keep: [recorded] });

                    try {
                        await entry.swapIn(file, binding.spec);
                    } catch (error) {
                        await entry.swapIn(previous.file, before).catch((back: unknown) => {
                            this.log(
                                `The store of ${stage.module} stays as Undo left it: ${describe(back)}`,
                            );
                        });

                        throw error;
                    }

                    return entry;
                }),
            );

            return async () => {
                if (previous !== undefined) {
                    const back = previous.file;

                    await entry.gate.exclusive(() => entry.swapIn(back, before));
                }
            };
        }

        // The change's own bind: when it fails, the change is refused, and no later call binds this version again.
        await binding.start(() => this.bind(binding));

        const snapshotId = binding.snapshotId;

        // No migration: the tables of the version before come back as they were (one that v2 left out, too).
        if (snapshotId === undefined) {
            return () =>
                entry.gate.exclusive(async () => {
                    if (before === undefined) {
                        await entry.close();
                    } else {
                        await entry.serve(before);
                    }
                });
        }

        return async () => {
            const { file } = await this.snapshots.verified(stage.module, snapshotId);

            await entry.gate.exclusive(() => entry.swapIn(file, before));
        };
    }

    /**
     * An Undo that loads no version with a store (the withdrawal of a first activation): the store goes back to the
     * snapshot from before the change, with no module served, and closes. The rollback puts back what it held.
     */
    async #restoreWithout(module: string, snapshotId: string): Promise<() => Promise<void>> {
        const entry = this.registry.entry(module);
        let previous: { file: string } | undefined;

        await entry.gate.exclusive(async () => {
            const { file } = await this.snapshots.verified(module, snapshotId);

            await entry.openFiles();
            previous = await this.snapshots.take(entry, { keep: [snapshotId] });
            await entry.swapIn(file, undefined);
            await entry.close();
        });

        return () =>
            entry.gate.exclusive(async () => {
                await entry.swapIn(previous!.file, undefined);
                await entry.close();
            });
    }
}

/** A digest of what a store spec declares (`manifest.moduleDigest`). */
function specDigest(spec: CheckedStoreSpec | undefined): string {
    if (spec === undefined) {
        return "";
    }

    return createHash("sha256")
        .update(
            JSON.stringify({
                purpose: spec.purpose,
                tables: spec.tables.map((table) => [table.name, table.version]),
                queries: Object.keys(spec.queries).sort(),
                quotaMiB: spec.quotaMiB ?? null,
                durableIntents: spec.durableIntents,
            }),
        )
        .digest("hex");
}

/** Once, when the app opens, with `ownedStores` on. Registers the loader and npm hooks. */
export function createOwnedStores(app: PocketApp): OwnedStores {
    return new OwnedStoresService(app);
}

/** Adds `web.store` to one module version while it loads. */
export function registerOwnedStoreOnWeb(
    web: ExtensionWeb,
    seam: DepthWebPart,
    stores: OwnedStores,
): void {
    const service = stores as OwnedStoresService;

    // The records tier of `web.data` declares with `web.records` (until `ExtensionWebs.stage` tells it `web` itself).
    bindDataWeb(web, seam);

    web.store = <Q extends Record<string, OwnedQueryDef>>(spec: OwnedStoreSpec<Q>) => {
        seam.open("store");

        if (seam.part.depth.has(STORE_PART_KEY)) {
            throw new HttpError(400, "web.store: a module declares one store.");
        }

        const checked = checkStoreSpec(seam.module, spec);

        service.checkDropIn(seam, checked);

        const binding = service.declare(seam, checked);

        web.onDispose(() => service.disposed(binding));

        return ownedStoreHandle<Q>(binding, (line) => service.log(line)) as OwnedStore<Q>;
    };
}
