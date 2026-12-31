// Real workspace providers, not a mock of the shell. Only the test harness uses the app's private APIs.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const shipped = fileURLToPath(
    new URL("../src/server/extensions/pocket-workspace", import.meta.url),
);
const source = readFileSync(join(shipped, "index.js"), "utf8");
const wide = { width: 1380, height: 860, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const editor = ".pane .composer textarea";
const draft = "Keep the unsent words";

// A different order, including within the pane. Keep the selected child providers, compose the stock sidebar and
// leave out the panel. The app must still give the person a way to the dock. On a phone, take the installed layout.
const mine = `export default function setup(pocket) {
    const { h } = pocket;
    const mark = (className) => h('i', { hidden: true, className });
    pocket.page({ id: 'news', title: 'News', component: () => h('p', { class: 'news' }, 'News') });
    pocket.panel({ id: 'events', title: 'Events', component: () => h('p', { class: 'events' }, 'Events') });
    pocket.provide({
        show: () => pocket.openPanel('events'), hide: () => pocket.closePanel(),
        news: () => pocket.openPage('news'), close: () => pocket.closePage(),
    });
    pocket.contribute('workspace', { id: 'desk', title: 'My desk', component: ({ model, parts, BuiltIn }) => {
        if (!model.wide || model.route !== 'session') return h(BuiltIn);
        if (!Object.isFrozen(model) || !Object.isFrozen(parts) ||
            Object.values(model).some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) {
            throw new Error('not a frozen display model');
        }
        return [
            h('div', {class: 'my-desk pane window', 'data-part': 'pane'}, h(parts.Notices),
                h(parts.Worktrees), h(parts.Topbar), h(parts.PeekStrip), h(parts.Transcript),
                model.ready && h('div', {class: 'my-box'}, h(parts.Composer))),
            h(parts.Sidebar),
        ];
    }});
    pocket.contribute('workspace', { id: 'twice', title: 'Twice', component: ({ parts }) =>
        [h(parts.Main), h(parts.Composer)] });
    for (const slot of ['sessions', 'composer']) {
        pocket.contribute(slot, { id: slot, title: slot, component: ({ BuiltIn }) =>
            [mark('my-' + slot), h(BuiltIn)] });
    }
}`;

after(cleanUp);

test("Workspace is the provider, with no private imports or calls back to a whole workspace", () => {
    assert.deepEqual(ts.preProcessFile(source, true, true).importedFiles, []);
    assert.doesNotMatch(
        source,
        /\b(?:import|globalThis|document|window\.|store|BuiltIn)\b|parts\.(?:Main|Sidebar|Sessions|Panel)\b/,
    );
    assert.match(source, /pocket\.contribute\("workspace"/);
    assert.doesNotMatch(
        readFileSync(new URL("../web/app.js", import.meta.url), "utf8"),
        /\b(?:mainPart|sidebarPart|panelPart|listWindow|railWindow)\b/,
    );
});

test("workspace: delayed start, panel and page handoff, nested choices and a renamed live copy", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "data", "extensions");
    const copy = join(folder, "pocket-workspace");

    mkdirSync(folder, { recursive: true });
    copyFileSync(`${shipped}.ts`, join(folder, "replica.ts"));
    cpSync(shipped, copy, { recursive: true });
    writeFileSync(
        join(folder, "mine.ts"),
        `/** Mine. */\nexport default (_, web) => { web.client("mine.js", {access:"view"}); };`,
    );
    writeFileSync(join(folder, "mine.js"), mine);
    const app = await openApp(scriptedModel());
    const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
    const first = await newSession(app);
    const other = await newSession(app);

    await say(app, first, "Ready");
    await turn("mine.ts", true);
    assert.equal(app.loader.list().find((row) => row.file === "replica.ts")?.enabled, false);
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const held: (() => void)[] = [];
    let wait = true;
    const server = createServer((request, response) => {
        if (wait && request.url?.startsWith("/x/pocket-workspace/")) {
            held.push(() => handle(request, response));
        } else {
            handle(request, response);
        }
    });
    const browsers = new Browsers({
        dataDir: join(root, "layout"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = async (expression: string) =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`));
    const see = (expression: string) =>
        until(async () => Boolean(await read(`Boolean(${expression})`)), expression);
    const has = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const click = (selector: string) => page.evaluate(`${has(selector)}.click()`);
    const act = (method: string) =>
        page.evaluate(`(await import('/points.js')).serviceOf('mine').${method}()`);
    const choose = (choices: Record<string, string>) =>
        page.evaluate(`setViewChoices(${JSON.stringify(choices)})`);
    const box = has(editor);

    const intact = async (lists: number) => {
        await see(`${box}?.value === ${JSON.stringify(draft)}`);
        assert.deepEqual(
            await read(
                `['.sessions', '${editor}', '.composer [data-part="send-button"]', '[data-part="transcript"]'].map(s => document.querySelectorAll(s).length)`,
            ),
            [lists, 1, 1, 1],
        );
        assert.ok(await read("innerWidth >= document.documentElement.scrollWidth"));
    };

    const focus = () => page.evaluate(`${box}.focus(); ${box}.setSelectionRange(2, 8, 'backward')`);

    const kept = async () => {
        await intact(1);
        assert.deepEqual(
            await read(
                `[document.activeElement === ${box}, ${box}.selectionStart, ${box}.selectionEnd, ${box}.selectionDirection]`,
            ),
            [true, 2, 8, "backward"],
        );
    };

    const standard = `${has(".layout > .sidebar > .resize-handle")} && !${has(".workspace-view")}`;

    // Hold only the shipping workspace. Work and type before it arrives. The public version takes over in this tab.
    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${first}`,
    );
    await until(() => held.length > 0, "the shipped workspace request");
    // The tiled pane scales in. Its editor can move between locating it and pressing the mouse.
    await see(`
        ${has(".sidebar .session-row")} && ${box} && !${has(".sidebar .resize-handle")} &&
        !${box}.closest(".pane").getAnimations().some((a) => a.animationName === "popin")
    `);
    // The startup budget has expired. Click and type in the usable fallback before releasing the provider.
    await page.click({ selector: editor });
    assert.ok(await read(`document.activeElement === ${box}`));
    await page.type(undefined, draft);
    await page.evaluate(`${box}.setSelectionRange(2, 8, 'backward')`);
    await kept();
    wait = false;

    for (const load of held) {
        load();
    }

    await see(standard);
    await kept();
    await see(`(await import('/points.js')).serviceOf('mine')`);
    assert.deepEqual(
        await read(`(await import('/views.js')).viewOptions('workspace').map(v => v.id).sort()`),
        ["ext:mine:desk", "ext:mine:twice", "ext:pocket-workspace:split"],
    );
    await page.evaluate(
        `const theme = await import('/theme.js'); theme.togglePin(${other}); theme.setPrefs({ peeks: true, sessionTabs: true });`,
    );
    await see(`${has(".pane > .tabstrip + .topbar")} && ${has(".layout > .peeks .peek")}`);
    // Keep each choice synchronous: Chromium can collect a pending evaluation during the remount.
    await page.evaluate(`
        globalThis.setViewChoices = (await import('/view-choices.js')).setViewChoices;
        globalThis.originalEditor = ${box};
    `);
    await click('.sidebar [data-nav="tools"]');
    await see(`${has(".sidebar .sheet-host")} && !${has(".sidebar .sessions")}`);
    await click('.sidebar [data-nav="tools"]');
    await see(has(".sidebar .session-row"));
    await act("show");
    await see(
        `${has(".layout.paneling > .ext-panel .events")} && ${has(".pane > .peek-strip .peek")} && !${has(".peeks")}`,
    );
    await page.setViewport(phone);
    await see(`${has(".layout.has-mobile-rail > .mobile-rail")} && !${has(".sidebar .sessions")}`);
    await intact(0);
    assert.ok(await read(`${has(".ext-panel")}.getBoundingClientRect().width >= 380`));
    await act("hide");
    await see(`!${has(".ext-panel")}`);
    assert.ok(await read(`originalEditor === ${box}`));
    await page.setViewport({ ...phone, width: 800, height: 1000 });
    await see(`${has(".sidebar .desktop-rail")} && !${has(".sidebar .sessions, .mobile-rail")}`);
    await click('.sidebar [data-nav="sessions"]');
    await see(has(".drawer .session-row"));
    await intact(1);
    await click('.sidebar [data-nav="sessions"]');
    await see(`!${has(".drawer")}`);
    await page.setViewport(wide);
    await see(standard);
    await page.evaluate(`(await import('/store.js')).openSheet({type: 'chat'})`);
    await see(`${has(".layout > .people")} && ${has(".pane > .peek-strip")} && !${has(".peeks")}`);
    await act("show");
    await see(`!${has(".people")}`);
    await see(has(".events"));
    await act("news");
    await see(
        `${has(".pane.boarded .news")} && !${has(".events, .peeks, .composer, .transcript")}`,
    );
    await act("close");
    await see(has(".events"));
    await page.evaluate(`(await import('/store.js')).openSheet({type: 'running'})`);
    await see(`${has(".pane.boarded .running-board")} && !${has(".events, .composer, .peeks")}`);
    await click('.running-board [aria-label="Close"]');
    await see(has(".events"));
    await intact(1);
    await act("hide");
    await see(has(".peeks"));

    // Both old windows and individual pieces work in one provider. The app rescues the omitted panel, not a second editor.
    await choose({
        workspace: "ext:mine:desk",
        sessions: "ext:mine:sessions",
        composer: "ext:mine:composer",
    });
    await see(`${has(".my-desk .my-composer")} && ${has(".my-desk + .sidebar .my-sessions")}`);
    await see(`${has(".my-desk .peek-strip .peek")} && !${has(".peeks")}`);
    await intact(1);
    await act("show");
    await see(has(".events"));
    assert.equal(await read('document.querySelectorAll(".events").length'), 1);
    await act("hide");
    await page.setViewport(phone);
    await see(
        `${has(".workspace-view")} && ${has(".mobile-rail")} && ${has(".my-composer")} && !${has(".my-desk")}`,
    );
    await intact(0);
    await page.setViewport(wide);
    await see(has(".my-desk .my-box .composer textarea"));
    await focus();
    await choose({});
    await see(standard);
    await kept();
    await choose({ workspace: "ext:mine:twice" });
    await see(
        `(await import('/views.js')).viewOptions('workspace').some(v => v.id === 'ext:mine:twice' && v.failed)`,
    );
    await see(standard);
    await intact(1);

    // Only a person's choice can use a drop-in. A session invitation still gets only the verified app files.
    await turn("replica.ts", true);
    await see(
        `(await import('/views.js')).viewOptions('workspace').some(v => v.id === 'ext:replica:windows')`,
    );
    assert.deepEqual(
        app.webs
            .clients({ role: "viewer", sessions: [String(first)] })
            .map((entry) => entry.module)
            .filter((name) => ["mine", "replica", "pocket-workspace"].includes(name)),
        ["pocket-workspace"],
    );
    await choose({ workspace: "ext:replica:windows" });
    await see(`${has(".workspace-view")} && ${has(".sidebar .resize-handle")}`);
    await turn("pocket-workspace.ts", false);
    await focus();

    const revise = async (text: string) => {
        writeFileSync(join(copy, "index.js"), text);
        await app.loader.reload("replica.ts");
    };

    await revise(source.replace('data-part="pane"', 'data-part="pane" data-edited="yes"'));
    await see(has(".pane[data-edited=yes]"));
    await kept();
    await revise(
        source.replace("component: Workspace", 'component() { throw new Error("Bad Workspace"); }'),
    );
    await see(
        `!${has(".workspace-view, .sidebar .resize-handle, .tabstrip")} && ${has(".sidebar .session-row")}`,
    );
    await kept();
    await revise(source);
    await see(
        `${has(".workspace-view")} && ${has(".sidebar .resize-handle")} && ${has(".tabstrip")}`,
    );
    await kept();
    await turn("pocket-workspace.ts", true);
    await choose({});
    await see(standard);
    await intact(1);
    assert.equal(await read("typeof originalEditor"), "object", "no page load");
    assert.deepEqual(
        page.logs().filter((line) => line.level === "error" && line.text.includes("Uncaught")),
        [],
    );
});
