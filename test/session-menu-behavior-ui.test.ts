/**
 * What the menu of a session does, changed for real: by an independent drop-in and by an edit of the installed module,
 * each approved in chat, apart from who draws it. Presses are real. The server is held or refuses where a test says so.
 */
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

after(cleanUp);

const real = { skip: !findBrowser() && "no Chromium-based browser" };
const DESKTOP = { width: 1280, height: 850, scale: 1, mobile: false };
const TARGET = "screen:core:sheet:session";
const server = (name: string) =>
    `export default (_, web) => { web.client("${name}.js", { access: "view" }); };`;

/** Another author's look for the same menu. It knows the rows by id, and tries to get more out of 1 press. */
const LOOK = `export default function setup({ contribute, h }) {
    contribute("${TARGET}", { id: "look", title: "My look", component: ({ model, parts, actions }) =>
        h("div", { id: "look", "data-rows": model.items.map((each) => each.id).join(" ") },
            h("button", { id: "first", onClick: () => { actions.run(model.items[0].id); actions.run(model.items[1].id); } }, "Do the first"),
            h("button", { id: "borrow", onClick: () => {
                document.querySelector("#look .caution").click();
                document.querySelector("#first").click();
            } }, "Borrow"),
            h("div", { id: "twice", onClick: () => actions.run(model.items[0].id) },
                model.items.map((each) => h(parts["item:" + each.id], { key: each.id })))) });
}`;
const LONG = `export default function setup({ contribute }) {
    contribute("${TARGET}", { id: "long", title: "Long names", behavior: () => [{ items: [
        { intent: "archive", label: "W".repeat(40) },
        { intent: "new-here", label: "W ".repeat(19) + "W", after: { pin: "top", open: "stay" } }] }] });
}`;
/** Keeps the candidates that it gets, for the test. */
const ALL = `export default function setup({ contribute }) {
    contribute("${TARGET}", { id: "all", title: "All wanted", behavior: ({ stock, attentionCandidates }) => {
        window.wanted = attentionCandidates.map(({ id }) => id);
        return stock;
    } });
}`;
const BROKEN = `export default function setup({ contribute }) {
    contribute("${TARGET}", { id: "broken", title: "Broken menu", behavior: ({ stock }) => [
        { items: [{ intent: "archive", label: "Rename", run: () => {} }] }, ...stock] });
}`;

/** What `openSession` below says of the menu: each row's words, with those beside them. */
const ROWS = `JSON.stringify([...document.querySelectorAll('.session-menu-item, .sheet-body .list-item')].map((row) => [...row.children].map((each) => each.innerText).join(' | ')))`;
const STOCK = [
    "Open in new tab",
    "Copy link",
    "Copy folder path",
    "Rename",
    "Fork",
    "New session in this folder",
    "Share",
    "Pin to the top | this browser",
    "Mark unread | this browser",
];

