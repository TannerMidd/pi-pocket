// Regressions of the beta 4 review (Tier B, Track 2): a change that the owned store refuses or takes back loses no
// write that was saved, a version that fails to load leaves the store as it was, and an intent that Durable refuses
// does not stop the store.
import { cleanUp, newSession } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import {
    durable,
    eventsModule,
    ok,
    rowIds,
    snapshot,
    startEvents,
    STORE_FILE,
    STORE_MODULE,
    storeSeam,
} from "./fixtures/depth-store.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { beginStage } from "../src/server/staged-dropins.ts";

after(cleanUp);

/** An agent facet entry that loads. The version before has it, so that a new version's facet is within its reach. */
const GOOD_FACET = "export default () => ({ tools: [] });\n";
const FACET = '    web.agentFacet("./events/agent.ts");\n';

/** `events.ts` with a second table, `notes`, that no version migrates; `client` adds a browser part. */
const withNotes = (version: 1 | 2, more = "") =>
    eventsModule({ version })
        .replace(
            "export default",
            'const Notes = table("notes", { version: 1, columns: { id: str() }, key: ["id"] });\nexport default',
        )
        .replace("tables: [Events]", "tables: [Events, Notes]")
        .replace(
            /\};\n$/,
            `    web.route("POST", "note", async (r: any) => { await store.tx(async (tx: any) => tx.put(Notes, { id: r.body.id })); return { ok: true }; });
    web.route("GET", "notes", async () => { const out: any[] = []; for await (const n of store.rows(Notes, query(Notes))) out.push(n.id); return out.sort(); });
${more}};\n`,
        );

test("a refused staged change keeps every write that the version before saved, in its trial and after the snapshot", async (t) => {
    const world = await openWorld(["ownedStores", "agentFacets"]);

    try {
        // The version before has the same agent facet, with an entry that loads: v2 reaches no further, and only its
        // facet's entry fails.
        await world.dropIn(
            { [STORE_FILE]: withNotes(1, FACET), "events/agent.ts": GOOD_FACET },
            STORE_FILE,
        );
        assert.equal(world.error(STORE_FILE), undefined, "events.ts loads");
        await ok(world.call(`x/${STORE_MODULE}/note`, { body: { id: "before" } }));

        const seam = storeSeam(t, world);
        // v2 migrates `events`, has a browser part to try, and an agent facet that the hook after the store's refuses.
        const draft = beginStage(realpathSync.native(world.folder), STORE_FILE).folder;

        mkdirSync(join(draft, "events"), { recursive: true });
        writeFileSync(join(draft, STORE_FILE), withNotes(2, `    web.client("events");\n${FACET}`));
        writeFileSync(join(draft, "events/index.js"), "export default () => {};\n");
        writeFileSync(
            join(draft, "events/agent.ts"),
            "export default () => { throw new Error('bad facet'); };\n",
        );

        // A write of the version before, asked right after the snapshot: the fence holds it until the rollback.
        let held: Promise<{ status: number; text: string }> | undefined;
        const unpause = seam.pauseAt(STORE_MODULE, "snapshot-captured", () => {
            held ??= world.call(`x/${STORE_MODULE}/note`, { body: { id: "held" } });
        });
        const during: { status: number; text: string }[] = [];

        await assert.rejects(
            world.app.loader.applyStaged(STORE_FILE, {
                approved: true,
                still: () => {},
                // The tab's trial: the version before still serves every table, and its writes count.
                attempt: async () => {
                    during.push(await world.call(`x/${STORE_MODULE}/rows`));
                    during.push(
                        await world.call(`x/${STORE_MODULE}/note`, { body: { id: "during" } }),
                    );
                },
            }),
            /bad facet/,
        );
        unpause();

        assert.deepEqual(
            during.map((reply) => reply.status),
            [200, 200],
            during.map((reply) => reply.text).join("\n"),
        );
        assert.ok(held, "the store took a snapshot");
        assert.equal((await held).status, 200, (await held).text);
        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 1);
        assert.deepEqual(await ok(world.call(`x/${STORE_MODULE}/notes`)), [
            "before",
            "during",
            "held",
        ]);
    } finally {
        await world.close();
    }
});

