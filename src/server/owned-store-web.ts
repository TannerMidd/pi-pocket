/**
 * `web.store(...)`, an extension's own SQLite store (Tier B, depth Track 2), and the app's service behind it.
 * `extension-web.ts` calls `registerOwnedStoreOnWeb` for each module version only while the `ownedStores` depth flag is
 * on, and `app.ts` calls `createOwnedStores` once at start under the same flag.
 *
 * Each module version that calls `web.store(spec)` gets a binding. A version loaded at once (a start, a saved drop-in)
 * starts its binding right after its setup: its tables are served, and a version that raises a table version first
 * gets a fenced snapshot and the eager probe. A staged version (`part.staged`) waits for the loader's
 * `onBeforeStageActivate` hook, which binds it before its files go live and refuses the change when that fails; the
 * snapshot id goes into the applied change (`extraDigests`), and its Undo puts the snapshot back before the old version
 * binds. A binding that nobody started (a group change) starts on the handle's first use.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OwnedQueryDef, OwnedStore, OwnedStoreSpec } from "./api/owned-store.ts";
import type { PocketApp } from "./app.ts";
import { describe, HttpError } from "./errors.ts";
import type { DepthWebPart, WebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import type { LoaderHook, StageEvent } from "./loader-hooks.ts";
import { npmHooks } from "./npm-hooks.ts";
import { STORE_PART_KEY, storeReviewHook } from "./npm-store-review.ts";
import { checkStoreSpec, ownedStoreHandle, type StoreBindingLike } from "./owned-store.ts";
import { DurableBarrier, IntentOps, type DurableSide } from "./owned-store-intents.ts";
import { storeFolder } from "./owned-store-paths.ts";
import { HARD_CAP_MIB, quotaBytesOf } from "./owned-store-quota.ts";
import { OwnedStoreRecovery } from "./owned-store-recovery.ts";
import {
    OwnedStoreRegistry,
    type CheckedStoreSpec,
    type StoreEntry,
} from "./owned-store-registry.ts";
import { OwnedStoreSnapshots, sealKey } from "./owned-store-snapshot.ts";

/** The name of this track's loader and npm hooks. */
const HOOK = "owned-stores";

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
    readonly #service: OwnedStoresService;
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

    /** Starts the bind (once): `run`, or the service's own. */
    start(run?: () => Promise<StoreEntry>): Promise<StoreEntry> {
        if (this.#ready === undefined) {
            this.#ready = run === undefined ? this.#service.bind(this) : run();
            this.#ready.catch((error: unknown) =>
                this.#service.log(`The store of ${this.module} was not opened: ${describe(error)}`),
            );
        }

        return this.#ready;
    }

    ready(): Promise<StoreEntry> {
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
    /** The staged version whose change goes live now, by module: `extraDigests` keeps its snapshot. */
    readonly #activating = new Map<string, StoreBinding>();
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

        this.#barrier = new DurableBarrier(() => app.sqliteDatabase()?.db, { log });
        this.registry = new OwnedStoreRegistry({
            dataDir: app.dataDir,
            durable,
            barrier: this.#barrier,
            ops: this.ops,
            log,
            ownerQuotaMiB: (module) => this.ownerQuotaMiB(module),
        });
        this.snapshots = new OwnedStoreSnapshots({
            dataDir: app.dataDir,
            key: sealKey(app.dataDir),
            barrier: this.#barrier,
            log,
            digest: (module) => specDigest(this.liveBinding(module)?.spec),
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
    }

    log(line: string): void {
        this.#app.log(line);
    }

    declare(seam: DepthWebPart, spec: CheckedStoreSpec): StoreBinding {
        const binding = new StoreBinding(this, seam, spec);
        const all = this.#bindings.get(binding.module) ?? new Set();

        all.add(binding);
        this.#bindings.set(binding.module, all);
        seam.part.depth.set(STORE_PART_KEY, binding);

        if (seam.part.staged === undefined) {
            void binding.start().catch(() => {});
        } else {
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
            onBeforeStageActivate: (stage) => this.#beforeActivate(stage),
            extraDigests: (stage) => {
                const binding = this.#activating.get(stage.module);

                this.#activating.delete(stage.module);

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
        const binding = this.#staged.get(stage.module);

        this.#staged.delete(stage.module);

        if (binding === undefined || binding.disposed) {
            return undefined;
        }

        this.#activating.set(stage.module, binding);

        const before = this.liveBinding(stage.module)?.spec;
        const recorded = stage.change.recorded?.[HOOK]?.snapshotId;
        const entry = this.registry.entry(stage.module);

        if (stage.change.undo && typeof recorded === "string" && !binding.started) {
            // Undo of a change that migrated: the store goes back to the snapshot before it, then the old version binds.
            let previous: { file: string } | undefined;

            await binding.start(() =>
                entry.gate.exclusive(async () => {
                    const { file } = await this.snapshots.verified(stage.module, recorded);

                    await entry.openFiles();
                    previous = await this.snapshots.take(entry);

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
            this.snapshots.protect(stage.module, undefined);

            return async () => {
                if (previous !== undefined) {
                    const back = previous.file;

                    await entry.gate.exclusive(() => entry.swapIn(back, before));
                }
            };
        }

        await binding.ready();

        const snapshotId = binding.snapshotId;

        if (snapshotId === undefined) {
            return undefined;
        }

        return async () => {
            const { file } = await this.snapshots.verified(stage.module, snapshotId);

            await entry.gate.exclusive(() => entry.swapIn(file, before));
        };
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

    web.store = <Q extends Record<string, OwnedQueryDef>>(spec: OwnedStoreSpec<Q>) => {
        seam.open("store");

        if (seam.part.depth.has(STORE_PART_KEY)) {
            throw new HttpError(400, "web.store: a module declares one store.");
        }

        const binding = service.declare(seam, checkStoreSpec(seam.module, spec));

        web.onDispose(() => service.disposed(binding));

        return ownedStoreHandle<Q>(binding, (line) => service.log(line)) as OwnedStore<Q>;
    };
}