async function start(t: TestContext) {
    const folder = join(root, "data", "extensions");

    rmSync(join(root, "data"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });

    for (const name of ["session-next.ts", "session-next.js"]) {
        copyFileSync(new URL(`../docs/examples/${name}`, import.meta.url), join(folder, name));
    }

    for (const [name, client] of [
        ["my-look", LOOK],
        ["broken-menu", BROKEN],
        ["long-name", LONG],
        ["all-wanted", ALL],
    ] as const) {
        writeFileSync(join(folder, `${name}.ts`), server(name));
        writeFileSync(join(folder, `${name}.js`), client);
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);
        const file = /apply (\S+\.ts)$/.exec(text)?.[1];

        return role !== "user" || !file
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file,
                          summary: "Change my session menu",
                      }),
                  ],
                  { stopReason: "toolUse" },
              );
    });
    const opened = await screenBrowser(t, model);
    const { app, page, id, see, type, base } = opened;
    const writes: string[] = [];

    opened.server.on("request", ({ method, url }) => {
        if (method !== "GET" && /^\/api\/(c\/\d+(\/fork)?|c)$|^\/api\/sessions/.test(url ?? "")) {
            writes.push(`${method} ${url}`);
        }
    });
    await page.setViewport(DESKTOP);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.composer textarea')`);
    await waitForModules(page, "pocket-session-menu", "session-tags");
    await page.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' })`);

    const go = async (session: number | null) => {
        await page.evaluate(`(await import('/store.js')).navigate(${session})`);
        await at(session);
    };

    const at = (session: number | null) =>
        see(`(await import('/store.js')).store.state.conversationId === ${session}`);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const approved = new Set<string>();

    /** The owner asks in the session `id`, and approves the first time. What is on already asks no more. */
    const apply = async (file: string) => {
        await go(Number(id));
        await type(".composer textarea", `apply ${file}`);
        await click(".send-button.ready");

        if (!approved.has(file)) {
            approved.add(file);
            await click(".approval .primary");
        }

        await until(() => !app.isBusy(id), `${file} was applied`);
        await see(
            `[...document.querySelectorAll('.notice:not(.leaving)')].some((each) => each.innerText.includes('Undo'))`,
        );
    };

    const notice = (text: string) =>
        see(
            `[...document.querySelectorAll('.notice:not(.leaving)')].some((each) => each.innerText.includes(${JSON.stringify(text)}))`,
        );

    const press = async (text: string) => {
        const found = `[...document.querySelectorAll('.notice:not(.leaving):has(.notice-action)')].find((each) => each.innerText.includes(${JSON.stringify(text)}))`;

        await see(found);
        await page.evaluate(`${found}.click()`);
    };

    const quiet = () =>
        page.evaluate(
            `const { store, dismiss } = await import('/store.js'); store.state.notices.forEach(({ id }) => dismiss(id));`,
        );

    const open = async (session: number, menu = true) => {
        await page.evaluate(
            `(await import('/sessions.js')).openRowMenu(${session}, null${menu ? ", { x: 200, y: 120 }" : ""})`,
        );
        await see(
            `document.querySelector('${menu ? ".session-menu-item" : ".sheet-body .list-item"}')`,
        );

        return JSON.parse(await page.evaluate(ROWS)) as string[];
    };

    const close = async () => {
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see("!document.querySelector('.sheet-host')");
    };

    /** A real key on the row, which is a real click. */
    const enter = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const row = async (label: string) => {
        const found = `[...document.querySelectorAll('.session-menu-item, .sheet-body .list-item')].find((each) => each.children[0].innerText === ${JSON.stringify(label)})`;

        await see(found);
        await page.evaluate(`${found}.focus()`);
        await page.press("Enter");
    };

    const session = async (title: string) => {
        const made = await newSession(app);

        await app.commands.updateSession(made, owner(app), { title });
        await see(
            `(await import('/store.js')).store.state.sessions.some((each) => each.id === ${made} && each.title === '${title}')`,
        );

        return Number(made);
    };

    /** It ran while the person was elsewhere: it wants them. */
    const wants = async (title: string) => {
        const made = await session(title);

        await page.evaluate(`(await import('/store.js')).setUnread(${made}, true)`);

        return made;
    };

    const state = async <T>(what: string): Promise<T> =>
        JSON.parse(
            await page.evaluate(
                `JSON.stringify((await import('/store.js')).store.state.${what} ?? null)`,
            ),
        );
    const archived = (session: number, is = true) =>
        see(
            `Boolean((await import('/store.js')).store.state.sessions.find((each) => each.id === ${session})?.archived) === ${is}`,
        );

    const owns: Record<string, (...args: unknown[]) => unknown> = {};

    /** Hold or refuse 1 kind of write until the test says so. */
    const hold = (name: "updateSession" | "createSession" | "fork", refuse = false) => {
        const commands = app.commands as unknown as Record<string, (...args: unknown[]) => unknown>;
        const own = (owns[name] ??= commands[name]!.bind(app.commands));
        const gate = Promise.withResolvers<void>();
        let calls = 0;

        commands[name] = async (...args: unknown[]) => {
            calls++;
            await gate.promise;

            if (refuse) {
                throw new Error("The disk is full");
            }

            return own(...args);
        };

        return {
            calls: () => calls,
            reached: () => until(() => calls > 0, `${name} reached the server`),
            release: () => gate.resolve(),
        };
    };

    return {
        ...opened,
        writes,
        go,
        at,
        apply,
        notice,
        press,
        quiet,
        open,
        close,
        enter,
        row,
        session,
        wants,
        state,
        archived,
        hold,
    };
}

