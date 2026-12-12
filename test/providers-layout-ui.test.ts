// The Providers sheet's layout, and the status line's taps, in a real Chromium: on a phone the providers come first and
// the owner's settings follow, each a tap away from the top; on a wide screen a sheet without the settings' column uses
// its whole width; and a tap inside the context popover is the popover's, not the status line's.
import { cleanUp, newSession, openApp, root, scriptedModel, until, type App } from "./helpers.ts";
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
let session: number;
let pages = 0;

const inPage = async <T>(page: Page, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

/** A page signed in with `token`, at `viewport`, with the app loaded. */
async function signedIn(token: string, viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]) {
    const page = await browsers.open(++pages);

    await page.setViewport(viewport);
    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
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

const openProviders = async (page: Page) => {
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "providers" })`);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".provider-item") !== null)`,
            ),
        "the providers",
        20_000,
    );
};

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    session = Number(await newSession(app));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "providers-layout-ui-")),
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

test(
    "on a phone the owner's providers come first, and each setting is a tap away",
    real,
    async () => {
        const page = await signedIn(app.config.ownerToken, VIEWPORTS.mobile);

        await openProviders(page);
        // The sheet slides up as it opens: measure once it is in place.
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[aria-label="Search providers"]').getBoundingClientRect().bottom < innerHeight)`,
                ),
            "the search in view",
        );

        const shown = await inPage<{
            search: number;
            height: number;
            jumps: string[];
            order: [number, number, number];
            side: boolean;
        }>(
            page,
            `
        const search = document.querySelector('[aria-label="Search providers"]');
        const controls = [...document.querySelectorAll(".sheet-body button, .sheet-body input, .sheet-body select")];

        return JSON.stringify({
            search: search.getBoundingClientRect().bottom,
            height: innerHeight,
            jumps: [...document.querySelectorAll(".providers-jumps button")].map((each) => each.textContent.trim()),
            order: [search, document.querySelector("#providers-subagents input"), document.querySelector("#classifier-model")]
                .map((each) => controls.indexOf(each)),
            side: document.querySelector(".providers-side") !== null,
        });
    `,
        );

        assert.ok(shown.search < shown.height, "the search shows without scrolling");
        assert.deepEqual(shown.jumps, ["Subagent models", "Classifier model", "Wait for a limit"]);
        assert.equal(shown.side, false, "no column beside the providers");
        assert.ok(
            shown.order[0] < shown.order[1] && shown.order[1] < shown.order[2],
            `keys reach the search, then the subagent models, then the classifier: ${shown.order}`,
        );

        await page.evaluate(
            `[...document.querySelectorAll(".providers-jumps button")].find((each) => each.textContent.trim() === "Classifier model").click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `
                const target = document.querySelector("#providers-classifier");
                const box = target.getBoundingClientRect();

                return JSON.stringify(document.activeElement === target && box.top >= 0 && box.top < innerHeight - 80);
            `,
                ),
            "the classifier setting in view, with the focus",
        );
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        page.close();
    },
);

test(
    "on a wide screen, Providers keeps its two columns for the owner and uses its whole width for a guest",
    real,
    async () => {
        const owner = await signedIn(app.config.ownerToken, VIEWPORTS.desktop);

        await openProviders(owner);

        const columns = await inPage<{ side: boolean; jumps: boolean; main: number; body: number }>(
            owner,
            `return JSON.stringify({
            side: document.querySelector(".providers-side") !== null,
            jumps: document.querySelector(".providers-jumps") !== null,
            main: document.querySelector(".providers-main").getBoundingClientRect().width,
            body: document.querySelector(".sheet-body").clientWidth,
        })`,
        );

        assert.equal(columns.side, true);
        assert.equal(columns.jumps, false, "the settings are beside the providers, not under them");
        assert.ok(columns.main < columns.body * 0.6, "the providers take one of two columns");
        owner.close();

        const added = app.config.addUser("Guest", "guest", [String(session)]);
        const guest = await signedIn(added.token, VIEWPORTS.desktop);

        await openProviders(guest);

        const single = await inPage<{ main: number; body: number; side: boolean }>(
            guest,
            `
        const body = document.querySelector(".sheet-body");
        const style = getComputedStyle(body);

        return JSON.stringify({
            main: document.querySelector(".providers-main").getBoundingClientRect().width,
            body: body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            side: document.querySelector(".providers-side") !== null,
        });
    `,
        );

        assert.equal(single.side, false);
        assert.ok(
            single.main > single.body * 0.9,
            `one column fills the sheet, less its scroll bar: ${single.main} of ${single.body}`,
        );
        guest.close();
    },
);

test("a tap in the context popover is not a tap on the status line", real, async () => {
    const page = await signedIn(app.config.ownerToken, VIEWPORTS.mobile);

    await page.navigate(`${base}/s/${session}`);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".status-line .context") !== null)`,
            ),
        "the status line",
        20_000,
    );
    assert.equal(
        await inPage<boolean>(
            page,
            `return JSON.stringify(matchMedia("(pointer: coarse)").matches)`,
        ),
        true,
        "a touch screen",
    );

    const notices = `JSON.stringify((await import("/store.js")).store.state.notices.length)`;

    await page.evaluate(`document.querySelector(".status-line .context").click()`);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".context-menu") !== null)`,
            ),
        "the context popover",
    );

    const before = await inPage<number>(page, `return ${notices}`);

    await page.evaluate(`
        document.querySelector(".context-menu .context-pop-head").click();
        document.querySelector(".context-menu input")?.click();
    `);
    assert.equal(
        await inPage<number>(page, `return ${notices}`),
        before,
        "no notice from the popover",
    );

    // A tap on the line itself, off its controls, still says what it shows.
    await page.evaluate(`document.querySelector(".status-line").click()`);
    await until(
        async () => (await inPage<number>(page, `return ${notices}`)) > before,
        "the status line's notice",
    );
    page.close();
});
