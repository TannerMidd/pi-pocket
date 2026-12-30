/**
 * 3 choices of 1 person at once: what the session menu does, who draws it, and the rule of Find. Each changes alone.
 * Then the menu's work on sessions that really wait and run, by mouse on a computer and by finger on a phone.
 */
import {
    cleanUp,
    lastText,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const plan = readFileSync(new URL("session-next.js", examples), "utf8");
const TARGET = "screen:core:sheet:session";
const box = ".composer textarea";

/** A look for the menu, with a button of its own for the first row. */
const look = (id: string) => `export default function setup({ contribute, h }) {
    contribute("${TARGET}", { id: "${id}", title: "${id}", component: ({ model, parts, actions }) =>
        h("div", { id: "look", "data-look": "${id}" },
            h("button", { id: "first", onClick: () => actions.run(model.items[0].id) }, "Go: " + model.items[0].label),
            model.items.map((each) => h(parts["item:" + each.id], { key: each.id }))) });
}`;

/** Another behavior: the app's rows, the last group first. */
const turned = `export default function setup({ contribute }) {
    contribute("${TARGET}", { id: "turned", title: "Turned", behavior: ({ stock }) => stock.toReversed() });
}`;

after(cleanUp);

test("the session menu and Find change apart, and archive goes on to a session that waits, by mouse and finger", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });

    for (const name of ["session-next", "find-case", "find-people"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    for (const [name, client] of [
        ["look-a", look("look-a")],
        ["look-b", look("look-b")],
        ["turned", turned],
        ["later-a", "export default () => {};"],
        ["later-b", "export default () => {};"],
    ] as const) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, `${name}.js`), client);
    }

    const working = Promise.withResolvers<void>();

    // First: the app closes when its work is done.
    t.after(() => working.resolve());
    const model = scriptedModel(async (request) => {
        const { role, text } = lastText(request);
        const name = role === "user" && /^Show (\S+)$/.exec(text)?.[1];

        if (text === "Work") {
            await working.promise;
        }

        return name
            ? fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: `${name}.ts`,
                          summary: text,
                      }),
                  ],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage(text.includes("Port") ? "The import port is 80." : "Ready.");
    });

    // The browser's own connection, to touch the page as a finger does.
    const send = Connection.prototype.send;
    let touch: (type: string, touchPoints: object[]) => Promise<unknown>;

    t.mock.method(Connection.prototype, "send", function (this: Connection, ...given) {
        if (given[2] !== undefined) {
            touch = (type, touchPoints) =>
                send.call(this, "Input.dispatchTouchEvent", { type, touchPoints }, given[2]);
        }

        return send.apply(this, given);
    } as typeof send);

    const { app, id, page, base, see, type, server } = await screenBrowser(t, model);

    const writes: string[] = [];

    server.on("request", ({ method, url }) => {
        if (method !== "GET" && /^\/api\/(c\/\d+(\/fork)?|c)$|^\/api\/sessions/.test(url ?? "")) {
            writes.push(`${method} ${url}`);
        }
    });

    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const shot = async (name: string) => {
        if (process.env.SHOTS) {
            const { data } = await page.screenshot();

            writeFileSync(join(process.env.SHOTS, `${name}.jpg`), data, "base64");
        }
    };

    /** Where a person presses: on the thing that `found` gives, once it rests and nothing is over it. */
    const spot = async (found: string) => {
        // The app ignores a press just after something moved under it.
        await pause(320);
        await see(`await (async () => {
            const at = () => { const { x, y, width, height } = (${found})?.getBoundingClientRect() ?? {}; return { x: x + width / 2, y: y + height / 2 }; };
            (${found})?.scrollIntoView({ block: 'nearest' });
            const before = at();
            await new Promise((resolve) => setTimeout(resolve, 80));
            window.spot = at();
            return spot.x === before.x && spot.y === before.y && (${found}).contains(document.elementFromPoint(spot.x, spot.y));
        })()`);

        return JSON.parse(await page.evaluate("JSON.stringify(window.spot)")) as {
            x: number;
            y: number;
        };
    };

    let phone = false;

    /** A mouse's click, or a finger's tap: only what the browser itself makes of it reaches the page. */
    const press = async (found: string, { menu = false } = {}) => {
        const at = await spot(found);

        if (!phone) {
            await page.input([{ type: "click", button: menu ? "right" : "left", ...at }]);

            return;
        }

        await touch("touchStart", [at]);
        await pause(menu ? 700 : 40);
        await touch("touchEnd", []);
    };

    const one$ = (selector: string) => `document.querySelector('${selector}')`;
    const row$ = (session: number) =>
        one$(`${phone ? ".drawer" : ".sidebar"} .session-row[data-id="${session}"] .session`);
    const notice$ = (text: string) =>
        `[...document.querySelectorAll('.notice:not(.leaving):not([hidden])')].find((each) => each.innerText.includes('${text}'))`;
    const item$ = (label: string) =>
        `[...document.querySelectorAll('.session-menu-item, .session-sheet-group .list-item')].find((each) => each.children[0].innerText === '${label}')`;

    const at = async (session: number) => {
        await see(`(await import('/store.js')).store.state.conversationId === ${session}`);
        await see(`${one$(box)} && !document.querySelector('.sheet-host')`);
    };

    const archived = (session: number, is: boolean) =>
        see(
            `Boolean((await import('/store.js')).store.state.sessions.find((each) => each.id === ${session})?.archived) === ${is}`,
        );
    const quiet = () =>
        page.evaluate(
            "const { store, dismiss } = await import('/store.js'); store.state.notices.forEach(({ id }) => dismiss(id));",
        );

    /** Back to the session: a phone has the menu under Find, and the list under the menu of a row. */
    const escape = async () => {
        const open = "Boolean(document.querySelector('.sheet-host, .drawer'))";

        for (let layers = 0; layers < 3 && (await page.evaluate(open)) === "true"; layers++) {
            await page.press("Escape");
            await pause(100);
        }

        await see(`!${open}`);
    };

    const session = async (title: string) => {
        const made = await newSession(app);

        await app.commands.updateSession(made, owner(app), { title });

        return Number(made);
    };

    const submit = (to: number, text: string) =>
        app.commands.submit(to as never, owner(app), { text, requestId: crypto.randomUUID() });

    const go = async (to: number) => {
        await press(row$(to));
        await at(to);
    };

    /** The owner asks for a change in chat, and allows it. */
    const show = async (name: string) => {
        await quiet();
        await go(Number(id));
        await type(box, `Show ${name}`);
        await press(one$(".send-button.ready"));
        await press(one$(".approval .primary"));
        await see(notice$(`${name} is on`));
        await until(() => !app.isBusy(id), `${name} was applied`);
    };

    const openMenu = async (of: number) => {
        if (phone) {
            await page.press(
                (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
                    ? "Meta+b"
                    : "Control+b",
            );
        }

        await press(row$(of), { menu: true });
        await see("document.querySelector('.session-menu-item, .session-sheet-group .list-item')");
    };

    /** The 3 choices as they show in the open session: who draws, the first and the last row, and what Find finds. */
    const choices = async (
        of: number,
        look: string | null,
        [first, last]: [string, string],
        found: string[],
        switches: string,
    ) => {
        await openMenu(of);
        const rows = "[...document.querySelectorAll('.session-menu-item')]";

        await see(
            `(${one$("#look")}?.dataset.look ?? null) === ${JSON.stringify(look)} && ${rows}[0].children[0].innerText === '${first}' && ${rows}.at(-1).children[0].innerText === '${last}'`,
        );
        await escape();
        await finds(found, switches);
        await escape();
    };

    const finds = async (found: string[], switches: string) => {
        // A phone has Find in the menu of the title, with no room for it in the bar.
        if (phone) {
            await press(one$(".title-open"));
            await press(
                "[...document.querySelectorAll('.sheet button')].find((each) => each.innerText.trim() === 'Find')",
            );
        } else {
            await press(one$(".find-toggle"));
        }

        await see(one$(".find-input"));

        if ((await page.evaluate(`${one$(".find-input")}.value`)) !== "Port") {
            await type(".find-input", "Port");
        }

        await see(
            `JSON.stringify([...document.querySelectorAll('.find-result mark')].map((each) => each.innerText)) === '${JSON.stringify(found)}'`,
        );
        await see(
            `[...document.querySelectorAll('.find-switch')].map((each) => each.innerText.trim() + ' ' + (each.ariaChecked === 'true' ? 'on' : 'off')).join() === '${switches}'`,
        );
    };

    const CASE = "Match case on,Whole words off";
    const NEXT: [string, string] = ["Archive, then next", "Select"];

    await page.setViewport({ width: 1280, height: 850, scale: 1, mobile: false });
    const one = await session("Open one");

    await say(app, one as never, "Where is the Port?");
    // 2 sessions with a real question, 1 at work, all of it untouched by what happens to the others.
    const [four, two, three] = [
        await session("Waits first"),
        await session("Waits now"),
        await session("At work"),
    ];

    for (const [to, text] of [
        [four, "Show later-b"],
        [two, "Show later-a"],
    ] as const) {
        await submit(to, text);
        await until(() => app.approvals.forConversation(to as never).length === 1, `${to} asks`);
    }

    await submit(three, "Work");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(one$(box));
    await waitForModules(page, "pocket-session-menu", "pocket-sessions", "session-tags");
    await page.evaluate("(await import('/theme.js')).setPrefs({ motion: 'reduced' })");

    // 3 choices, made 1 after another. The switch of Find is set by mouse.
    await show("session-next");
    await show("look-a");
    await show("find-case");
    await go(two);
    await type(box, "Draft of two");
    await go(one);
    await type(box, "Draft of one");
    await finds(["port", "Port"], "Match case off,Whole words off");
    await press(one$(".find-switch"));
    await see("document.querySelectorAll('.find-result').length === 1");
    await escape();
    await choices(one, "look-a", NEXT, ["Port"], CASE);

    // Each one changes, and its Undo brings back the one before. The other 2 stay both times.
    for (const [name, ...now] of [
        ["look-b", "look-b", NEXT, ["Port"], CASE],
        ["turned", "look-a", ["Archive", "Copy folder path"], ["Port"], CASE],
        ["find-people", "look-a", NEXT, ["port", "Port"], "Only people off,Any word order on"],
    ] as [string, string, [string, string], string[], string][]) {
        await show(name);
        await go(one);
        await choices(one, ...now);
        await press(notice$(`${name} is on`));
        await until(() => !app.loader.enabled(`${name}.ts`), `Undo of ${name}`);
        await choices(one, "look-a", NEXT, ["Port"], CASE);
    }

    // A behavior that breaks while it is on: the app's own rows in the same look, and Find as it was. Then it is mended.
    await quiet();
    writeFileSync(
        join(folder, "session-next.js"),
        plan.replace('intent: "archive",', 'intent: "archive", run: () => {},'),
    );
    await until(async () => {
        await openMenu(one);
        const stock = await page.evaluate(`Boolean(${item$("Archive")})`);

        await escape();

        return stock === "true";
    }, "the app's own rows");
    await choices(one, "look-a", ["Open in new tab", "Archive"], ["Port"], CASE);
    writeFileSync(join(folder, "session-next.js"), plan);
    await until(async () => {
        await openMenu(one);
        const mended = await page.evaluate(`Boolean(${item$(NEXT[0])})`);

        await escape();

        return mended === "true";
    }, "the mended behavior");
    await choices(one, "look-a", NEXT, ["Port"], CASE);

    /** Archive the open session and go on to `next`, which waits: 1 write, no draft lost, nothing else touched. */
    const archive = async (next: number, found: string, draft: string) => {
        await quiet();
        await openMenu(one);
        await shot(phone ? "phone-menu" : "desktop-menu");
        writes.length = 0;
        await press(found);
        await at(next);
        await archived(one, true);
        await see(`${one$(".approval")}?.innerText.includes('Turn on later-')`);
        await see(`${one$(box)}.value === '${draft}'`);
        await shot(phone ? "phone-next" : "desktop-next");
        await pause(300);
        assert.equal(writes.length, 1, writes.join());
        assert.ok(app.isBusy(three as never), "the work goes on");
        assert.equal(
            app.approvals.forConversation(next as never).length,
            1,
            "the question still waits",
        );
    };

    const undo = async () => {
        await press(notice$("Archived"));
        await at(one);
        await archived(one, false);
        await see(`${one$(box)}.value === 'Draft of one'`);
    };

    const allow = async (of: number, name: string) => {
        await press(one$(".approval .primary"));
        await until(() => app.loader.enabled(`${name}.ts`), `${name} is on`);
        await until(() => !app.isBusy(of as never), `${of} goes on`);
    };

    // The look's own button, by mouse. The newest question comes first, and is answered there.
    await archive(two, one$("#first"), "Draft of two");
    await undo();
    await archive(two, one$("#first"), "Draft of two");
    await allow(two, "later-a");
    await see(`${one$(box)}.value === 'Draft of two'`);
    await undo();

    // The same behavior in the app's own look on a phone, by finger: the other question is next.
    await page.evaluate(`(await import('/view-choices.js')).setViewChoice('${TARGET}', null)`);
    phone = true;
    await page.setViewport(VIEWPORTS.mobile);
    await archive(four, item$(NEXT[0]), "");
    assert.equal(await page.evaluate(`Boolean(${one$("#look")})`), "false");
    await undo();
    await archive(four, item$(NEXT[0]), "");
    await allow(four, "later-b");
    await undo();
    await finds(["Port"], CASE);
    await press(one$(".find-switch"));
    await see("document.querySelectorAll('.find-result').length === 2");
    await press(one$(".find-switch"));
    await see("document.querySelectorAll('.find-result').length === 1");
    await shot("phone-find");
    await escape();

    // Reset view, by finger: the app's own menu. The rule of Find and its switch stay.
    await openMenu(one);
    await press(one$(".sheet-reset"));
    await see(`${item$("Archive")} && !${item$(NEXT[0])} && !${one$(".sheet-reset")}`);
    await escape();
    await see(`${one$(box)}.value === 'Draft of one'`);
    await finds(["Port"], CASE);
    await escape();

    // The work that ran all along ends by itself, with its answer.
    working.resolve();
    await until(() => !app.isBusy(three as never), "the work ends");
    assert.deepEqual(
        page
            .logs()
            .filter(({ level, text }) => level === "error" && !text.includes("session-next")),
        [],
    );
});
