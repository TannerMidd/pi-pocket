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
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

test("People panel: a hidden page leaves chat unread, and access asks first", async (t) => {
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

    const unread = `(() => { const { state } = window.pocketStore; return state.chat.filter((m) => m.kind !== "event" && m.userId !== state.me.id && m.at > state.chatRead).length; })()`;

    const reconnectAndShow = async (visible: boolean) => {
        const before = await value(`window.pocketStore.state.streamId`);

        // Change visibility in the same task, before the new stream opens.
        await page.evaluate(`
            window.pocketStore.reconnectNow();
            Object.defineProperty(document, "visibilityState", { value: "${visible ? "visible" : "hidden"}", configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
        `);
        await ready(`window.pocketStore.state.streamId !== ${JSON.stringify(before)}`);
        const stream = await value(`window.pocketStore.state.streamId`);

        await until(
            () => [...app.clients].some((c) => c.connection === stream && c.visible === visible),
            `new stream reports visible=${String(visible)}`,
        );
    };

    await page.evaluate(`window.pocketStore = (await import("/store.js")).store`);
    await ready(`${unread} === 0`);
    await reconnectAndShow(false);
    await app.collab.postChat(id, mara, { text: "While away.", requestId: "m3" });
    await ready(`window.pocketStore.state.chat.at(-1).text === "While away."`);
    assert.equal(await value(unread), "1");
    await reconnectAndShow(true);
    await ready(`${unread} === 0`);

    // Reconnect full snapshot must not animate; a live delta while visible animates once.
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "0");
    await app.collab.postChat(id, mara, { text: "Live now.", requestId: "m4" });
    await ready(`window.pocketStore.state.chat.at(-1).text === "Live now."`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "1");

    // Leaving chat and returning without a fresh snapshot must not replay earlier messages,
    // and the very first real live delta after returning must still animate as new.
    await page.evaluate(`(await import("/store.js")).closePeople()`);
    await ready(`!document.querySelector('[data-part="people-panel"] .chat-log')`);
    await app.collab.postChat(id, mara, { text: "While chat closed.", requestId: "m4b" });
    await ready(`window.pocketStore.state.chat.at(-1).text === "While chat closed."`);
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "chat" })`);
    await ready(`document.querySelectorAll(".chat-text").length >= 5`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "0");
    await app.collab.postChat(id, mara, { text: "Live after reopen.", requestId: "m4c" });
    await ready(`window.pocketStore.state.chat.at(-1).text === "Live after reopen."`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "1");
    assert.equal(
        await value(`!!document.querySelector(".people-tabs-row .tabs .slide-x")`),
        "true",
    );

    // Delayed single-message full snapshot, first live after empty history, and switching conversation.
    await page.evaluate(`
        const { applyChat } = await import("/people-state.js");
        const cid = window.pocketStore.state.conversationId;
        applyChat({ conversationId: cid, full: true, messages: [{ id: "solo", userId: ${JSON.stringify(mara.id)}, name: "Mara", text: "Solo snapshot", at: Date.now() }] });
    `);
    await ready(`document.querySelectorAll(".chat-text").length === 1`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "0");
    await page.evaluate(`
        const { applyChat } = await import("/people-state.js");
        const cid = window.pocketStore.state.conversationId;
        applyChat({ conversationId: cid, full: true, messages: [] });
        applyChat({ conversationId: cid, full: false, messages: [{ id: "first-live", userId: ${JSON.stringify(mara.id)}, name: "Mara", text: "First live", at: Date.now() }] });
    `);
    await ready(`document.querySelector(".chat-text")?.textContent === "First live"`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "1");

    const other = await newSession(app);

    await page.evaluate(`(await import("/store.js")).navigate(${Number(other)})`);
    await ready(`window.pocketStore.state.conversationId === ${Number(other)}`);
    assert.equal(await value(`document.querySelectorAll(".chat-fresh").length`), "0");

    await page.evaluate(`(await import("/store.js")).openSheet({ type: "people" })`);
    await ready(`!!document.querySelector(".person-role.role-viewer")`);
    await page.evaluate(`window.asked = []; window.confirm = (q) => (window.asked.push(q), false)`);
    await page.evaluate(
        `[...document.querySelectorAll(".person-actions button")].find((b) => b.textContent.trim() === "Allow steering").click()`,
    );
    assert.match(await value(`window.asked[0]`), /^Let Reader steer Pi\?/);
    assert.equal(app.config.users.find((user) => user.id === reader.id)?.role, "viewer");

    // Immediate user removal leaves zero retained content in DOM.
    await page.evaluate(`window.confirm = () => true`);
    await page.evaluate(
        `[...document.querySelectorAll(".person-row")].find((r) => r.textContent.includes("Reader"))?.querySelector(".person-remove")?.click()`,
    );
    await ready(
        `![...document.querySelectorAll(".person-row")].some((r) => r.textContent.includes("Reader"))`,
    );
    assert.equal(
        await value(
            `document.querySelector('.sheet[data-sheet="people"]')?.textContent.includes("Reader") ?? false`,
        ),
        "false",
    );
});
