// The session message box in Chromium, with a phone's touch input.
import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const landscape = (height: number) => ({ width: 844, height, scale: 1, mobile: true });

after(cleanUp);

async function withComposer(check: (page: BrowserPage) => Promise<void>) {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "composer-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport(landscape(390));
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                (await page.evaluate(
                    `return String(!!document.querySelector(".composer textarea"))`,
                )) === "true",
            "the message box",
        );
        await check(page);
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
}

test("the landscape keyboard leaves commands and Send reachable", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport(landscape(290));
        await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.focus();
            box.value = "/";
            box.dispatchEvent(new InputEvent("input", { bubbles: true }));
        `);
        await page.press("ArrowDown");
        await until(
            async () =>
                (await page.evaluate(`
                    const box = document.activeElement;
                    const list = document.getElementById(box.getAttribute("aria-controls"));
                    const option = document.getElementById(box.getAttribute("aria-activedescendant"));

                    return String(box.matches(".composer textarea") && list?.ariaLabel && option &&
                        option === list.querySelectorAll("[role=option]")[1] &&
                        option.ariaSelected === "true" && option.getBoundingClientRect().top >= 0);
                `)) === "true",
            "the active command in the named list",
        );
        await page.press("Escape");
        await page.setViewport(landscape(170));
        const hits = await page.evaluate(`
            const box = document.activeElement;
            const send = document.querySelector(".send-button");
            const r = send.getBoundingClientRect();

            return String(box.matches(".composer textarea") && !box.hasAttribute("aria-activedescendant") &&
                box.getBoundingClientRect().top >= 0 && [1, r.height / 2, r.height - 1].every(dy =>
                    document.elementFromPoint(r.x + r.width / 2, r.y + dy)?.closest("button") === send));
        `);

        assert.equal(hits, "true", "a tap on Send must not hit Account in the rail");
    });
});

test("a cached box keeps its files when sign-in finishes before its effects", real, async () => {
    await withComposer(async (page) => {
        const restored = await page.evaluate(`
            const { h, render } = await import("preact");
            const { Composer } = await import("/composer.js");
            const { store, drafts } = await import("/store.js");
            const { personStorage } = await import("/person-storage.js");
            const { me, conversationId } = store.state;
            const key = "attached." + conversationId;
            const saved = JSON.stringify([{ name: "notes.txt", path: "notes.txt", size: 12 }]);
            const root = document.createElement("div");

            drafts.set(conversationId, "Check these notes");
            personStorage.set(key, saved);
            // The device copy renders before /api/me. The answer unlocks storage in the
            // same turn, so the next render flushes the first one's pending effects.
            personStorage.identify(null);
            store.set({ me: undefined });
            render(h(Composer), root);
            const hidden = !root.querySelector(".chip") && !root.querySelector("textarea").value;

            personStorage.identify(me.id);
            store.set({ me });
            render(h(Composer), root);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const result = [hidden, root.querySelector("textarea").value,
                root.querySelector(".chip-name")?.textContent, personStorage.get(key) === saved];

            render(null, root);

            return JSON.stringify(result);
        `);

        assert.deepEqual(JSON.parse(restored), [true, "Check these notes", "notes.txt", true]);
    });
});
