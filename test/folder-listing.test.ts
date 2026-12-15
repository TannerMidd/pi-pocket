// The folder picker's listing must not follow a symlink whose target hangs (a stale automount): that stalled the
// whole server when it was a synchronous stat.
import { listSubfolders } from "../src/server/http/api.ts";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";

after(cleanUp);

test("a symlink whose target hangs is left out instead of stalling the folder list", async () => {
    const dir = join(root, "listing-hang");

    mkdirSync(join(dir, "plain"), { recursive: true });
    symlinkSync("/mnt/nonexistent", join(dir, "stuck"));

    const started = Date.now();
    const dirs = await listSubfolders(dir, false, {
        statLink: () => new Promise(() => {}),
        timeoutMs: 25,
    });

    assert.deepEqual(dirs, [{ name: "plain", path: join(dir, "plain") }]);
    assert.ok(Date.now() - started < 2000, "the list did not wait for the hung stat");
});

test("a symlink to a folder still shows, and hidden folders stay out unless asked", async () => {
    const dir = join(root, "listing-links");

    mkdirSync(join(dir, "real"), { recursive: true });
    mkdirSync(join(dir, ".hidden"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "link"));

    assert.deepEqual(await listSubfolders(dir, false), [
        { name: "link", path: join(dir, "link") },
        { name: "real", path: join(dir, "real") },
    ]);
    assert.deepEqual(await listSubfolders(dir, true), [
        { name: ".hidden", path: join(dir, ".hidden") },
        { name: "link", path: join(dir, "link") },
        { name: "real", path: join(dir, "real") },
    ]);
});
