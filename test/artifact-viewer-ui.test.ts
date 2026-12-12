// The full-screen artifact and image viewers in Chromium: they hold the keys, not the message box behind them.
import { cleanUp, context, openApp, owner, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import createArtifacts from "../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../src/server/host.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

const state = (page: BrowserPage) =>
    page
        .evaluate(
            `
        const box = document.querySelector(".composer textarea");
        const active = document.activeElement;

        return JSON.stringify({
            sheet: window.__store.state.sheet?.type ?? null,
            draft: [box.value, box.selectionStart, box.selectionEnd],
            inBox: active === box,
            inViewer: Boolean(active?.closest(".viewer, .lightbox")),
        });
    `,
        )
        .then(
            (text) =>
                JSON.parse(text) as {
                    sheet: string | null;
                    draft: [string, number, number];
                    inBox: boolean;
                    inViewer: boolean;
                },
        );

test(
    "a viewer takes the keys from the message box, keeps Tab inside, and Esc gives them back",
    real,
    async () => {
        const app = await openApp(scriptedModel());
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "viewer-ui-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const { id } = await app.commands.createSession(owner(app), { cwd: work });
            const tool = createArtifacts({} as PocketHost).tools![0]!;

            await tool.execute(
                { id: "page", title: "Page", content: "<p>One</p>" } as never,
                {
                    conversationId: id,
                    taskId: 1,
                    callId: "1",
                    agent: async () => ({ cwd: work }),
                    snapshot: app.harness.snapshot.bind(app.harness),
                    commit: app.harness.commit.bind(app.harness),
                } as never,
                context,
            );
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const page = await browsers.open(1);

            await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${id}`);
            await until(
                async () =>
                    (await page.evaluate(
                        `return String(!!document.querySelector(".composer textarea"))`,
                    )) === "true",
                "the message box",
            );
            await page.evaluate(`
            window.__store = (await import("/store.js")).store;
            const box = document.querySelector(".composer textarea");

            box.focus();
        `);

            // Key presses, as a person types: CDP's insertText goes to the last field even when focus left it.
            for (const key of "keep draft") {
                await page.press(key === " " ? "Space" : key);
            }

            assert.deepEqual((await state(page)).draft, ["keep draft", 10, 10], "the keys type");
            await page.evaluate(
                `document.querySelector(".composer textarea").setSelectionRange(0, 4)`,
            );

            for (const sheet of [
                `{ type: "viewer", id: "page", version: 1 }`,
                `{ type: "image", src: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>", alt: "Dot" }`,
            ]) {
                await page.evaluate(`(await import("/store.js")).openSheet(${sheet})`);
                await until(async () => (await state(page)).inViewer, "the viewer takes focus");

                // A box behind that takes focus later (a session All artifacts opened) gives it back.
                await page.evaluate(`document.querySelector(".composer textarea").focus()`);
                assert.equal(
                    (await state(page)).inViewer,
                    true,
                    "focus behind the viewer comes back",
                );

                for (const key of "atlas") {
                    await page.press(key);
                }

                assert.deepEqual(
                    (await state(page)).draft,
                    ["keep draft", 0, 4],
                    "typing stays out",
                );

                for (const key of [
                    "Tab",
                    "Tab",
                    "Tab",
                    "Tab",
                    "Tab",
                    "Tab",
                    "Tab",
                    "Tab",
                    "Shift+Tab",
                ]) {
                    await page.press(key);
                    assert.equal((await state(page)).inViewer, true, `${key} stays in the viewer`);
                }

                await page.press("Escape");
                await until(async () => {
                    const now = await state(page);

                    return now.sheet === null && now.inBox;
                }, "Esc closes it and the message box has the keys again");
                assert.deepEqual((await state(page)).draft, ["keep draft", 0, 4]);
            }
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        }
    },
);
