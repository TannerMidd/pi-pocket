// The People panel and the Chat sheet slide out for a moment after they close: a chat message that comes then is new.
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

test("A chat message that comes while the People panel or Chat sheet slides out stays unread", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "people-unread-close"),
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

    // Close the People panel (desktop) or the Chat sheet (phone), then, after a delay, a message from Mara comes.
    const closeThenMessage = async (close: string, after: number, text: string) => {
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "chat" })`);
        await ready(`!!document.querySelector(".chat-log") && !document.querySelector(".leaving")`);
        await ready(`(await import("/chat.js")).chatUnread() === 0`);
        await page.evaluate(
            `const { applyChat } = await import("/people-state.js"); const { store } = await import("/store.js"); ${close}; setTimeout(() => { window.__leaving = !!document.querySelector(".leaving .chat-log"); applyChat({ conversationId: store.state.conversationId, messages: [{ id: "${text}", userId: ${JSON.stringify(mara.id)}, name: "Mara", text: "${text}", at: Date.now() }] }); }, ${after})`,
        );
        await ready(`!document.querySelector(".chat-log")`);
        // The message came while the log was still on screen, leaving: a check that the timing holds.
        await ready(`window.__leaving === true`);
        await ready(`(await import("/chat.js")).chatUnread() === 1`);
        await ready(
            `(await import("/store.js")).store.state.notices.some((x) => x.message.includes("${text}"))`,
        );
        await ready(`(await import("/people-state.js")).markChatRead() ?? true`);
    };

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await ready(`!!document.querySelector(".session-row")`);
    await page.navigate(`${base}/s/${Number(id)}`);
    await ready(`(await import("/store.js")).store.state.server?.collab >= 2`);

    const panelClose = `document.querySelector('[aria-label="Close the People panel"]').click()`;

    await closeThenMessage(panelClose, 50, "panel-50");
    await closeThenMessage(panelClose, 150, "panel-150");

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${Number(id)}`);
    await ready(`(await import("/store.js")).store.state.server?.collab >= 2`);

    const sheetClose = `(await import("/store.js")).closeSheet()`;

    await closeThenMessage(sheetClose, 50, "sheet-50");
    await closeThenMessage(sheetClose, 150, "sheet-150");
});