test("a saved version that fails after web.store leaves the store to the version that runs", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        await startEvents(t, world);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a", "b"] } }));

        // A direct save: v2 raises the table's version, then its setup throws.
        writeFileSync(
            join(world.folder, STORE_FILE),
            eventsModule({ version: 2 }).replace(
                /\};\n$/,
                '    throw new Error("later setup error");\n};\n',
            ),
        );
        await assert.rejects(world.app.loader.apply(STORE_FILE), /later setup error/);

        const seam = storeSeam(t, world);

        assert.equal(
            (await ok(world.call<{ version: number }>(`x/${STORE_MODULE}/version`))).version,
            1,
        );
        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 1);
        assert.deepEqual(await rowIds(world), ["a", "b"]);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["c"] } }));
        assert.deepEqual(await rowIds(world), ["a", "b", "c"]);
    } finally {
        await world.close();
    }
});

test("a refused staged change that did not migrate gives the version before its tables back", async (t) => {
    const world = await openWorld(["ownedStores", "agentFacets"]);

    try {
        // The version before has the same agent facet, with an entry that loads: v2 reaches no further.
        await world.dropIn(
            {
                [STORE_FILE]: eventsModule().replace(/\};\n$/, `${FACET}};\n`),
                "events/agent.ts": GOOD_FACET,
            },
            STORE_FILE,
        );
        assert.equal(world.error(STORE_FILE), undefined, "events.ts loads");
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a"] } }));

        // v2 declares another table instead of `events`; the hook after the store's refuses its agent facet.
        const v2 = eventsModule()
            .replace('table("events", {', 'table("other", {')
            .replace(/\};\n$/, `${FACET}};\n`);

        await assert.rejects(
            world.applyStaged(STORE_FILE, {
                [STORE_FILE]: v2,
                "events/agent.ts": "export default () => { throw new Error('bad facet'); };\n",
            }),
            /bad facet/,
        );
        assert.equal(
            (await ok(world.call<{ version: number }>(`x/${STORE_MODULE}/version`))).version,
            1,
        );
        assert.deepEqual(await rowIds(world), ["a"]);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["b"] } }));
        assert.deepEqual(await rowIds(world), ["a", "b"]);
    } finally {
        await world.close();
    }
});

