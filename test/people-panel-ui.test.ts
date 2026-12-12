// The People panel and sheet as people use them: a chat message's actions from the keyboard, the focus after Close,
// tabs that keep their labels apart, the driver's own wording, and the access buttons that ask before they give.
import {
    cleanUp,
    fakeTab,
    loopback,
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
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

test("People panel: keyboard actions, focus after Close, tabs, driver wording, and access asks first", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "people-panel"),
        load: async () => undefined,
        save: () => {},
    });
    const id = await newSession(app);
    const mara = app.config.addUser("Mara", "guest").user;
    const reader = app.config.addUser("Reader", "viewer").user;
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
    await page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);
    await ready(`!!document.querySelector(".topbar .people-button")`);
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "chat" })`);
    await ready(`document.querySelectorAll(".chat-text").length === 2`);

    // A message opens its actions from the keyboard, and Escape closes them.
    await page.evaluate(`document.querySelector(".chat-text").focus()`);
    assert.equal(await value(`document.activeElement.getAttribute("role")`), "button");
    await page.press("Enter");
    await ready(`document.activeElement.getAttribute("aria-expanded") === "true"`);
    await ready(`!!document.querySelector(".chat-actions")`);
    await page.press("Escape");
    await ready(`!document.querySelector(".chat-actions")`);
    assert.equal(await value(`document.activeElement.classList.contains("chat-text")`), "true");

    // Close puts the focus back on the People button, not on the page.
    await page.evaluate(`document.querySelector('[aria-label="Close the People panel"]').click()`);
    await ready(`document.activeElement.classList.contains("people-button")`);

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${Number(id)}`);
    await ready(`!!document.querySelector(".topbar .people-button")`);
    await ready(`(await import("/store.js")).store.state.server?.collab >= 2`);
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "chat" })`);
    await ready(`!!document.querySelector(".people-content .segmented.tabs")`);

    // New chat messages show as a badge on Chat, and no tab label runs past its tab.
    const tabsQuery = `[...document.querySelectorAll(".segmented.tabs button")]`;

    await page.evaluate(
        `[...document.querySelectorAll(".segmented.tabs button")].find((b) => b.textContent.trim() === "Notes").click()`,
    );
    await ready(`!!document.querySelector("textarea.notes")`);
    await app.collab.postChat(id, mara, { text: "One more.", requestId: "m2" });
    await ready(`document.querySelector(".tab-unread")?.textContent === "1"`);
    assert.equal(
        await value(`document.querySelector(".segmented.tabs button").getAttribute("aria-label")`),
        "Chat, 1 new",
    );
    assert.equal(
        await value(
            `[...document.querySelectorAll(".segmented.tabs button")].every((b) => b.scrollWidth <= b.clientWidth)`,
        ),
        "true",
    );

    // With the Chat tab open on a hidden page, a message stays unread until the page shows again.
    const unread = `(() => { const { state } = window.pocketStore; return state.chat.filter((m) => m.kind !== "event" && m.userId !== state.me.id && m.at > state.chatRead).length; })()`;
    const shown = (hidden: boolean) =>
        page.evaluate(
            `Object.defineProperty(document, "visibilityState", { value: "${hidden ? "hidden" : "visible"}", configurable: true }); document.dispatchEvent(new Event("visibilitychange"))`,
        );

    await page.evaluate(`window.pocketStore = (await import("/store.js")).store`);
    await page.evaluate(`${tabsQuery}[0].click()`);
    await ready(`${unread} === 0`);
    await shown(true);
    await app.collab.postChat(id, mara, { text: "While away.", requestId: "m3" });
    await ready(`window.pocketStore.state.chat.at(-1).text === "While away."`);
    assert.equal(await value(unread), "1");
    await shown(false);
    await ready(`${unread} === 0`);

    // The driver reads their own wording.
    await app.collab.turns(id, owner(app), { action: "on" });
    await ready(`document.querySelector(".people-content").textContent.includes("You're driving")`);
    await app.collab.turns(id, mara, { action: "ask" });
    await ready(
        `document.querySelector(".people-turns-ask")?.textContent === "Mara asks to drive" && !!document.querySelector('[aria-label="Hand over to Mara"]')`,
    );
    // The bar above the message box says the same, with one Hand over.
    await ready(
        `document.querySelector(".driver-ask")?.textContent.trim() === "Mara asks to drive" && [...document.querySelectorAll(".driver-bar button")].filter((b) => b.textContent.trim().startsWith("Hand over")).length === 1 && !!document.querySelector('.driver-bar [aria-label="Hand over to Mara"]')`,
    );
    await app.collab.turns(id, owner(app), { action: "off" });

    // Allow steering asks first: a No changes nothing.
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "people" })`);
    await ready(`!!document.querySelector(".person-role.role-viewer")`);
    await page.evaluate(`window.asked = []; window.confirm = (q) => (window.asked.push(q), false)`);
    await page.evaluate(
        `[...document.querySelectorAll(".person-actions button")].find((b) => b.textContent.trim() === "Allow steering").click()`,
    );
    assert.match(await value(`window.asked[0]`), /^Let Reader steer Pi\?/);
    assert.equal(app.config.users.find((user) => user.id === reader.id)?.role, "viewer");
});
