/**
 * The app's own sheets, each with a body made from its real parts: chosen in chat, used, and given back by Undo and by
 * the Reset that no view can hide. Only the contribution is a fixture: git, the theme, the keys and the rename are real.
 */
import { cleanUp, lastText, newSession, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const { CORE_SCREENS, PROTECTED_SHEETS, screenInfo } = await import(
    new URL("../web/screens.js", import.meta.url).href
);

after(cleanUp);

test("a protected host sheet has no body to change, and an unknown one has none by default", () => {
    for (const id of [...Object.keys(PROTECTED_SHEETS), "anything-new", "constructor"]) {
        assert.equal(screenInfo("core", "sheet", id), undefined, id);
        assert.equal(CORE_SCREENS[`screen:core:sheet:${id}`], undefined, id);
    }

    for (const id of ["auth", "providers", "trust", "people", "invite", "spend", "extensions"]) {
        assert.ok(PROTECTED_SHEETS[id], id);
    }
});

const VIEW = `export default function setup({ contribute, h }) {
    const button = (id, onClick) => h("button", { id, class: "button small", onClick }, id);
    let stale;
    const bodies = {
        appearance: ({ model, parts, actions }) => [
            ...model.themes.slice(0, 3).map((each) => button("theme-" + each.id, () => actions.chooseTheme(each.id))),
            button("bad-theme", () => actions.chooseTheme("constructor")),
            button("large", () => actions.setTextSize(20)),
            h(parts.Conversation), h(parts.Layout)],
        shortcuts: ({ model, parts, actions }) => [
            model.canReset && button("reset-keys", () => actions.resetAll()),
            ...model.groups.toReversed().map((each) => h(parts["group:" + each.id], { key: each.id }))],
        branch: ({ model, parts, actions }) => {
            const next = model.branches.find((each) => !each.current && !each.elsewhere);
            stale ??= next?.id;
            return [button("switch", () => actions.choose(next?.id)), button("old", () => actions.choose(stale)),
                ...model.branches.toReversed().map((each) => h(parts["branch:" + each.id], { key: each.id }))];
        },
        session: ({ model, parts, actions }) => [button("rename-it", () => actions.run("rename")),
            parts.Draft && h(parts.Draft),
            ...model.items.toReversed().map((each) => h(parts["item:" + each.id], { key: each.id }))],
        usage: ({ model, parts }) => model.providers.toReversed().map((each) => h(parts["provider:" + each.id], { key: each.id })),
        workspaces: ({ model, parts, actions }) => [button("shop", () => actions.choose(model.workspaces.find((each) => !each.current && !each.all)?.id)),
            ...model.workspaces.toReversed().map((each) => h(parts["workspace:" + each.id], { key: each.id }))],
        "workspace-start": ({ model, parts, actions }) => [button("start", () => actions.choose(model.folders[0].id)),
            ...model.folders.map((each) => h(parts["folder:" + each.id], { key: each.id }))],
        image: ({ parts, actions }) => [h("p", { id: "calm" }, "My frame"), button("open-it", () => actions.open()),
            button("shut", () => { actions.close(); actions.close(); }), h(parts.Image)],
        chat: ({ BuiltIn }) => [h("p", { id: "calm" }, "Be kind"), h(BuiltIn)],
        ...Object.fromEntries(["rename", "notifications", "instructions", "menu", "share", "worktree", "models", "pi-sessions", "workspace",
            "places", "pi-session", "widget-edit"].map((id) =>
            [id, ({ model, parts }) => model.sections.toReversed().map((each) => h(parts[each.id], { key: each.id }))])),
        "widget-delete": () => "taken", spend: () => "taken", people: () => "taken", providers: () => "taken",
    };
    for (const [id, body] of Object.entries(bodies)) {
        contribute("screen:core:sheet:" + id, { id, title: "My " + id, component: (props) =>
            h("div", { id: "proof", "data-of": id, "data-model": JSON.stringify(props.model) }, body(props)) });
    }
}`;

const box = ".composer textarea";
const repo = join(root, "secret-folder");
const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd: repo,
        encoding: "utf8",
    }).trim();

