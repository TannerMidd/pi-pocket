// Owned stores (Tier B): the migration fence with its eager probe and rollback, the pre-commit quota with its backstop
// reopen, and one writer per store file (depth design §1(b), acceptance test 2).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { eq, evolveTable, int, query, str, table } from "../src/server/api/owned-store-entry.ts";
import { HttpError } from "../src/server/errors.ts";
import { checkStoreModule } from "../src/server/owned-store-paths.ts";
import { context, openFixture, spec } from "./owned-store-fixture.ts";

const EventsV1 = table("events", {
    version: 1,
    columns: { id: str(), project: str(), at: int(), body: str() },
    key: ["id"],
    indexes: { by_project_at: ["project", "at", "id"] },
});
const BadV2 = evolveTable(EventsV1, (t) =>
    t.add("weight", int({ default: 0 })).rows((row) => {
        if (row.id === "e0180") {
            throw new Error("patch threw at e0180");
        }

        return { weight: row.at };
    }),
);
const GoodV2 = evolveTable(EventsV1, (t) =>
    t.add("weight", int({ default: 0 })).rows((row) => ({ weight: row.at })),
);

const event = (at: number) => ({
    id: `e${String(at).padStart(4, "0")}`,
    project: "p",
    at,
    body: "x",
});

const ofProject = {
    table: EventsV1,
    args: { project: str() },
    build: ({ project }: { project: string }) =>
        query(EventsV1)
            .where((e) => eq(e.project, project))
            .orderBy((e) => e.at, "asc"),
};

async function count(rows: AsyncIterable<unknown>): Promise<number> {
    let n = 0;

    for await (const _row of rows) {
        n++;
    }

    return n;
}

test("a failed migration rolls back to its fenced snapshot with no write lost, and Undo restores the version before", async () => {
    const f = await openFixture();

    try {
        const v1 = spec("events", { tables: [EventsV1], queries: { ofProject } });
        const entry = await f.bind(v1);
        const store = f.handle<{ ofProject: typeof ofProject }>(v1);

        await store.tx(async (tx) => {
            for (let at = 0; at < 250; at++) {
                tx.put(EventsV1, event(at));
            }
        }, context);

        const page = await store.queries.ofProject.page({ project: "p" }, 100, context);

        assert.equal(page.items.length, 100);
        assert.ok(page.next);
        await assert.rejects(
            store.queries.ofProject.page({ project: "p" }, 1001, context),
            /1 to 1000/,
        );

        // The migration holds the fence: this write waits, then lands on version 1 after the rollback.
        const migrating = f.bind(spec("events", { tables: [BadV2] }));
        const write = store.tx(async (tx) => tx.put(EventsV1, event(999)), context);

        await assert.rejects(migrating, (error: HttpError) => {
            assert.equal(error.status, 409);
            assert.match(error.message, /migration .* failed.*e0180/);

            return true;
        });
        await write;
        assert.deepEqual(entry.tableVersions(), { events: 1 });
        assert.equal(await count(store.rows(EventsV1, query(EventsV1), context)), 251);
        assert.equal(f.snapshots.list("events").length, 1);

        const v2 = spec("events", { tables: [GoodV2] });

        await f.bind(v2);
        assert.deepEqual(entry.tableVersions(), { events: 2 });

        const migration = f.snapshots.list("events")[0]!;

        assert.deepEqual(migration.tableVersionsBefore, { events: 1 });

        const store2 = f.handle(v2);

        await store2.tx(async (tx) => {
            for (let at = 1000; at < 1010; at++) {
                tx.put(GoodV2, { ...event(at), weight: 1 });
            }
        }, context);
        // The old version's handle cannot write the migrated table.
        await assert.rejects(store.get(EventsV1, { id: "e0001" }, context), /version 1/);

        // Undo of the migration: the snapshot comes back and version 1 serves it again.
        const { file } = await f.snapshots.verified("events", migration.id);

        await entry.gate.exclusive(() => entry.swapIn(file, v1));
        assert.deepEqual(entry.tableVersions(), { events: 1 });
        assert.equal(await store.get(EventsV1, { id: "e1000" }, context), undefined);
        assert.equal(await count(store.rows(EventsV1, query(EventsV1), context)), 251);
    } finally {
        await f.close();
    }
});

