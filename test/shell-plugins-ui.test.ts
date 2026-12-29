// The installed shell parts in one session. A switch in one part must not strand the user in another.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { clickNavigation } from "./navigation-click.ts";

test(
    "a session on Home reaches the Files dock through Navigation, with independent recovery controls",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        const app = await openApp(scriptedModel(), undefined, undefined, undefined, {
            newProfile: true,
        });
        const id = await newSession(app);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const tabs = new Browsers({
            dataDir: join(root, "shell"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await tabs.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
            cleanUp();
        });
        await app.setOnboarding(owner(app), "done");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await tabs.open(1);
        const count = async (selector: string) =>
            Number(
                await page.evaluate(
                    `document.querySelectorAll(${JSON.stringify(selector)}).length`,
                ),
            );

        const one = async (selector: string) => {
            try {
                await until(async () => (await count(selector)) === 1, `one ${selector}`);
            } catch (error) {
                t.diagnostic(
                    await page.evaluate(`return JSON.stringify({
                    body: document.body.innerText.slice(-900),
                    places: [...document.querySelectorAll('[data-place]')].map(b => b.dataset.place),
                    sheet: (await import('/store.js')).store.state.sheet?.type,
                    hits: document.querySelectorAll(${JSON.stringify(selector)}).length
                })`),
                );

                throw error;
            }
        };

        const click = async (selector: string) => {
            await one(selector);
            await clickNavigation(page, { selector });
        };

        const toggle = (file: string, enabled: boolean) =>
            app.setExtensionEnabled(owner(app), file, enabled);

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/`);
        await one(".splash-row");
        await one(".rail-brand");
        await toggle("pocket-navigation.ts", false);
        await one('[data-recovery="navigation"] [data-nav="account"]');
        await click(".splash-row");
        await until(
            async () =>
                (await page.evaluate(`(await import('/store.js')).store.state.conversationId`)) ===
                String(id),
            "the session picked on Home",
        );
        await toggle("pocket-navigation.ts", true);
        await one(".topbar .navigation-trigger");
        await one(".composer textarea");
        await click(".desktop-rail:not([data-recovery]) .rail-tools");
        await click('.sheet-host [data-place="files"]');
        await one(".files-tile");
        await until(
            async () => (await count('.sheet-host [data-place="files"]')) === 0,
            "Tools to close",
        );
        await click(".rail-brand");
        await one(".splash-row");
        await until(
            async () => (await count(".files-tile")) === 0,
            "the Files panel to leave Home",
        );
        await toggle("pocket-home.ts", false);
        await one(".pane .empty .button.primary");
        await one(".desktop-rail .rail-tools");
        await toggle("pocket-home.ts", true);
        await one(".splash-row");
        await page.setViewport(VIEWPORTS.mobile);
        await one(".home-list .sessions");
        await one(".mobile-rail .rail-account");
        assert.equal(await count(".sessions"), 1);
    },
);
