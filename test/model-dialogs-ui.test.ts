// The model dialogs on small screens, in a real Chromium: a phone held sideways gets one scroll area in the model
// picker, and the endpoint form keeps its focused field in view when the keyboard takes part of the screen.
import { cleanUp, openApp, root, scriptedModel, until, type App } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage as Page } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let base: string;
let pages = 0;

const inPage = async <T>(page: Page, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

/** The owner's page at `viewport`, with the app loaded. */
async function owner(viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]) {
    const page = await browsers.open(++pages);

    await page.setViewport(viewport);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<string | null>(
                page,
                `return JSON.stringify((await import("/store.js")).store.state.me?.role ?? null)`,
            )) !== null,
        "the app",
        20_000,
    );

    return page;
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "model-dialogs-ui-")),
        load: async () => undefined,
        save: () => {},
    });
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a phone held sideways scrolls the model picker as one area", real, async () => {
    const page = await owner({ ...VIEWPORTS.mobile, width: 844, height: 390 });

    await page.evaluate(`(await import("/store.js")).openSheet({ type: "model" })`);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".model-menu .pop-menu-list") !== null)`,
            ),
        "the model picker",
        20_000,
    );

    const list = await inPage<{ overflow: string; nested: boolean }>(
        page,
        `
        const list = document.querySelector(".model-menu .pop-menu-list");

        return JSON.stringify({
            overflow: getComputedStyle(list).overflowY,
            nested: list.scrollHeight > list.clientHeight + 1,
        });
    `,
    );

    assert.equal(list.overflow, "visible", "the list does not scroll by itself");
    assert.equal(list.nested, false, "the list shows all its rows inside the picker's scroll");
    page.close();
});

test(
    "the endpoint form keeps the focused field in view, and one model ID typed twice is one model",
    real,
    async () => {
        const page = await owner(VIEWPORTS.mobile);

        await page.evaluate(`(await import("/store.js")).openSheet({ type: "providers" })`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll(".provider-item")].some((each) => each.textContent.includes("OpenAI Compatible")))`,
                ),
            "the OpenAI Compatible row",
            20_000,
        );
        await page.evaluate(`
        [...document.querySelectorAll(".provider-item")]
            .find((each) => each.textContent.includes("OpenAI Compatible"))
            .querySelector(".provider-actions button")
            .click();
    `);

        const field = `
        const field = document.activeElement;
        const box = field.getBoundingClientRect();

        return JSON.stringify(
            field.closest(".custom-endpoint-form") !== null &&
                box.top >= 0 &&
                box.bottom <= (visualViewport?.height ?? innerHeight) + 1,
        );
    `;

        await until(async () => await inPage<boolean>(page, field), "the Name field in view");

        // A keyboard takes the lower half: the field comes back into view.
        await page.setViewport({ ...VIEWPORTS.mobile, height: 300 });
        await until(async () => await inPage<boolean>(page, field), "the Name field in view again");

        await page.setViewport(VIEWPORTS.mobile);
        await page.evaluate(`
        const input = document.querySelector('[aria-label="Model ID"]');

        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "rowan-7b, rowan-7b");
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
        await page.evaluate(
            `document.querySelector('[aria-label="Model ID"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelectorAll(".custom-endpoint-model").length > 0)`,
                ),
            "the typed model",
        );
        assert.equal(
            await inPage<number>(
                page,
                `return JSON.stringify(document.querySelectorAll(".custom-endpoint-model").length)`,
            ),
            1,
        );
        page.close();
    },
);