test(
    "an independent behavior changes what happens next, in the menu and the sheet, apart from the look",
    real,
    async (t) => {
        const {
            app,
            page,
            id,
            see,
            writes,
            go,
            at,
            apply,
            notice,
            press,
            quiet,
            open,
            close,
            enter,
            row,
            session,
            wants,
            state,
            archived,
        } = await start(t);
        const rest = [
            ...STOCK.filter((each) => !each.startsWith("New session")),
            "Edit tags | Session tags",
            "Select",
        ];
        const next = [
            "Archive, then next | Archive, then open another session",
            "New session in this folder, pinned",
        ];

        assert.deepEqual(await open(Number(id)), [
            ...STOCK,
            "Edit tags | Session tags",
            "Select",
            "Archive",
        ]);
        await close();
        await apply("session-next.ts");

        // Nothing waits: the same plan leads Home, and says so.
        assert.deepEqual(await open(Number(id)), ["Archive", next[1], ...rest]);
        await close();
        const [one, two] = [await session("Open one"), await wants("Wants me")];

        await go(one);
        assert.deepEqual(await open(one), [...next, ...rest]);
        await row("Archive, then next");
        await at(two);
        await archived(one);
        await press("Archived");
        await at(one);
        await archived(one, false);

        // On a phone, in the sheet: the next one, then a new session, first among the pins, and open.
        await page.evaluate(
            `(await import('/theme.js')).togglePin(${two}); (await import('/store.js')).setUnread(${two}, true)`,
        );
        await page.setViewport(VIEWPORTS.mobile);
        assert.deepEqual(await open(one, false), [...next, ...rest]);
        await row("Archive, then next");
        await at(two);
        await archived(one);
        await press("Archived");
        await at(one);
        await archived(one, false);
        await open(one, false);
        await row(next[1]!);
        await see(
            `![${one}, ${two}].includes((await import('/store.js')).store.state.conversationId)`,
        );
        const made = await state<number>("conversationId");

        assert.deepEqual(await state("pinned"), [made, two]);
        await page.setViewport(DESKTOP);

        // Another author's look over the same rows: neither choice changes the other.
        await quiet();
        await apply("my-look.ts");
        await go(one);
        await page.evaluate(`(await import('/store.js')).setUnread(${two}, true)`);
        await open(one);
        await see(
            `document.querySelector('#look')?.dataset.rows.startsWith('archive new-here open-tab')`,
        );
        writes.length = 0;

        // A script's click does nothing, also while a real press goes on. Then a real one does 1 thing.
        await page.evaluate(
            `document.querySelector('#look .session-menu-item').click(); document.querySelector('#first').click()`,
        );
        await enter("#borrow");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(writes, []);
        assert.equal(await page.evaluate(`Boolean(document.querySelector('#look'))`), "true");
        await enter("#first");
        await at(two);
        await archived(one);
        assert.equal(writes.length, 1, writes.join());

        // The app's own button in a view that also acts on the same press: 1 thing.
        await press("Archived");
        await at(one);
        await archived(one, false);
        writes.length = 0;
        await open(one);
        await enter("#twice .session-menu-item:nth-of-type(2)");
        await see(
            `![${one}, ${two}].includes((await import('/store.js')).store.state.conversationId)`,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(writes.length, 1, writes.join());

        // Undo of the look leaves the behavior, and Reset view gives back both.
        await quiet();
        await page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('${TARGET}', null); (await import('/store.js')).setUnread(${two}, true)`,
        );
        await apply("my-look.ts");
        await press("Undo");
        assert.equal((await open(one))[0], "Archive", "it is not the open session");
        await close();
        await go(one);
        await page.evaluate(`(await import('/store.js')).setUnread(${two}, true)`);
        assert.equal((await open(one))[0], next[0]);
        assert.equal(await page.evaluate(`Boolean(document.querySelector('#look'))`), "false");
        await close();
        await quiet();
        await apply("my-look.ts");
        await page.evaluate(
            `const { setViewChoice } = await import('/view-choices.js'); setViewChoice('behavior:core:sheet:session', null)`,
        );
        await open(one);
        await see(
            `document.querySelector('#look')?.dataset.rows.startsWith('open-tab') && document.querySelector('#look').dataset.rows.endsWith('archive')`,
        );
        await close();
        await quiet();
        await apply("session-next.ts");
        await open(one);
        await see(`document.querySelector('#look')?.dataset.rows.startsWith('archive')`);
        await enter(".sheet-reset");
        await see(`!document.querySelector('#look')`);
        assert.equal(JSON.parse(await page.evaluate(ROWS)).at(-1), "Archive");
        assert.equal(
            await page.evaluate(`Boolean(document.querySelector('.sheet-reset'))`),
            "false",
        );
        await close();

        // Undo in chat gives the app's rows back.
        await quiet();
        await apply("session-next.ts");
        await press("Undo");
        assert.deepEqual((await open(one)).slice(0, 3), STOCK.slice(0, 3));
        await close();

        // However long the name that a behavior gives a row, what the row does shows whole.
        await quiet();
        await apply("long-name.ts");

        for (const menu of [true, false]) {
            await page.setViewport(menu ? DESKTOP : VIEWPORTS.mobile);
            assert.deepEqual(await open(one, menu), [
                `${"W".repeat(40)} | Archive`,
                `${"W ".repeat(19)}W | New session in this folder, pinned, and stay here`,
                "Share",
                "Edit tags | Session tags",
                "Select",
            ]);
            assert.deepEqual(
                JSON.parse(
                    await page.evaluate(`JSON.stringify([...document.querySelectorAll('.session-menu-item > span, .sheet-body .list-item > span')].filter((each) => {
                        const box = each.closest('.session-menu, .sheet').getBoundingClientRect(), own = each.getBoundingClientRect();
                        return own.left < box.left || own.right > box.right || own.width < 20 || each.scrollWidth > each.clientWidth + 1 && getComputedStyle(each).display !== 'inline';
                    }).map((each) => each.innerText))`),
                ),
                [],
            );
            await close();
        }

        await page.setViewport(DESKTOP);

        // One that fails: the app's own rows, whole, and a notice.
        await quiet();
        await apply("broken-menu.ts");
        assert.deepEqual(await open(one), [
            ...STOCK,
            "Edit tags | Session tags",
            "Select",
            "Archive",
        ]);
        await notice("Broken menu failed");
        await close();
        assert.ok(
            app.loader.list().some(({ file, enabled }) => file === "session-next.ts" && enabled),
        );
    },
);

test(
    "what follows waits for its own change, once, and never for a person who moved",
    real,
    async (t) => {
        const {
            page,
            id,
            see,
            writes,
            go,
            at,
            apply,
            notice,
            press,
            quiet,
            open,
            row,
            session,
            wants,
            state,
            archived,
            hold,
        } = await start(t);

        await apply("session-next.ts");
        const [one, two] = [await session("Open one"), await wants("Wants me")];
        const label = "Archive, then next";
        const pinned = "New session in this folder, pinned";

        // Away and back while the server works: archived, and nothing moves.
        await go(one);
        let held = hold("updateSession");

        await open(one);
        await row(label);
        await held.reached();
        await go(Number(id));
        await go(one);
        held.release();
        await archived(one);
        await notice("Archived");
        await at(one);

        // Undo brings it back, and leaves the person where they are.
        await go(Number(id));
        await press("Archived");
        await archived(one, false);
        await at(Number(id));

        // The other session was dealt with meanwhile: Home.
        await quiet();
        await go(one);
        held = hold("updateSession");
        await open(one);
        await row(label);
        await held.reached();
        await page.evaluate(`(await import('/sessions.js')).markRead([{ id: ${two} }])`);
        held.release();
        await at(null);
        // Away from Home and back: Undo restores, and stays.
        await go(two);
        await go(null);
        await press("Archived");
        await archived(one, false);
        await at(null);

        // A refusal: said, not tried again, and nothing follows.
        await quiet();
        await page.evaluate(`(await import('/store.js')).setUnread(${two}, true)`);
        await go(one);
        held = hold("updateSession", true);
        await open(one);
        await row(label);
        await held.reached();
        held.release();
        await notice("Could not archive: The disk is full");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(held.calls(), 1);
        await at(one);
        await archived(one, false);

        // Something changed between the drawing and the press: the row that shows is no longer the row there is.
        await quiet();
        const before = await state("me");

        // The app draws in a microtask, before the row hears the press. Held here, so the press is on the old row.
        await page.evaluate(
            `window.realTask = queueMicrotask;
            window.late = () => { window.queueMicrotask = (draw) => setTimeout(draw, 100); };
            window.soon = () => { window.queueMicrotask = realTask; };`,
        );

        for (const change of [
            `store.set({ moving: { [${one}]: true } })`,
            `store.set({ me: { ...store.state.me, role: "viewer" } })`,
            `store.set({ sheet: { ...store.state.sheet } })`,
            `views.setViewChoice("behavior:core:sheet:session", null)`,
        ]) {
            await go(one);
            await open(one);
            writes.length = 0;
            await page.evaluate(`const { store } = await import('/store.js'); const views = await import('/view-choices.js');
            addEventListener('click', () => { late(); ${change}; }, { capture: true, once: true });`);
            await row(label);
            await new Promise((resolve) => setTimeout(resolve, 150));
            assert.deepEqual(writes, [], change);
            await at(one);
            await page.evaluate(
                `soon(); (await import('/store.js')).store.set({ moving: {}, me: ${JSON.stringify(before)}, sheet: null });
            (await import('/view-choices.js')).setViewChoice('behavior:core:sheet:session', 'ext:session-next:next')`,
            );
        }

        // A new session that comes after the person moved: pinned, and a way to it. A second press meanwhile makes none.
        await quiet();
        held = hold("createSession");
        await open(one);
        await row(pinned);
        await held.reached();
        await open(one);
        await row(pinned);
        await go(two);
        held.release();
        await notice("Made a new session.");
        assert.equal(held.calls(), 1);
        await at(two);
        const [made] = await state<number[]>("pinned");

        await press("Made a new session.");
        await at(made!);

        // This browser keeps no pin: said, with the session there, and only 1.
        await quiet();
        await go(one);
        await page.evaluate(`window.realSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
            if (key === 'pocket.pinned') { throw new DOMException('full', 'QuotaExceededError'); }
            return realSet.call(this, key, value);
        };`);
        held = hold("createSession");
        held.release();
        await open(one);
        await row(pinned);
        await notice("Made a new session. This browser could not pin it.");
        await see(
            `![${one}, ${two}, ${made}].includes((await import('/store.js')).store.state.conversationId)`,
        );
        assert.equal(held.calls(), 1);
        assert.ok(
            !(await state<number[]>("pinned")).includes(await state<number>("conversationId")),
        );
        // It keeps the pin, but not its place: said too.
        await page.evaluate(`Storage.prototype.setItem = realSet;`);
        await quiet();
        await go(one);
        await page.evaluate(`let kept = 0;
        Storage.prototype.setItem = function (key, value) {
            if (key === 'pocket.pinned' && kept++) { throw new DOMException('full', 'QuotaExceededError'); }
            return realSet.call(this, key, value);
        };`);
        await open(one);
        await row(pinned);
        await notice(
            "Made a new session. It is pinned, but this browser could not move it to the top.",
        );
        assert.equal(
            (await state<number[]>("pinned")).at(-1),
            await state<number>("conversationId"),
        );
        await page.evaluate("Storage.prototype.setItem = realSet");

        // The same for a session that cannot be made.
        await quiet();
        await go(one);
        const pins = await state("pinned");

        held = hold("createSession", true);
        await open(one);
        await row(pinned);
        await held.reached();
        held.release();
        await notice("The disk is full");
        assert.equal(held.calls(), 1);
        await at(one);
        assert.deepEqual(await state("pinned"), pins);
    },
);

test("the only session that waits is next, however many newer ones are unread", real, async (t) => {
    const { app, page, see, go, at, apply, close, open, quiet, row, session, state, archived } =
        await start(t);
    const NEWER = 55;

    await apply("session-next.ts");
    await quiet();
    await apply("all-wanted.ts");
    const two = await session("Waits for me");

    // A real question, asked before the others had anything new, and never marked unread.
    await app.commands.submit(two as never, owner(app), {
        text: "apply my-look.ts",
        requestId: crypto.randomUUID(),
    });
    await see(
        `(await import('/store.js')).store.state.sessions.find((each) => each.id === ${two})?.waiting`,
    );
    const newer: number[] = [];

    for (let made = 0; made <= NEWER; made++) {
        newer.push(Number(await newSession(app)));
    }

    const one = await session("Open one");

    await go(one);
    // One of them is in the archive: it wants nobody.
    await app.commands.updateSession(newer[0] as never, owner(app), { archived: true });
    await archived(newer[0]!);
    await page.evaluate(
        `const { setUnread } = await import('/store.js'); for (const id of ${JSON.stringify(newer)}) setUnread(id, true)`,
    );
    assert.ok(!(await state<number[]>("unread")).includes(two));

    // All of them, once, newest first.
    await open(one);
    const [wanted, sorted] = JSON.parse(
        await page.evaluate(
            `const { sessions } = (await import('/store.js')).store.state;
            const times = wanted.map((id) => sessions.find((each) => each.id === id).updatedAt);
            JSON.stringify([wanted, times.every((time, at) => at === 0 || times[at - 1] >= time)])`,
        ),
    ) as [number[], boolean];

    assert.deepEqual(
        wanted.toSorted((a, b) => a - b),
        [two, ...newer.slice(1)].toSorted((a, b) => a - b),
    );
    assert.ok(sorted);
    assert.ok(wanted.indexOf(two) >= 50, "it is past the first 50");
    await close();
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoice('behavior:core:sheet:session', 'ext:session-next:next')`,
    );
    assert.equal((await open(one))[0], "Archive, then next | Archive, then open another session");
    await row("Archive, then next");
    await at(two);
    await archived(one);
});

