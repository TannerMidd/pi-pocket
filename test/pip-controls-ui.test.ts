// The owner's controls come and go on one session. No actual microphone or download: the touch test uses
// scripted recognition and cancels before a message can be sent.
import { waitForModules } from "./browser-modules.ts";
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");

const OTHER = `export const pocketApi = 2;
export default (pocket) => {
    const { html } = pocket;
    pocket.contribute("core:settings", { id: "fail", title: "Broken row", key: "app",
        component() { throw new Error("Test row failed"); } });
    pocket.contribute("core:settings", { id: "show", title: "Extra row", key: "app",
        component({ model, actions }) {
            globalThis.previousToggle = actions.toggle;
            return html\`<p id="extra-row">\${model.section}</p>\`;
        } });
    pocket.contribute("core:passage", { id: "quote", title: "Add a quote",
        component({ actions, model }) {
            globalThis.previousAsk = actions.askPip;
            globalThis.quoteFacts = Object.keys(model);
            return html\`<button id="extra-quote" onClick=\${actions.dismiss}>Dismiss</button>\`;
        } });
    pocket.contribute("core:assistant-setup", { id: "plan", title: "My plan",
        component({ parts }) {
            return html\`<div id="my-plan">\${Object.values(parts).map(Part => html\`<\${Part} />\`)}</div>\`;
        } });
    pocket.contribute("core:assistant-setup", { id: "bad", title: "Missing setup",
        component() { return html\`<div id="bad-plan">Missing setup</div>\`; } });
    pocket.contribute("assistant", { id: "screen", title: "My screen", component: ({ BuiltIn }) => html\`<\${BuiltIn} />\` });
    pocket.contribute("core:assistant-home", { id: "home", title: "Open my screen", run() { globalThis.homes = (globalThis.homes ?? 0) + 1; } });
};`;

const SCREEN = `export default (pocket) => {
    pocket.contribute("assistant", { id: "only", title: "Another screen", component: ({ BuiltIn }) => pocket.html\`<\${BuiltIn} />\` });
};`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let id: ConversationId;

const read = async <T>(script: string, tab = page) =>
    JSON.parse(await tab.evaluate(`return JSON.stringify((() => { ${script} })() ?? null)`)) as T;
const count = (selector: string, tab = page) =>
    read<number>(`return document.querySelectorAll(${JSON.stringify(selector)}).length`, tab);
const shows = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) > 0, selector);
const goes = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) === 0, `no ${selector}`);
const click = (selector: string, tab = page) =>
    read(`document.querySelector(${JSON.stringify(selector)}).click()`, tab);
const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
const choose = (slot: string, view: string | null) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(view)}); return "null"`,
    );

const bar = '[data-assistant-trigger="rail"]';
const field = ".shortcut-field";
const toggle = '[aria-label="Assistant mode"][role="switch"]';
const close = () =>
    page.evaluate(
        `const { closeSheet, store } = await import("/store.js"); while (store.state.sheet) closeSheet()`,
    );
const sheet = (type: string, section?: string) =>
    page.evaluate(`(await import("/store.js")).openSheet(${JSON.stringify({ type, section })})`);

const visit = async (params = "") => {
    await page.navigate(`${base}/s/${id}${params}`);
    await shows(".reply");

    if (!params.includes("noext")) {
        await waitForModules(page, "pip");
    }
};

const items = async (tab = page) =>
    JSON.parse(
        await tab.evaluate(`
    const ui = await import("/extension-ui.js");
    const filter = items => items.map(it => it.id).filter(id => id === "core:assistant" || id === "core:pip");
    return JSON.stringify([filter(ui.extensionMenuItems()),filter(ui.extensionLauncherItems()).sort()]);