const real = { skip: !findBrowser() && "no Chromium-based browser" };

/** An owner's tab in a session of `repo`, with the fixture's bodies on. */
async function start(t: TestContext) {
    const folder = join(root, "data", "extensions");

    // Each test starts in a new profile.
    rmSync(join(root, "data"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "bodies.ts"),
        `export default (_, web) => { web.client("bodies.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "bodies.js"), VIEW);
    mkdirSync(repo, { recursive: true });
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a");
    git("add", "-A");
    git("commit", "-qm", "secret-subject");
    git("branch", "secret-idea");

    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "bodies.ts",
                          summary: "Rebuild my sheets",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, page, base, see, type: write } = await screenBrowser(t, model);
    const id = await newSession(app, repo);
    const contracts = JSON.parse(JSON.stringify(CORE_SCREENS));

    // A keyboard press is a trusted one, wherever the sheet is in its opening.
    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const show = async (sheet: Record<string, unknown>) => {
        await page.evaluate(`(await import('/store.js')).openSheet(${JSON.stringify(sheet)})`);
        await see(`document.querySelector('#proof')?.dataset.of === '${sheet.type}'`);
        // The public schema is what a view really gets, and none of it names what the app keeps.
        const got = JSON.parse(
            await page.evaluate(`document.querySelector('#proof').dataset.model`),
        );
        const { schema } = contracts[`screen:core:sheet:${sheet.type}`];

        assert.deepEqual(Object.keys(got).sort(), Object.keys(schema.properties).sort());

        for (const [name, value] of Object.entries(got)) {
            const fields = schema.properties[name].items?.properties;

            for (const row of fields && Array.isArray(value) ? value : []) {
                assert.deepEqual(Object.keys(row).sort(), Object.keys(fields).sort(), name);
            }
        }

        assert.doesNotMatch(JSON.stringify(got), /secret|faux/i);
    };

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const prefs = (key: string) => page.evaluate(`(await import('/theme.js')).prefs().${key}`);

    await page.setViewport({ width: 1280, height: 850, scale: 1, mobile: false });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await page.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' })`);

    const choose = async () => {
        await write(box, "Rebuild my sheets");
        await click(".send-button.ready");
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "the owner's choice");
        await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    };

    const undo = async () => {
        await click(".notice:not(.leaving):has(.notice-action)");
        await see(
            `!Object.values((await import('/view-choices.js')).viewChoices()).some((each) => each?.startsWith('bodies:'))`,
        );
    };

    await choose();

    return { app, page, id, see, write, press, click, show, close, prefs, undo };
}