test("an intent that Durable refuses is quarantined, and one that fails for now goes before the next op", async (t) => {
    const world = await openWorld(["ownedStores", "recordsV2"]);
    const data = world.data;
    let open = true;

    try {
        // `patch` writes one kv.patch value; `durable` with a record removes a row that was never there.
        await startEvents(
            t,
            world,
            eventsModule()
                .replace(
                    "[{ add: { op } }]",
                    '[{ remove: "11111111-1111-4111-8111-111111111111" }]',
                )
                .replace(
                    /\};\n$/,
                    `    web.route("POST", "patch", async (r: any) => {
        await store.withDurable(r.body.op, async (tx: any) => tx.put(Events, row(r.body.op)), {
            kind: "kv.patch", namespace: "keys", patch: { k: r.body.value },
        });

        return { ok: true };
    });
};\n`,
                ),
        );

        const seam = storeSeam(t, world);
        const stores = world.app.depth.ownedStores!;
        const kvPatch = stores.ops.get("kv.patch")!;
        let hiccups = 1;

        // Step 2 of the first op fails for now (storage trouble), as the next one begins.
        stores.ops.register("kv.patch", {
            ...kvPatch,
            async apply(tx, module, op) {
                if (hiccups-- > 0) {
                    throw new Error("the disk hiccupped");
                }

                await kvPatch.apply(tx, module, op);
            },
        });

        const first = await world.call(`x/${STORE_MODULE}/patch`, {
            body: { op: "op-old", value: "old" },
        });

        assert.equal(first.status, 503, first.text);
        await ok(world.call(`x/${STORE_MODULE}/patch`, { body: { op: "op-new", value: "new" } }));

        let state = await seam.state(STORE_MODULE);

        // Durable took the old op before the new one, so the newer value is the one that stays.
        assert.deepEqual(
            state.ledger.recent.map(({ op }) => op).filter((op) => op.startsWith("op-")),
            ["op-old", "op-new"],
        );
        assert.equal(state.mirror.namespaces.keys?.k, "new");

        // An op whose Durable change is refused for good, left in the store by a crash after Step 1.
        await world.close();
        open = false;

        const child = spawn(
            process.execPath,
            [
                join(import.meta.dirname, "fixtures", "depth-store-child.ts"),
                data,
                "after-step-1",
                "op-gone",
                "record",
            ],
            {
                env: { ...process.env, PI_POCKET_DEPTH_RECORDS_V2: "1" },
                stdio: ["ignore", "pipe", "inherit"],
            },
        );
        const exited = new Promise((done) => child.once("exit", done));

        await new Promise<void>((paused, failed) => {
            child.stdout.on("data", (chunk) => String(chunk).includes("paused") && paused());
            void exited.then(() => failed(new Error("the child ended before Step 1")));
        });
        child.kill("SIGKILL");
        await exited;

        // Each start opens the store: the refused intent is quarantined, never applied, and the rows are there.
        for (const round of [1, 2]) {
            await world.restart(["ownedStores", "recordsV2"]);
            open = true;
            state = await storeSeam(t, world).state(STORE_MODULE);

            assert.deepEqual(state.pendingIntents, [], `start ${round}`);
            assert.deepEqual(
                state.quarantinedIntents.map(({ op, reason }) => [op, /^refused/.test(reason)]),
                [["op-gone", true]],
                `start ${round}`,
            );
            assert.equal(state.mirror.namespaces.keys?.k, "new", `start ${round}`);
            assert.ok((await rowIds(world)).includes("d-op-gone"), `start ${round}`);
        }
    } finally {
        if (open) {
            await world.close();
        }
    }
});

test("an Undo across a migration that is refused keeps the snapshot that a later Undo needs", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        await startEvents(t, world);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a"] } }));
        await world.applyStaged(STORE_FILE, { [STORE_FILE]: eventsModule({ version: 2 }) });

        const seam = storeSeam(t, world);

        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 2);

        // The Undo puts the snapshot back, then its request ends before its files go live: it is taken back.
        let ended = false;
        const unpause = seam.pauseAt(STORE_MODULE, "snapshot-captured", () => {
            ended = true;
        });

        await assert.rejects(
            world.app.loader.applyStaged(STORE_FILE, {
                undo: true,
                still: () => {
                    if (ended) {
                        throw new Error("the request ended first");
                    }
                },
            }),
            /the request ended first/,
        );
        unpause();
        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 2);

        // The owner's snapshots since then make the retention drop old ones: not the one that the Undo needs.
        for (let count = 0; count < 4; count++) {
            await snapshot(world);
        }

        await world.undo(STORE_FILE);
        assert.equal(
            (await ok(world.call<{ version: number }>(`x/${STORE_MODULE}/version`))).version,
            1,
        );
        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 1);
        assert.deepEqual(await rowIds(world), ["a"]);
    } finally {
        await world.close();
    }
});

