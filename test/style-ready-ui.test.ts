// `pocket.style` says when a stylesheet applies, in a real page: true once it does, false when it does not load or its
// module goes first, and never an error for a module that does not wait.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
/** Requests for `slow.css`, which wait here. */
const held: (() => void)[] = [];

const inPage = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;

before(async () => {
    if (real.skip) {
        return;
    }

    const folder = join(root, "data", "extensions", "styled");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        `${folder}.ts`,
        `/** Styled */\nexport default (_host, web) => { web.client("styled"); };\n`,
    );
    writeFileSync(
        join(folder, "index.js"),
        `export default (pocket) => { globalThis.styledPocket = pocket; };\n`,
    );
    writeFileSync(join(folder, "look.css"), `.styled-probe { width: 123px; }\n`);
    writeFileSync(join(folder, "slow.css"), `.styled-probe { height: 45px; }\n`);

    app = await openApp(scriptedModel());
    await app.setExtensionEnabled(owner(app), "styled.ts", true);

    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (request.url?.includes("slow.css")) {
            held.push(() => handle(request, response));
        } else {
            handle(request, response);
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "style-ready-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${await newSession(app)}`);
    await until(
        () => inPage<boolean>(`return JSON.stringify(Boolean(globalThis.styledPocket))`),
        "the module",
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the promise is true once the stylesheet applies, and false when it does not load",
    real,
    async () => {
        const result = await inPage<{
            ready: boolean;
            width: string;
            missing: boolean;
            outside: string;
        }>(`
        const pocket = globalThis.styledPocket;
        const probe = document.createElement("div");

        probe.className = "styled-probe";
        document.body.append(probe);

        const ready = await pocket.style("look.css");
        const width = getComputedStyle(probe).width;
        const missing = await pocket.style("missing.css");
        let outside = "";

        try {
            pocket.style("../other.css");
        } catch (error) {
            outside = error.message;
        }

        return JSON.stringify({ ready, width, missing, outside });
    `);

        assert.equal(result.ready, true);
        assert.equal(result.width, "123px");
        assert.equal(result.missing, false);
        assert.match(result.outside, /not in the module's own folder/);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll(".notice")].some((each) => each.textContent.includes("missing.css did not load")))`,
                ),
            "the notice",
        );
    },
);

test("a module that goes takes its stylesheets, and what it waits for is false", real, async () => {
    await inPage(`
        const pocket = globalThis.styledPocket;

        globalThis.slow = [];
        pocket.style("slow.css").then((ready) => globalThis.slow.push(ready));

        return "null";
    `);
    await until(async () => held.length > 0, "the request");
    assert.deepEqual(await inPage(`return JSON.stringify(globalThis.slow)`), []);

    await app.setExtensionEnabled(owner(app), "styled.ts", false);
    await until(
        () => inPage<boolean>(`return JSON.stringify(globalThis.slow.length > 0)`),
        "the answer",
    );
    held.forEach((answer) => answer());

    const late = await inPage<{ slow: boolean[]; after: boolean; sheets: number }>(`
        const after = await globalThis.styledPocket.style("look.css");

        await new Promise((resolve) => setTimeout(resolve, 200));

        return JSON.stringify({
            slow: globalThis.slow,
            after,
            sheets: document.querySelectorAll('style[data-extension="styled"]').length,
        });
    `);

    assert.deepEqual(late, { slow: [false], after: false, sheets: 0 });
});
