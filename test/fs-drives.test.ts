// The folder picker is told the machine's drive roots on Windows (`C:\`, `R:\`, …), and none on other systems.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { createHandler } from "../src/server/http.ts";
import { probeWindowsDrives } from "../src/server/http/api.ts";
import { type App, cleanUp, openApp, root, scriptedModel } from "./helpers.ts";

let app: App;
let server: Server;
let base = "";

before(async () => {
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("probeWindowsDrives returns drive root paths on Windows, skips timed-out offline drives, and returns none elsewhere", async () => {
    const present = new Set(["C:\\", "R:\\", "Z:\\"]);

    assert.deepEqual(await probeWindowsDrives("win32", async (path) => present.has(path), 50), [
        "C:\\",
        "R:\\",
        "Z:\\",
    ]);
    assert.deepEqual(
        await probeWindowsDrives(
            "win32",
            (path) => (path === "Z:\\" ? new Promise<boolean>(() => {}) : present.has(path)),
            20,
        ),
        ["C:\\", "R:\\"],
    );
    assert.deepEqual(await probeWindowsDrives("linux", () => true, 50), []);
    assert.deepEqual(await probeWindowsDrives("darwin", () => true, 50), []);
});

test("the folder listing includes drives, empty on non-Windows systems", async () => {
    const answer = await fetch(`${base}/api/fs?path=${encodeURIComponent(root)}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    assert.equal(answer.status, 200);

    const listing = (await answer.json()) as { dirs: unknown[]; drives?: unknown };

    assert.ok(Array.isArray(listing.dirs));
    assert.ok(Array.isArray(listing.drives));

    if (process.platform !== "win32") {
        assert.deepEqual(listing.drives, []);
    }
});
