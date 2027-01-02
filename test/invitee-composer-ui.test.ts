// A person invited to 1 session sends from the message box (`hello` gives their session ids as numbers). A viewer of
// that session cannot, and neither can the person after the owner takes the session away.
import {
    cleanUp,
    loopback,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

test("an invitee sends from the message box; a viewer and a removed invitee cannot", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "browsers"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setOnboarding(owner(app), "done");
    await new Promise<void>((resolve) => server.listen(listen, resolve));

    const id = await newSession(app);
    const invited = app.config.addUser("Ivy", "guest", [String(id)]);
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1, { viewport: VIEWPORTS.mobile });
    const see = (condition: string) =>
        until(async () => (await page.evaluate(`Boolean(${condition})`)) === "true", condition);

    await page.navigate(`${base}/login?token=${encodeURIComponent(invited.token)}&next=/s/${id}`);
    await see("document.querySelector('.composer textarea')");
    await page.evaluate("document.querySelector('.composer textarea').focus()");
    await page.type(undefined, "Hello from the invitee");
    await see("document.querySelector('.send-button.ready')");
    await page.click({ selector: ".send-button.ready" });
    await until(
        async () => (await modelTexts(app, id)).join().includes("Hello from the invitee"),
        "the invitee's message to reach Pi",
    );
    await see("document.querySelector('.composer textarea').value === ''");

    const post = async (token: string, text: string) => {
        const response = await fetch(`${base}/api/c/${id}/submit`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({ text, requestId: crypto.randomUUID() }),
        });

        return response.status;
    };

    const viewer = app.config.addUser("Vic", "viewer", [String(id)]);

    assert.equal(await post(viewer.token, "From the viewer"), 403);

    // The owner moves the invitee to another session: the same tab loses its box, and the server refuses.
    const elsewhere = await newSession(app);

    await app.setAccess(owner(app), invited.user.id, { sessions: [String(elsewhere)] });
    await see(`location.pathname !== '/s/${id}' || !document.querySelector('.composer textarea')`);
    assert.equal(await post(invited.token, "After removal"), 404);
    assert.doesNotMatch((await modelTexts(app, id)).join(), /From the viewer|After removal/);

    // The viewer's own app has no message box in that session.
    const watching = await browsers.open(2, { viewport: VIEWPORTS.mobile });

    await watching.navigate(
        `${base}/login?token=${encodeURIComponent(viewer.token)}&next=/s/${id}`,
    );
    await until(
        async () =>
            (await watching.evaluate("Boolean(document.querySelector('.view-only'))")) === "true",
        "the view-only footer",
    );
    assert.equal(
        await watching.evaluate("Boolean(document.querySelector('.composer textarea'))"),
        "false",
    );
});
