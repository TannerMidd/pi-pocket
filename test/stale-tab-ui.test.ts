import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
let app: Awaited<ReturnType<typeof openApp>>;
let server: ReturnType<typeof createServer>;
let browsers: Browsers;
let page: BrowserPage;
let loads = 0;

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    const path = `/s/${await newSession(app)}`;
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (request.url === path) {
            loads++;
        }

        return handle(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "stale-tab-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(path)}`,
    );
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a notice in the old layout takes no width from the pane", real, async () => {
    for (const viewport of [
        { width: 2550, height: 1440, scale: 1, mobile: false },
        { width: 390, height: 844, scale: 2, mobile: true },
    ]) {
        await page.setViewport(viewport);
        const geometry = await page.evaluate(`
            const { notify, dismiss } = await import("/notices.js");
            const id = notify("info", "An update is available.");
            await new Promise(requestAnimationFrame);
            const pane = document.querySelector(".layout > .pane");
            const row = pane.querySelector(":scope > .topbar + .notices[role=status]");
            const width = pane.offsetWidth;
            const legacy = row.cloneNode(true);
            pane.parentElement.append(legacy);
            try {
                const box = legacy.getBoundingClientRect();
                return JSON.stringify({
                    lost: width - pane.offsetWidth,
                    visible: box.height > 0 && box.left >= 0 && box.right <= innerWidth,
                    current: getComputedStyle(row).position === "relative" && row.offsetWidth <= width,
                });
            } finally {
                legacy.remove();
                dismiss(id);
            }
        `);

        assert.deepEqual(JSON.parse(geometry), { lost: 0, visible: true, current: true });
    }
});

test(
    "a changed release on reconnect reloads once, after typing and the update notice",
    real,
    async () => {
        const original = app.hello.bind(app);
        let updated = false;

        app.hello = async (user) => {
            const hello = await original(user);

            // An extension can change the session cache build without changing the app's release.
            hello.server.build = "0123456789abcdef";

            if (updated) {
                hello.server.pocketVersion = "99.0.0";
            }

            return hello;
        };

        const reconnect = async () => {
            await page.evaluate(`
                const { store } = await import("/store.js");
                window.previous = store.state.streamId;
                store.reconnectNow();
            `);
            await until(
                async () =>
                    (await page.evaluate(
                        `return (await import("/store.js")).store.state.streamId !== window.previous`,
                    )) === "true",
                "the next hello",
            );
        };

        await reconnect();
        await delay(1500);
        assert.equal(loads, 1, "same release");
        await page.fill({ selector: ".composer textarea" }, "still writing");
        updated = true;
        await reconnect();
        await delay(1500);
        assert.equal(loads, 1, "typing");
        await page.evaluate(`
            const { notify } = await import("/notices.js");
            window.notice = notify("info", "Updated.");
        `);
        await page.fill({ selector: ".composer textarea" }, "");
        await page.evaluate("document.activeElement.blur()");
        await delay(1500);
        assert.equal(loads, 1, "the update outcome is still visible");
        // Even a stale /api/me on the next load must not cause a reload loop on the same version mismatch.
        const old = new Set(app.clients);

        updated = false;
        await page.evaluate(`(await import("/notices.js")).dismiss(window.notice)`);
        await until(() => loads === 2, "the updated page");
        await until(
            () => [...app.clients].some((client) => !old.has(client)),
            "the new connection",
        );
        assert.ok(await page.waitFor({ selector: ".composer textarea" }));
        updated = true;
        await reconnect();
        await delay(1500);
        assert.equal(loads, 2, "no reload loop");
    },
);