test(
    "the app's own sheets take a new body with their real parts, and get theirs back",
    real,
    async (t) => {
        const { app, page, id, see, write, press, show, close, prefs, undo } = await start(t);

        // Usage and Notifications: real rows and sections, in another order. No protected sheet is taken.
        app.usage.record("faux", {
            status: 200,
            headers: {
                "anthropic-ratelimit-unified-5h-utilization": "0.32",
                "anthropic-ratelimit-unified-5h-status": "allowed",
                "anthropic-ratelimit-unified-5h-reset": String(Math.ceil(Date.now() / 1000) + 7200),
            },
        });
        await see(`(await import('/store.js')).store.state.usage?.providers.length > 0`);
        await show({ type: "usage" });
        await see(`document.querySelector('#proof .usage-current .usage-window')`);
        await close();
        await show({ type: "notifications" });
        await see(
            `document.querySelector('#proof .notify-kinds-off, #proof .group-title')?.compareDocumentPosition([...document.querySelectorAll('#proof .extension-title')].at(-1)) & 4`,
        );
        await close();

        for (const type of ["spend", "people", "providers"]) {
            await page.evaluate(`(await import('/store.js')).openSheet({ type: '${type}' })`);
            await see(`document.querySelector('.sheet') && !document.querySelector('#proof')`);
            await close();
        }

        // Branch: the press runs git. An id from before, a guest's turn, and a script's click do nothing.
        const branch = () => git("branch", "--show-current");
        const listed = `document.querySelectorAll('#proof .pop-menu-row').length === 2`;

        await show({ type: "branch" });
        await see(listed);
        await page.evaluate(`document.querySelector('#switch').click()`);
        const guest = app.config.addUser("Other driver", "guest").user;
        const me = app.config.users.find((each) => each.role === "owner")!;

        await app.collab.turns(id, guest, { action: "on" });
        await see(`document.querySelector('.branch-blocked')`);
        await press("#switch");
        await see(
            `[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes('Take turns'))`,
        );
        assert.equal(branch(), "main");
        await app.collab.turns(id, me, { action: "off" });
        await see(`!document.querySelector('.branch-blocked')`);
        await press("#switch");
        await until(() => branch() === "secret-idea", "git switched the branch");
        await see("!document.querySelector('.sheet-host')");
        await show({ type: "branch" });
        await see(listed);
        await press("#old");
        await see(`document.querySelector('#proof')`);
        assert.equal(branch(), "secret-idea");
        await close();

        // Session: its menu and its sheet, then the rename form, whose text outlives a new order of its sections.
        await show({ type: "session", id, at: { x: 200, y: 200 } });
        await see(`document.querySelector('#proof .session-menu-item')?.innerText === 'Archive'`);
        await close();
        await show({ type: "session", id });
        await see(`document.querySelector('#proof .list-item')?.innerText === 'Archive'`);
        await press("#rename-it");
        await see(`document.querySelector('#proof .dialog-bar + .field input')`);
        await write("#proof input", "Named by a new form");
        await press("#proof .button.primary");
        await see("!document.querySelector('.sheet-host')");
        await until(
            async () =>
                (await page.evaluate(
                    `(await import('/store.js')).store.state.view.conversation.title`,
                )) === "Named by a new form" ||
                (await page.evaluate(`document.title.includes('Named by a new form')`)) === "true",
            "the session has its new title",
        );

        // Shortcuts: a key recorded in the app's own row, then the reset that the view draws itself.
        await show({ type: "shortcuts" });
        await see(
            `document.querySelector('#proof .group-title').innerText.toLowerCase() === 'anywhere'`,
        );
        await press('#proof [data-action="core:new-session"]');
        await see(`document.querySelector('#proof .shortcut-key.recording')`);
        await page.press("Alt+Shift+Y");
        await see(`document.querySelector('#reset-keys')`);
        await press("#reset-keys");
        await see(`!document.querySelector('#reset-keys') && document.querySelector('#proof')`);
        await close();

        // Appearance: its own theme buttons in place of the cards. All that is drawn shows, wide and on a phone.
        await show({ type: "appearance" });
        const other = JSON.parse(
            await page.evaluate(`document.querySelector('#proof').dataset.model`),
        )
            .themes.slice(0, 3)
            .find((each: { current: boolean }) => !each.current).id;

        await press("#bad-theme");
        await press(`#theme-${other}`);
        await until(async () => (await prefs("theme")).includes(other), "the theme changed");
        await press("#large");
        await until(async () => (await prefs("text")) === "20", "the text size changed");

        for (const viewport of [
            VIEWPORTS.mobile,
            { width: 1280, height: 850, scale: 1, mobile: false },
        ]) {
            await page.setViewport(viewport);
            await see(
                `document.querySelector('#proof .appearance-layout').checkVisibility() && document.querySelector('#proof .appearance-conversation').checkVisibility() && !document.querySelector('.appearance-themes, .appearance-tabs')`,
            );
            await see(
                `document.querySelector('.sheet-body').scrollWidth <= document.querySelector('.sheet-body').clientWidth + 1`,
            );
        }

        await press('.sheet-head [aria-label="Reset Appearance view"]');
        await see(
            `!document.querySelector('#proof') && document.querySelector('.appearance-themes')`,
        );
        await see(
            `getComputedStyle(document.querySelector('.appearance-sheet .sheet-body')).flexDirection === 'row'`,
        );
        await close();

        // Undo gives back every other sheet. It leaves the module on: the Reset after it was a newer choice.
        await undo();

        for (const [sheet, original] of [
            [{ type: "branch" }, ".branch-picker .pop-menu-row"],
            [{ type: "session", id }, ".session-sheet-group .list-item"],
            [{ type: "shortcuts" }, ".shortcut-groups > .group"],
            [{ type: "usage" }, ".usage-list > .usage-current"],
            [{ type: "rename", id }, ".sheet-body > .field"],
        ] as const) {
            await page.evaluate(`(await import('/store.js')).openSheet(${JSON.stringify(sheet)})`);
            await see(`document.querySelector('${original}') && !document.querySelector('#proof')`);
            await close();
        }

        assert.equal(branch(), "secret-idea");
        assert.ok((await prefs("theme")).includes(other));
        assert.deepEqual(
            page.logs().filter(({ level }) => level === "error"),
            [],
        );
    },
);