test("the Undo of a later change with no store keeps what was saved after a refused migration", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        await startEvents(t, world);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a"] } }));

        // v2 migrates, then its request ends before its files go live: the change is refused and rolled back.
        const seam = storeSeam(t, world);
        let ended = false;
        const unpause = seam.pauseAt(STORE_MODULE, "snapshot-captured", () => {
            ended = true;
        });
        const draft = beginStage(realpathSync.native(world.folder), STORE_FILE).folder;

        writeFileSync(join(draft, STORE_FILE), eventsModule({ version: 2 }));
        await assert.rejects(
            world.app.loader.applyStaged(STORE_FILE, {
                approved: true,
                still: () => {
                    if (ended) {
                        throw new Error("the request ended first");
                    }
                },
            }),
            /the request ended first/,
        );
        unpause();
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["b-saved-later"] } }));

        // v3 has no store: its change keeps no snapshot, so its Undo puts none back.
        await world.applyStaged(STORE_FILE, {
            [STORE_FILE]:
                'export default (_h: any, web: any) => { web.route("GET", "version", () => ({ version: 3 })); };\n',
        });
        assert.equal(
            (await ok(world.call<{ version: number }>(`x/${STORE_MODULE}/version`))).version,
            3,
        );
        await world.undo(STORE_FILE);
        assert.equal(
            (await ok(world.call<{ version: number }>(`x/${STORE_MODULE}/version`))).version,
            1,
        );
        assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, 1);
        assert.deepEqual(await rowIds(world), ["a", "b-saved-later"]);
    } finally {
        await world.close();
    }
});

test("a store that an open left closed opens again at the next call once the trouble is gone", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        // Each open fails while `down` holds (as a reconcile fails while Durable has trouble).
        const entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);
        const openFiles = entry.openFiles.bind(entry);
        let down = true;

        entry.openFiles = async () => {
            if (down) {
                throw new Error("Durable trouble for now");
            }

            await openFiles();
        };

        // The open at start fails: the calls fail, and the next one after the trouble opens the store.
        await startEvents(t, world);
        assert.notEqual((await world.call(`x/${STORE_MODULE}/rows`)).status, 200);
        down = false;
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a"] } }));
        assert.deepEqual(await rowIds(world), ["a"]);

        // The store stops, and its reopen fails: it stays closed until the trouble is gone, then opens again.
        const chord = entry.chord();
        const assertUsable = chord.assertUsable.bind(chord);

        chord.assertUsable = () => {
            throw new Error("storage_failed");
        };

        down = true;
        await assert.rejects(entry.reopenIfStopped(), /Durable trouble for now/);
        chord.assertUsable = assertUsable;
        assert.equal(entry.open, false);
        assert.notEqual((await world.call(`x/${STORE_MODULE}/rows`)).status, 200);
        down = false;
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["b"] } }));
        assert.deepEqual(await rowIds(world), ["a", "b"]);
    } finally {
        await world.close();
    }
});

