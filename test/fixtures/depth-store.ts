// The owned-store drop-in of the Tier B acceptance tests (Track 2), and the calls that the tests make on it. `events.ts`
// keeps an event log in its own store. The Durable side of each `withDurable` is a `kv.patch` of the store mirror by
// default: it is idempotent, so the tests count applies through the ledger (`lastDurableSeq` goes up by exactly 1 for
// each applied op). The `record` variant adds a row to a Tier A log instead, where a second apply adds a second row; it
// needs Track 1's records executor.
import assert from "node:assert/strict";
import type {
    OwnedStoreRestoreResult,
    OwnedStoreSnapshotManifest,
} from "../../src/server/api/owned-store.ts";
import { type DepthWorld, OWNED_STORES_SEAM, type OwnedStoresSeam, seamOf } from "./depth-kit.ts";
import type { TestContext } from "node:test";

export const STORE_FILE = "events.ts";
export const STORE_MODULE = "events";

/** v1 (`id`, `project`, `at`, `body`). v2 adds `label`: `fails` makes its data step throw on the 180th row. */
export function eventsModule({
    version = 1,
    fails = false,
    marker,
}: { version?: 1 | 2; fails?: boolean; marker?: string } = {}): string {
    const v2 =
        version === 1
            ? ""
            : `
let seen = 0;
const EventsV2 = evolveTable(EventsV1, (t: any) =>
    t.add("label", opt(str())).rows((row: any) => {
        seen++;
        ${fails ? 'if (seen === 180) throw new Error("migration step fails on row 180");' : ""}
        return { label: "v2:" + row.id };
    }),
);`;
    const events = version === 1 ? "EventsV1" : "EventsV2";

    return `import { eq, evolveTable, obj, opt, query, str, int, table } from "pi-pocket/store";
${marker === undefined ? "" : `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");`}

const EventsV1 = table("events", {
    version: 1,
    columns: { id: str(), project: str(), at: int(), body: str() },
    key: ["id"],
    indexes: { by_project_at: ["project", "at", "id"] },
});
${v2}

export default (_host: any, web: any) => {
    const Events: any = ${events};
    const log = web.records("log", { versions: [{ version: 1, fields: { op: "string" } }], scope: "app" });
    const store = web.store({
        optIn: true,
        purpose: "Test events for the depth acceptance tests.",
        tables: [Events],
        queries: {
            ofProject: {
                table: Events,
                args: obj({ project: str() }),
                build: ({ project }: any) => query(Events).where((e: any) => eq(e.project, project)),
            },
        },
        durableIntents: true,
    });
    const row = (id: string, pad = 0) => ({ id, project: "p", at: Date.now(), body: "x".repeat(pad) });

    web.route("GET", "version", () => ({ version: ${version} }));
    web.route("POST", "put", async (request: any) => {
        const { ids, pad } = request.body;

        await store.tx(async (tx: any) => {
            for (const id of ids) {
                tx.put(Events, row(id, pad));
            }
        });

        return { ok: true };
    });
    web.route("POST", "delete", async (request: any) => {
        await store.tx(async (tx: any) => {
            for (const id of request.body.ids) {
                tx.delete(Events, { id });
            }
        });

        return { ok: true };
    });
    web.route("GET", "rows", async () => {
        const rows: any[] = [];

        for await (const each of store.rows(Events, query(Events), undefined, { limit: 10_000 })) {
            rows.push(each);
        }

        return { ids: rows.map((each) => each.id).sort(), labels: rows.map((each) => each.label ?? null) };
    });
    web.route("POST", "durable", async (request: any) => {
        const { ops, record } = request.body;

        // The records executor applies changes to a collection with stored history only: save one row first.
        if (record === true) {
            const { revision, rows } = await log.read(request);

            if (rows.length === 0) {
                await log.save(request, revision, [{ add: { op: "seed" } }]);
            }
        }

        for (const op of ops) {
            await store.withDurable(
                op,
                async (tx: any) => tx.put(Events, row("d-" + op)),
                record === true
                    ? { kind: "record.applyChanges", collection: "log", changes: [{ add: { op } }] }
                    : { kind: "kv.patch", namespace: "ops", patch: { [op]: true } },
            );
        }

        return { ok: true };
    });
    web.route("GET", "log", async (request: any) => {
        const counts: Record<string, number> = {};

        for (const each of (await log.read(request)).rows) {
            if (each.fields.op !== "seed") {
                counts[each.fields.op] = (counts[each.fields.op] ?? 0) + 1;
            }
        }

        return counts;
    });
};
`;
}

/** Turn `events.ts` on; it must load. */
export async function startEvents(
    _t: TestContext,
    world: DepthWorld,
    source = eventsModule(),
): Promise<true> {
    await world.dropIn({ [STORE_FILE]: source }, STORE_FILE);
    assert.equal(world.error(STORE_FILE), undefined, "events.ts loads");

    return true;
}

/** Track 2's test seam of `OwnedStores` (`owned-store-web.ts`). */
export function storeSeam(_t: TestContext, world: DepthWorld): OwnedStoresSeam {
    const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM);

    assert.ok(seam, "OwnedStores has state, pauseAt and forgetPins");

    return seam;
}

export async function ok<T>(reply: Promise<{ status: number; body: T; text: string }>): Promise<T> {
    const { status, body, text } = await reply;

    assert.equal(status, 200, text);

    return body;
}

/** Ops through `withDurable`, one after the other, each with a `kv.patch`. */
export const durable = (world: DepthWorld, ops: readonly string[]) =>
    ok(world.call(`x/${STORE_MODULE}/durable`, { body: { ops } }));

/** The same with `record.applyChanges` (Track 1's records executor): the raw reply. */
export const durableRecord = (world: DepthWorld, ops: readonly string[]) =>
    world.call(`x/${STORE_MODULE}/durable`, { body: { ops, record: true } });

/** How many times the `record` Durable side of each op was applied (the seed row left out). */
export const logCounts = (world: DepthWorld) =>
    ok(world.call<Record<string, number>>(`x/${STORE_MODULE}/log`));

export const rowIds = async (world: DepthWorld) =>
    (await ok(world.call<{ ids: string[]; labels: (string | null)[] }>(`x/${STORE_MODULE}/rows`)))
        .ids;

/** The owner's snapshot route (design §1(b), `http/owned-store-routes.ts`). */
export const snapshot = (world: DepthWorld) =>
    ok(
        world.call<OwnedStoreSnapshotManifest>(`extension-stores/${STORE_MODULE}/snapshot`, {
            body: {},
        }),
    );

/** The owner's restore: a preview gives the confirmation, then the confirmed restore (as record recovery does). */
export async function restore(
    world: DepthWorld,
    snapshotId: string,
): Promise<OwnedStoreRestoreResult> {
    const path = `extension-stores/${STORE_MODULE}/recover`;
    const { confirm } = await ok(world.call<{ confirm: string }>(path, { body: { snapshotId } }));

    return ok(world.call<OwnedStoreRestoreResult>(path, { body: { snapshotId, confirm } }));
}
