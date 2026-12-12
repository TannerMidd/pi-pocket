// Removing a local model asks first: in Hush's and Pippen voice's own setup sheets, and in Pocket Models; so does PiP's
// Start fresh. Setup keeps the focus in its sheet. The page's requests to the setup routes and to Start fresh go to
// stubs in the page, so no model is set up, updated, or deleted, and no conversation is reset.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** What the page asked of the stubbed setup routes, as `module METHOD`, and what shows now. */
type Seen = { calls: string[]; asking: boolean; focus: string };

const seen = (module: string) =>
    inPage<Seen>(`
        const box = document.querySelector(".${module}-setup .models-confirm");

        return JSON.stringify({
            calls: globalThis.setupCalls,
            asking: box !== null,
            focus: document.activeElement?.textContent.trim() ?? "",
        });
    `);

const click = async (selector: string) => {
    // Focus first, as a tap or a key does: \`click()\` alone leaves focus where it was.
    await page.evaluate(`
        const target = document.querySelector(${JSON.stringify(selector)});

        target.focus();
        target.click();
    `);
    await sleep(150);
};

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());

    for (const file of ["hush.ts", "pippen-voice.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "model-remove-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { browserModuleState } = await import("/extension-ui.js");

                return JSON.stringify(["hush", "pippen-voice"].every(
                    (module) => browserModuleState(module)?.status === "ready",
                ));
            `),
        "the Hush and Pippen voice browser modules",
        20_000,
    );
    // Setup requests answer from the page; events reach the modules through the page's own event stream.
    await page.evaluate(`
        const real = fetch;

        globalThis.setupCalls = [];
        globalThis.fetch = (input, options = {}) => {
            const path = new URL(input, location.href).pathname;
            const [, module, route] = /^\\/api\\/x\\/(hush|pippen-voice)\\/(setup|status)$/.exec(path) ?? [];

            if (route === "status" && globalThis.readyStatus) {
                return Promise.resolve(Response.json(globalThis.readyStatus));
            }

            if (route !== "setup") {
                return real(input, options);
            }

            globalThis.setupCalls.push(module + " " + (options.method ?? "GET"));

            return Promise.resolve(
                Response.json(globalThis.setupReply ?? { state: "missing", detail: "Not set up." }),
            );
        };
        globalThis.EventSource = class extends EventSource {
            constructor(...args) {
                super(...args);
                globalThis.eventBus = this;
            }
        };
        (await import("/store.js")).reconnectNow();
    `);
    await until(
        () => inPage<boolean>(`return JSON.stringify(globalThis.eventBus?.readyState === 1)`),
        "the event stream",
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

for (const module of ["hush", "pippen-voice"]) {
    test(`${module}'s Remove asks first, and only its confirmation removes`, real, async () => {
        await page.evaluate(`
            globalThis.setupCalls = [];
            globalThis.eventBus.dispatchEvent(new MessageEvent("ext", { data: JSON.stringify({
                module: "${module}",
                event: "status",
                data: { state: "ready", detail: "Ready", tier: "accurate", updateAvailable: true },
            }) }));
            (await import("/extension-ui.js")).openModuleSheet("${module}", "setup");
        `);
        const remove = `.${module}-setup button[aria-expanded]`;

        await until(
            () => inPage<boolean>(`return JSON.stringify(!!document.querySelector("${remove}"))`),
            "the ready setup sheet",
        );
        await sleep(500);

        await click(remove);
        assert.deepEqual(await seen(module), { calls: [], asking: true, focus: "Keep it" });
        assert.match(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".${module}-setup .models-confirm").textContent)`,
            ),
            module === "hush"
                ? /all installed models \(Lite and Accurate\)/
                : /engine and model from this server/,
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".${module}-setup .button.primary").disabled)`,
            ),
            true,
            "Update waits while the question shows",
        );

        // Enter answers the focused Keep it; Esc and Back say no too.
        await page.press("Enter");
        await sleep(150);
        assert.deepEqual(await seen(module), { calls: [], asking: false, focus: "Remove" });
        await click(remove);
        await page.press("Escape");
        await sleep(150);
        assert.deepEqual(await seen(module), { calls: [], asking: false, focus: "Remove" });
        await click(remove);
        await page.evaluate(`history.back()`);
        await until(async () => !(await seen(module)).asking, "Back answers no");
        assert.deepEqual((await seen(module)).calls, []);

        await click(remove);
        await click(`.${module}-setup .models-confirm .danger`);
        await until(async () => (await seen(module)).calls.length > 0, "the removal");
        const done = await seen(module);

        assert.deepEqual([done.calls, done.asking], [[`${module} DELETE`], false]);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await sleep(400);
    });
}