test("an intent that waits for recordsV2 is applied once the feature is on again, and the owner settles quarantined ones", async (t) => {
    const wide =
        '{ op: "string", ' +
        Array.from({ length: 40 }, (_, at) => `f${at}: { type: "string", optional: true }`).join(
            ", ",
        ) +
        " }";
    const world = await openWorld(["ownedStores", "recordsV2"]);
    const data = world.data;
    let open = true;

    try {
        // A records history wider than the limits without recordsV2.
        await startEvents(t, world, eventsModule().replace('{ op: "string" }', wide));
        await ok(
            world.call(`x/${STORE_MODULE}/durable`, { body: { ops: ["op-seed"], record: true } }),
        );
        await world.close();
        open = false;

        // A crash right after Step 1 of a record op.
        const child = spawn(
            process.execPath,
            [
                join(import.meta.dirname, "fixtures", "depth-store-child.ts"),
                data,
                "after-step-1",
                "op-left",
                "record",
            ],
            {
                env: { ...process.env, PI_POCKET_DEPTH_RECORDS_V2: "1" },
                stdio: ["ignore", "pipe", "inherit"],
            },
        );
        const exited = new Promise((done) => child.once("exit", done));

        await new Promise<void>((paused, failed) => {
            child.stdout.on("data", (chunk) => String(chunk).includes("paused") && paused());
            void exited.then(() => failed(new Error("the child ended before Step 1")));
        });
        child.kill("SIGKILL");
        await exited;

        // One start with recordsV2 off: Durable refuses the history for now, so the intent waits.
        await world.restart(["ownedStores"]);
        open = true;

        let state = await storeSeam(t, world).state(STORE_MODULE);

        assert.deepEqual(
            state.pendingIntents.map(({ op }) => op),
            ["op-left"],
        );
        assert.deepEqual(state.quarantinedIntents, []);
        await world.close();
        open = false;

        // With the feature on again, the start applies it once.
        await world.restart(["ownedStores", "recordsV2"]);
        open = true;
        state = await storeSeam(t, world).state(STORE_MODULE);
        assert.deepEqual(state.pendingIntents, []);
        assert.deepEqual(state.quarantinedIntents, []);
        assert.deepEqual(await ok(world.call(`x/${STORE_MODULE}/log`)), {
            "op-seed": 1,
            "op-left": 1,
        });

        // The owner sees quarantined intents, and retries one (it applies once) or discards one (it never applies).
        const entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);

        await entry.live().self.tx(async (tx) => {
            for (const [op, opSeq] of [
                ["op-retry", 90],
                ["op-drop", 91],
            ] as const) {
                tx.put(entry.live().reserved.quarantined, {
                    op,
                    opSeq,
                    reason: "refused: for the test",
                    quarantinedAt: Date.now(),
                    payload: { kind: "kv.patch", namespace: "owner", patch: { [op]: true } },
                });
            }
        }, BACKGROUND_CONTEXT);

        const path = `extension-stores/${STORE_MODULE}`;
        const shown = await ok(world.call<{ quarantined: { op: string }[] }>(path));

        assert.deepEqual(
            shown.quarantined.map(({ op }) => op),
            ["op-retry", "op-drop"],
        );
        await ok(world.call(`${path}/quarantined`, { body: { op: "op-retry", action: "retry" } }));
        await ok(world.call(`${path}/quarantined`, { body: { op: "op-drop", action: "discard" } }));
        // Once only: it is no longer quarantined.
        assert.equal(
            (
                await world.call(`${path}/quarantined`, {
                    body: { op: "op-retry", action: "retry" },
                })
            ).status,
            404,
        );
        state = await storeSeam(t, world).state(STORE_MODULE);
        assert.deepEqual(state.pendingIntents, []);
        assert.deepEqual(state.quarantinedIntents, []);
        assert.deepEqual(state.mirror.namespaces.owner, { "op-retry": true });
    } finally {
        if (open) {
            await world.close();
        }
    }
});

test("a saved version whose migration fails keeps its error, and retention keeps the owner's snapshot", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        await startEvents(t, world);
        await ok(
            world.call(`x/${STORE_MODULE}/put`, {
                body: { ids: Array.from({ length: 200 }, (_, at) => `r${at}`) },
            }),
        );

        const owners = await snapshot(world);
        const ids = async () =>
            (
                await ok(
                    world.call<{ snapshots: { id: string }[] }>(`extension-stores/${STORE_MODULE}`),
                )
            ).snapshots.map(({ id }) => id);

        // A direct save of a v2 whose migration fails each time it runs.
        writeFileSync(
            join(world.folder, STORE_FILE),
            eventsModule({ version: 2, fails: true }).replace("seen === 180", "seen >= 180"),
        );
        await world.app.loader.apply(STORE_FILE);

        // Each call gets the migration's error, and no call binds (and snapshots) again.
        for (let call = 0; call < 5; call++) {
            const reply = await world.call(`x/${STORE_MODULE}/rows`);

            assert.equal(reply.status, 409, reply.text);
            assert.match(reply.text, /migration of the store of events failed/);
        }

        const after = await ids();

        assert.equal(after.length, 2, "the owner's snapshot and the one migration's");
        assert.ok(after.includes(owners.id));

        // Retention keeps 3 of the host's own snapshots, and the owner's besides.
        const stores = world.app.depth.ownedStores!;
        const entry = stores.registry.entry(STORE_MODULE);

        for (let take = 0; take < 4; take++) {
            await stores.snapshots.take(entry);
        }

        const kept = await ids();

        assert.equal(kept.length, 4);
        assert.ok(kept.includes(owners.id));
        assert.equal(owners.takenBy, "owner");
        assert.equal((await storeSeam(t, world).state(STORE_MODULE)).tableVersions.events, 1);
    } finally {
        await world.close();
    }
});

