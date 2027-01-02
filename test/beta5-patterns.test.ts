// The showcases' patterns, in public drop-ins that CI runs on 3 platforms (`fixtures/showcase-patterns/`): an app of 2
// drop-ins (a core and a browser-only shell with a whole-window view), an owned store with intents from a runner, a
// records mirror, knots with roles and `participate`, records with a reference, a join and an aggregate, and agent
// facets. The private showcases themselves run in `beta5-showcases.test.ts`, on the release machine.
import { cleanUp, lastText, modelTexts, newSession, owner, say, scriptedModel } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { DepthFlag } from "../src/server/depth-flags.ts";
import { activation } from "../src/server/extension-switches.ts";

after(cleanUp);

const FLAGS: DepthFlag[] = [
    "recordsV2",
    "ownedStores",
    "agentFacets",
    "depBuilder",
    "universalKnots",
];
const PATTERNS = join(import.meta.dirname, "fixtures/showcase-patterns");
const APPS: Record<string, string> = {
    "kiln.ts": "kiln#00000000000a",
    "kiln-shell.ts": "kiln#00000000000a",
    "ledger.ts": "ledger#00000000000b",
};

/** "call <tool>" calls the tool once, then the model says what it returned. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const tool = /\bcall (\S+)$/.exec(text)?.[1];

    if (role === "user" && tool !== undefined) {
        return fauxAssistantMessage([fauxToolCall(tool, {})], { stopReason: "toolUse" });
    }

    return fauxAssistantMessage([fauxText(`${role}: ${text}`)]);
});

test("the showcase patterns load, keep their rules, and keep their data over a restart", async () => {
    const world = await openWorld(FLAGS, model);

    try {
        cpSync(PATTERNS, world.folder, {
            recursive: true,
            filter: (path) => !path.endsWith("README.md"),
        });

        for (const [file, key] of Object.entries(APPS)) {
            await world.app.setExtensionEnabled(
                owner(world.app),
                file,
                true,
                "customization",
                activation(world.app, file, key),
            );
            assert.equal(world.error(file), undefined, `${file} loads`);
        }

        const sam = world.person("Sam", "guest");
        const ana = world.person("Ana", "guest");

        const ok = async <T = any>(
            path: string,
            options: { body?: unknown; method?: string; who?: string } = {},
        ) => {
            const reply = await world.call<T>(path, options);

            assert.equal(reply.status, 200, `${path}: ${reply.text}`);

            return reply.body;
        };

        // Kiln: a runner writes its store rows, the records mirror and the knot's summary through intents.
        await ok("x/kiln/sync", { body: {} });

        const piece = (await ok<{ id: string }>("x/kiln/pieces", { body: { name: "Bowl" } })).id;

        assert.deepEqual(await ok(`x/kiln/pieces/${piece}/fire`, { body: {} }), { firings: 1 });
        assert.equal((await ok("x/kiln/log")).rows.length, 1);
        assert.equal((await ok(`x/kiln/pieces/${piece}`)).summary.firings, 1);
        // Roles: no role hides the knot; a viewer reads it but cannot fire it.
        assert.equal((await world.call(`knots/${piece}`, { who: "Sam" })).status, 404);
        await ok(`knots/${piece}/grants`, { method: "PUT", body: { userId: sam, role: "viewer" } });
        assert.equal((await world.call(`knots/${piece}`, { who: "Sam" })).status, 200);
        assert.equal(
            (await world.call(`knots/${piece}/actions/fire`, { who: "Sam", body: {} })).status,
            403,
        );

        // Ledger: records with a reference, joined and summed; `participate` adds a note, `viewer` does not.
        await ok("x/ledger/calls", { body: { model: "a", cost: 1 } });
        await ok("x/ledger/calls", { body: { model: "a", cost: 2 } });
        await ok("x/ledger/calls", { body: { model: "b", cost: 4 } });

        const usage = {
            groups: [
                { model: "a", count: 2, cost: 3 },
                { model: "b", count: 1, cost: 4 },
            ],
        };

        // Groups come in the order of the reference's ids: compare them by model.
        const spend = async () =>
            (await ok<typeof usage>("x/ledger/usage")).groups.sort((a, b) =>
                a.model < b.model ? -1 : 1,
            );

        assert.deepEqual(await spend(), usage.groups);

        const book = (await ok<{ id: string }>("x/ledger/books", { body: { name: "March" } })).id;

        await ok(`knots/${book}/grants`, {
            method: "PUT",
            body: { userId: sam, role: "participant" },
        });
        await ok(`knots/${book}/grants`, { method: "PUT", body: { userId: ana, role: "viewer" } });
        assert.deepEqual(await ok(`x/ledger/books/${book}/note`, { body: {}, who: "Sam" }), {
            notes: 1,
        });
        assert.equal(
            (await world.call(`x/ledger/books/${book}/note`, { body: {}, who: "Ana" })).status,
            403,
        );

        // Each app's agent facet serves its tool in a session, and reads through the module's RPC.
        const session = await newSession(world.app);

        await say(world.app, session, "call kiln__kiln_status");
        await say(world.app, session, "call ledger__ledger_spend");

        const said = (await modelTexts(world.app, session)).join("\n");

        assert.match(said, /toolResult: \{\\"firings\\":1\}/);
        assert.match(said, /toolResult: \{\\"calls\\":\d+\}/);

        // A restart keeps every row, mirror, summary and grant.
        await world.restart();
        assert.equal((await ok("x/kiln/log")).rows.length, 1);
        assert.equal((await ok(`x/kiln/pieces/${piece}`)).summary.firings, 1);
        assert.deepEqual(await spend(), usage.groups);
        assert.equal((await ok(`knots/${book}`, { who: "Sam" })).summary.notes, 1);

        for (const file of Object.keys(APPS)) {
            assert.equal(world.error(file), undefined, `${file} loads again`);
        }
    } finally {
        await world.close();
    }
});
