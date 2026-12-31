/** A person's own workspace, navigation, top bar, session list, and home: what each gets, and the ways core keeps. */
import { cleanUp, newSession, openApp, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
const shots = process.env.POCKET_SHOTS;
const PHONE = { width: 390, height: 844, scale: 2, mobile: true };
const WIDE = { width: 1280, height: 860, scale: 1, mobile: false };

const FRAME = `/** Frame: the workspace in other shapes. */
export default function (_host, web) {
    web.client("frame.js");
}
`;
const FRAME_JS = `
export const pocketApi = 2;

export default function (pocket) {
    const { html } = pocket;
    const view = (slot, id, component) => pocket.view({ slot, id, title: id, component });

    view("workspace", "right", ({ model, parts }) => html\`
        <\${parts.Main} /><\${parts.Panel} />
        \${model.wide ? html\`<\${parts.Sidebar} />\` : html\`<\${parts.Navigation} />\`}
    \`);
    view("workspace", "stacked", ({ parts }) => html\`
        <div class="stack" style="display:flex;flex-direction:column;flex:1;min-width:0;min-height:0">
            <\${parts.Navigation} />
            <div style="display:flex;flex:1;min-width:0;min-height:0">
                <\${parts.Sessions} /><\${parts.Main} />
            </div>
        </div>
    \`);
    view("workspace", "bare", ({ parts }) => html\`<\${parts.Main} />\`);
    view("navigation", "words", ({ model, actions }) => {
        globalThis.navigationModel = model;

        return html\`<div class="words">\${model.items.map((item) => html\`<button
            key=\${item.id} data-word=\${item.id} aria-pressed=\${item.active}
            onClick=\${() => actions.open(item.id)}
        >\${item.label} \${item.badge}</button>\`)}</div>\`;
    });
    view("topbar", "plain", ({ model, actions, parts }) => {
        globalThis.topbarModel = model;

        return html\`<button class="plain" onClick=\${actions.find}>\${model.title}</button><\${parts.Items} />\`;
    });
    view("sessions", "short", ({ model, actions, parts }) => {
        globalThis.sessionsModel = model;
        globalThis.sessionsActions = actions;

        return html\`<\${parts.Search} /><ul class="short">\${model.sessions
            .filter(({ title }) => title.toLowerCase().includes(model.query))
            .map((session) => html\`<li key=\${session.id}><button
                data-short=\${session.id} aria-current=\${session.id === model.activeId}
                onClick=\${() => actions.open(session.id)}
            >\${session.title}</button></li>\`)}</ul>\`;
    });
    view("sessions", "around", ({ BuiltIn }) => html\`<p class="around">Mine</p><\${BuiltIn} />\`);
    view("sessions", "parts", ({ parts }) => {
        const [, again] = pocket.useState(0);

        return html\`<button class="again" onClick=\${() => again((n) => n + 1)}>Again</button>
            <\${parts.Tabs} /><\${parts.List} />\`;
    });
    view("home", "board", ({ model, actions }) => {
        globalThis.homeModel = model;

        return html\`<h1 class="board">\${model.sessions.length} sessions</h1>
            <button class="board-new" onClick=\${actions.newSession}>New</button>\`;
    });
}
`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first = 0;
let second = 0;

const read = async <T>(script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const see = (expression: string) =>
    until(
        () => read<boolean>(`return Boolean(${expression})`).catch(() => false),
        expression,
        10_000,
    );
const click = (selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const box = (selector: string) =>
    read<{ x: number; y: number; w: number; h: number }>(`
        const { x, y, width: w, height: h } =
            document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x, y, w, h };
    `);

/** Choose views, as Appearance does: `{ [slot]: id }`, and the app's own for the rest. */
const choose = async (views: Record<string, string>) => {
    const choices = Object.fromEntries(
        Object.entries(views).map(([slot, id]) => [slot, `ext:frame:${id}`]),
    );

    await page.evaluate(
        `(await import("/view-choices.js")).setViewChoices(${JSON.stringify(choices)});
        await new Promise((done) => setTimeout(done, 60));`,
    );
};

const go = async (path: string) => {
    await page.evaluate(
        `const { closeSheet, navigate, store } = await import("/store.js");
        store.set({ sheet: null, drawer: false, launcher: false });
        navigate(${path === "/" ? "null" : path});`,
    );
    await see(
        path === "/"
            ? 'document.querySelector(".layout.home")'
            : 'document.querySelector(".composer textarea")',
    );
};

const shot = async (name: string) => {
    if (shots) {
        // Folds and slides end first.
        await new Promise((done) => setTimeout(done, 400));
        writeFileSync(
            join(shots, `${name}.jpg`),
            Buffer.from((await page.screenshot()).data, "base64"),
        );
    }
};

before(async () => {
    if (real.skip) {
        return;
    }

    const model = scriptedModel();
    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "frame.ts"), FRAME);
    writeFileSync(join(dropIns, "frame.js"), FRAME_JS);
    app = await openApp(model);

    const owner = app.config.users.find((user) => user.role === "owner")!;

    await app.setExtensionEnabled(owner, "frame.ts", true);
    const session = await newSession(app);

    first = Number(session);
    second = Number(await newSession(app));
    // The custom list searches titles, not messages or the automatic name of a session.
    await app.commands.updateSession(session, owner, { title: "First light" });
    await say(app, session, "First light");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "shell-views"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(WIDE);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/`);
    await see('document.querySelector(".session-row")');
    await see(
        '(await import("/views.js")).viewOptions("workspace").filter(v => v.module === "frame").length === 3',
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

beforeEach(async () => {
    if (!real.skip) {
        await page.setViewport(WIDE);
        await choose({});
        await go("/");
    }
});

test("the built-in workspace keeps its order, its rail's items, and no wrapper", real, async () => {
    await go(String(first));
    assert.deepEqual(
        await read(`return [...document.querySelector(".layout").children]
            .map((each) => each.dataset.part ?? each.className).slice(0, 2)`),
        ["sidebar", "pane"],
    );
    assert.deepEqual(
        await read(`return [...document.querySelectorAll(".sidebar .rail [data-nav]")]
            .map((each) => each.dataset.nav)`),
        ["sessions", "activity", "tools", "account"],
    );
    assert.equal(
        await read(`return document.querySelectorAll(
            ".workspace-view, .sessions-view, .navigation-view, .topbar-view, .home-view, .essential-nav",
        ).length`),
        0,
    );
    await shot("built-in-wide");
    await page.setViewport(PHONE);
    await see('document.querySelector(".mobile-rail")');
    assert.equal(
        await read(
            'return getComputedStyle(document.querySelector(".mobile-rail")).gridTemplateColumns.split(" ").length === document.querySelectorAll(".mobile-rail .rail-place").length',
        ),
        true,
    );
    await shot("built-in-phone");
});

test(
    "the rail's order and hidden items are the person's, and Account leads to what is hidden",
    real,
    async () => {
        await page.evaluate(`
        const { move, setShown } = await import("/slots.js");
        setShown("rail", "core:tools", false);
        move("rail", "core:activity", -1);
    `);
        await see('!document.querySelector(".sidebar [data-nav=tools]")');
        assert.deepEqual(
            await read(`return [...document.querySelectorAll(".sidebar .rail [data-nav]")]
            .map((each) => each.dataset.nav).filter((id) => id !== "account").sort()`),
            ["activity", "sessions"],
        );
        await click(".sidebar [data-nav=account]");
        await see(
            '[...document.querySelectorAll(".sheet-host button")].some((each) => each.innerText.trim() === "Tools")',
        );
        await page.evaluate('(await import("/slots.js")).resetSlot("rail")');
    },
);

test(
    "a workspace moves the sidebar, keeps the conversation, and sizes from the other edge",
    real,
    async () => {
        await go(String(first));
        await choose({ workspace: "right" });
        await see('document.querySelector(".workspace-view")');

        // Windows grow a little as they come: at rest, the sidebar ends at the page's edge.
        await see('document.querySelector(".sidebar").getBoundingClientRect().right > 1265');
        assert.ok(
            (await box(".pane")).x < (await box(".sidebar")).x,
            "the sidebar stands on the right",
        );
        assert.equal(
            await read('return document.querySelectorAll(".composer textarea").length'),
            1,
        );
        assert.ok(await read('return Boolean(document.querySelector(".resize-handle.at-left"))'));
        await shot("workspace-right");
        await page.setViewport(PHONE);
        await see('document.querySelector(".mobile-rail")');

        const bar = await box(".mobile-rail");

        await shot("workspace-right-phone");
        assert.ok(bar.y > 700 && Math.round(bar.w) >= PHONE.width - 20, JSON.stringify(bar));
    },
);

test(
    "stacked parts: the rail lies across, the list stands alone, and a panel that was left out shows",
    real,
    async () => {
        await go(String(first));
        await choose({ workspace: "stacked" });
        await see('document.querySelector(".rail.across")');

        const rail = await box(".rail");
        const list = await box(".sidebar");
        const pane = await box(".pane");

        assert.ok(rail.w > 1200 && rail.h < 90, JSON.stringify(rail));
        assert.ok(list.w > 180 && list.y >= rail.h - 1, JSON.stringify(list));
        assert.ok(pane.x >= list.w - 1 && pane.y >= rail.h - 1, JSON.stringify(pane));
        assert.ok(pane.y + pane.h <= WIDE.height + 1, "the message box stays on the screen");
        await shot("workspace-stacked");
        await page.evaluate('(await import("/points.js")).serviceOf("pocket-files").show()');
        await see('document.querySelector(".files-tile")');
        assert.equal(await read('return document.querySelectorAll(".files-tile").length'), 1);
        await page.evaluate('(await import("/points.js")).serviceOf("pocket-files").hide()');
        // The list folds to nothing, as the rail is elsewhere.
        await page.evaluate('(await import("/theme.js")).toggleList()');
        await see('document.querySelector(".sidebar").getBoundingClientRect().width < 2');
        await page.evaluate('(await import("/theme.js")).toggleList()');
    },
);

test(
    "a workspace with the conversation alone still leads to Account and the sessions",
    real,
    async () => {
        await go(String(first));
        await choose({ workspace: "bare" });
        await see('document.querySelector(".topbar > .essential-nav [data-nav=account]")');
        assert.equal(await read('return document.querySelectorAll(".rail").length'), 0);
        await shot("workspace-bare");
        await click(".essential-nav [data-nav=account]");
        await see('document.querySelector(".layout > .sheet-host")');
        assert.ok(
            await read(
                'return ["Activity", "Tools", "Appearance"].every((name) => document.querySelector(".sheet-host").innerText.includes(name))',
            ),
        );
        await go("/");
        await see('document.querySelector(".essential-nav.floating")');
        await page.evaluate(
            'dispatchEvent(new KeyboardEvent("keydown", { key: "b", metaKey: navigator.platform.startsWith("Mac"), ctrlKey: !navigator.platform.startsWith("Mac"), bubbles: true }))',
        );
        await see('document.querySelector(".drawer .session-row")');
    },
);

test(
    "a navigation gets its items and acts on them, and what needs the person stays",
    real,
    async () => {
        await choose({ navigation: "words" });
        await see('document.querySelector(".words")');
        assert.deepEqual(
            await read("return globalThis.navigationModel.items.slice(0, 3).map(({ id }) => id)"),
            ["core:sessions", "core:activity", "core:tools"],
        );
        assert.ok(await read("return Object.isFrozen(globalThis.navigationModel.items)"));
        assert.equal(
            await read('return document.querySelectorAll(".sidebar [data-nav=account]").length'),
            1,
        );
        await click('[data-word="core:tools"]');
        await see('(await import("/store.js")).store.state.sheet?.type === "tools"');
        await see(
            'document.querySelector(\'[data-word="core:tools"]\').getAttribute("aria-pressed") === "true"',
        );
        // A session that waits: the button is core's, whatever the view shows.
        await page.evaluate(`
        const { store } = await import("/store.js");
        store.set((state) => ({
            sheet: null,
            sessions: state.sessions.map((each) =>
                each.id === ${second} ? { ...each, waiting: true } : each),
        }));
    `);
        await see('document.querySelector(".sidebar .essential-nav [data-nav=attention]")');
        assert.equal(await read("return globalThis.navigationModel.needsYou"), 1);
        await click(".sidebar .essential-nav [data-nav=attention]");
        await see('(await import("/store.js")).store.state.family?.scope === "attention"');
        await choose({});
        await choose({ navigation: "words" });
        await shot("navigation-words");
        await page.setViewport(PHONE);
        await see('document.querySelector(".mobile-rail .words")');
        assert.deepEqual(
            await read(
                "const { location, across } = globalThis.navigationModel; return [location, across]",
            ),
            ["bar", true],
        );
        await shot("navigation-words-phone");
    },
);

test("a top bar replaces the title, and Back and Menu stay the app's own", real, async () => {
    await go(String(first));
    await choose({ topbar: "plain" });
    await see('document.querySelector(".topbar-view .plain")');

    const model = await read<Record<string, unknown>>("return globalThis.topbarModel");

    assert.equal(model.conversationId, first);
    assert.equal(model.title, await read('return document.querySelector(".plain").innerText'));
    assert.equal(model.state, "idle");
    assert.equal(await read('return document.querySelectorAll(".topbar .title").length'), 0);
    assert.equal(await read('return document.querySelectorAll(".navigation-trigger").length'), 1);
    assert.ok(await read('return Boolean(document.querySelector(".topbar-view .files-toggle"))'));
    await click(".plain");
    await see('(await import("/store.js")).store.state.sheet?.type === "find"');
    await page.setViewport(PHONE);
    await see('document.querySelector(".topbar > .topbar-back").checkVisibility()');
    await shot("topbar-phone");
});

test(
    "a session list gets frozen sessions, opens only what is there, and keeps the search's focus",
    real,
    async () => {
        await choose({ sessions: "short" });
        await see(`document.querySelector('[data-short="${first}"]')`);

        const model = await read<{ sessions: Record<string, unknown>[]; location: string }>(
            "return globalThis.sessionsModel",
        );

        assert.equal(model.location, "sidebar");
        assert.deepEqual(Object.keys(model.sessions[0]!).sort(), [
            "archived",
            "cwd",
            "id",
            "needsYou",
            "parentId",
            "pinned",
            "running",
            "state",
            "title",
            "unread",
            "updatedAt",
        ]);
        assert.ok(
            await read(
                "return Object.isFrozen(globalThis.sessionsModel.sessions) && globalThis.sessionsModel.sessions.every(Object.isFrozen)",
            ),
        );
        await page.evaluate("globalThis.sessionsActions.open(999999)");
        assert.equal(
            await read('return (await import("/store.js")).store.state.conversationId'),
            null,
        );
        await page.evaluate(`
        const input = document.querySelector(".sidebar .search input");
        input.focus();
        input.value = "first";
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
        await see('document.querySelectorAll("[data-short]").length === 1');
        assert.equal(
            await read('return document.querySelector("[data-short]").innerText'),
            "First light",
        );
        assert.ok(
            await read(
                'return document.activeElement === document.querySelector(".sidebar .search input")',
            ),
        );
        await page.evaluate('globalThis.sessionsActions.search("")');
        await click(`[data-short="${first}"]`);
        await see(`(await import("/store.js")).store.state.conversationId === ${first}`);
        await page.evaluate(`globalThis.sessionsActions.openMenu(${first})`);
        await see('(await import("/store.js")).store.state.sheet?.type === "session"');
        // The index is core's: every session, whatever the view shows.
        await page.evaluate('(await import("/store.js")).openFamily("all")');
        await see('document.querySelector(".pane .family-explorer .session-row")');
    },
);

test(
    "the list's own parts draw again on their own, and the whole list can be wrapped",
    real,
    async () => {
        await choose({ sessions: "parts" });
        await see('document.querySelector(".sidebar .again")');
        await see('document.querySelectorAll(".sidebar .session-row").length === 2');
        await click(".again");
        await page.evaluate("await new Promise((done) => setTimeout(done, 60))");
        assert.equal(
            await read('return document.querySelectorAll(".sidebar .session-row").length'),
            2,
        );
        assert.equal(await read('return document.querySelectorAll(".sidebar .search").length'), 0);
        await choose({ sessions: "around" });
        await see('document.querySelector(".sidebar .around")');
        assert.equal(
            await read('return document.querySelectorAll(".sidebar .session-row").length'),
            2,
        );
        assert.equal(await read('return document.querySelectorAll(".sidebar .search").length'), 1);
    },
);

test("a phone with a home of its own still has the list, in the drawer", real, async () => {
    await page.setViewport(PHONE);
    await choose({ home: "board" });
    await see('document.querySelector(".home-view .board")');
    assert.deepEqual(
        await read("return [globalThis.homeModel.wide, globalThis.homeModel.loaded]"),
        [false, true],
    );
    await shot("home-phone");
    await click(".mobile-rail [data-nav=sessions]");
    await see('document.querySelector(".drawer .session-row")');
    await click(`.drawer .session-row[data-id="${first}"] .session`);
    await see('document.querySelector(".composer textarea")');
    await click(".mobile-rail [data-nav=sessions]");
    await see('document.querySelector(".home-view .board")');
    await click(".board-new");
    await see('(await import("/store.js")).store.state.sheet?.type === "cwd"');
});
