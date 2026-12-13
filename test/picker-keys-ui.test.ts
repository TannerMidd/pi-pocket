import { cleanUp, newSession, openApp, root, say, scriptedModel, until } from "./helpers.ts";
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

test("Find and Model expose the visible arrow choice without moving focus", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "picker-keys-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        for (let i = 1; i <= 4; i++) {
            await say(app, id, `match ${i}`);
        }

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const ready = (condition: string) =>
            until(
                async () => (await page.evaluate(`return String(${condition})`)) === "true",
                condition,
            );

        await page.setViewport({ width: 720, height: 450, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await ready(
            `document.body.textContent.includes("match 4") && !!document.querySelector(".model-chip")`,
        );
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "find", query: "match" })`,
        );
        await ready(`document.activeElement.matches(".find-input")`);
        await page.press("ArrowUp");
        await ready(`document.querySelector(".find-result:last-child")?.classList.contains("on")`);
        const visible = await page.evaluate(`
            const input = document.activeElement;
            const row = document.getElementById(input.getAttribute("aria-activedescendant"));
            const rect = row?.getBoundingClientRect();
            const field = input.getBoundingClientRect();
            const body = input.closest(".sheet-body").getBoundingClientRect();

            return String(row?.matches(".find-result.on") && field.top >= body.top &&
                rect.top >= field.bottom && rect.bottom <= body.bottom);
        `);

        assert.equal(visible, "true");
        await page.press("Escape");
        await ready(`!document.querySelector(".find-input")`);

        for (const query of ["", "faux"]) {
            await page.evaluate(`
                document.querySelector(".model-chip").focus();
                (await import("/store.js")).openSheet({ type: "model", query: "${query}" });
            `);
            await ready(
                `document.activeElement.matches("${query ? ".pop-menu-search input" : ".model-menu [role=listbox]"}")`,
            );
            await page.press("ArrowDown");
            await ready(
                `document.querySelector(".model-menu .on[role=option]")?.getAttribute("aria-selected") === "false"`,
            );
            assert.equal(
                await page.evaluate(`
                    const id = document.activeElement.getAttribute("aria-activedescendant");

                    return String(document.getElementById(id)?.matches(".pop-menu-row.on"));
                `),
                "true",
            );
            await page.press("Escape");
            await ready(`document.activeElement.matches(".model-chip")`);
        }
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