test("a record op for a conversation that is gone never holds the store, and the owner discards an intent that waits", async (t) => {
    const world = await openWorld(["ownedStores", "recordsV2"]);

    try {
        // A conversation collection, and a route whose Durable op adds a row to a conversation that it names.
        const source = eventsModule().replace(
            /\};\n$/,
            `    const conv = web.records("conv", { versions: [{ version: 1, fields: { op: "string" } }] });
    web.conversationRoute("POST", "seed/:id", async (r: any) => {
        const { revision } = await conv.read(r);

        await conv.save(r, revision, [{ add: { op: "seed" } }]);

        return { ok: true };
    }, { conversation: "id" });
    web.route("POST", "conv", async (r: any) => {
        const { op, id } = r.body;

        await store.withDurable(op, async (tx: any) => tx.put(Events, row("c-" + op)), {
            kind: "record.applyChanges",
            collection: "conv",
            conversationId: id,
            changes: [{ add: { op } }],
        });

        return { ok: true };
    });
};\n`,
        );

        await startEvents(t, world, source);
        await ok(
            world.call(`x/${STORE_MODULE}/durable`, { body: { ops: ["op-seed"], record: true } }),
        );

        const id = await newSession(world.app as never);

        await ok(world.call(`x/${STORE_MODULE}/seed/${id}`, { body: {} }));
        await ok(world.call(`x/${STORE_MODULE}/conv`, { body: { op: "op-here", id } }));

        // Refused before step 1: nothing is saved, nothing waits, and the next op goes on.
        const gone = await world.call(`x/${STORE_MODULE}/conv`, {
            body: { op: "op-gone", id: 999_999 },
        });

        assert.equal(gone.status, 404, gone.text);
        await durable(world, ["op-next"]);

        let entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);

        await entry.journal.drain(10_000);

        let state = await storeSeam(t, world).state(STORE_MODULE);

        assert.deepEqual(state.pendingIntents, []);
        assert.equal(state.appliedOps.includes("op-gone"), false);

        // An intent for a conversation that is gone, left as a crash leaves it: the next start quarantines it.

        await entry.live().self.tx(async (tx) => {
            tx.put(entry.live().reserved.intents, {
                op: "op-left",
                opSeq: 50,
                at: Date.now(),
                opKind: "record.applyChanges",
                payload: {
                    kind: "record.applyChanges",
                    collection: "conv",
                    conversationId: 999_999,
                    changes: [{ add: { op: "op-left" } }],
                },
            });
        }, BACKGROUND_CONTEXT);
        await world.restart();
        state = await storeSeam(t, world).state(STORE_MODULE);
        assert.deepEqual(state.pendingIntents, []);
        assert.deepEqual(
            state.quarantinedIntents.map(({ op }) => op),
            ["op-left"],
        );
        assert.match(state.quarantinedIntents[0]!.reason, /conversation 999999 does not exist/);
        await durable(world, ["op-after"]);

        // An intent that waits holds the ops after it. The owner sees it, and discards it: the ops after it go on.
        const ops = world.app.depth.ownedStores!.ops;
        const kv = ops.get("kv.patch")!;

        ops.register("kv.patch", {
            ...kv,
            apply: () => Promise.reject(new Error("a failure that does not pass")),
        });

        const path = `extension-stores/${STORE_MODULE}`;

        assert.equal(
            (await world.call(`x/${STORE_MODULE}/durable`, { body: { ops: ["op-stuck"] } })).status,
            503,
        );
        assert.equal(
            (await world.call(`x/${STORE_MODULE}/durable`, { body: { ops: ["op-held"] } })).status,
            503,
        );
        assert.deepEqual(
            (await ok(world.call<{ waiting: { op: string }[] }>(path))).waiting.map(({ op }) => op),
            ["op-stuck"],
        );
        await ok(
            world.call(`${path}/quarantined`, { body: { op: "op-stuck", action: "discard" } }),
        );
        ops.register("kv.patch", kv);
        await durable(world, ["op-last"]);
        entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);
        await entry.journal.drain(10_000);
        state = await storeSeam(t, world).state(STORE_MODULE);
        assert.deepEqual(state.pendingIntents, []);
        assert.equal(entry.blocked, undefined);
        assert.deepEqual(Object.keys(state.mirror.namespaces.ops ?? {}).sort(), [
            "op-after",
            "op-last",
            "op-next",
        ]);
        assert.deepEqual(await rowIds(world), [
            "c-op-here",
            "d-op-after",
            "d-op-last",
            "d-op-next",
            "d-op-seed",
            "d-op-stuck",
        ]);
    } finally {
        await world.close();
    }
});

