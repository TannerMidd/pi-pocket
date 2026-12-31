// Every depth feature is off by default, and then `web` has none of its members: the app is 1.0.0-beta.3. With every
// flag off, the whole app is beta 3: no service, host member, route, loader hook, file, or document kind. A data folder
// that ran with every flag on opens again with every flag off (design §5, rollback).
import { cleanUp, context, newSession, owner } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { DEPTH_OFF, anyDepth, depthFlags, readDepthFlags } from "../src/server/depth-flags.ts";
import { ExtensionWebs } from "../src/server/extension-web.ts";

const DEPTH_MEMBERS = [
    "store",
    "agentFacet",
    "agentRpc",
    "defineKnotType",
    "defineKnotInterface",
    "knots",
];

test("depth flags are off unless the owner turns one on", () => {
    const directory = mkdtempSync(join(tmpdir(), "pocket-depth-"));

    try {
        assert.deepEqual(readDepthFlags(directory, {}), DEPTH_OFF);
        assert.equal(
            anyDepth(depthFlags({ experimental: { depth: { ownedStores: "yes" } } }, {})),
            false,
        );
        assert.equal(
            depthFlags({ experimental: { depth: { ownedStores: true } } }, {}).ownedStores,
            true,
        );
        assert.equal(
            depthFlags(
                { experimental: { depth: { universalKnots: true } } },
                { PI_POCKET_DEPTH_UNIVERSAL_KNOTS: "0" },
            ).universalKnots,
            false,
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("with the flags off, or a flag on and no service, web has no depth member", () => {
    const directory = mkdtempSync(join(tmpdir(), "pocket-depth-"));

    try {
        const webs = new ExtensionWebs();
        const off = webs.stage("plain.ts", directory, "Plain").web;

        webs.depth = { flags: { ...DEPTH_OFF, ownedStores: true, universalKnots: true } };

        const unserved = webs.stage("other.ts", directory, "Other").web;

        for (const member of DEPTH_MEMBERS) {
            assert.equal(member in off, false, member);
            assert.equal(member in unserved, false, member);
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

after(cleanUp);

/** A drop-in that tells which depth members its `web` and `host` have. */
const probe = (v: number) => `export default (host: any, web: any) => {
    const members = (of: any, names: string[]) => names.filter((name) => name in of);

    web.route("GET", "members", () => ({
        v: ${v},
        web: members(web, ${JSON.stringify(DEPTH_MEMBERS)}),
        host: members(host, ["loadNativeAddon", "knots"]),
    }));
};
`;

const DEPTH_ROUTES = [
    "knots",
    "knots/knt_0",
    "extension-stores/probe",
    "extension-stores/probe/snapshot",
    "extensions/build/preview-lockfile",
];

/** The document kinds in a closed data folder's `pocket.sqlite`. */
function documentKinds(data: string): string[] {
    const db = new DatabaseSync(join(data, "pocket.sqlite"), { readOnly: true });

    try {
        const table = (
            db
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%documents'",
                )
                .all() as { name: string }[]
        ).find(({ name }) => !name.includes("revisions"))!.name;

        return (db.prepare(`SELECT DISTINCT kind FROM "${table}"`).all() as { kind: string }[]).map(
            ({ kind }) => kind,
        );
    } finally {
        db.close();
    }
}

const DEPTH_KIND = /^(pocket\.store-op-ledger\.|pocket\.store-mirror\.|pocket\.knot-|@pocket:knot)/;

test("with every flag off, the app has no depth service, member, route, hook, file or document", async () => {
    const world = await openWorld([]);
    let hooked = 0;

    try {
        const { app } = world;

        assert.deepEqual(app.depth, { flags: DEPTH_OFF });
        // The browser hears the flags in hello, all off, and the page carries none of them, as in beta 3.
        assert.deepEqual((await app.hello(owner(app))).server.depth, DEPTH_OFF);
        assert.doesNotMatch((await world.call("../")).text, /pocket-depth/);
        // A hook that a track would register is never called: the loader has no hooks at all.
        app.loaderHooks.register("track-6", {
            extraDigests: () => {
                hooked++;

                return undefined;
            },
            onBeforeStageActivate: () => {
                hooked++;
            },
            onAfterStagePublish: () => {
                hooked++;
            },
            onStageUndo: () => {
                hooked++;
            },
            onModuleDispose: () => {
                hooked++;
            },
        });
        await world.dropIn({ "probe.ts": probe(1) }, "probe.ts");
        assert.deepEqual((await world.call("x/probe/members")).body, { v: 1, web: [], host: [] });
        await world.applyStaged("probe.ts", { "probe.ts": probe(2) });
        assert.equal((await world.call<{ v: number }>("x/probe/members")).body.v, 2);
        await world.undo("probe.ts");
        assert.equal((await world.call<{ v: number }>("x/probe/members")).body.v, 1);
        await world.enable("probe.ts", false);
        assert.equal(hooked, 0);

        for (const path of DEPTH_ROUTES) {
            for (const method of ["GET", "POST"]) {
                const { status } = await world.call(path, {
                    method,
                    body: method === "POST" ? {} : undefined,
                });

                assert.equal(status, 404, `${method} /api/${path}`);
            }
        }
    } finally {
        await world.close();
    }

    assert.equal(existsSync(join(world.data, "extension-stores")), false);
    assert.equal(existsSync(join(world.folder, ".artifacts")), false);
    assert.deepEqual(
        documentKinds(world.data).filter((kind) => DEPTH_KIND.test(kind)),
        [],
    );
});

test("a data folder that ran with every flag on opens again with every flag off", async () => {
    const world = await openWorld([
        "recordsV2",
        "ownedStores",
        "agentFacets",
        "depBuilder",
        "universalKnots",
    ]);

    try {
        const session = await newSession(world.app);

        await world.dropIn({ "probe.ts": probe(1) }, "probe.ts");
        // With a flag on, its member is there: an extension finds it by checking.
        assert.deepEqual((await world.call("x/probe/members")).body, {
            v: 1,
            web: DEPTH_MEMBERS,
            host: ["loadNativeAddon", "knots"],
        });
        // The page carries the flags for the browser modules that read them as they load (`web/depth-flags.js`).
        assert.match((await world.call("../")).text, /id="pocket-depth">\{"recordsV2":true,/);
        await world.restart([]);
        assert.deepEqual(world.app.depth, { flags: DEPTH_OFF });
        assert.deepEqual((await world.call("x/probe/members")).body, { v: 1, web: [], host: [] });
        assert.ok(world.app.config.extensionChoice("probe.ts"));
        assert.equal((await world.call("extension-records/spaces")).status, 200);
        assert.ok(await world.app.harness.conversation(session, context), "the session is kept");
    } finally {
        await world.close();
    }
});
