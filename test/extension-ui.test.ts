// Extensions' browser modules in a real Chromium: what they add shows in the app (the rail, a page in the conversation's
// place), hears its module's events, fails alone, and goes when turned off.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { clickNavigation } from "./navigation-click.ts";
import {
    appendTurns,
    assistantTurn,
    compactionTurn,
    toolResultTurn,
    userTurn,
} from "./recall-helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { type DropInStatus, STATUS_FILE } from "../src/server/dropin-status.ts";
import type { ExtensionWeb } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";
import type { Pocket } from "../types/pocket.d.ts";
import { pocketVersion } from "../src/server/versions.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const dropIns = join(root, "data", "extensions");
const seen = globalThis as unknown as { meterWeb?: ExtensionWeb };

/** `Pocket`'s members in the public types: `npm run check` holds this to them, and the first test holds `pocket` to it. */
const POCKET_MEMBERS: Record<keyof Pocket, true> = {
    host: true,
    ui: true,
    settings: true,
    onSettings: true,
    definePoint: true,
    contribute: true,
    layer: true,
    screen: true,
    usePoint: true,
    provide: true,
    use: true,
    onService: true,
    resolveService: true,
    HtmlPreview: true,
    Marked: true,
    PlaceTile: true,
    Slide: true,
    useBack: true,
    usePresence: true,
    useScrollMore: true,
    useSlide: true,
    dragWidth: true,
    panelsBeside: true,
    highlight: true,
    preferences: true,
    onPreferences: true,
    view: true,
    version: true,
    pocketVersion: true,
    module: true,
    title: true,
    h: true,
    html: true,
    Fragment: true,
    useState: true,
    useEffect: true,
    useLayoutEffect: true,
    useRef: true,
    useMemo: true,
    useCallback: true,
    useReducer: true,
    Icon: true,
    Spinner: true,
    Loader: true,
    Markdown: true,
    Switch: true,
    Confirm: true,
    formatAgo: true,
    formatDuration: true,
    me: true,
    conversationId: true,
    openConversation: true,
    openHome: true,
    api: true,
    on: true,
    shareRecord: true,
    onRecords: true,
    notify: true,
    rail: true,
    menu: true,
    launcher: true,
    page: true,
    sheet: true,
    panel: true,
    place: true,
    status: true,
    topbar: true,
    composerButton: true,
    replyAction: true,
    sessionChips: true,
    sessionAction: true,
    sessionFilter: true,
    sessionSearch: true,
    composerKey: true,
    dictation: true,
    speech: true,
    fence: true,
    fileViewer: true,
    mention: true,
    surfaceComponent: true,
    mathInline: true,
    onConversation: true,
    messages: true,
    reveal: true,
    entryPresentation: true,
    insertText: true,
    pip: true,
    arrange: true,
    toolCall: true,
    openPage: true,
    pageHref: true,
    closePage: true,
    openSheet: true,
    closeSheet: true,
    openPanel: true,
    closePanel: true,
    isPanelOpen: true,
    keyHint: true,
    reservedKey: true,
    style: true,
    onDispose: true,
};

/** The owner's meter: a route, events, and a browser module with a rail button and a page. */
const METER = `/** Meter: a reading on a page of its own. */
export default function (_host, web) {
	let reading = 41;
	web.settings([
		{ name: "limit", label: "Limit", type: "number", default: 10 },
		{ name: "key", label: "Meter key", type: "text", secret: true },
		{ name: "alert", label: "Alert", type: "boolean", default: false },
		{ name: "units", label: "Units", type: "text", default: "W" },
	]);
	web.route("GET", "reading", () => ({ reading: ++reading }));
	web.client("meter.js");
	globalThis.meterWeb = web;
}
`;

const METER_JS = `export const pocketApi = 1;

export default function (pocket) {
	const { html, useEffect, useState } = pocket;

	function Meter() {
		const [reading, setReading] = useState(null);

		useEffect(() => {
			pocket.api("reading").then((answer) => setReading(answer.reading));

			return pocket.on("reading", (value) => setReading(value));
		}, []);

		return html\`<p class="meter">Reading: \${reading ?? "…"}</p>\`;
	}

	pocket.page({ id: "meter", title: "Meter", component: Meter });
	pocket.panel({ id: "dial", title: "Dial", icon: "pulse", component: () => html\`<p class="dial">Dial</p>\` });
	pocket.status({ id: "watts", text: "46W · 74° · 95%", short: "46W", title: "Node 1", panel: "dial", before: "core:here" });
	pocket.arrange("status", { hide: ["core:spend"] });
	pocket.replyAction({ id: "quote", label: "Quote", run: (reply) => pocket.insertText("> " + reply.text) });
	const rail = pocket.rail({ id: "meter", title: "Meter", icon: "pulse", page: "meter" });
	// The tests reach this version's pocket, and its rail button, through these.
	globalThis.meterPocket = pocket;
	globalThis.meterRail = rail;
}
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

async function inPage<T>(script: string, on: BrowserPage = page): Promise<T> {
    return JSON.parse(await on.evaluate(script)) as T;
}

/**
 * Wait for the page's own finite animations (sheets rising, the page fading in), so clicks land where they aim. Not
 * the notices': their countdown runs for seconds.
 */
async function settled(on: BrowserPage = page): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.getAnimations().every((each) => each.effect?.getComputedTiming().endTime === Infinity || each.playState !== "running" || each.effect?.target?.closest?.(".notices")))`,
                on,
            ),
        "animations to finish",
    );
    // A click soon after a layer opened is let go (back.js): wait it out.
    await new Promise((resolve) => setTimeout(resolve, 450));
}

const has = (selector: string, on: BrowserPage = page) =>
    inPage<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
        on,
    );

const text = (selector: string) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? "")`,
    );

const notices = () =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".notice")].map((each) => each.textContent.trim()))`,
    );

/** Run `script` in the page with the meter's `pocket` (the version loaded now) and `html`; what it returns. */
const withMeter = <T>(script: string) =>
    inPage<T>(`const pocket = globalThis.meterPocket; const { html } = pocket; ${script}`);

