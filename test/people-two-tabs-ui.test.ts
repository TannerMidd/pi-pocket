// One person, 2 tabs of one browser (same storage): the tab with the chat open reads it, the other keeps its badge.
import {
    cleanUp,
    fakeTab,
    loopback,
    newSession,
    openApp,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

test("A chat read in one tab leaves the unread badge in another tab of the same browser", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "people-two-tabs"),
        load: async () => undefined,
        save: () => {},
    });
    const id = await newSession(app);
    const mara = app.config.addUser("Mara", "guest").user;
    const maraTab = fakeTab(id, mara);

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    await app.attach(maraTab.client);

    for (const [index, text] of ["Morning!", "The 09:10 transfer is tight."].entries()) {
        await app.collab.postChat(id, mara, { text, requestId: `m${index}` });
    }

    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const value = (script: string) => page.evaluate(`return String(${script})`);
    const ready = (condition: string) =>
        until(async () => (await value(condition)) === "true", condition);

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await ready(`!!document.querySelector(".session-row")`);
    await page.navigate(`${base}/s/${Number(id)}`);
    await ready(`(await import("/store.js")).store.state.server?.collab >= 2`);
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "chat" })`);
    await ready(`!!document.querySelector(".chat-log")`);
    // Tab B: the same app, same origin and storage, in a frame of its own.
    await page.evaluate(
        `const f = document.createElement("iframe"); f.id = "tab-b"; f.src = "/s/${Number(id)}"; f.style.cssText = "position:fixed;left:0;top:0;width:700px;height:800px;z-index:99999;background:#000"; document.body.append(f)`,
    );
    const tabB = `document.getElementById("tab-b").contentDocument`;

    await ready(
        `!!${tabB}.querySelector(".topbar .people-button") && !${tabB}.querySelector(".people-button .badge")`,
    );
    await app.collab.postChat(id, mara, {
        text: "Two tabs: one has the chat open.",
        requestId: "t2",
    });
    // Tab A shows the chat, so the message counts as read there and in storage.
    await ready(
        `(await import("/store.js")).store.state.chat.at(-1)?.text === "Two tabs: one has the chat open."`,
    );
    await ready(
        `Number(localStorage.getItem("pocket.chatRead.${Number(id)}")) >= (await import("/store.js")).store.state.chat.at(-1).at`,
    );
    // Tab B, with the panel closed, keeps the count on its People button.
    await ready(`${tabB}.querySelector(".people-button .badge")?.textContent === "1"`);
    // Tab B opens the panel on Notes: a new message counts on its Chat tab too.
    await page.evaluate(`${tabB}.querySelector(".topbar .people-button").click()`);
    await ready(`!!${tabB}.querySelector(".segmented.tabs")`);
    await page.evaluate(
        `[...${tabB}.querySelectorAll(".segmented.tabs button")].find((x) => x.textContent.trim() === "Notes").click()`,
    );
    await ready(`!!${tabB}.querySelector("textarea.notes")`);
    await app.collab.postChat(id, mara, { text: "Two tabs: B on Notes.", requestId: "t3" });
    await ready(`${tabB}.querySelector(".tab-unread")?.textContent === "1"`);
});