test("the owner's restore of a snapshot needs the preview's revision and keeps the table versions", async () => {
    const f = await openFixture();

    try {
        const v1 = spec("events", { tables: [EventsV1] });

        await f.bind(v1);

        const store = f.handle(v1);

        await store.tx(async (tx) => tx.put(EventsV1, event(1)), context);

        const { id } = await f.snapshots.take(f.registry.entry("events"));

        await store.tx(async (tx) => tx.put(EventsV1, event(2)), context);

        const preview = await f.recovery.preview("events", id);

        assert.equal(preview.discardsCommits, 1);
        await assert.rejects(f.recovery.restore("events", id, "0".repeat(64)), /changed since/);

        const result = await f.recovery.restore("events", id, preview.confirm);

        assert.equal(result.restored, true);
        assert.ok(await store.get(EventsV1, { id: "e0001" }, context));
        assert.equal(await store.get(EventsV1, { id: "e0002" }, context), undefined);
    } finally {
        await f.close();
    }
});

test("a restore's confirmation goes stale with every later write, and a closed store reports its real discards", async () => {
    const f = await openFixture();

    try {
        const v1 = spec("events", { tables: [EventsV1] });

        await f.bind(v1);

        const store = f.handle(v1);

        await store.tx(async (tx) => tx.put(EventsV1, event(1)), context);

        const { id } = await f.snapshots.take(f.registry.entry("events"));
        const before = await f.recovery.preview("events", id);

        assert.equal(before.discardsCommits, 0);

        for (let at = 2; at < 12; at++) {
            await store.tx(async (tx) => tx.put(EventsV1, event(at)), context);
        }

        const after = await f.recovery.preview("events", id);

        assert.equal(after.discardsCommits, 10);
        assert.notEqual(after.confirm, before.confirm);
        await assert.rejects(
            f.recovery.restore("events", id, before.confirm),
            (error: unknown) => error instanceof HttpError && error.status === 409,
        );
        assert.ok(await store.get(EventsV1, { id: "e0011" }, context));

        // A closed store: its file says what the restore discards, never 0 by default.
        const entry = f.registry.entry("events");

        await entry.gate.exclusive(() => entry.close());

        const closed = await f.recovery.preview("events", id);

        assert.equal(closed.discardsCommits, 10);
        assert.deepEqual(closed.tablesNow, { events: 1 });

        const result = await f.recovery.restore("events", id, closed.confirm);

        assert.equal(result.restored, true);
    } finally {
        await f.close();
    }
});

test("the quota refuses a write before its commit, and a store that hit SQLite's cap opens again", async () => {
    const f = await openFixture();

    try {
        const Blobs = table("blobs", {
            version: 1,
            columns: { id: str(), body: str() },
            key: ["id"],
        });
        const checked = spec("blobs", { tables: [Blobs], quotaMiB: 1 });
        const entry = await f.bind(checked);
        const store = f.handle(checked);
        let refused: HttpError | undefined;

        for (let n = 0; n < 200 && refused === undefined; n++) {
            try {
                await store.tx(
                    async (tx) => tx.put(Blobs, { id: `b${n}`, body: "y".repeat(20_000) }),
                    context,
                );
            } catch (error) {
                refused = error as HttpError;
            }
        }

        assert.equal(refused?.status, 507);
        // The store stays open: reads and deletes go on.
        assert.ok(await store.get(Blobs, { id: "b0" }, context));
        await store.tx(async (tx) => tx.delete(Blobs, { id: "b0" }), context);
        assert.equal(await store.get(Blobs, { id: "b0" }, context), undefined);

        // One commit past the estimate reaches SQLite's own cap (quota and 4 MiB): the store stops, then opens again.
        await assert.rejects(
            entry.transaction(
                async (tx, live) => {
                    for (let n = 0; n < 3; n++) {
                        tx.put(
                            live.tables.get("blobs")!.table as never,
                            {
                                id: `huge${n}`,
                                body: "z".repeat(3_000_000),
                            } as never,
                        );
                    }
                },
                () => 0,
            ),
            (error: HttpError) => error.status === 507,
        );
        assert.equal(await entry.reopenIfStopped(), true);
        assert.ok(await store.get(Blobs, { id: "b1" }, context));
        assert.equal((await store.stats()).tables.blobs, 1);
    } finally {
        await f.close();
    }
});