/** How this tab's copy of a module's browser module stands, as the Extensions sheet reads it. */
const stateOf = (module: string) =>
    inPage<unknown>(
        `return JSON.stringify((await import("/extension-ui.js")).browserModuleState(${JSON.stringify(module)}) ?? null)`,
    );

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Time, in the page, from now until the meter stops, kept as `globalThis.meterTook`. */
const timeTheStop = () =>
    inPage<null>(`
        const { store } = await import("/store.js");
        const { browserModuleState } = await import("/extension-ui.js");
        const started = performance.now();
        const stop = store.subscribe(() => {
            if (browserModuleState("meter")?.status === "failed") {
                globalThis.meterTook = performance.now() - started;
                stop();
            }
        });

        globalThis.meterTook = null;

        return "null";
    `);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "meter.ts"), METER);
    writeFileSync(join(dropIns, "meter.js"), METER_JS);
    // A second module, for everyone who sees every session, from a folder.
    writeFileSync(
        join(dropIns, "shared.ts"),
        `/** Shared: a rail button for everyone. */\nexport default (_host, web) => { web.client("shared", { access: "view" }); };\n`,
    );
    mkdirSync(join(dropIns, "shared"));
    writeFileSync(
        join(dropIns, "shared", "index.js"),
        `export default (pocket) => {
	pocket.rail({ id: "hi", title: "Shared", run: () => pocket.notify("info", "hi from shared") });
	globalThis.sharedPocket = pocket;
};
`,
    );
    // Fails while it sets up: the app goes on without it.
    writeFileSync(
        join(dropIns, "broken.ts"),
        `/** Broken: a browser module that throws. */\nexport default (_host, web) => { web.client("broken.js"); };\n`,
    );
    writeFileSync(
        join(dropIns, "broken.js"),
        `export default (pocket) => {
	pocket.rail({ id: "x", title: "Broken", run() {} });
	throw new Error("broken on purpose");
};
`,
    );

    // Browser modules for API 2 (this one), 3 (a newer app's), and 0 (older than the oldest): only the first loads.
    for (const [name, api] of [
        ["fresh", 2],
        ["future", 3],
        ["past", 0],
    ] as const) {
        writeFileSync(
            join(dropIns, `${name}.ts`),
            `/** ${name}: a browser module for API ${api}. */\nexport default (_host, web) => { web.client("${name}.js"); };\n`,
        );
        writeFileSync(
            join(dropIns, `${name}.js`),
            `export const pocketApi = ${api};\nexport default (pocket) => { pocket.rail({ id: "x", title: "${name}", run() {} }); };\n`,
        );
    }

    app = await openApp(scriptedModel());
    app.gallery.fetch = async () => Response.json({ format: 1, extensions: [] });

    // Broken is turned on in its own test: its notice would cover the top bar's buttons in the others.
    for (const file of ["meter.ts", "shared.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    session = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "extension-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

const rail = (title: string) => `.nav-menu .rail-ext[title="${title}"]`;
const meterReady = () =>
    until(
        () => inPage<boolean>(`return JSON.stringify(Boolean(globalThis.meterPocket))`),
        "the meter module",
    );

const openTools = async () => {
    await inPage(`(await import("/store.js")).openSheet({ type: "tools" }); return "null"`);
    await until(() => has(".nav-menu"), "Tools");
};

/** Navigate and confirm the destination landed; a pending back.js history traversal from the prior test can abort it. */
async function visit(url: string, on: BrowserPage = page): Promise<void> {
    const expected = new URL(url).pathname;

    for (let attempt = 0; attempt < 3; attempt++) {
        const nav = await on.navigate(url);
        const at = await inPage<string>(`return JSON.stringify(location.pathname)`, on);

        if (nav.error === undefined && at === expected) {
            return;
        }
    }

    assert.fail(`could not navigate to ${url}`);
}

test(
    "a browser module's rail button opens its page, which calls its route and hears its events",
    real,
    async () => {
        await visit(`${base}/s/${session}`);
        await meterReady();
        const tools = '.desktop-rail [data-nav="tools"]';

        await until(() => has(tools), "the Tools button");
        await page.click({ selector: tools });
        await until(() => has(rail("Meter")), "the meter tool");
        assert.deepEqual(
            await withMeter<string[]>(`return JSON.stringify(Object.keys(pocket).sort())`),
            Object.keys(POCKET_MEMBERS).sort(),
            "pocket has the members of Pocket in types/pocket.d.ts",
        );
        await clickNavigation(page, { selector: rail("Meter") });
        await until(
            async () => (await text(".ext-page .meter")) === "Reading: 42",
            "the reading from its route",
        );

        assert.equal(
            await withMeter<string>(`return JSON.stringify(pocket.pocketVersion)`),
            pocketVersion(),
        );
        seen.meterWeb!.send("reading", 7);
        await until(
            async () => (await text(".ext-page .meter")) === "Reading: 7",
            "the reading the server sent",
        );
        await withMeter(`pocket.openConversation("${session}"); return "null"`);
        await until(
            async () => (await has(".composer")) && !(await has(".ext-page")),
            "normal conversation navigation",
        );
    },
);

test(
    "a view is opt-in, composes stable parts, and restores the built-in on failure",
    real,
    async (t) => {
        // What the place itself gives, with no shipped view of Home over it.
        await app.setExtensionEnabled(owner(app), "pocket-home.ts", false);
        t.after(() => app.setExtensionEnabled(owner(app), "pocket-home.ts", true));
        await visit(`${base}/s/${session}`);
        await meterReady();

        // Draw an isolated adapter for Home while a session is open. No selection should leak to the next test.
        const result = await withMeter<Record<string, unknown>>(`
        const { h } = pocket;
        const { render } = await import("preact");
        const { renderView, hasView, viewOptions, viewKey } = await import("/views.js");
        const { viewChoice, setViewChoice } = await import("/view-choices.js");
        const host = document.createElement("div");
        const id = "ext:meter:test:home";
        const slot = "home";
        const previous = viewChoice(slot);
        const out = {};
        const calls = [];
        let described = 0, editors = 0, last, toggle;
        const draw = (target = {}, revision = "initial") => render(renderView(slot, () => "original", () => ({
            model: { ...target, n: ++described },
            actions: revision === null ? {} : { open: () => calls.push(revision) },
            required: ["Editor", ["Footer", "Delivery"]],
            parts: {
                Editor: () => { editors++; return h("input"); },
                Footer: () => "footer",
                Delivery: () => "delivery",
            },
        }), node => h("section", null, node)), host);
        const settle = () => new Promise(resolve => setTimeout(resolve, 0));
        const spec = {
            id: "test:home", slot, title: "The meter",
            component(props) {
                last = props;
                return h("strong", null, props.model.n, h(props.BuiltIn));
            },
        };
        const handle = pocket.view(spec);
        try {
            out.invalid = [];
            for (const run of [
                () => pocket.view({ ...spec, slot: "not-a-view" }),
                () => pocket.view({ ...spec, slot: "sessions" }),
                () => handle.update({ slot: "message" }),
                () => handle.update({ component: null }),
            ]) {
                try { run(); } catch (error) { out.invalid.push(error.message); }
            }
            const option = () => viewOptions(slot).find(v => v.id === id);
            draw();
            out.default = [hasView(slot), host.innerHTML, described, option().title];
            setViewChoice(slot, id);
            draw();
            const key = viewKey(slot);
            out.wrapped = [host.innerHTML, last.pocket === pocket, last.slot,
                Object.isFrozen(last.model), Object.isFrozen(last.actions), Object.isFrozen(last.parts)];
            const retained = last.actions.open;
            draw({}, "fresh");
            retained();
            draw({}, null);
            retained();
            let target = {};
            draw(target);
            for (const change of [{ conversationId: 42 }, { activeId: 8 }, { id: "x" }, { key: "row" }]) {
                const stale = last.actions.open;
                target = { ...target, ...change };
                draw(target, "wrong target");
                stale();
            }
            draw({}, "returned");
            retained();
            const unmounted = last.actions.open;
            render(null, host);
            draw({}, "remounted");
            unmounted();
            const old = last.actions.open;
            handle.update({ title: "Composed", component({ parts }) {
                return [h(parts.Editor), h(parts.Delivery)];
            }});
            old();
            draw();
            const editor = host.querySelector("input");
            draw();
            await settle();
            out.composed = [option().title, host.innerHTML, editor === host.querySelector("input"),
                calls, key !== viewKey(slot)];
            editors = 0;
            handle.update({ component: ({ parts }) => [h(parts.Editor), h(parts.Editor), h(parts.Footer)] });
            draw();
            await settle();
            out.duplicate = [editors, host.innerHTML, option().failed, hasView(slot)];
            function Nested({ parts }) {
                const [shown, show] = pocket.useState(true);
                toggle = show;
                return [h(parts.Editor), shown && h(parts.Footer)];
            }
            handle.update({ component: ({ parts }) => h(Nested, { parts }) });
            draw();
            await settle();
            out.nested = host.innerHTML;
            toggle(false);
            await settle();
            out.missing = [host.innerHTML, option().failed];
            handle.update({ component() { throw null; } });
            draw();
            await settle();
            out.threw = [host.innerHTML, option().failed, viewChoice(slot)];
            handle.update({ component: () => "replacement" });
            draw();
            out.recovered = [host.innerHTML, option().failed];
            handle.remove();
            draw();
            out.removed = [host.innerHTML, !option(), viewChoice(slot)];
        } finally {
            render(null, host);
            handle.remove();
            setViewChoice(slot, previous);
        }
        return JSON.stringify(out);
    `);

        const errors = result.invalid as string[];

        assert.equal(errors.length, 4);
        assert.match(errors[0]!, /choose a point: .*workspace, sessions/);
        assert.match(errors[1]!, /already used for home/);
        assert.match(errors[2]!, /contribute another id to another point/);
        assert.match(errors[3]!, /Preact component/);
        assert.deepEqual(result.default, [false, "original", 0, "The meter"]);
        assert.deepEqual(result.wrapped, [
            "<section><strong>1original</strong></section>",
            true,
            "home",
            true,
            true,
            true,
        ]);
        assert.deepEqual(result.composed, [
            "Composed",
            "<section><input>delivery</section>",
            true,
            ["fresh"],
            true,
        ]);
        assert.deepEqual(result.duplicate, [1, "original", true, false]);
        assert.equal(result.nested, "<section><input>footer</section>");
        assert.deepEqual(result.missing, ["original", true]);
        assert.deepEqual(result.threw, ["original", true, "ext:meter:test:home"]);
        assert.deepEqual(result.recovered, ["<section>replacement</section>", false]);
        assert.deepEqual(result.removed, ["original", true, "ext:meter:test:home"]);
    },
);

test(
    "activity views open real steps, protect reviews, and restore history and defaults",
    real,
    async (t) => {
        const id = await newSession(app);
        const older = await appendTurns(app, id, [
            userTurn("Before"),
            assistantTurn([
                { type: "thinking", thinking: "PRIVATE reasoning" },
                { type: "toolCall", id: "old", name: "read", arguments: { path: "/PRIVATE/path" } },
            ]),
            toolResultTurn("old", "read", "PRIVATE result"),
            assistantTurn("Read it"),
        ]);

        await appendTurns(app, id, [
            compactionTurn(older.at(-1)!, "Continue"),
            userTurn("Stop"),
            assistantTurn([{ type: "toolCall", id: "stop", name: "bash", arguments: {} }]),
            toolResultTurn("stop", "bash", "Operation aborted", { isError: true }),
            userTurn("Now"),
            assistantTurn([
                {
                    type: "toolCall",
                    id: "new",
                    name: "bash",
                    arguments: { command: "PRIVATE command" },
                },
            ]),
            toolResultTurn("new", "bash", "PRIVATE output", { isError: true }),
            assistantTurn("Done"),
        ]);
        await visit(`${base}/s/${id}`);
        await meterReady();
        const check = (expression: string) =>
            until(
                () => inPage<boolean>(`return JSON.stringify(Boolean(${expression}))`),
                expression,
            );

        await check(`document.querySelectorAll('.activity-head').length === 2`);
        await withMeter(`
        const { h } = pocket;
        const { viewChoice, setViewChoice } = await import('/view-choices.js');
        const saved = viewChoice('activity');
        const snapshots = window.snapshots = {};
        const handle = window.compact = pocket.view({ slot: 'activity', id: 'compact', title: 'Compact',
            component({ model, actions, parts }) {
                const call = model.steps.find(s => s.kind === 'tool');
                snapshots[call.id] = { model, actions };
                return [h('button', { class: 'compact-' + call.id, onClick: () => actions.open(call.id) }, model.summary),
                    h(parts.Timeline)];
            }
        });
        window.restoreViews = () => { handle.remove(); setViewChoice('activity', saved); };
        setViewChoice('activity', 'ext:meter:compact');
        return 'null';
    `);
        t.after(async () => {
            await page.evaluate("window.restoreViews()");
        });
        await check(
            `document.querySelector('.compact-new') && document.querySelectorAll('.activity-head').length === 1`,
        );
        await page.evaluate(`document.querySelector('.transcript .divider button').click()`);
        await check(`document.querySelector('.history .compact-old')`);
        assert.deepEqual(
            await inPage(`
        const old = snapshots.old.model, current = snapshots.new.model;
        return JSON.stringify([old.steps.map(s => [s.id, s.kind, s.tool, s.state]), current.failed,
            current.steps[0].state, JSON.stringify(snapshots).includes('PRIVATE'),
            [old, old.steps, ...old.steps, current].every(Object.isFrozen)]);
    `),
            [
                [
                    [null, "thinking", null, "done"],
                    ["old", "tool", "read", "done"],
                ],
                1,
                "error",
                false,
                true,
            ],
        );
        await page.evaluate(`snapshots.old.actions.open('new'); snapshots.old.actions.open(null)`);
        assert.equal(await has(".step.open"), false);
        await page.evaluate(`document.querySelector('.compact-old').click()`);
        await check(`document.querySelector('.history .step.open[data-call-id="old"] .step-body')`);
        await page.evaluate(`document.querySelector('.compact-new').click()`);
        await check(`document.querySelector('.step.open[data-call-id="new"] .step-body')`);
        await page.evaluate(`snapshots.old.actions.toggle()`);
        await check(`!document.querySelector('.history .timeline')`);
        assert.equal(
            await inPage(
                `return JSON.stringify(await (await import('/chat.js')).jumpToHistoricalEntry(${older[2]}))`,
            ),
            true,
        );
        await check(
            `document.querySelector('.history .activity-head') && document.querySelector('.history .step.open[data-call-id="old"]')`,
        );
        await page.evaluate(`document.querySelector('.history .activity-head').click()`);
        await check(`document.querySelector('.history .compact-old')`);

        const answer = app.approvals.request(
            {
                id: "activity-review",
                conversationId: id,
                taskId: 1 as never,
                tool: "bash",
                ownerOnly: true,
                subject: "PRIVATE command",
                reason: "Allow once",
                createdAt: Date.now(),
            },
            context,
        );

        await check(
            `document.querySelector('[data-part="approval"] .deny') && !document.querySelector('.compact-new')`,
        );
        await page.evaluate(`document.querySelector('[data-part="approval"] .deny').click()`);
        await until(() => app.approvals.forConversation(id).length === 0, "denied review");
        assert.equal((await answer).allow, false);
        await check(`document.querySelector('.compact-new')`);
        await page.evaluate(
            `window.oldActions = snapshots.new.actions; compact.update({ component() { throw Error('broken'); } })`,
        );
        await check(`document.querySelectorAll('.activity-head').length === 3`);
        await until(() => {
            const { extensions } = JSON.parse(readFileSync(join(dropIns, STATUS_FILE), "utf8")) as {
                extensions: Record<string, DropInStatus>;
            };

            return (
                extensions["meter.ts"]?.browser?.failures?.some(
                    (failure) => failure.problem === "view" && failure.part === "activity",
                ) === true
            );
        }, "the activity view failure in the drop-in status file");
        await page.evaluate(`compact.remove(); oldActions.open('new')`);
        assert.equal(await has('.step.open[data-call-id="new"]'), false);
    },
);

test(
    "a browser module says times in the app's words: formatAgo and formatDuration",
    real,
    async () => {
        await visit(`${base}/s/${session}`);
        await meterReady();
        const said = await withMeter<{ ago: string[]; spans: string[] }>(`
        const now = Date.now();

        return JSON.stringify({
            ago: [now + 60_000, now - 20_000, now - 60_000, now - 5 * 60_000, now - 3_600_000,
                now - 47 * 3_600_000, now - 3 * 86_400_000].map((at) => pocket.formatAgo(at)),
            spans: [-5, 18_400, 124_000, 3_599_000, 3_720_000, 4_500_000].map((ms) => pocket.formatDuration(ms)),
        });
    `);

        assert.deepEqual(said.ago, [
            "just now",
            "just now",
            "1 minute ago",
            "5 minutes ago",
            "1 hour ago",
            "47 hours ago",
            "3 days ago",
        ]);
        // Past an hour, hours and minutes, wherever the app shows how long work takes (the background sheet too).
        assert.deepEqual(said.spans, ["0s", "18s", "2m 04s", "59m 59s", "1h 02m", "1h 15m"]);
    },
);

test("Tools keeps global pages at home and offers a session panel once", real, async () => {
    const id = await newSession(app);
    const dial = '.nav-menu button[aria-label="Dial"]';
    const count = () =>
        inPage<number>(`return JSON.stringify(document.querySelectorAll('${dial}').length)`);

    await visit(base);
    await meterReady();
    await withMeter(
        `pocket.rail({ id: 'open-dial', title: 'Dial', panel: 'dial' }); return 'null'`,
    );
    await openTools();
    await until(() => has(rail("Meter")), "the global Meter page at home");

    const checkRows = async () => {
        assert.equal(await has(".nav-menu .pinnable-row :is(small, .small)"), false);
        assert.equal(await text(`${rail("Meter")} .tool-label`), "Meter");
        assert.equal(await has(`${rail("Meter")}[aria-label="Meter"]`), true);
        assert.equal(await has(".nav-menu .rail-pin-toggle"), true);
    };

    await checkRows();
    assert.equal(await count(), 0, "no Dial panel without a session");
    await settled();
    await page.click({ selector: rail("Meter") });
    await until(
        async () => /^Reading: \d+$/.test(await text(".ext-page .meter")),
        "the global page works",
    );

    await withMeter(`pocket.openConversation(${id}); return 'null'`);
    await until(() => has(".composer"), "the selected session");
    await inPage(`document.querySelector('.composer textarea').blur(); return 'null'`);
    await settled();
    assert.deepEqual(
        await inPage(`
            const css = selector => getComputedStyle(document.querySelector(selector));
            return JSON.stringify({
                avatar: css('.desktop-rail [data-nav="account"] .avatar').borderRadius,
                tools: css('.desktop-rail [data-nav="tools"]').borderRadius,
                composer: css('.composer').borderRadius,
                send: css('.composer-row .send-button').borderRadius,
                shadow: css('.composer').boxShadow,
            });
        `),
        { avatar: "50%", tools: "3px", composer: "6px", send: "3px", shadow: "none" },
    );
    await openTools();
    await until(() => has(dial), "the session panel in Tools");
    await checkRows();
    assert.equal(await count(), 1, "the panel tile and rail entry do not duplicate Dial");
    await settled();
    await page.click({ selector: dial });
    await until(() => has(".ext-panel .dial"), "the Dial panel opens");
    await withMeter(`pocket.closePanel(); return 'null'`);
});

test(
    "openConversation opens the viewer on an artifact, and ignores a bad option",
    real,
    async () => {
        const sheet = () =>
            inPage<unknown>(
                `const { store } = await import("/store.js"); return JSON.stringify(store.state.sheet)`,
            );
        const open = (options: string) =>
            inPage(
                `const { closeSheet } = await import("/store.js"); closeSheet();
                globalThis.meterPocket.openConversation("${session}", ${options}); return "null"`,
            );

        await visit(base);
        await meterReady();
        await open(`{ artifact: "plan", version: 2 }`);
        assert.deepEqual(await sheet(), { type: "viewer", id: "plan", version: 2 });
        await open(`{ artifact: "plan", version: 0 }`);
        assert.deepEqual(await sheet(), { type: "viewer", id: "plan" }, "a bad version is ignored");
        await open(`{ artifact: 7 }`);
        assert.equal(await sheet(), null, "a bad artifact opens no viewer");
    },
);

test(
    "a status item opens its panel beside the conversation, which the Files panel replaces",
    real,
    async () => {
        await visit(`${base}/s/${session}`);
        await until(() => has('[data-part="status-item"]'), "the meter's status item");
        assert.equal(await text('[data-part="status-item"] .long'), "46W · 74° · 95%");
        // The module put its item first and hid the spend; the person's own choice brings the spend back.
        const line = () =>
            inPage<string>(
                `return JSON.stringify(document.querySelector(".status-line").innerText.replace(/\\s+/g, " ").trim())`,
            );

        assert.match(await line(), /^46W · 74° · 95%/);
        assert.doesNotMatch(await line(), /\$0\.00/);
        await inPage(
            `(await import("/slots.js")).setShown("status", "core:spend", true); return "null";`,
        );
        await until(async () => /\$0\.00/.test(await line()), "the spend shown again");
        await inPage(`(await import("/slots.js")).resetSlot("status"); return "null";`);
        await settled();
        await page.click({ selector: '[data-part="status-item"]' });
        await until(
            () => has(".layout.paneling .ext-panel .dial"),
            "the panel beside the conversation",
        );
        assert.equal(await has(".composer"), true, "the conversation stays beside it");

        // A reload keeps it, and one panel shows at a time.
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".ext-panel .dial"), "the panel after a reload");
        await waitForModules(page, "pocket-files");
        await inPage(
            `(await import("/points.js")).serviceOf("pocket-files").show(); return "null";`,
        );
        await until(async () => !(await has(".ext-panel")), "the Files panel in its place");
        await inPage(
            `(await import("/points.js")).serviceOf("pocket-files").hide(); return "null";`,
        );
    },
);

