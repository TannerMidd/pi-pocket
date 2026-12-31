// Every depth feature is off by default, and then `web` has none of its members: the app is 1.0.0-beta.3.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
