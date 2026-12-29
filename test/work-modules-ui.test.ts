// Plan mode, Done when, Memory and context summaries are modules like a person's own: each brings its own controls and
// takes them away, what they saved stays readable and decidable without them, and another module can do the same work.
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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
const dropIns = join(root, "data", "extensions");

/** Another module that does the work of Done when, with a control of its own from the same public service. */
const CHECKS_SERVER = `/** Checks */
export default (_host, web) => {
	web.provide({}, { capability: "goals" });
	web.client("checks.js", { access: "steer" });
};
`;
const CHECKS = `export const pocketApi = 2;
export default (pocket) => {
	pocket.launcher({ id: "check", label: "Set a check", available: () => pocket.use("core:goals").available(), run() {},
		slash: { name: "until", args: "<command>", description: "A check of my own", run: (command) => pocket.use("core:goals").set(command) } });
	pocket.contribute("core:goal-bar", { id: "bar", title: "My bar", component: ({ model }) => pocket.html\`<div class="my-goal">\${model.command}</div>\` });
	pocket.contribute("core:plan-bar", { id: "plan", title: "My plan", component: ({ parts }) => globalThis.hideApprove
		? pocket.html\`<div class="my-plan">Plan</div>\`
		: pocket.html\`<div class="my-plan">Plan \${parts.Approve && pocket.html\`<\${parts.Approve} />\`}</div>\` });
};
`;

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
const text = (selector: string, tab = page) =>
    read<string | null>(
        `return document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim()`,
        tab,
    );
const shows = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) > 0, selector);
const goes = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) === 0, `no ${selector}`);
const says = (selector: string, words: RegExp, tab = page) =>
    until(async () => words.test((await text(selector, tab)) ?? ""), `${selector}: ${words}`);
const click = (selector: string, tab = page) =>
    read(`document.querySelector(${JSON.stringify(selector)}).click()`, tab);
const press = (within: string, label: string, tab = page) =>
    until(
        () =>
            read<boolean>(
                `const it = [...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((each) => (each.getAttribute("aria-label") ?? each.textContent).replace(/\\s+/g, " ").trim().startsWith(${JSON.stringify(label)}) && !each.disabled); it?.click(); return Boolean(it)`,
                tab,
            ),
        `${label} in ${within}`,
    );