`),
    ) as string[][];
const original = [["core:assistant"], ["core:assistant", "core:pip"]];
const same = async () =>
    assert.equal(
        await page.evaluate(
            `return String((await import("/store.js")).store.state.conversationId)`,
        ),
        String(id),
    );

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });

    for (const [name, source] of [
        ["other", OTHER],
        ["screen", SCREEN],
    ] as const) {
        writeFileSync(
            join(dropIns, name + ".ts"),
            `export default (_, web) => { web.client("${name}.js"); };`,
        );
        writeFileSync(join(dropIns, name + ".js"), source);
    }

    app = await openApp(scriptedModel());
    // New drop-ins start off. Use the owner's real enablement path for both independent providers.
    await turn("other.ts", true);
    await turn("screen.ts", true);
    id = await newSession(app);
    await say(app, id, "A passage to quote");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pip-ctrl-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await visit();
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "one menu, launcher and navigation item; settings outlive a broken neighbor and retire when closed",
    real,
    async () => {
        await waitForModules(page, "other", "screen");
        await shows(bar);
        assert.equal(await count(bar), 1);
        assert.deepEqual(await items(), original);
        await sheet("menu", "all");
        await shows('.nav-menu [data-place="pip"]');
        assert.equal(await count('.nav-menu [data-place="pip"]'), 1);
        await close();
        await sheet("menu", "settings");
        await shows("#extra-row");
        await shows(field);
        assert.equal(await count(toggle), 1);
        await click(toggle);
        await shows(field + ":disabled");
        await goes(bar);
        assert.deepEqual(await items(), [[], ["core:pip"]]);
        await click(toggle);
        await shows(bar);
        await close();
        await goes(field);
        await page.evaluate("globalThis.previousToggle()");
        assert.deepEqual(await items(), original);
        await same();
    },
);

test(
    "a selected setup layout gets one real control; an omitted control falls back",
    real,
    async () => {
        await close();
        await sheet("models");
        await shows(".models-hero .models-go");

        try {
            await choose("core:assistant-setup", "ext:other:plan");
            await shows("#my-plan .models-go");
            assert.equal(await count(".models-hero .models-go"), 1);
            await choose("core:assistant-setup", "ext:other:bad");
            await goes("#my-plan");
            await shows(".models-hero-summary");
            assert.equal(await count(".models-hero .models-go"), 1);
            assert.equal(await count("#bad-plan"), 0);
        } finally {
            await choose("core:assistant-setup", null);
            await close();
        }

        await same();
    },
);

test(
    "a passage action gets no text; retained actions cannot use a cleared selection",
    real,
    async () => {
        await close();
        await goes(".sheet");
        await page.evaluate(`const range = document.createRange();
        range.selectNodeContents(document.querySelector(".reply"));
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));`);
        await shows(".quote-reply-pip");
        await shows("#extra-quote");
        assert.deepEqual(await read("return globalThis.quoteFacts.sort()"), [
            "conversationId",
            "key",
        ]);
        await click("#extra-quote");
        await goes(".quote-reply-button");
        await page.evaluate("globalThis.previousAsk()");
        assert.equal(await count(".pip-panel"), 0);
        await same();
    },
);

test("the phone entry dispatches touch hold and cancellation to the host, once", real, async () => {
    await visit();
    await shows(bar);

    try {
        await page.evaluate(`const {setDictations} = await import("/voice.js");
            globalThis.starts = 0;
            setDictations(()=> [{label:"Scripted dictation (test)",recognition:()=>({
                start(){globalThis.starts++},stop(){this.onend?.()},abort(){this.onend?.()}
            })}]);
            const trigger = document.querySelector(${JSON.stringify(bar)});
            globalThis.touch = type => trigger.dispatchEvent(new PointerEvent(type, {pointerId: 10, pointerType: "touch", isPrimary: true, bubbles: true}));
            globalThis.touch("pointerdown");`);
        await shows('.assistant-overlay[data-state="listening"]');
        assert.equal(await read("return globalThis.starts"), 1);
        await page.evaluate('globalThis.touch("pointercancel")');
        await goes(".assistant-overlay");
    } finally {
        await page.evaluate(
            `(await import("/assistant-mode.js")).closeAssistant(); (await import("/voice.js")).setDictations(()=>[])`,
        );
    }

    await same();
});

test(
    "the selected voice view can bring its own home action, or use the shipped one, including after removal",
    real,
    async () => {
        await choose("assistant", "ext:other:screen");
        await visit("?assistant=1");
        await until(() => read<boolean>("return globalThis.homes===1"), "chosen home");
        assert.equal(await count(".assistant-overlay"), 0);
        assert.equal(await read("return location.search"), "");
        assert.equal(
            await page.evaluate(
                `return (await import("/points.js")).serviceOf("core:pip").get().shortcut`,
            ),
            "",
        );
        await choose("assistant", "ext:screen:only");
        await visit("?assistant=1");
        await shows(".assistant-overlay");
        assert.equal(await read("return globalThis.homes"), null);
        assert.ok(
            await page.evaluate(
                `return (await import("/points.js")).serviceOf("core:pip").get().shortcut`,
            ),
        );
        await choose("assistant", "ext:other:screen");
        await turn("other.ts", false);

        try {
            await visit("?assistant=1");
            await shows(".assistant-overlay");
            assert.equal(await read("return globalThis.homes"), null);
            await same();
        } finally {
            await choose("assistant", null);
            await turn("other.ts", true);
            await visit();
        }
    },
);

test(
    "PiP off removes its controls, not the selection of session or an independent row",
    real,
    async () => {
        await sheet("menu", "settings");
        await shows(field);
        await shows("#extra-row");
        await page.evaluate(`const {extensionLauncherItems} = await import("/extension-ui.js");
        globalThis.oldOpen = extensionLauncherItems().find(row=>row.id==="core:assistant").run;`);
        await turn("pip.ts", false);

        try {
            await goes(field);
            await goes(bar);
            assert.deepEqual(await items(), [[], []]);
            await page.evaluate("globalThis.oldOpen()");
            assert.equal(await count(".assistant-overlay"), 0);
            assert.equal(await count("#extra-row"), 1);
            await same();
        } finally {
            await turn("pip.ts", true);
            await waitForModules(page, "pip");
        }

        await shows(field);
        await shows(bar);
        assert.deepEqual(await items(), original);
        await close();
    },
);

test(
    "guest, then viewer, then restored guest: no owner action, setting or PiP tile",
    real,
    async () => {
        const person = app.config.addUser("Pat", "guest", [String(id)]);
        const tab = await browsers.open(2);

        await tab.setViewport(VIEWPORTS.mobile);
        await tab.navigate(`${base}/login?token=${encodeURIComponent(person.token)}`);
        await tab.navigate(`${base}/s/${id}`);
        await shows(".reply", tab);

        for (const role of ["guest", "viewer", "guest"] as const) {
            await app.setAccess(owner(app), person.user.id, { role });
            await until(
                async () =>
                    (await tab.evaluate(
                        `return (await import("/store.js")).store.state.me?.role`,
                    )) === role,
                role,
            );
            await tab.evaluate(`const {serviceOf} = await import("/points.js");
            const pip = serviceOf("core:pip"); pip.assistant();pip.setup();pip.open();
            const {openSheet} = await import("/store.js");openSheet({type:"menu",section:"settings"});`);
            await shows('.nav-menu[aria-label="App settings"]', tab);
            assert.deepEqual(await items(tab), [[], []]);
            assert.equal(
                await count(
                    [bar, field, ".assistant-overlay", ".pip-panel", ".models-hero"].join(","),
                    tab,
                ),
                0,
            );
            await tab.evaluate(
                `const { openSheet, closeSheet } = await import("/store.js"); closeSheet(); openSheet({type:"menu",section:"all"});`,
            );
            await shows('.nav-menu [data-place="find"]', tab);
            assert.equal(await count('.nav-menu [data-place="pip"]', tab), 0);
            await tab.evaluate(`(await import("/store.js")).closeSheet()`);
        }

        await same();
    },
);

test("removing either voice model requires confirmation", real, async () => {
    await turn("hush.ts", true);
    await turn("pippen-voice.ts", true);
    await visit();
    await waitForModules(page, "hush", "pippen-voice");
    // Stubs: no model is set up or deleted. The page's own event stream carries events to the modules.
    await page.evaluate(`
        const real = fetch;

        globalThis.setupCalls = [];
        globalThis.fetch = (input, options = {}) => {
            const path = new URL(input, location.href).pathname;
            const [, module, route] = /^\\/api\\/x\\/(hush|pippen-voice)\\/(setup|status)$/.exec(path) ?? [];

            if (route !== "setup") {
                return real(input, options);
            }

            globalThis.setupCalls.push(module + " " + (options.method ?? "GET"));

            return Promise.resolve(Response.json({ state: "missing", detail: "Not set up." }));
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
        () => read<boolean>("return globalThis.eventBus?.readyState === 1"),
        "the event stream",
    );
    const calls = () => read<string[]>("return globalThis.setupCalls");

    for (const module of ["hush", "pippen-voice"]) {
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
        const confirm = `.${module}-setup .models-confirm`;

        await shows(remove);
        await click(remove);
        await shows(confirm);
        assert.deepEqual(await calls(), []);
        await click(confirm + " .button:not(.danger)");
        await goes(confirm);
        assert.deepEqual(await calls(), []);
        await click(remove);
        await shows(confirm);
        await click(confirm + " .danger");
        await until(async () => (await calls()).length > 0, "the removal");
        await goes(confirm);
        assert.deepEqual(await calls(), [`${module} DELETE`]);
        await close();
        await goes(`.${module}-setup`);
    }
});

test("safe mode keeps one plain settings control and no drop-in row", real, async () => {
    await visit("?noext=1");
    await sheet("menu", "settings");
    await shows(field);
    assert.equal(await count(toggle), 1);
    assert.equal(await count("#extra-row"), 0);
    await same();
});
