// The folder picker is told which places this machine has besides folders: a Windows server lists the drives that are
// there, and a server on any other system lists none.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { createHandler } from "../src/server/http.ts";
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

test("the folder picker is told the machine's drives, and none on another system", async () => {
    const answer = await fetch(`${base}/api/fs?path=${encodeURIComponent(root)}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    assert.equal(answer.status, 200);

    const listing = (await answer.json()) as { dirs: unknown[]; drives?: unknown };

    assert.ok(Array.isArray(listing.dirs));
    assert.ok(Array.isArray(listing.drives));

    // This test runs where Pi Pocket builds, never on Windows: the field is there, and it says nothing.
    if (process.platform !== "win32") {
        assert.deepEqual(listing.drives, []);
    }
});