test("one writer per store file: a new version reloads the open store, and names that share a file are refused", async () => {
    const f = await openFixture();

    try {
        const first = spec("events", { tables: [EventsV1] });
        const entry = await f.bind(first);
        const chord = entry.chord();

        await f.bind(spec("events", { tables: [EventsV1], queries: { ofProject } }));
        assert.equal(entry.chord(), chord, "a reload never opens the file again");
        assert.equal(f.registry.entry("events"), entry);

        // A disk that ignores case gives two module names one folder: the second is refused.
        if (existsSync(join(f.dataDir, "extension-stores", "EVENTS"))) {
            assert.throws(() => f.registry.entry("Events"), /only one writer/);
        }

        for (const name of ["con", "NUL", "com1", "lpt9", "a.b", "-x"]) {
            assert.throws(() => checkStoreModule(name), /cannot have an owned store/, name);
        }

        assert.throws(
            () =>
                spec("events", {
                    tables: [
                        table("_pocket_x", { version: 1, columns: { id: str() }, key: ["id"] }),
                    ],
                }),
            /Table name _pocket_x/,
        );
    } finally {
        await f.close();
    }
});

test("an npm release's store must be the one its approval disclosed", async () => {
    const { parse } = await import("acorn");
    const { storeDeclarations } = await import("../src/server/npm-store-review.ts");
    const { checkDisclosed, storeDisclosure } =
        await import("../src/server/owned-store-disclosure.ts");
    const program = parse(
        `import { table as t, evolveTable, str } from "pi-pocket/store";
        const A = t("events", { version: 1, columns: { id: str() }, key: ["id"] });
        const B = evolveTable(A, (x) => x);
        export default (host, web) => {
            web.store({ optIn: true, purpose: "Events.", tables: [B], quotaMiB: 64 });
        };`,
        { ecmaVersion: "latest", sourceType: "module" },
    );
    const [declared] = storeDeclarations({ program });

    assert.deepEqual(declared, {
        purpose: "Events.",
        quotaMiB: 64,
        durableIntents: false,
        tables: [{ name: "events", version: 2 }],
    });

    const disclosure = storeDisclosure("events", declared!, { events: 1 });

    assert.equal(disclosure.snapshotWillBeTaken, true);
    assert.equal(disclosure.tables[0]!.change, "migrated");
    checkDisclosed(spec("events", { tables: [GoodV2], quotaMiB: 64 }), disclosure);

    for (const wider of [
        spec("events", { tables: [GoodV2], quotaMiB: 128 }),
        spec("events", { tables: [EventsV1], quotaMiB: 64 }),
        spec("events", { tables: [GoodV2], quotaMiB: 64, durableIntents: true }),
    ]) {
        assert.throws(() => checkDisclosed(wider, disclosure), /did not cover/);
    }

    assert.throws(
        () => checkDisclosed(spec("events", { tables: [GoodV2] }), undefined),
        /did not cover/,
    );
    // A staged drop-in's TypeScript gives the same lines for its card.
    const { stagedStoreLines } = await import("../src/server/npm-store-review.ts");
    const lines = stagedStoreLines("/nonexistent-data-folder", {
        directory: "/",
        file: "events.ts",
        module: "events",
        change: {
            files: new Map([
                [
                    "events.ts",
                    Buffer.from(
                        `import { table } from "pi-pocket/store";
                        const A = table("events", { version: 1, columns: {}, key: ["id"] });
                        export default (_host: unknown, web: any) => {
                            web.store({ optIn: true, purpose: "Events.", tables: [A] });
                        };`,
                    ),
                ],
            ]),
        } as never,
    });

    assert.equal(lines[0], "Owned SQLite store — events");
    assert.match(lines[2]!, /Tables: events v1 \(new\) · Quota: 256 MiB/);
});