test(
    "menu rows use App and Session groups, update and remove, and reject invalid groups",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".composer"), "the session");
        const invalid = await withMeter<string>(
            `try { pocket.menu({ id: "invalid-group", label: "Invalid", group: "other", run() {} }); return JSON.stringify("accepted"); } catch (error) { return JSON.stringify(error.message); }`,
        );

        assert.match(invalid, /group is "app", "session", "agent", "automation" or "activity"/);
        await withMeter(
            `globalThis.appMenu = pocket.menu({ id: "app-row", label: "App row", hint: "default", icon: "pulse", run: () => { globalThis.menuRan = "app"; } }); globalThis.sessionMenu = pocket.menu({ id: "session-row", label: "Session row", group: "session", run: () => { globalThis.menuRan = "session"; } }); return "null";`,
        );

        const openMenu = (section: "ext" | "menu") =>
            inPage(
                `(await import("/store.js")).openSheet({ type: "menu", section: ${JSON.stringify(section)} }); return "null";`,
            );
        const menuLabels = () =>
            inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".sheet .list-item")].map((each) => each.textContent.trim()))`,
            );
        const hasLabel = async (label: string) =>
            (await menuLabels()).some((each) => each.startsWith(label));

        await inPage(`(await import("/store.js")).navigate(null); return "null";`);
        await until(async () => !(await has(".composer")), "the session closes");
        await openMenu("menu");
        await until(() => hasLabel("App row"), "the App row in the menu itself, without a session");
        const iconOf = (label: string) =>
            inPage<string>(
                `return JSON.stringify([...document.querySelectorAll(".sheet .list-item")].find((each) => each.textContent.trim().startsWith(${JSON.stringify(label)}))?.querySelector("svg path")?.getAttribute("d") ?? "")`,
            );
        const iconPathOf = (name: string) =>
            inPage<string>(
                `return JSON.stringify((await import("/ui.js")).iconPath(${JSON.stringify(name)}))`,
            );

        assert.equal(await iconOf("App row"), await iconPathOf("pulse"), "its own icon");
        await inPage(`(await import("/store.js")).closeSheet(); return "null";`);
        await until(async () => !(await hasLabel("App row")), "the menu to close");
        await openMenu("ext");
        await until(() => hasLabel("App row"), "the default App row without a session");
        assert.equal(await hasLabel("Session row"), false, "a Session row needs a session");
        await inPage(`(await import("/store.js")).closeSheet(); return "null";`);
        // A closing sheet takes its history entry off a moment later: a route written before then is undone.
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(history.state?.pocket?.layers ?? 0)`,
                )) === 0,
            "the sheet's history entry to go",
            30_000,
        );

        await inPage(`(await import("/store.js")).navigate(${session}); return "null";`);
        await until(() => has(".composer"), "the session opens");
        await openMenu("menu");
        await until(() => hasLabel("Session row"), "the session extension row in the session menu");
        assert.equal(await iconOf("Session row"), await iconPathOf("grid"), "no icon: the grid");
        assert.equal(await hasLabel("App row"), true, "app rows show in the menu in a session too");
        await inPage(
            `[...document.querySelectorAll(".sheet .list-item")].find((each) => each.textContent.trim().startsWith("Session row")).click(); return "null";`,
        );
        await until(
            async () =>
                (await inPage<string>(`return JSON.stringify(globalThis.menuRan ?? "")`)) ===
                "session",
            "the Session row action",
        );

        await withMeter(
            `globalThis.sessionMenu.update({ label: "Session updated", hint: "changed" }); return "null";`,
        );
        await openMenu("menu");
        await until(() => hasLabel("Session updated"), "the updated Session row");
        assert.equal(await hasLabel("Session row"), false);
        await withMeter(`globalThis.sessionMenu.remove(); return "null";`);
        await until(async () => !(await hasLabel("Session updated")), "the removed Session row");
        await openMenu("ext");
        await until(() => hasLabel("App row"), "the App row remains");
        await withMeter(`globalThis.appMenu.remove(); return "null";`);
    },
);

