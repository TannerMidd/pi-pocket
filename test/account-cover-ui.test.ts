// The cover over a page restored from the back-forward cache, while the server says whose cookie the browser has.
import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

test("Escape does not take the account cover away while the check runs", real, async () => {
    const app = await openApp(scriptedModel());
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    let identity = Promise.withResolvers<void>();
    let hold = false;
    const server = createServer(async (request, response) => {
        if (hold && request.url === "/api/me") {
            await identity.promise;
        }

        await handle(request, response);
    });
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "account-cover-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const state = async () =>
            JSON.parse(
                await page.evaluate(`
                    const cover = document.querySelectorAll("dialog.account-cover");

                    return JSON.stringify({
                        covers: cover.length,
                        open: cover[0]?.open ?? false,
                        hidden: getComputedStyle(document.querySelector("#app")).visibility === "hidden",
                    });
                `),
            ) as { covers: number; open: boolean; hidden: boolean };
        // What the browser does as it leaves the page to its back-forward cache and shows it again.
        const restore = () =>
            page.evaluate(`
                dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
                dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
            `);

        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        assert.ok(await page.waitFor({ selector: ".composer textarea" }));

        hold = true;
        await restore();
        await until(async () => (await state()).open, "the cover");

        for (let press = 0; press < 3; press++) {
            await page.press("Escape");
            await new Promise((resolve) => setTimeout(resolve, 150));
            assert.equal((await state()).open, true, "the cover after Escape");
        }

        // Nothing of the page shows behind it, even for the moment between a close and the cover opening again.
        assert.deepEqual(await state(), { covers: 1, open: true, hidden: true });

        // A second cover request while one is up keeps the one.
        await restore();
        assert.deepEqual(await state(), { covers: 1, open: true, hidden: true });

        identity.resolve();
        await until(async () => (await state()).covers === 0, "the cover taken away");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.deepEqual(await state(), { covers: 0, open: false, hidden: false });

        // The next restore covers the page again, and ends again.
        identity = Promise.withResolvers<void>();
        await restore();
        await until(async () => (await state()).open, "the second cover");
        identity.resolve();
        await until(async () => (await state()).covers === 0, "the second cover taken away");
        assert.deepEqual(await state(), { covers: 0, open: false, hidden: false });
    } finally {
        identity.resolve();
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