test(
    "sheets of sections and lists are rebuilt in another order, with what they do and what was typed",
    real,
    async (t) => {
        const { app, page, id, see, write, press, show, close, undo } = await start(t);
        const text = (selector: string) =>
            page.evaluate(`document.querySelector('${selector}')?.innerText.toLowerCase()`);

        // The menu, with its groups upside down. Its rows still lead on, and Reset view gives it back.
        await show({ type: "menu" });
        assert.match(await text("#proof .menu-group"), /^application/);
        await page.evaluate(
            `[...document.querySelectorAll('#proof .menu-row')].find((each) => each.innerText.includes('App settings')).focus()`,
        );
        await page.press("Enter");
        await see(`document.querySelector('#proof [data-group="administration"]')`);
        await press('.sheet-head [aria-label="Reset Menu view"]');
        await see(
            `!document.querySelector('#proof') && document.querySelector('[data-group="preferences"]')`,
        );
        await page.press("Escape"); // Back to the menu's first page.
        await see(`document.querySelector('[data-group="application"]')`);
        await close();

        for (const sheet of [
            { type: "models" },
            { type: "pi-sessions" },
            { type: "share", share: { text: "words", files: [] } },
        ]) {
            await show(sheet);

            if (sheet.type === "models") {
                await see(
                    `document.querySelectorAll('[aria-label="Lancet Guard"]').length > 0 && !document.querySelector('#proof [aria-label="Lancet Guard"]')`,
                );
            }

            await close();
        }

        // A server setting, changed with its own switch.
        const setting = async () =>
            page.evaluate(
                `(await import('/store.js')).store.state.server.worktreesEnabled !== false`,
            );

        await show({ type: "worktree" });
        const before = await setting();

        await press("#proof .switch");
        await until(async () => (await setting()) !== before, "the worktree setting changed");
        await close();

        // A workspace, made in a form whose fields are in another order, then opened and used by the view's own buttons.
        await page.evaluate(`(await import('/theme.js')).setPrefs({ sessionsBy: 'workspace' })`);
        await show({ type: "workspace" });
        await see(
            `document.querySelector('#proof .workspace-foot').compareDocumentPosition(document.querySelector('#proof input[maxlength]')) & 4`,
        );
        await write("#proof input[maxlength]", "secret-shop");
        await page.evaluate(
            `[...document.querySelectorAll('#proof .workspace-folder')].find((each) => each.innerText.includes('secret-folder')).querySelector('input').focus()`,
        );
        await page.press("Space");
        await press("#proof .button.primary:not(:disabled)");
        await see("!document.querySelector('.sheet-host')");
        const shops = `(await import('/workspaces.js')).listWorkspaces().filter((each) => each.name === 'secret-shop')`;

        await see(`(${shops}).length === 1`);
        await page.evaluate(`(await import('/store.js')).navigate(${id})`);
        await see(`document.querySelector('${box}')`);
        await show({ type: "workspaces" });
        await press("#shop");
        await see(
            `!document.querySelector('.sheet-host') && (await import('/workspaces.js')).currentWorkspace()`,
        );
        const count = () =>
            page.evaluate(`(await import('/store.js')).store.state.sessions.length`);
        const sessions = Number(await count());

        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'workspace-start', id: (${shops})[0].id, from: null })`,
        );
        await press("#proof #start");
        await until(
            async () => Number(await count()) === sessions + 1,
            "a session in the workspace",
        );
        await page.evaluate(`(await import('/store.js')).navigate(${id})`);
        await see(`document.querySelector('${box}')`);

        void app;
        void undo;
    },
);

test(
    "pictures, places, People, a Pi session and a widget's source, pressed with a pointer on a phone",
    real,
    async (t) => {
        const { app, page, see, show, close } = await start(t);
        const evaluate = (script: string) => page.evaluate(script);

        // A real pointer press, once what it goes for has stopped moving and nothing lies over it. The app holds back
        // a press for 280 ms after a layer moves (`back.js`), so a wait here is longer.
        const tap = async (selector: string, count = 1) => {
            await see(
                `(await (async () => {
                    const at = () => { const { x, y, width } = document.querySelector('${selector}')?.getBoundingClientRect() ?? {}; return width ? x + ':' + y : null; };
                    const before = at();
                    await new Promise((done) => setTimeout(done, 320));
                    return before !== null && before === at();
                })())`,
            );
            assert.equal((await page.click({ selector }, { count })).covered, undefined, selector);
        };

        const open = `document.querySelector('.sheet-host')`;
        const closes = () => evaluate("window.closes");

        await page.setViewport(VIEWPORTS.mobile);
        await evaluate(`const { store } = await import('/store.js');
            const set = store.set.bind(store);
            window.closes = 0; window.opened = [];
            store.set = (change) => { if (change?.sheet === null) window.closes++; return set(change); };
            window.open = (...args) => { window.opened.push(args); return null; };`);

        // The picture: a press in the view is the view's own. The bar, and one press on Close, stay the app's.
        const src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="red"/></svg>')}`;
        const picture = { type: "image", src, alt: "secret-picture" };

        await show(picture);
        await tap("#calm");
        await tap("#proof img");
        assert.equal(await closes(), "0");
        await tap("#open-it");
        assert.deepEqual(JSON.parse(await evaluate("JSON.stringify(window.opened)")), [
            [src, "_blank", "noopener"],
        ]);
        await tap("#shut");
        await see(`!${open}`);
        assert.equal(await closes(), "1", "one press closes once");
        await show(picture);
        await tap('.lightbox-bar [aria-label="Close"]');
        await see(`!${open}`);
        assert.equal(await closes(), "2");
        await show(picture);
        await tap('.lightbox-bar [aria-label="Reset Image viewer view"]');
        await see(`${open} && !document.querySelector('#proof')`);
        await tap(".lightbox > img");
        await see(`!${open}`);
        assert.equal(await closes(), "3");

        // Places: Session menu leads on, and a row of the rebuilt menu to a protected sheet, which no view takes.
        await show({ type: "places" });
        await see(
            `document.querySelector('#proof').firstElementChild.innerText === 'Session menu'`,
        );
        await tap("#proof > .list-item", 2);
        await see(`document.querySelector('#proof')?.dataset.of === 'menu'`);
        await new Promise((done) => setTimeout(done, 400));
        assert.equal(
            await evaluate(`(await import('/store.js')).store.state.sheet?.type`),
            "menu",
            "a double tap presses nothing in the sheet that came under it",
        );
        await page.press("Escape"); // Back, as from the app's own.
        await see(`document.querySelector('#proof')?.dataset.of === 'places'`);
        await tap('#proof [data-place="find"]');
        await see(`document.querySelector('.find-results')`);
        await evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!${open}`);

        // People: the app's own body in a frame. The message box stays in reach, and what it sends is a real message.
        const box = "#proof .people-content textarea";

        await show({ type: "chat" });
        await see(
            `(({ bottom }) => bottom > 0 && bottom <= innerHeight)(document.querySelector('${box}').getBoundingClientRect())`,
        );
        await tap(box);
        await page.type(undefined, "Hello from a frame");
        await page.press("Enter");
        await see(
            `document.querySelector('#proof .chat-log')?.innerText.includes('Hello from a frame')`,
        );
        await close();
        await page.setViewport({ width: 1600, height: 850, scale: 1, mobile: false });
        await evaluate(`(await import('/store.js')).openSheet({ type: 'chat' })`);
        await see(`document.querySelector('.people.window #proof .chat-log')`);
        await tap('.people-head [aria-label="Reset People view"]');
        await see(
            `document.querySelector('.people.window .chat-log') && !document.querySelector('#proof')`,
        );
        await tap('[aria-label="Close the People panel"]');
        await page.setViewport(VIEWPORTS.mobile);

        // One of Pi's sessions, continued with the app's own button.
        const manager = SessionManager.inMemory(repo);

        manager.appendSessionInfo("secret-title");
        manager.appendMessage({ role: "user", content: "secret-words", timestamp: 1 });
        manager.appendMessage(fauxAssistantMessage("secret-answer"));
        const folder = join(process.env.PI_CODING_AGENT_DIR!, "sessions", "--secret--");
        const path = join(folder, "one.jsonl");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            path,
            [manager.getHeader(), ...manager.getEntries()]
                .map((entry) => `${JSON.stringify(entry)}\n`)
                .join(""),
        );
        await show({ type: "pi-session", id: path });
        await see(`document.querySelector('#proof > .pi-continue + .pi-convo')`);
        const before = await evaluate("location.pathname");

        await tap("#proof .pi-continue .button");
        await see(`!${open} && location.pathname !== '${before}'`);

        // A widget: written in a form in another order, then its delete question, which stays the app's.
        await app.setExtensionEnabled(
            app.config.users.find((each) => each.role === "owner")!,
            "things.ts",
            true,
        );
        await see(`(await import('/store-state.js')).featureOn('things')`);
        await show({ type: "widget-edit" });
        await see(`document.querySelector('#proof').firstElementChild.matches('.button.primary')`);
        await tap("#proof input[required]");
        await page.type(undefined, "secret-widget");
        await tap("#proof #widget-source");
        await page.type(undefined, "<!doctype html><p>Hi</p>");
        await tap("#proof .button.primary");
        await see(`!document.querySelector('#proof')`);
        const things = async () =>
            JSON.parse(
                await evaluate(
                    `JSON.stringify((await (await import('/store.js')).api('things?kind=html-widget')).items)`,
                ),
            );
        const [thing] = await things();

        assert.equal(thing.name, "secret-widget");
        await evaluate(
            `(await import('/store.js')).openSheet({ type: 'widget-delete', thing: ${JSON.stringify(thing)}, admin: true })`,
        );
        await see(
            `document.querySelector('.sheet .button.danger') && !document.querySelector('#proof')`,
        );
        await close();
        assert.equal((await things()).length, 1);

        // A worktree with work in it: the first press asks, outside the view, and only the app's button removes it.
        await evaluate(`const { actions, navigate } = await import('/store.js');
            navigate((await actions.createSession(${JSON.stringify(repo)}, { worktree: true })).id);`);
        const state = `(await import('/store.js')).store.state.view`;

        await see(`${state}.conversation?.worktree && ${state}.agent?.cwd`);
        const file = join(await evaluate(`${state}.agent.cwd`), "unsaved.txt");

        writeFileSync(file, "work");
        await show({ type: "worktree" });
        await tap('#proof [data-section="current-worktree"] .button');
        await see(
            `document.querySelector('.sheet-body .button.danger') && document.querySelector('#proof') && !document.querySelector('#proof .button.danger')`,
        );
        await tap('.sheet-head [aria-label="Reset Worktree view"]');
        await see(
            `!document.querySelector('#proof') && document.querySelector('.sheet-body .button.danger')`,
        );
        await close();
        assert.ok(existsSync(file), "nothing was removed");
    },
);
