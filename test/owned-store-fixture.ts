// A data folder with Pi Durable and the owned-store layers, as the app wires them, for the owned-store tests.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { OwnedQueryDef, OwnedStore, OwnedStoreSpec } from "../src/server/api/owned-store.ts";
import { checkStoreSpec, ownedStoreHandle } from "../src/server/owned-store.ts";
import { DurableBarrier, IntentOps, type JournalPause } from "../src/server/owned-store-intents.ts";
import { OwnedStoreRecovery } from "../src/server/owned-store-recovery.ts";
import {
    OwnedStoreRegistry,
    type CheckedStoreSpec,
    type StoreEntry,
} from "../src/server/owned-store-registry.ts";
import {
    OwnedStoreSnapshots,
    sealKey,
    type SnapshotWorker,
} from "../src/server/owned-store-snapshot.ts";

export { context };

export interface Fixture {
    readonly dataDir: string;
    readonly harness: Harness;
    readonly barrier: DurableBarrier;
    readonly registry: OwnedStoreRegistry;
    readonly snapshots: OwnedStoreSnapshots;
    readonly recovery: OwnedStoreRecovery;
    ownerQuotaMiB: number | undefined;
    /** Serves `spec` as a new module version does (fenced, with a pre-migration snapshot). */
    bind(spec: CheckedStoreSpec): Promise<StoreEntry>;
    /** The handle a module version gets. */
    handle<Q extends Record<string, OwnedQueryDef>>(spec: CheckedStoreSpec): OwnedStore<Q>;
    /** Closes the stores, as a stop or a crash would leave them, and opens new layers on the same files. */
    restart(): Promise<void>;
    close(): Promise<void>;
}

export function spec<Q extends Record<string, OwnedQueryDef>>(
    module: string,
    declared: Omit<OwnedStoreSpec<Q>, "optIn" | "purpose">,
): CheckedStoreSpec {
    return checkStoreSpec(module, { optIn: true, purpose: "Test rows.", ...declared });
}

export async function openFixture(
    options: {
        readonly pause?: (point: JournalPause, op: string) => Promise<void>;
        readonly worker?: SnapshotWorker;
    } = {},
): Promise<Fixture> {
    const dataDir = mkdtempSync(join(tmpdir(), "pocket-owned-"));
    const db = await openNodeSqliteDatabase(join(dataDir, "pocket.sqlite"));
    const storage = await SqliteStorage.open(db);
    const harness = await Harness.open(
        storage,
        { models: { getAuth: () => undefined } as never, registry: createRegistry() },
        context,
    );
    const barrier = new DurableBarrier(() => db, { delayMs: 10 });
    const ops = new IntentOps();
    const specs = new Map<string, CheckedStoreSpec>();

    const layers = () => {
        const registry = new OwnedStoreRegistry({
            dataDir,
            durable: { harness: async () => harness },
            barrier,
            ops,
            ownerQuotaMiB: () => fixture.ownerQuotaMiB,
            pause: options.pause,
        });
        const snapshots = new OwnedStoreSnapshots({
            dataDir,
            key: sealKey(dataDir),
            barrier,
            ...(options.worker && { worker: options.worker }),
        });
        const recovery = new OwnedStoreRecovery(registry, snapshots, (module) => specs.get(module));

        return { registry, snapshots, recovery };
    };

    const fixture: Fixture = {
        dataDir,
        harness,
        barrier,
        ...layers(),
        ownerQuotaMiB: undefined,
        async bind(checked) {
            const entry = fixture.registry.entry(checked.module);

            await entry.gate.exclusive(() =>
                entry.bind(checked, () => fixture.snapshots.take(entry)),
            );
            specs.set(checked.module, checked);

            return entry;
        },
        handle(checked) {
            return ownedStoreHandle({
                module: checked.module,
                spec: checked,
                ready: async () => fixture.registry.entry(checked.module),
                disposers: new Set(),
                disposed: false,
                quotaBytes: () => fixture.registry.entry(checked.module).quotaBytes,
            });
        },
        async restart() {
            await fixture.registry.closeAll();
            specs.clear();
            Object.assign(fixture, layers());
        },
        async close() {
            await fixture.registry.closeAll();
            await barrier.close();
            await harness.close(context);
            await storage.close(context);
            rmSync(dataDir, { recursive: true, force: true });
        },
    };

    return fixture;
}