test(
    "an action under Pi's answer gets the answer, and puts text into the message box",
    real,
    async () => {
        await say(app, session, "quote me");
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".ext-reply-action"), "the action under the answer");
        await settled();
        await page.click({ selector: ".ext-reply-action" });
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(".composer textarea").value)`,
                )) === "> echo: quote me",
            "the quote in the message box",
        );
        await inPage(`(await import("/store.js")).drafts.set(${session}, ""); return "null";`);
    },
);

test("an action under answers redraws on update, and runs the new run", real, async () => {
    await say(app, session, "an answer to act on");
    await page.navigate(`${base}/s/${session}`);
    await until(() => has(".ext-reply-action"), "the actions under the answer");
    await withMeter(
        `globalThis.sayAction = pocket.replyAction({ id: "say", label: "Say v1", run: () => { globalThis.said = "v1"; } }); return "null";`,
    );
    const labels = () =>
        inPage<string[]>(
            `return JSON.stringify([...document.querySelectorAll(".ext-reply-action")].map((each) => each.textContent.trim()))`,
        );

    await until(async () => (await labels()).includes("Say v1"), "the new action");
    await withMeter(
        `globalThis.sayAction.update({ label: "Say v2", run: () => { globalThis.said = "v2"; } }); return "null";`,
    );
    await until(async () => (await labels()).includes("Say v2"), "the updated label");
    await inPage(
        `[...document.querySelectorAll(".ext-reply-action")].find((each) => each.textContent.trim() === "Say v2").click(); return "null";`,
    );
    await until(
        async () => (await inPage<string>(`return JSON.stringify(globalThis.said ?? "")`)) === "v2",
        "the new run",
    );
    await withMeter(`globalThis.sayAction.remove(); return "null";`);
});

test(
    "the same action under answers added again keeps the slot's key; a new run changes it and runs",
    real,
    async () => {
        await say(app, session, "an answer for the same action");
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".ext-reply-action"), "the actions under the answer");
        const key = () =>
            inPage<string>(`return JSON.stringify((await import("/slots.js")).slotKey("reply"))`);

        // (a) The same object 2 times.
        await withMeter(
            `globalThis.sameSpec = { id: "same", label: "Same", run: () => { globalThis.ran = "first"; } }; pocket.replyAction(globalThis.sameSpec); return "null";`,
        );
        const first = await key();

        await withMeter(`pocket.replyAction(globalThis.sameSpec); return "null";`);
        assert.equal(await key(), first, "the same object keeps the key");
        // (b) A new object with the same fields and the same run.
        await withMeter(`pocket.replyAction({ ...globalThis.sameSpec }); return "null";`);
        assert.equal(await key(), first, "the same fields and run keep the key");
        // (c) A new run: the key changes, and the new run runs.
        await withMeter(
            `pocket.replyAction({ ...globalThis.sameSpec, run: () => { globalThis.ran = "second"; } }); return "null";`,
        );
        assert.notEqual(await key(), first, "a new run changes the key");
        await sleep(200);
        await inPage(
            `[...document.querySelectorAll(".ext-reply-action")].findLast((each) => each.textContent.trim() === "Same").click(); return "null";`,
        );
        await until(
            async () =>
                (await inPage<string>(`return JSON.stringify(globalThis.ran ?? "")`)) === "second",
            "the new run",
        );
        await withMeter(`pocket.replyAction(globalThis.sameSpec).remove(); return "null";`);
    },
);

test(
    "a top bar button cannot take its panel's id, and an order that names an id twice keeps every button",
    real,
    async () => {
        const clash = await withMeter<string>(
            `try { pocket.topbar({ id: "dial", title: "Twin", run() {} }); return JSON.stringify("accepted"); } catch (error) { return JSON.stringify(error.message); }`,
        );

        assert.match(clash, /share their ids/);
        const ids = () =>
            inPage<string[]>(
                `return JSON.stringify((await import("/slots.js")).arranged("topbar").map(({ item }) => item.id))`,
            );
        const before = await ids();

        await withMeter(
            `pocket.arrange("topbar", { order: ["core:files", "core:files", "core:changes"] }); return "null";`,
        );
        const after = await ids();

        assert.deepEqual([...after].sort(), [...before].sort(), "each button once, none lost");
        await withMeter(`pocket.arrange("topbar", {}); return "null";`);
    },
);

test(
    "a browser module for API 2 loads, and one for a newer API says why it does not",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "fresh.ts", true);
        await app.setExtensionEnabled(owner(app), "future.ts", true);
        await app.setExtensionEnabled(owner(app), "past.ts", true);
        await page.navigate(`${base}/s/${session}`);
        await until(
            async () =>
                (await notices()).some((each) =>
                    each.includes(
                        "it needs version 3 of the app's extension API, and this app has 2",
                    ),
                ),
            "the newer API's notice",
        );
        await until(
            async () =>
                (await notices()).some((each) =>
                    each.includes("it was written for version 0 of the app's extension API"),
                ),
            "the older API's notice",
        );
        await openTools();
        await until(() => has(rail("fresh")), "the API 2 module's button");
        assert.equal(await has(rail("future")), false);
        assert.equal(await has(rail("past")), false);
        await app.setExtensionEnabled(owner(app), "fresh.ts", false);
        await app.setExtensionEnabled(owner(app), "future.ts", false);
        await app.setExtensionEnabled(owner(app), "past.ts", false);
    },
);

test("a browser module that fails says so, and the rest of the app goes on", real, async () => {
    await app.setExtensionEnabled(owner(app), "broken.ts", true);
    await page.navigate(`${base}/s/${session}`);
    await until(
        async () =>
            (await notices()).some((each) =>
                each.includes("broken failed to load in this browser: broken on purpose"),
            ),
        "the failure's notice",
    );
    await openTools();
    // What it added before it threw is gone; the others' stay.
    assert.equal(await has(rail("Broken")), false);
    assert.equal(await has(rail("Meter")), true);
    assert.equal(await has(".composer"), true);
    await app.setExtensionEnabled(owner(app), "broken.ts", false);
});

test(
    "an endless loop of microtasks that calls pocket is stopped in about a second",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await meterReady();
        await timeTheStop();
        // Each turn of the loop after an await. The page answers again only once the loop ends.
        await withMeter<null>(`
            globalThis.spinEnded = null;
            (async () => {
                let count = 0;

                try {
                    for (;;) {
                        await Promise.resolve();
                        globalThis.meterRail.update({ badge: (++count % 50) + 1 });
                    }
                } catch (error) {
                    globalThis.spinEnded = error.message;
                }
            })();

            return "null";
        `);
        await until(
            () => inPage<boolean>(`return JSON.stringify(globalThis.spinEnded !== null)`),
            "the loop ended",
        );
        assert.deepEqual(await stateOf("meter"), {
            status: "failed",
            error: "it redraws without end",
        });

        const took = await inPage<number | null>(`return JSON.stringify(globalThis.meterTook)`);

        assert.ok(typeof took === "number" && took < 2000, `stopped after ${took} ms`);
    },
);

test("safe mode: ?noext=1 loads no browser modules in the tab, across a reload", real, async () => {
    try {
        await page.navigate(`${base}/s/${session}?noext=1`);
        await until(() => has(".composer"), "the conversation");
        await until(
            async () =>
                (await notices()).some((each) =>
                    each.includes("Extensions' browser parts are off in this tab"),
                ),
            "the notice",
        );
        await openTools();
        assert.equal(await has(".nav-menu .rail-ext"), false);

        // A reload in the same tab keeps it.
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".composer"), "the conversation again");
        await sleep(500);
        await openTools();
        assert.equal(await has(".nav-menu .rail-ext"), false);
    } finally {
        await inPage<null>(`sessionStorage.removeItem("pocket.noext"); return "null"`);
    }
});

test(
    "Local drop-ins offer Share to the owner; the guest inspector is read-only",
    real,
    async () => {
        const inspect = async (tab: BrowserPage) => {
            await inPage(
                `(await import('/store.js')).openSheet({type:'extensions'}); return 'null'`,
                tab,
            );
            const selector = '.library-row[data-file="meter.ts"]';

            await until(() => has(selector, tab), "the local drop-in");
            await settled(tab);
            await tab.click({ selector });
            await until(() => has(".library-detail .switch", tab), "the drop-in switch");
        };

        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".composer"), "the conversation");
        await inspect(page);
        await until(
            async () => (await text(".library-detail")).includes("Share…"),
            "the local share action",
        );
        assert.match(await text(".library-detail"), /Local drop-in/);
        assert.doesNotMatch(await text(".library-detail"), /Uninstall/);
        const guest = app.config.addUser("Library reader", "guest");
        const other = await browsers.open(3);

        try {
            await other.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify((await import('/store.js')).store.state.me?.role === 'guest')`,
                        other,
                    ),
                "guest signed in",
            );
            await inspect(other);
            assert.equal(
                await has('.library-detail button[role="switch"][aria-disabled="true"]', other),
                true,
            );
            const detail = await inPage<string>(
                `return JSON.stringify(document.querySelector('.library-detail').textContent)`,
                other,
            );

            assert.doesNotMatch(detail, /Share…|Reload|Uninstall/);
            assert.match(detail, /Only the owner can change this/);
        } finally {
            app.config.removeUser(guest.user.id);
        }
    },
);