const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
const choose = (slot: string, view: string | null) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(view)}); return "null"`,
    );

/** What people can start: the commands that the message box suggests for `/name`, and the launcher's rows. */
const suggested = async (name: string, tab = page) =>
    JSON.parse(
        await tab.evaluate(
            `const { suggestCommands } = await import("/commands.js"); return JSON.stringify(suggestCommands("/${name}").filter((each) => each.name === "${name}").map((each) => each.description))`,
        ),
    ) as string[];
/** What sending `/name` says when its module does not run here: "" when it runs. */
const offHint = (name: string) =>
    page.evaluate(
        `const { offFeature } = await import("/commands.js"); return String(offFeature("${name}") ?? "")`,
    );
const run = (line: string) =>
    page.evaluate(
        `const { parseCommand } = await import("/commands.js"); const { command, arg } = parseCommand(${JSON.stringify(line)}); await command.run(arg); return "null"`,
    );

async function openSheet(type: string, tab = page) {
    await tab.evaluate(
        `(await import("/store.js")).openSheet(${JSON.stringify(type === "context" ? { type: "menu", section: "context" } : { type })}); return "null"`,
    );
}

const closeSheets = (tab = page) =>
    tab.evaluate(
        `const { closeSheet, store } = await import("/store.js"); while (store.state.sheet) closeSheet(); return "null"`,
    );

async function tabOf(at: number, token: string, address = `/s/${id}`) {
    const tab = await browsers.open(at);

    // Wide enough for the Plan button beside the box: on a phone it is in the box's ⋯ menu.
    await tab.setViewport({ width: 1280, height: 860, scale: 1, mobile: false });
    await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
    await tab.navigate(`${base}${address}`);

    return tab;
}

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "checks.ts"), CHECKS_SERVER);
    writeFileSync(join(dropIns, "checks.js"), CHECKS);
    app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);
            // Once other people are here, a message starts with who sent it.
            const said = text.replace(/^\[from: [^\]]+\] /, "");

            if (role === "user" && said.startsWith("remember ")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("memory", {
                            action: "add",
                            text: said.slice(9),
                            scope: "project",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage("Done.");
        }),
    );
    id = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "work-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await tabOf(1, app.config.ownerToken);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("plan mode brings its button and command, and takes them away", real, async () => {
    await shows(".composer .plan-chip");
    assert.equal(await count(".composer .plan-chip"), 1);
    assert.equal(await count(".plan-bar"), 0);
    assert.equal((await suggested("plan")).length, 1);

    await click(".composer .plan-chip");
    await shows(".plan-bar");
    await shows('.composer .plan-chip[aria-pressed="true"]');
    assert.match((await text(".plan-bar"))!, /^Plan mode\. Read-only\. Ask Pi for a plan/);
    await say(app, id, "Propose it");
    await says(".plan-bar", /Read-only until you approve a plan/);

    // The bar's module off: a plainer one, and Approve is still there.
    await turn("pocket-progress.ts", false);
    await says(".plan-bar", /Plan mode is on: Pi changes nothing/);
    assert.equal(await count(".plan-bar .button.primary:not([disabled])"), 1);
    await turn("pocket-progress.ts", true);
    await says(".plan-bar", /^Plan mode\./);

    await run("/plan");
    await goes(".plan-bar");
    await turn("plan.ts", false);
    await goes(".composer .plan-chip");
    assert.deepEqual(await suggested("plan"), []);
    assert.match(await offHint("plan"), /Plan mode/);
    assert.equal(await count(".composer textarea, .composer [contenteditable]"), 1);
    await turn("plan.ts", true);
    await shows(".composer .plan-chip");
    assert.equal(await count(".composer .plan-chip"), 1);
});

test("Done when keeps its saved check in sight without its module", real, async () => {
    assert.equal((await suggested("until")).length, 1);
    await run("/until false");
    await says(".goal-bar", /^Until false passes/);
    await turn("goals.ts", false);
    await until(async () => (await suggested("until")).length === 0, "no /until");
    assert.match(await offHint("until"), /Done when/);
    assert.match((await text(".goal-bar"))!, /^Until false passes/);
    await turn("pocket-progress.ts", false);
    await says(".goal-bar", /^Done when: false/);
    await turn("pocket-progress.ts", true);
    await says(".goal-bar", /^Until false/);
    assert.equal(await count(".goal-bar"), 1);
});

test("another module does the work of Done when, with controls of its own", real, async () => {
    // Goals is off. It adds its command, and draws nothing in the app's places until the person chooses it.
    await turn("checks.ts", true);
    await until(
        async () => (await suggested("until")).join() === "A check of my own",
        "the module's own /until",
    );
    assert.equal(await offHint("until"), "");
    assert.equal(await count(".my-goal"), 0);
    await choose("core:goal-bar", "ext:checks:bar");
    await says(".my-goal", /^false$/);
    assert.equal(await count(".goal-bar"), 0);

    // With both on, one /until: the app's own.
    await turn("goals.ts", true);
    await until(
        async () => /checks at most/.test((await suggested("until")).join()),
        "the app's own /until",
    );
    assert.equal((await suggested("until")).length, 1);
    await turn("checks.ts", false);
    await says(".goal-bar", /^Until false/);
    await press(".goal-bar", "Drop");
    await goes(".goal-bar");

    // Its own went with it: without the provider and its module, nothing offers a check.
    await turn("goals.ts", false);
    await until(async () => (await suggested("until")).length === 0, "no /until");
    await turn("goals.ts", true);
    await choose("core:goal-bar", null);
});

test("a plan bar that leaves out Approve does not take its place", real, async () => {
    await turn("checks.ts", true);
    await app.commands.setPlan(id, owner(app), true);
    await shows(".plan-bar");
    await say(app, id, "Propose again");
    await choose("core:plan-bar", "ext:checks:plan");
    await shows(".my-plan .button.primary");
    await page.evaluate(
        `globalThis.hideApprove = true; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 })); return "null"`,
    );
    await shows(".plan-bar .button.primary");
    await choose("core:plan-bar", null);
    await turn("checks.ts", false);
    await app.commands.setPlan(id, owner(app), false);
    await goes(".plan-bar");
});

test(
    "Memory lists, adds, changes and forgets lessons, and goes with its module",
    real,
    async () => {
        await openSheet("context");
        await press(".sheet", "Memory");
        await shows('[data-sheet="memory"] .lesson-add textarea');
        await page.type({ selector: ".lesson-add textarea" }, "Run npm test first.");
        await press(".lesson-add", "Remember");
        await says(".sheet .lesson", /^Run npm test first\.\s*you/);
        assert.equal(await read(`return document.querySelector(".lesson-add textarea").value`), "");

        await press(".sheet .lesson", "Edit");
        await shows('.sheet .lesson textarea[aria-label="Edit lesson"]');
        await page.evaluate(
            `const at = document.querySelector('.sheet .lesson textarea'); at.value = "Run npm test last."; at.dispatchEvent(new Event("input", { bubbles: true })); return "null"`,
        );
        await press(".sheet .lesson", "Save");
        await says(".sheet .lesson", /^Run npm test last\./);
        await closeSheets();
        await openSheet("context");
        await until(
            () =>
                read<boolean>(
                    `return [...document.querySelectorAll(".sheet button")].some((each) => /^Memory\\s*1 here/.test(each.textContent.trim()))`,
                ),
            "the menu's hint",
        );
        await closeSheets();

        await turn("memory.ts", false);
        await until(async () => (await suggested("remember")).length === 0, "no /remember");
        assert.match(await offHint("remember"), /Memory/);
        await openSheet("context");
        await shows(".sheet button");
        assert.equal(
            await read(
                `return [...document.querySelectorAll(".sheet button")].filter((each) => /^Memory/.test(each.textContent.trim())).length`,
            ),
            0,
        );
        await closeSheets();
        await turn("memory.ts", true);
        await until(async () => (await suggested("remember")).length === 1, "/remember again");
        await run("/remember");
        await says(".sheet .lesson", /^Run npm test last\./);
        await press(".sheet .lesson", "Forget");
        await press(".sheet .lesson", "Forget");
        await goes(".sheet .lesson");
        await closeSheets();
    },
);

test(
    "a lesson that waits is the owner's to decide, with the module's sheet or without",
    real,
    async () => {
        const invited = app.config.addUser("Gil", "guest", [String(id)]);
        const viewer = app.config.addUser("Vic", "viewer");

        await say(app, id, "remember Use tabs.");
        const gil = await tabOf(2, invited.token);

        await until(async () => (await suggested("remember", gil)).length === 1, "/remember");
        await openSheet("memory", gil);
        await shows(".sheet .lesson-add", gil);
        await openSheet("memory");
        await says(".sheet .lesson", /Use tabs\./);
        await press(".sheet .lesson", "Edit");
        await shows('.sheet .lesson textarea[aria-label="Edit lesson"]');
        await page.evaluate(
            `const at = document.querySelector('.sheet .lesson textarea'); at.value = "Use spaces."; at.dispatchEvent(new Event("input", { bubbles: true })); return "null"`,
        );
        await press(".sheet .lesson", "Save");
        await says(".sheet .lesson", /Use spaces\./);

        // Pi's own lesson waits for the owner. The guest does not see it, or gets no buttons for it.
        assert.equal(
            await read(
                `return [...document.querySelectorAll(".sheet button")].filter((each) => /Approve|Discard/.test(each.textContent)).length`,
                gil,
            ),
            0,
        );

        const vic = await tabOf(3, viewer.token);

        await openSheet("memory", vic);
        await shows(".sheet .group-title", vic);
        assert.equal(await count(".sheet .lesson-add", vic), 0);
    },
);

test(
    "safe mode keeps the ways in to plan mode, a check and the lessons, once each",
    real,
    async () => {
        /** The ids of the app's own actions that the launcher, the keys and the commands get. */
        const offered = async (tab: BrowserPage) =>
            JSON.parse(
                await tab.evaluate(
                    `const { extensionLauncherItems } = await import("/extension-ui.js"); return JSON.stringify(extensionLauncherItems().map(({ id }) => id).filter((id) => ["core:plan", "core:until", "core:memory"].includes(id)).sort())`,
                ),
            ) as string[];
        const runPlan = (tab: BrowserPage) =>
            tab.evaluate(
                `const { extensionLauncherItems } = await import("/extension-ui.js"); await extensionLauncherItems().find(({ id }) => id === "core:plan").run(); return "null"`,
            );
        const memoryRows = (tab: BrowserPage) =>
            read<number>(
                `return [...document.querySelectorAll(".sheet button")].filter((each) => /^Memory/.test(each.textContent.trim())).length`,
                tab,
            );
        const all = ["core:memory", "core:plan", "core:until"];
        const plain = await tabOf(4, app.config.ownerToken, `/s/${id}?noext=1`);

        await shows(".composer textarea", plain);
        await until(async () => (await offered(plain)).length === 3, "the actions");

        for (const tab of [page, plain]) {
            assert.deepEqual(await offered(tab), all);

            for (const name of ["plan", "until", "remember"]) {
                assert.equal((await suggested(name, tab)).length, 1, name);
            }

            await openSheet("context", tab);
            await until(async () => (await memoryRows(tab)) === 1, "one Memory row");
            await closeSheets(tab);
        }

        // The plain message box of safe mode never had the Plan button: the launcher and the command do it.
        await runPlan(plain);
        await shows(".plan-bar", plain);
        await runPlan(plain);
        await goes(".plan-bar", plain);

        // The owner decides on what waits.
        await say(app, id, "remember Use semicolons.");
        await openSheet("memory", plain);
        await until(async () => /Use semicolons\./.test((await text(".sheet", plain)) ?? ""), "it");
        assert.equal(await count(".sheet .lesson-add textarea", plain), 1);
        await press(".sheet .lesson", "Approve", plain);
        await until(async () => {
            const words = (await text(".sheet", plain)) ?? "";

            return /Use semicolons\./.test(words) && !/Approve/.test(words);
        }, "the lesson in force");
        await closeSheets(plain);

        // A guest has what they had, and nothing of the owner's.
        const guest = app.config.addUser("Ana", "guest", [String(id)]);

        await say(app, id, "remember Use single quotes.");
        const ana = await tabOf(5, guest.token, `/s/${id}?noext=1`);

        await until(async () => (await offered(ana)).length === 3, "a guest's actions");
        await openSheet("memory", ana);
        await shows(".sheet .lesson-add", ana);
        assert.equal(
            await read(
                `return [...document.querySelectorAll(".sheet button")].filter((each) => /Approve|Discard/.test(each.textContent)).length`,
                ana,
            ),
            0,
        );
        await ana.evaluate(
            `(await import("/store.js")).openSheet({ type: "memory", pendingOnly: true }); return "null"`,
        );
        await until(
            async () => /Only the owner can review/.test((await text(".sheet", ana)) ?? ""),
            "no queue for a guest",
        );

        // Nothing starts what is off.
        for (const file of ["plan.ts", "goals.ts", "memory.ts"]) {
            await turn(file, false);
        }

        await until(async () => (await offered(plain)).length === 0, "no action");
        await openSheet("context", plain);
        await shows(".sheet button", plain);
        assert.equal(await memoryRows(plain), 0);

        for (const file of ["plan.ts", "goals.ts", "memory.ts"]) {
            await turn(file, true);
        }

        await until(async () => (await offered(plain)).length === 3, "each action again");
    },
);

test(
    "a saved key starts a check in an empty message box, and leaves a draft alone",
    real,
    async () => {
        const field = ".composer textarea";
        const box = (tab: BrowserPage) =>
            read<[string, number, number, boolean]>(
                `const at = document.querySelector("${field}"); return [at.value, at.selectionStart, at.selectionEnd, document.activeElement === at]`,
                tab,
            );
        const plain = await tabOf(4, app.config.ownerToken, `/s/${id}?noext=1`);

        for (const tab of [page, plain]) {
            await closeSheets(tab);
            await until(async () => (await suggested("until", tab)).length === 1, "/until");
            await tab.evaluate(
                `(await import("/theme.js")).setPrefs({ keys: { "core:until": "Ctrl+Alt+U" } }); return "null"`,
            );
            await tab.type({ selector: field }, "");
            await tab.press("Ctrl+Alt+U");
            await until(async () => (await box(tab))[0] === "/until ", "the start of the command");
            assert.equal((await box(tab))[3], true, "the box has the focus");

            await tab.type({ selector: field }, "Fix the tests");
            await read(`document.querySelector("${field}").setSelectionRange(4, 7)`, tab);
            await tab.press("Ctrl+Alt+U");
            assert.deepEqual(await box(tab), ["Fix the tests", 4, 7, true]);
            assert.equal(await count(".goal-bar", tab), 0);

            // The empty box again: the key was only off while there were words.
            await tab.type({ selector: field }, "");
            await tab.press("Ctrl+Alt+U");
            await until(async () => (await box(tab))[0] === "/until ", "the command again");
            await tab.type({ selector: field }, "");
        }
    },
);

test(
    "what waits for the owner shows once in PiP, opens its review, and goes with Memory",
    real,
    async () => {
        const strip = ".pip-panel .pip-memory";
        const plain = await tabOf(4, app.config.ownerToken, `/s/${id}?noext=1`);
        const openPip = (tab: BrowserPage) =>
            tab.evaluate(`(await import("/pip.js")).openPip(); return "null"`);

        await say(app, id, "remember Use tabs in Makefiles.");

        for (const tab of [page, plain]) {
            await closeSheets(tab);
            await openPip(tab);
            await says(strip, /^Pending memories\s*[1-9]\d* pending$/, tab);
            assert.equal(await count(".pip-memory", tab), 1);
            await click(`${strip} button`, tab);
            await goes(".pip-panel", tab);
            await until(
                async () => /Use tabs in Makefiles\./.test((await text(".sheet", tab)) ?? ""),
                "the review of what waits",
            );
            assert.ok((await count(".sheet .lesson", tab)) > 0);
            await closeSheets(tab);
        }

        // Decided in the review, the strip has nothing left to say.
        await openPip(page);
        await shows(strip);
        await click(`${strip} button`);
        await shows(".sheet .lesson");

        for (let left = await count(".sheet .lesson"); left > 0; left--) {
            await press(".sheet .lesson", "Discard");
            await until(async () => (await count(".sheet .lesson")) < left, "one less to review");
        }

        await closeSheets();
        await openPip(page);
        await shows(".pip-panel textarea");
        await goes(".pip-memory");

        // With one waiting again, Memory off takes the strip away and leaves PiP.
        await say(app, id, "remember Use spaces in YAML.");
        await shows(strip);
        await turn("memory.ts", false);
        await goes(".pip-memory");
        assert.equal(await count(".pip-panel textarea"), 1);
        await turn("memory.ts", true);
        await shows(strip);
        assert.equal(await count(".pip-memory"), 1);

        // A guest has no PiP, and hears nothing of the queue.
        const guest = app.config.addUser("Bo", "guest", [String(id)]);
        const bo = await tabOf(5, guest.token);

        await until(
            async () => (await suggested("remember", bo)).length === 1,
            "Memory for a guest",
        );
        await openPip(bo);
        assert.equal(
            await bo.evaluate(
                `const { serviceOf } = await import("/points.js"); return JSON.stringify(serviceOf("core:memory").queue())`,
            ),
            "null",
        );
        assert.equal(await count(".pip-memory", bo), 0);
    },
);
