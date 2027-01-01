// Regressions of the beta 4 review (Tier B, Track 2): a change that the owned store refuses or takes back loses no
// write that was saved, a version that fails to load leaves the store as it was, and an intent that Durable refuses
// does not stop the store.
import { cleanUp } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import {
    eventsModule,
    ok,
    rowIds,
    startEvents,
    STORE_FILE,
    STORE_MODULE,
    storeSeam,
} from "./fixtures/depth-store.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { beginStage } from "../src/server/staged-dropins.ts";

after(cleanUp);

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
        await startEvents(t, world, withNotes(1));
        await ok(world.call(`x/${STORE_MODULE}/note`, { body: { id: "before" } }));

        const seam = storeSeam(t, world);
        // v2 migrates `events`, has a browser part to try, and an agent facet that the hook after the store's refuses.
        const draft = beginStage(world.folder, STORE_FILE).folder;

        mkdirSync(join(draft, "events"), { recursive: true });
        writeFileSync(
            join(draft, STORE_FILE),
            withNotes(2, '    web.client("events");\n    web.agentFacet("./events/agent.ts");\n'),
        );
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
        await startEvents(t, world);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["a"] } }));

        // v2 declares another table instead of `events`; the hook after the store's refuses its agent facet.
        const v2 = eventsModule()
            .replace('table("events", {', 'table("other", {')
            .replace(/\};\n$/, '    web.agentFacet("./events/agent.ts");\n};\n');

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
