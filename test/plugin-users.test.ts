import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("plugin test exposes only the IDs of the accounts that make the trial requests", (t) => {
    const root = mkdtempSync(join(tmpdir(), "plugin-users-"));
    const cli = join(import.meta.dirname, "../bin/pi-pocket.js");

    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(
        join(root, "identity.ts"),
        `/** Report who asked. */
        export default function setup(_host, web) {
            web.route("GET", "me", ({ user: { id, role } }) => ({ id, role }), { access: "view" });
        }`,
    );
    writeFileSync(
        join(root, "plugin.test.mjs"),
        `import assert from "node:assert/strict";
        export default async function test({ userIds, request }) {
            const roles = { owner: "owner", guest: "guest", guest2: "guest", viewer: "viewer" };
            assert.deepEqual(Object.keys(userIds).sort(), Object.keys(roles).sort());
            assert.equal(new Set(Object.values(userIds)).size, 4);
            for (const [as, role] of Object.entries(roles)) {
                const id = userIds[as];
                assert.equal(typeof id, "string");
                assert.deepEqual(await request("me", { as }), { status: 200, data: { id, role } });
            }
            assert.deepEqual(await request("me"), await request("me", { as: "owner" }));
            await assert.rejects(request("me", { as: userIds.guest }), /this trial/);
        }`,
    );
    const result = spawnSync(process.execPath, [cli, "plugin", "test", root], {
        cwd: root,
        encoding: "utf8",
        timeout: 90000,
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /current: plugin\.test\.mjs passed/);
});