test("a retry of an op that no executor applies is refused, and the owner discards a quarantined or blocking intent", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        await startEvents(t, world);
        await durable(world, ["op-a"]);

        // A quarantined knot op, while Knots is off: no executor here applies it.
        let entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);
        const knotOp = (op: string) => ({
            op,
            opSeq: 50,
            payload: { kind: "knot.retire", knotId: "knt_01900000-0000-7000-8000-000000000000" },
        });

        await entry.live().self.tx(async (tx) => {
            tx.put(entry.live().reserved.quarantined, {
                ...knotOp("op-knot"),
                reason: "refused: for the test",
                quarantinedAt: Date.now(),
            });
        }, BACKGROUND_CONTEXT);

        const path = `extension-stores/${STORE_MODULE}`;
        const retry = await world.call(`${path}/quarantined`, {
            body: { op: "op-knot", action: "retry" },
        });

        assert.equal(retry.status, 409, retry.text);
        assert.match(retry.text, /cannot apply knot\.retire intents now/);
        // The store goes on, and the intent stays quarantined for the owner, who can discard it.
        assert.deepEqual(await rowIds(world), ["d-op-a"]);
        assert.deepEqual(
            (await ok(world.call<{ quarantined: { op: string }[] }>(path))).quarantined.map(
                ({ op }) => op,
            ),
            ["op-knot"],
        );
        await ok(world.call(`${path}/quarantined`, { body: { op: "op-knot", action: "discard" } }));

        // An intent of that kind left by a crash blocks the store at the next start: the owner can discard it too.
        await entry.live().self.tx(async (tx) => {
            const { op, opSeq, payload } = knotOp("op-left");

            tx.put(entry.live().reserved.intents, {
                op,
                opSeq,
                at: Date.now(),
                opKind: payload.kind,
                payload,
            });
        }, BACKGROUND_CONTEXT);
        await world.restart();
        entry = world.app.depth.ownedStores!.registry.entry(STORE_MODULE);

        const blocked = await world.call(`x/${STORE_MODULE}/rows`);

        assert.equal(blocked.status, 503, blocked.text);
        assert.match(blocked.text, /waits for the owner/);
        await ok(world.call(`${path}/quarantined`, { body: { op: "op-left", action: "discard" } }));
        assert.equal(entry.blocked, undefined);
        assert.deepEqual(await rowIds(world), ["d-op-a"]);
        await durable(world, ["op-b"]);

        const state = await storeSeam(t, world).state(STORE_MODULE);

        assert.deepEqual(state.quarantinedIntents, []);
        assert.deepEqual(Object.keys(state.mirror.namespaces.ops ?? {}).sort(), ["op-a", "op-b"]);
    } finally {
        await world.close();
    }
});