test("phone status dots stay circular with compact control corners", real, async () => {
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });

    try {
        await visit(`${base}/s/${session}`);
        await until(() => has(".composer-row .places-button"), "the phone Places button");
        assert.deepEqual(
            await inPage(`
                const host = document.querySelector('.composer-row .places-button');
                return JSON.stringify(['pulse', 'browser-dot'].map(name => {
                    const dot = host.appendChild(document.createElement('span'));
                    dot.className = name;
                    const { width, height, borderRadius } = getComputedStyle(dot);
                    dot.remove();
                    return [width, height, borderRadius];
                }));
            `),
            [
                ["7px", "7px", "50%"],
                ["7px", "7px", "50%"],
            ],
        );
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("the phone inspector resets only saved overrides, with Undo before Save", real, async () => {
    const saved = () => app.extensionSettings(owner(app), "meter").set;
    const focus = (selector: string) =>
        inPage(`document.querySelector('${selector}').focus(); return 'null'`);
    const limit = "#ext-setting-meter-limit";
    const reset = `${limit} + .ext-setting-reset`;
    const clear = "#ext-setting-meter-key + .ext-setting-reset";
    const displayed = () =>
        inPage<string>(`return JSON.stringify(document.querySelector('${limit}').value)`);

    await app.setExtensionSettings(owner(app), "meter", { limit: 27, key: "test", alert: false });
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });

    try {
        await visit(`${base}/s/${session}`);
        await meterReady();
        await inPage(`(await import('/store.js')).openSheet({type:'extensions'}); return 'null'`);
        const meter = '.library-row[data-file="meter.ts"]';

        await until(() => has(meter), "the installed drop-in");
        await settled();
        await page.click({ selector: meter });
        await until(() => has(reset), "the saved Limit override");
        await settled();
        assert.deepEqual(
            await inPage(`
                const form = document.querySelector('.ext-settings');
                const buttons = [...form.querySelectorAll('.ext-setting-reset')];
                return JSON.stringify({
                    labels: buttons.map(b => b.getAttribute('aria-label')),
                    quiet: buttons.every(b => b.title === b.getAttribute('aria-label') &&
                        b.querySelector('svg') && !b.textContent.trim() &&
                        getComputedStyle(b).borderWidth === '0px' &&
                        b.offsetWidth >= 40 && b.offsetHeight >= 40),
                    fits: [...form.querySelectorAll('input, button')].every(control => {
                        const rect = control.getBoundingClientRect();
                        const bounds = form.getBoundingClientRect();
                        return rect.left >= bounds.left && rect.right <= bounds.right &&
                            rect.left >= 0 && rect.right <= innerWidth;
                    }),
                    switchRadius: getComputedStyle(form.querySelector('.switch')).borderRadius,
                });
            `),
            {
                labels: [
                    "Reset Limit to default on save",
                    "Clear Meter key on save",
                    "Reset Alert to default on save",
                ],
                quiet: true,
                fits: true,
                switchRadius: "999px",
            },
        );
        await focus(reset);
        await page.press("Enter");
        await until(async () => (await displayed()) === "10", "the default value");
        assert.equal(await text(reset), "Undo");
        await page.press("Space");
        await until(async () => (await displayed()) === "27", "the saved number");
        await focus(clear);
        await page.press("Enter");
        await until(() => has('input[placeholder="Clears on save"]'), "the pending secret reset");
        assert.deepEqual(saved(), ["limit", "key", "alert"]);
        await page.press("Space");
        await until(() => has('input[placeholder="Set: type to replace"]'), "the secret is kept");
        await page.press("Enter");
        await focus(".ext-settings .ext-step-actions button");
        await page.press("Enter");
        await until(async () => !(await has(clear)), "the secret override is gone");
        assert.deepEqual(saved(), ["limit", "alert"]);
        assert.equal(await displayed(), "27");
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("Lancet Guard stays on until its inline confirmation is accepted", real, async () => {
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    await page.navigate(`${base}/s/${session}`);
    await until(() => has(".composer"), "the conversation");
    await inPage(
        `(await import("/store.js")).openSheet({ type: "extensions", tab: "installed" }); return "null";`,
    );
    await until(() => has('.library-row[data-file="guard.ts"]'), "the guard module");
    await settled();
    await page.click({ selector: '.library-row[data-file="guard.ts"]' });
    await until(() => has('.switch[aria-label="Lancet Guard: on"]'), "the guard switch");
    await inPage(
        `document.querySelector('.switch[aria-label="Lancet Guard: on"]').focus(); return "null";`,
    );
    await page.press("Space");
    await until(() => has(".guard-confirm"), "the inline confirmation");
    assert.match(
        await text(".guard-confirm"),
        /bash, background, write, and edit calls will run without checks in every session/,
    );
    assert.equal(await has('.switch[aria-label="Lancet Guard: on"]'), true);
    await page.press("Enter");
    await until(async () => !(await has(".guard-confirm")), "Keep it on cancels");
    assert.equal(await has('.switch[aria-label="Lancet Guard: on"]'), true);
    await page.press("Space");
    await until(() => has(".guard-confirm"), "the confirmation to accept");
    await page.press("Tab");
    await page.press("Enter");
    await until(
        () => has('.switch[aria-label="Lancet Guard: off"]:focus'),
        "guard off and focus restored",
    );
});

test(
    "pocket.pip.ask drafts into PiP's box, sends only right after a tap, and tells a guest PiP is not there",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await meterReady();
        // The submit goes nowhere: the test is about what the app sends, not about PiP's answer.
        await page.evaluate(`
            (await import("/person-storage.js")).personStorage.set("pip.draft", null);
            globalThis.submitted = [];
            const fetched = window.fetch;
            window.fetch = (url, init) => {
                if (String(url).endsWith("/submit")) {
                    globalThis.submitted.push(JSON.parse(init.body).text);

                    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
                }

                return fetched(url, init);
            };
            document.body.insertAdjacentHTML("beforeend", '<button id="ask-pip" style="position:fixed;top:0;left:0;z-index:99999">Ask</button>');
            document.querySelector("#ask-pip").onclick = async () => {
                globalThis.asked = await globalThis.meterPocket.pip.ask("Look at this", { send: true });
            };
        `);

        // Draft only, by default: PiP opens with the words, from the extension, and nothing is sent.
        assert.deepEqual(
            await withMeter(`return JSON.stringify(await pocket.pip.ask("Look at this"))`),
            { ok: true, sent: false },
        );
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(".pip-composer textarea")?.value ?? "")`,
                )) === "From the extension “meter”:\nLook at this",
            "the draft in PiP's box",
        );
        assert.deepEqual(await inPage(`return JSON.stringify(globalThis.submitted)`), []);

        // A send with no tap is refused, and drafts nothing more. A tap from before does not count.
        await page.evaluate(`(await import("/taps.js")).spendTap()`);
        assert.deepEqual(
            await withMeter(
                `return JSON.stringify(await pocket.pip.ask("Look at this", { send: true }))`,
            ),
            { ok: false, reason: "Sending needs a click or a key press just before" },
        );
        assert.deepEqual(await inPage(`return JSON.stringify(globalThis.submitted)`), []);

        // A real click on the module's button sends, once.
        await page.click({ selector: "#ask-pip" });
        await until(
            () => inPage<boolean>(`return JSON.stringify(globalThis.asked !== undefined)`),
            "the answer",
        );
        assert.deepEqual(await inPage(`return JSON.stringify(globalThis.asked)`), {
            ok: true,
            sent: true,
        });
        assert.deepEqual(await inPage(`return JSON.stringify(globalThis.submitted)`), [
            "From the extension “meter”:\nLook at this",
        ]);
        assert.deepEqual(
            await withMeter(`return JSON.stringify(await pocket.pip.ask("Again", { send: true }))`),
            { ok: false, reason: "Sending needs a click or a key press just before" },
            "the click served one send",
        );

        // A guest has no PiP: a result, not an error.
        const guest = app.config.addUser("Guest", "guest");
        const other = await browsers.open(2);

        try {
            await other.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
            await until(
                async () =>
                    JSON.parse(
                        await other.evaluate(
                            `return JSON.stringify(Boolean(globalThis.sharedPocket) && (await import("/store.js")).store.state.server !== undefined)`,
                        ),
                    ) as boolean,
                "the guest's tab",
            );
            assert.deepEqual(
                JSON.parse(
                    await other.evaluate(
                        `return JSON.stringify(await globalThis.sharedPocket.pip.ask("Look", { send: true }))`,
                    ),
                ),
                { ok: false, reason: "PiP is not available" },
            );
        } finally {
            app.config.removeUser(guest.user.id);
        }
    },
);

test(
    "Markdown extension points render, update, and remove their registrations",
    real,
    async (t) => {
        t.after(() => app.setExtensionEnabled(owner(app), "diagrams.ts", true));
        // Exercise the test renderer, not the built-in renderer that normally takes precedence.
        await app.setExtensionEnabled(owner(app), "diagrams.ts", false);
        await page.navigate(`${base}/s/${session}`);
        await meterReady();

        const before = await inPage<{ revision: number; math: boolean }>(`
        const markdown = await import("/markdown-ext.js");
        return JSON.stringify({ revision: markdown.markdownRevision(), math: markdown.mathOn() });
    `);
        const invalid = await withMeter<string>(`
        try {
            pocket.fence({ id: "bad-fence", langs: [], component: () => null });
            return JSON.stringify("accepted");
        } catch (error) {
            return JSON.stringify(error.message);
        }
    `);

        assert.match(invalid, /langs is a non-empty list/);
        await withMeter(`
        globalThis.fenceHandle = pocket.fence({
            id: "test-fence",
            langs: ["PI-TEST"],
            component: ({ source, lang, streaming }) =>
                pocket.h("output", {
                    class: "fence-probe",
                    "data-source": source.trim(),
                    "data-lang": lang,
                    "data-streaming": String(streaming),
                }),
        });
        globalThis.mathHandle = pocket.mathInline({
            id: "test-math",
            mount(element, source, display) {
                element.classList.add("math-probe");
                element.dataset.source = source;
                element.dataset.display = String(display);
                element.textContent = "mounted";
            },
        });
        return "null";
    `);

        const afterAdd = await inPage<number>(`
        return JSON.stringify((await import("/markdown-ext.js")).markdownRevision());
    `);

        assert.ok(
            afterAdd > before.revision,
            "adding Markdown renderers changes the Markdown revision",
        );

        const rendered = await withMeter<{
            source: string | undefined;
            lang: string | undefined;
            streaming: string | undefined;
            mathParsed: boolean;
            mathMounted: boolean;
            mathCustom: boolean;
        }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownTestHost ??= document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        // Wait for what the test reads, not a fixed time: under load the render comes late.
        for (let waited = 0; waited < 5000 && !(host.querySelector("output.fence-probe") !== null && host.querySelector('code[data-part="inline-math"][data-mounted]') !== null); waited += 20) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const block = host.querySelector("output.fence-probe");
        const math = host.querySelector('code[data-part="inline-math"]');

        return JSON.stringify({
            source: block?.dataset.source,
            lang: block?.dataset.lang,
            streaming: block?.dataset.streaming,
            mathParsed: math !== null,
            mathMounted: math?.hasAttribute("data-mounted") ?? false,
            mathCustom: math?.classList.contains("math-probe") ?? false,
        });
    `);

        assert.deepEqual(rendered, {
            source: "fence-body",
            lang: "Pi-Test",
            streaming: "false",
            mathParsed: true,
            mathMounted: true,
            mathCustom: true,
        });

        const updated = await withMeter<string>(`
        globalThis.mathHandle.update({
            mount(element, source) {
                element.classList.add("math-updated");
                element.dataset.source = source;
            },
        });
        const { render } = await import("preact");
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        render(pocket.h(pocket.Markdown, { text }), globalThis.markdownTestHost);
        // Wait for what the test reads, not a fixed time: under load the render comes late.
        for (let waited = 0; waited < 5000 && !(globalThis.markdownTestHost.querySelector(".math-updated") !== null); waited += 20) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const updated = globalThis.markdownTestHost.querySelector(".math-updated");

        return JSON.stringify(updated?.dataset.source ?? null);
    `);

        assert.equal(updated, "x+y", "an updated math renderer remounts existing Markdown");

        await withMeter(`
        globalThis.fenceHandle.remove();
        globalThis.mathHandle.remove();
        return "null";
    `);
        const afterRemove = await inPage<number>(`
        return JSON.stringify((await import("/markdown-ext.js")).markdownRevision());
    `);

        assert.ok(
            afterRemove > afterAdd,
            "removing Markdown renderers changes the Markdown revision",
        );

        const fallback = await withMeter<{
            customFence: boolean;
            defaultFence: string | undefined;
            math: boolean;
            mathMounted: boolean;
        }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownTestHost;
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        render(pocket.h(pocket.Markdown, { text }), host);
        // Wait for what the test reads, not a fixed time: under load the render comes late.
        for (let waited = 0; waited < 5000 && !(host.querySelector('pre[data-lang="Pi-Test"] code') !== null && (!(await import("/markdown-ext.js")).mathOn() || host.querySelector('code[data-part="inline-math"][data-mounted]') !== null)); waited += 20) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const math = host.querySelector('code[data-part="inline-math"]');

        return JSON.stringify({
            customFence: host.querySelector("output.fence-probe") !== null,
            defaultFence: host.querySelector('pre[data-lang="Pi-Test"] code')?.textContent,
            math: (await import("/markdown-ext.js")).mathOn(),
            mathMounted: math?.hasAttribute("data-mounted") ?? false,
        });
    `);

        assert.deepEqual(fallback, {
            customFence: false,
            defaultFence: "fence-body",
            math: before.math,
            mathMounted: before.math,
        });
        await withMeter(`
        globalThis.markdownTestHost.remove();
        delete globalThis.markdownTestHost;
        return "null";
    `);
    },
);

test(
    "a fence renderer that throws shows its source, and the rest of the reply renders",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await meterReady();

        const shown = await withMeter<{
            error: boolean;
            source: string | undefined;
            after: boolean;
        }>(`
        const handle = pocket.fence({
            id: "throwing-fence",
            langs: ["throw-test"],
            component: () => {
                throw new Error("bad source");
            },
        });
        const { render } = await import("preact");
        const host = document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "throw-test", "the source", fence, "", "after the fence"].join(
            String.fromCharCode(10),
        );
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        // Wait for what the test reads, not a fixed time: under load the render comes late.
        for (let waited = 0; waited < 5000 && !(host.querySelector(".error-box") !== null && host.querySelector("pre code") !== null && (host.textContent ?? "").includes("after the fence")); waited += 20) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const result = {
            error: /bad source/.test(host.querySelector(".error-box")?.textContent ?? ""),
            source: host.querySelector("pre code")?.textContent,
            after: (host.textContent ?? "").includes("after the fence"),
        };
        render(null, host);
        host.remove();
        handle.remove();

        return JSON.stringify(result);
    `);

        assert.deepEqual(shown, { error: true, source: "the source", after: true });
    },
);

test("turning the module off takes away its button and closes its page", real, async () => {
    await page.navigate(`${base}/s/${session}`);
    await meterReady();

    const mathBefore = await inPage<boolean>(`
        return JSON.stringify((await import("/markdown-ext.js")).mathOn());
    `);

    await withMeter(`
        pocket.fence({
            id: "unload-fence",
            langs: ["unload-test"],
            component: () => pocket.h("output", { class: "unload-fence" }),
        });
        pocket.mathInline({
            id: "unload-math",
            mount(element) {
                element.classList.add("unload-math");
            },
        });
        return "null";
    `);
    const rendered = await withMeter<{ registered: boolean; custom: boolean }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownUnloadHost ??= document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "unload-test", "value", fence].join(String.fromCharCode(10));
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        // Wait for what the test reads, not a fixed time: under load the render comes late.
        for (let waited = 0; waited < 5000 && !(host.querySelector("output.unload-fence") !== null); waited += 20) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return JSON.stringify({
            registered: (await import("/markdown-ext.js")).fenceFor("unload-test") !== undefined,
            custom: host.querySelector("output.unload-fence") !== null,
        });
    `);

    assert.deepEqual(rendered, { registered: true, custom: true });
    // Out of the page again while the app is used: this host is not part of it, and it lengthens the page the sheet
    // is placed in. The checks below render into it where it is.
    await inPage(`globalThis.markdownUnloadHost.remove(); return "null"`);
    await openTools();
    await until(() => has(rail("Meter")), "the meter tool");
    await clickNavigation(page, { selector: rail("Meter") });
    await until(() => has(".ext-page .meter"), "the page");
    await app.setExtensionEnabled(owner(app), "meter.ts", false);
    await until(async () => !(await has(".ext-page")), "the extension page gone");
    await openTools();
    await until(() => has(rail("Shared")), "the shared tool");
    assert.equal(await has(rail("Meter")), false, "the disabled tool is gone");
    const removed = await inPage<{
        registered: boolean;
        custom: boolean;
        fallback: string | undefined;
        math: boolean;
    }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const host = globalThis.markdownUnloadHost;
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "unload-test", "value", fence].join(String.fromCharCode(10));
        render(h(Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const markdown = await import("/markdown-ext.js");

        return JSON.stringify({
            registered: markdown.fenceFor("unload-test") !== undefined,
            custom: host.querySelector("output.unload-fence") !== null,
            fallback: host.querySelector('pre[data-lang="unload-test"] code')?.textContent,
            math: markdown.mathOn(),
        });
    `);

    assert.deepEqual(removed, {
        registered: false,
        custom: false,
        fallback: "value",
        math: mathBefore,
    });
    assert.equal(await has(rail("Shared")), true);
    await inPage(`
        globalThis.markdownUnloadHost.remove();
        delete globalThis.markdownUnloadHost;
        return "null";
    `);
});