test("Pocket Models still asks before it removes Hush", real, async () => {
    await page.evaluate(`
        globalThis.setupCalls = [];
        globalThis.readyStatus = {
            state: "ready",
            detail: "Ready",
            version: "0.1.0",
            sizeMb: 74,
            tier: "lite",
            tiers: [{ id: "lite", installed: true, sizeMb: 74 }],
        };
        (await import("/pocket-models.js")).refreshModels();
        (await import("/store.js")).openSheet({ type: "models" });
    `);
    const remove = `[data-model=hush] .models-card-foot button.ghost`;

    await until(
        () => inPage<boolean>(`return JSON.stringify(!!document.querySelector("${remove}"))`),
        "Pocket Models with Hush ready",
    );
    await sleep(500);
    await click(remove);
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.activeElement.textContent.trim())`),
        "Keep it",
    );
    await page.press("Escape");
    await sleep(250);
    assert.deepEqual(
        await inPage<[boolean, boolean, string[]]>(`
            return JSON.stringify([
                !!document.querySelector(".models-confirm"),
                document.activeElement === document.querySelector("${remove}"),
                globalThis.setupCalls,
            ]);
        `),
        [false, true, []],
    );
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await sleep(400);
});

const status = (module: string, data: object) =>
    page.evaluate(`
        globalThis.eventBus.dispatchEvent(new MessageEvent("ext", { data: JSON.stringify({
            module: "${module}",
            event: "status",
            data: ${JSON.stringify(data)},
        }) }));
    `);

const focused = () =>
    inPage<{ text: string; detail: boolean; body: boolean; field: boolean }>(`
        const active = document.activeElement;

        return JSON.stringify({
            text: active?.textContent.trim() ?? "",
            detail: active?.classList.contains("setup-detail") ?? false,
            body: active === document.body,
            field: active?.matches("input, textarea, [contenteditable]") ?? false,
        });
    `);

for (const module of ["hush", "pippen-voice"]) {
    test(
        `${module}'s setup keeps the focus in its sheet, and a failure focuses Try again`,
        real,
        async () => {
            await status(module, { state: "missing", detail: "Not set up." });
            await page.evaluate(`
            globalThis.setupCalls = [];
            globalThis.setupReply = { state: "installing", detail: "Downloading the model" };
            (await import("/extension-ui.js")).openModuleSheet("${module}", "setup");
        `);
            const action = `.${module}-setup button.primary`;

            await until(
                () =>
                    inPage<boolean>(`return JSON.stringify(!!document.querySelector("${action}"))`),
                "the setup sheet",
            );
            await sleep(400);
            await click(action);
            await until(async () => (await focused()).detail, "the focus on the progress words");
            assert.deepEqual(
                await inPage<string[]>(`return JSON.stringify(globalThis.setupCalls)`),
                [`${module} POST`],
            );

            await status(module, { state: "failed", detail: "Could not install the runtime." });
            await until(
                async () => (await focused()).text === "Try again",
                "the focus on Try again",
            );

            await status(module, { state: "ready", detail: "Ready" });
            await until(async () => (await focused()).detail, "the focus back on the status words");
            await page.evaluate(`
            globalThis.setupReply = undefined;
            (await import("/store.js")).closeSheet();
        `);
            await sleep(400);
        },
    );
}

test(
    "PiP's Start fresh asks in the panel, and closing PiP keeps the focus off the page body",
    real,
    async () => {
        await page.evaluate(`
        globalThis.nativeAsked = 0;
        globalThis.confirm = () => {
            globalThis.nativeAsked++;

            return true;
        };
        (await import("/pip.js")).openPip();
    `);
        const fresh = `.pip-panel [aria-label="Start fresh"]`;

        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!!document.querySelector(".pip-panel .pip-head"))`,
                ),
            "the PiP panel",
            15_000,
        );
        // One message makes Start fresh possible; its request goes to a stub.
        await page.evaluate(`
        const { store } = await import("/store.js");
        const view = store.state.pipView;
        const entries = new Map(view.entries);

        entries.set(9001, { id: 9001, kind: "user", text: "Hello", at: Date.now(), author: store.state.me.id });
        store.set({ pipView: { ...view, entries, order: [...view.order, 9001] } });

        const real = globalThis.fetch;

        globalThis.resets = 0;
        globalThis.fetch = (input, options) => {
            if (new URL(input, location.href).pathname.endsWith("/reset")) {
                globalThis.resets++;

                return Promise.resolve(Response.json({}));
            }

            return real(input, options);
        };
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('${fresh}')?.disabled === false)`,
                ),
            "Start fresh on",
        );

        const asked = () =>
            inPage<[boolean, number, number]>(`
            return JSON.stringify([
                !!document.querySelector(".pip-panel .models-confirm"),
                globalThis.nativeAsked,
                globalThis.resets,
            ]);
        `);

        await click(fresh);
        assert.deepEqual(await asked(), [true, 0, 0]);
        assert.equal((await focused()).text, "Keep it");
        await page.press("Escape");
        await sleep(250);
        assert.deepEqual(await asked(), [false, 0, 0]);
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.activeElement === document.querySelector('${fresh}'))`,
            ),
            true,
            "focus goes back to Start fresh",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(!!document.querySelector(".pip-panel:not(.leaving)"))`,
            ),
            true,
            "Esc answers the question and leaves PiP open",
        );

        await click(fresh);
        await click(".pip-panel .models-confirm .danger");
        await until(async () => (await asked())[2] === 1, "the reset");
        assert.equal((await asked())[0], false);
        assert.equal((await focused()).body, false);

        await click('.pip-panel [aria-label="Close PiP"]');
        await until(
            () => inPage<boolean>(`return JSON.stringify(!document.querySelector(".pip-panel"))`),
            "PiP closed",
        );
        await sleep(150);
        const after = await focused();

        assert.deepEqual([after.body, after.field], [false, false]);
    },
);
