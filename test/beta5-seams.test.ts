// Beta 5 Day 0 (`beta5-contracts.md`): the seams are there, each stub refuses with `feature_unavailable`, and a beta 4
// module behaves as before.
import { cleanUp } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { dataReadRule, dataTier, type DataTableSchema } from "../src/server/api/data.ts";
import { FEATURE_UNAVAILABLE, FeatureUnavailable } from "../src/server/errors.ts";
import { ExtensionWebs } from "../src/server/extension-web.ts";

after(cleanUp);

/** Runs `run`, and checks that it refused with `feature_unavailable` for `feature`. */
async function unavailable(run: () => unknown, feature: string): Promise<void> {
    await assert.rejects(
        async () => run(),
        (error: unknown) =>
            error instanceof FeatureUnavailable &&
            error.status === 501 &&
            error.code === FEATURE_UNAVAILABLE &&
            error.feature === feature &&
            error.message.startsWith(`${FEATURE_UNAVAILABLE}: ${feature}:`),
    );
}

test("web.data and web.native are stubs that refuse with feature_unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pocket-beta5-"));

    try {
        const webs = new ExtensionWebs();
        const { web } = webs.stage("plain.ts", directory, "Plain");

        await unavailable(() => web.data.table("notes"), "web.data.table");
        await unavailable(() => web.data.onReady(() => {}), "web.data.onReady");
        await unavailable(
            () => web.data.transaction({} as never, () => {}),
            "web.data.transaction",
        );
        await unavailable(() => web.data.job("key", () => {}), "web.data.job");
        await unavailable(() => web.native("polars"), "web.native");
        // With machine builds, `web.native` is `host.loadNativeAddon` for this module.
        const calls: unknown[] = [];

        webs.native = (of, name) => {
            calls.push([of, name]);

            return "addon";
        };

        const other = webs.stage("other.ts", directory, "Other").web;

        assert.equal(other.native("polars"), "addon");
        assert.deepEqual(calls, [[other, "polars"]]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("webs.addTools and webs.dropTools change only the live version's tools", () => {
    const directory = mkdtempSync(join(tmpdir(), "pocket-beta5-"));

    try {
        const webs = new ExtensionWebs();
        const first = webs.stage("facet.ts", directory, "Facet").part;

        webs.commit(first, ["facet_list"]);
        webs.addTools(first, ["facet__read", "facet_list"]);
        assert.deepEqual(first.tools, ["facet_list", "facet__read"]);
        webs.dropTools(first, ["facet__read"]);
        assert.deepEqual(first.tools, ["facet_list"]);

        // A version that is not live (staged, or replaced) keeps its tools.
        const staged = webs.stage("facet.ts", directory, "Facet").part;

        webs.addTools(staged, ["facet__read"]);
        assert.deepEqual(staged.tools, []);
        webs.commit(staged, ["facet_list"]);
        webs.addTools(first, ["facet__read"]);
        assert.deepEqual(first.tools, ["facet_list"]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the frozen tier rule and read rule", () => {
    const plain: DataTableSchema = { version: 1, fields: { title: "str", at: "int" } };

    assert.equal(dataTier(plain), "store");
    assert.equal(dataTier({ ...plain, share: "rows" }), "records");
    assert.equal(dataTier({ ...plain, scope: "conversation" }), "records");
    assert.equal(dataTier({ ...plain, live: "deltas" }), "records");
    assert.equal(dataTier({ ...plain, fields: { model: { ref: "models" } } }), "records");
    assert.equal(dataTier(plain, { targeted: true }), "records");
    // Stored data pins the tier: the rule never moves a table.
    assert.equal(dataTier({ ...plain, share: "rows" }, { stored: "store" }), "store");
    assert.equal(dataTier(plain, { stored: "records" }), "records");

    assert.equal(dataReadRule(plain, ["title"]), "owner-alone");
    assert.equal(dataReadRule(plain, { fields: ["title"], tools: ["list"] }), "owner-alone");
    assert.equal(dataReadRule({ ...plain, share: "rows" }, ["title"]), "per-row");
    assert.equal(
        dataReadRule(plain, { fields: ["title"], knot: { field: "knot", capability: "read" } }),
        "per-row",
    );
});

test("a beta 4 module loads as before; one that needs web.data does not; /api/data answers 501", async () => {
    const world = await openWorld([
        "recordsV2",
        "ownedStores",
        "agentFacets",
        "depBuilder",
        "universalKnots",
    ]);

    try {
        await world.dropIn(
            {
                "plain.ts": `export default (_host: any, web: any) => {
                    web.route("GET", "hello", () => ({ hello: typeof web.data.table }));
                };`,
            },
            "plain.ts",
        );
        assert.deepEqual((await world.call("x/plain/hello")).body, { hello: "function" });

        let failed = "";

        try {
            await world.dropIn(
                {
                    "notes.ts": `export default (_host: any, web: any) => {
                        web.data.table("notes");
                        web.route("GET", "list", () => []);
                    };`,
                },
                "notes.ts",
            );
        } catch (error) {
            failed = String(error);
        }

        assert.match(
            `${failed} ${world.error("notes.ts") ?? ""}`,
            /feature_unavailable: web\.data\.table:/,
        );
        assert.equal((await world.call("x/notes/list")).status, 404);

        world.person("Guest", "guest");

        const answer = await world.call("data/notes/snapshots");

        assert.equal(answer.status, 501);
        assert.deepEqual(answer.body, {
            error: "feature_unavailable: /api/data: it is not available in this Pi Pocket yet.",
            code: FEATURE_UNAVAILABLE,
            feature: "/api/data",
        });
        assert.equal((await world.call("data/notes/snapshots", { who: "Guest" })).status, 403);
    } finally {
        await world.close();
    }
});