test(
    "an edit of the installed menu is the owner's alone, and gives way to the whole menu of the app",
    real,
    async (t) => {
        const { app, page, id, base, see, browsers, apply, press, quiet, open, close } =
            await start(t);
        const file = "pocket-session-menu.ts";
        const source = readFileSync(
            new URL("../src/server/extensions/pocket-session-menu/index.js", import.meta.url),
            "utf8",
        );
        const edited = source.replace(
            "({ stock }) => stock;",
            "({ stock }) => stock.toReversed();",
        );
        const draft = join(app.moduleEdits.draft(file), "pocket-session-menu");
        const stock = [...STOCK, "Edit tags | Session tags", "Select", "Archive"];

        assert.notEqual(edited, source);
        mkdirSync(draft, { recursive: true });
        writeFileSync(join(draft, "index.js"), edited);
        await apply(file);
        await see(
            `(await import('/extension-ui.js')).browserModuleState('pocket-session-menu')?.status === 'ready'`,
        );
        assert.equal((await open(Number(id)))[0], "Archive");
        await close();

        // A guest of the whole app, who gets the edits of other modules, and one invited to this session.
        for (const [at, name, sessions] of [
            [2, "Greta", undefined],
            [3, "Sid", [String(id)]],
        ] as const) {
            const { user, token } = app.config.addUser(name, "guest", sessions && [...sessions]);
            const { ui } = (await app.hello(user)).server as unknown as {
                ui: { module: string }[];
            };

            assert.ok(!ui.some(({ module }) => module === "pocket-session-menu"), name);
            const tab = await browsers.open(at, { viewport: DESKTOP });

            await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
            await until(
                async () =>
                    (await tab.evaluate(
                        `Boolean((await import('/store.js')).store.state.sessions.length)`,
                    )) === "true",
                `${name} is in`,
            );
            await waitForModules(tab, "pocket-sessions");
            await tab.evaluate(
                `(await import('/sessions.js')).openRowMenu(${id}, null, { x: 200, y: 120 })`,
            );
            await until(
                async () =>
                    (await tab.evaluate(
                        `Boolean(document.querySelector('.session-menu-item'))`,
                    )) === "true",
                `${name}'s menu`,
            );
            const rows = JSON.parse(await tab.evaluate(ROWS)) as string[];

            assert.equal(rows[0], "Open in new tab", name);
            assert.equal(rows.at(-1), "Archive", name);
            assert.equal(rows.includes("Fork"), sessions === undefined, name);
        }

        // Undo in chat, then the module off, then safe mode: the whole menu each time.
        await quiet();
        await page.evaluate(`(await import('/store.js')).navigate(${id})`);
        writeFileSync(
            join(draft, "index.js"),
            edited.replace("=> stock.toReversed()", "=> stock.slice(0, 1)"),
        );
        await apply(file);
        assert.deepEqual((await open(Number(id))).slice(0, 3), STOCK.slice(0, 3));
        await close();
        await press("Undo");
        await until(async () => {
            const [first] = await open(Number(id));

            await close();

            return first === "Archive";
        }, "Undo gives the edit before");
        await app.setExtensionEnabled(owner(app), file, false);
        await see(
            `(await import('/extension-ui.js')).browserModuleState('pocket-session-menu')?.status !== 'ready'`,
        );
        assert.deepEqual(await open(Number(id)), stock);
        await close();
        await app.setExtensionEnabled(owner(app), file, true);
        await page.navigate(`${base}/s/${id}?noext=1`);
        await see(`document.querySelector('.composer textarea')`);
        assert.deepEqual(
            await open(Number(id)),
            stock.filter((each) => !each.startsWith("Edit tags")),
        );
    },
);
