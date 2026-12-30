/**
 * What the owner changed about Archive, Fork and a new session, from each of the app's own ways to it: the session's row,
 * the open chat's title, the launcher and `/new`. By finger on a phone, and by mouse and keys on a computer. The behavior
 * is an independent drop-in that contributes to the session menu alone. A guest gets none of it.
 */
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const CHOICE = "behavior:core:sheet:session";
const DESKTOP = { width: 1280, height: 850, scale: 1, mobile: false };
const NEXT = "Archive, then next | Archive, then open another session";
const PINNED = "New session in this folder, pinned";
const box = ".composer textarea";

const behavior = (id: string, body: string) => `export default function setup({ contribute }) {
    contribute("screen:core:sheet:session", { id: "${id}", title: "${id}", behavior: ({ stock }) => ${body} });
}`;
/** Fork stays here, and Archive has a name that hides what it does. */
const BRANCH = behavior(
    "branch",
    `[{ items: [
        { intent: "fork", label: "Branch off", after: { pin: "end", open: "stay" } },
        { intent: "archive", label: "${"Tidy ".repeat(8).trim()}" }] }]`,
);
const BROKEN = behavior("broken", `[{ items: [{ intent: "archive", run: () => {} }] }, ...stock]`);

after(cleanUp);

test("a changed action is the same from the row, the title, the launcher and a command", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });

    for (const type of ["ts", "js"]) {
        copyFileSync(
            new URL(`session-next.${type}`, examples),
            join(folder, `session-next.${type}`),
        );
    }

    assert.doesNotMatch(
        readFileSync(join(folder, "session-next.js"), "utf8"),
        /pocket\.(?:menu|launcher|use)\(/,
        "the example has no way of its own to the menu",
    );

    for (const [name, client] of [
        ["branch", BRANCH],
        ["broken", BROKEN],
        ["later", "export default () => {};"],
    ] as const) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, `${name}.js`), client);
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);
        const name = role === "user" && /^Show (\S+)$/.exec(text)?.[1];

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
            : fauxAssistantMessage("Ready.");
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

    const { app, id, page, base, server, browsers } = await screenBrowser(t, model);
    const writes: string[] = [];

    server.on("request", ({ method, url }) => {
        if (method !== "GET" && /^\/api\/(c\/\d+(\/fork)?|c)$|^\/api\/sessions/.test(url ?? "")) {
            writes.push(`${method} ${url}`);
        }
    });

    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const one$ = (selector: string) => `document.querySelector('${selector}')`;
    const words = `(row) => [...row.children].map((each) => each.textContent.trim()).join(' | ')`;
    /** A row of the session's menu, or of the title's, by its words and those beside them. */
    const item$ = (said: string) =>
        `[...document.querySelectorAll('.session-menu-item, .sheet .list-item')].find((row) => (${words})(row) === ${JSON.stringify(said)})`;
    const button$ = (label: string) =>
        `[...document.querySelectorAll('.sheet button, .launcher-types button')].find((each) => each.innerText.trim().startsWith(${JSON.stringify(label)}))`;
    const notice$ = (text: string) =>
        `[...document.querySelectorAll('.notice:not(.leaving):not([hidden])')].find((each) => each.innerText.includes(${JSON.stringify(text)}))`;
    const launcher$ = (label: string) =>
        `[...document.querySelectorAll('.launcher-item')].find((each) => each.querySelector('.launcher-title').innerText.trim() === ${JSON.stringify(label)})`;

    /** A person at a tab: a mouse and keys, or a finger. Only what the browser itself makes of these reaches the page. */
    const person = (tab: BrowserPage, phone: boolean) => {
        const see = (condition: string) =>
            until(
                async () => (await tab.evaluate(`Boolean(${condition})`)) === "true",
                condition,
            ).catch(async (error) => {
                t.diagnostic(await tab.evaluate("document.body.innerText.slice(-1500)"));
                await shot("failed");

                throw error;
            });
        const read = async <T>(what: string): Promise<T> =>
            JSON.parse(await tab.evaluate(`JSON.stringify(${what} ?? null)`));
        const state = <T>(what: string) =>
            read<T>(`(await import('/store.js')).store.state.${what}`);

        const swipe = async () => {
            await touch("touchStart", [{ x: 195, y: 700 }]);

            for (let y = 680; y >= 400; y -= 20) {
                await touch("touchMove", [{ x: 195, y }]);
            }

            await pause(120);
            await touch("touchEnd", []);
        };

        const press = async (found: string, { menu = false, twice = false } = {}) => {
            await see(found);
            // The app ignores a press just after something moved under it.
            await pause(320);

            for (let tries = 0; phone && tries < 6; tries++) {
                if (await read(`(${found}).getBoundingClientRect().bottom <= innerHeight - 4`)) {
                    break;
                }

                await swipe();
                await pause(320);
            }

            await see(`await (async () => {
                const at = () => { const { x, y, width, height } = (${found})?.getBoundingClientRect() ?? {}; return { x: x + width / 2, y: y + height / 2 }; };
                const before = at();
                await new Promise((resolve) => setTimeout(resolve, 80));
                window.spot = at();
                return spot.x === before.x && spot.y === before.y && (${found}).contains(document.elementFromPoint(spot.x, spot.y));
            })()`);
            const at = await read<{ x: number; y: number }>("window.spot");

            if (phone) {
                await touch("touchStart", [at]);
                await pause(menu ? 700 : 40);
                await touch("touchEnd", []);

                return;
            }

            const click = { type: "click" as const, ...at };

            await tab.input(
                menu ? [{ ...click, button: "right" }] : twice ? [click, click] : [click],
            );
        };

        const shot = async (name: string) => {
            if (process.env.SHOTS) {
                await pause(300);
                const { data } = await tab.screenshot();

                writeFileSync(join(process.env.SHOTS, `${name}.jpg`), data, "base64");
            }
        };

        const at = async (session: number | null) => {
            await see(`(await import('/store.js')).store.state.conversationId === ${session}`);
            await see("!document.querySelector('.sheet-host, .launcher')");
        };

        const type = async (text: string) => {
            await press(one$(box));
            await see(`document.activeElement === ${one$(box)}`);
            await tab.type(undefined, text);
            await see(`${one$(box)}.value === ${JSON.stringify(text)}`);
        };

        const row$ = (session: number) =>
            one$(
                `${phone ? ".home-list" : ".sidebar"} .session-row[data-id="${session}"] .session`,
            );

        const go = async (session: number) => {
            if (phone && (await state("conversationId")) !== null) {
                await press(one$(".topbar-back"));
            }

            await press(row$(session));
            await at(session);
        };

        /** The title's menu, at the page that has Archive. */
        const title = async () => {
            await press(one$(".title-open"));
            await press(button$("More session commands"));
            await see(item$("Mark unread | this browser"));
        };

        const back = async () => {
            for (
                let left = 0;
                left < 4 && (await read<boolean>(`Boolean(${one$(".sheet-host, .launcher")})`));
                left++
            ) {
                await tab.press("Escape");
                await pause(120);
            }

            await see(`!${one$(".sheet-host, .launcher")}`);
        };

        /** The launcher's actions, with `text` typed. On a phone it is a tile of the title's menu. */
        const launch = async (text: string) => {
            if (phone) {
                await press(one$(".title-open"));
                await press(button$("All places"));
                await press(one$('[data-place="launcher"]'));
                await press(button$("Actions"));

                return;
            }

            await tab.press(
                (await tab.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
                    ? "Meta+k"
                    : "Control+k",
            );
            await see(`document.activeElement === ${one$(".launcher input")}`);
            await tab.type(undefined, `>${text}`);
        };

        /** The row the launcher is on: its title, and the words under it. */
        const chosen = () =>
            read<string>(
                `[...${one$(".launcher-item.on")}.querySelectorAll('.launcher-title, .launcher-path')].map((each) => each.innerText.trim()).join(' | ')`,
            );

        const quiet = () =>
            tab.evaluate(
                "const { store, dismiss } = await import('/store.js'); store.state.notices.forEach(({ id }) => dismiss(id));",
            );
        const draft = (text: string) => see(`${one$(box)}?.value === ${JSON.stringify(text)}`);
        const choose = (view: string | null) =>
            tab.evaluate(
                `(await import('/view-choices.js')).setViewChoice('${CHOICE}', ${JSON.stringify(view)})`,
            );

        return {
            see,
            read,
            state,
            press,
            shot,
            at,
            type,
            row$,
            go,
            title,
            back,
            launch,
            chosen,
            quiet,
            draft,
            choose,
            tab,
        };
    };

    const session = async (title: string) => {
        const made = await newSession(app);

        await app.commands.updateSession(made, owner(app), { title });

        return Number(made);
    };

    const archived = (of: number) =>
        Boolean(app.sessions().find((each) => each.id === of)?.archived);
    const [source, target] = [await session("Today"), await session("Waiting")];
    const asks = () => app.approvals.forConversation(target as never).length;

    const enter = async (tab: BrowserPage, token: string, at: number) => {
        await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${at}`);
        await until(
            async () => (await tab.evaluate(`Boolean(${one$(box)})`)) === "true",
            "the message box",
        );
        await tab.evaluate("(await import('/theme.js')).setPrefs({ motion: 'reduced' })");
    };

    await app.commands.submit(target as never, owner(app), {
        text: "Show later",
        requestId: crypto.randomUUID(),
    });
    await until(() => asks() === 1, "a session that waits");

    // ── A phone, by finger ───────────────────────────────────────────────────
    await page.setViewport(VIEWPORTS.mobile);
    await enter(page, app.config.ownerToken, target);
    await waitForModules(page, "pocket-session-menu", "pocket-sessions");
    let me = person(page, true);

    assert.deepEqual(await me.read("[innerWidth, innerHeight]"), [390, 844]);
    await me.type("Waiting draft");
    await me.go(source);
    await me.type("Show session-next");
    await me.press(one$(".send-button.ready"));
    await me.press(one$(".approval .primary"));
    await until(
        () => app.loader.enabled("session-next.ts") && !app.isBusy(source as never),
        "the owner allowed it",
    );
    await me.quiet();
    await me.type("Today draft");

    /** Archive from one place: the session that waits, 1 write, both drafts. Undo comes back, with 1 more. */
    const landed: string[] = [];

    const archives = async (from: string, begin: () => Promise<void>) => {
        await me.quiet();
        writes.length = 0;
        await begin();
        await me.at(target);
        await me.draft("Waiting draft");
        await until(() => archived(source), "archived");
        await pause(250);
        landed.push(`${from}: ${writes.join()}`);
        assert.equal(asks(), 1, "the question still waits");
        await me.press(notice$("Archived"));
        await me.at(source);
        await me.draft("Today draft");
        assert.equal(archived(source), false);
        assert.deepEqual(writes, Array(2).fill(`POST /api/sessions/${source}`));
    };

    await archives("title, by finger", async () => {
        await me.title();
        await me.see(item$(NEXT));
        await me.shot("phone-title");
        assert.ok(
            !(await me.read<string>("document.body.innerText")).includes("Session list actions"),
        );
        await me.press(item$(NEXT));
    });

    // Another action that it changes, from the launcher that the title's menu has for a finger.
    const isNew = `![${source}, ${target}].includes((await import('/store.js')).store.state.conversationId)`;

    await me.launch("");
    await me.shot("phone-launcher");
    writes.length = 0;
    await me.press(launcher$(PINNED));
    await me.see(isNew);
    await pause(250);
    assert.deepEqual(writes, ["POST /api/sessions"]);
    const made = await me.state<number>("conversationId");

    assert.deepEqual(await me.state("pinned"), [made]);

    // Reset view in the real menu of the row, by finger: Archive in the title is the app's own again, and leads Home.
    await me.press(one$(".topbar-back"));
    await me.press(me.row$(source), { menu: true });
    await me.press(one$(".sheet-reset"));
    await me.see(`${item$("Archive")} && !${one$(".sheet-reset")}`);
    await me.press(one$('.sheet-head [aria-label="Close"]'));
    await me.go(source);
    await me.draft("Today draft");
    await me.title();
    await me.see(`${item$("Archive")} && !${item$(NEXT)}`);
    await me.press(item$("Archive"));
    await me.at(null);
    await me.press(notice$("Archived"));
    await me.at(source);

    // ── A computer, by mouse and keys ────────────────────────────────────────
    await page.setViewport(DESKTOP);
    await enter(page, app.config.ownerToken, source);
    await waitForModules(page, "session-next", "pocket-sessions", "pocket-topbar");
    me = person(page, false);
    await me.choose("ext:session-next:next");
    await me.draft("Today draft");
    await archives("row, by mouse", async () => {
        await me.press(me.row$(source), { menu: true });
        await me.press(item$(NEXT));
    });
    await archives("title, by mouse, pressed twice", async () => {
        await me.title();
        await me.shot("wide-title");
        await me.press(item$(NEXT), { twice: true });
    });
    await archives("launcher, by keys", async () => {
        await me.launch("archive session");
        await me.see(launcher$("Archive, then next"));
        assert.equal(await me.chosen(), NEXT);
        await me.shot("wide-launcher");
        await me.tab.press("Enter");
    });
    assert.deepEqual(
        landed,
        [
            "title, by finger",
            "row, by mouse",
            "title, by mouse, pressed twice",
            "launcher, by keys",
        ].map((from) => `${from}: POST /api/sessions/${source}`),
    );

    // A script's click does nothing, nor does a press on a row that the app no longer has: its menu went, or its choice.
    // The app draws in a microtask, before the row hears the press. Held here, so that the press is on the old row.
    await me.quiet();
    await page.evaluate(
        `window.realTask = queueMicrotask; window.late = () => { window.queueMicrotask = (draw) => setTimeout(draw, 100); };`,
    );
    writes.length = 0;
    await me.title();
    await page.evaluate(`${item$(NEXT)}.click()`);

    for (const change of [
        `(sheet) => store.set({ sheet: { ...sheet } })`,
        `() => views.setViewChoice('${CHOICE}', null)`,
    ]) {
        await me.see(item$(NEXT));
        await page.evaluate(
            `const { store } = await import('/store.js'); const views = await import('/view-choices.js');
            addEventListener('click', () => { late(); (${change})(store.state.sheet); }, { capture: true, once: true });`,
        );
        await me.press(item$(NEXT));
        await pause(200);
        await page.evaluate("window.queueMicrotask = realTask");
        await me.choose("ext:session-next:next");
        await me.back();
        assert.deepEqual(writes, [], change);
        assert.equal(await me.state("conversationId"), source);
        await me.title();
    }

    await me.back();

    // Away and back while the server works: archived once, and nothing moves. Undo restores it, and stays too.
    const commands = app.commands as unknown as Record<string, (...args: unknown[]) => unknown>;
    const update = commands.updateSession!.bind(app.commands);
    const gate = Promise.withResolvers<void>();
    let calls = 0;

    commands.updateSession = async (...args) => {
        calls++;
        await gate.promise;

        return update(...args);
    };

    await me.title();
    await me.press(item$(NEXT));
    await until(() => calls === 1, "the server has it");
    await me.go(Number(id));
    await me.go(source);
    gate.resolve();
    await until(() => archived(source), "archived");
    await me.see(notice$("Archived"));
    await me.at(source);
    await me.go(Number(id));
    await me.press(notice$("Archived"));
    await until(() => !archived(source), "restored");
    await me.at(Number(id));
    assert.equal(calls, 2);
    commands.updateSession = update;

    // `/new` alone is that action too. With a folder it is another, in the app's own words.
    await me.quiet();
    writes.length = 0;
    await me.type("/new ~/x");
    await me.see(
        `${one$(".command-hint")}?.innerText.includes('Start a new session in this folder')`,
    );
    await page.press("Meta+a");
    await page.evaluate(`${one$(box)}.select()`);
    await page.type(undefined, "/new");
    await me.see(`${one$(".command.on .command-description")}?.innerText === '${PINNED}'`);
    await me.shot("wide-new");
    await page.press("Enter");
    await me.see(
        `![${id}, ${made}].includes((await import('/store.js')).store.state.conversationId)`,
    );
    await pause(250);
    assert.deepEqual(writes, ["POST /api/sessions"]);
    const typed = await me.state<number>("conversationId");

    assert.deepEqual(await me.state("pinned"), [typed, made]);
    await me.go(Number(id));
    await me.draft("");

    // Fork, changed by another author: from the launcher it stays here, and says so. A name hides nothing in the title.
    await app.setExtensionEnabled(owner(app), "branch.ts", true);
    await waitForModules(page, "branch");
    await me.choose("ext:branch:branch");
    await me.go(source);
    const tidy = `${"Tidy ".repeat(8).trim()} | Archive`;

    await me.title();
    await me.see(item$(tidy));
    await me.shot("wide-long-name");
    await me.back();
    writes.length = 0;
    await me.launch("fork session");
    await me.see(launcher$("Branch off"));
    assert.equal(await me.chosen(), "Branch off | Fork, pinned, and stay here");
    await page.press("Enter");
    await me.see(notice$("Made a fork."));
    await me.at(source);
    assert.deepEqual(writes, [`POST /api/c/${source}/fork`]);
    assert.equal((await me.state<number[]>("pinned")).length, 3);
    await me.draft("Today draft");

    // One that breaks: the app's own, whole, from each place.
    await me.quiet();
    await app.setExtensionEnabled(owner(app), "broken.ts", true);
    await waitForModules(page, "broken");
    await me.choose("ext:broken:broken");

    /** The app's own words in the launcher, for each of the 3. */
    const stock = async () => {
        for (const label of ["Archive session", "Fork session", "New session here"]) {
            await me.launch(label);
            await me.see(launcher$(label));
            await me.back();
        }
    };

    await stock();
    await me.see(notice$("broken failed"));
    await me.title();
    await me.press(item$("Archive"));
    await me.at(null);
    await me.press(notice$("Archived"));
    await me.at(source);

    // Find opens from each of its ways, on the one sheet, with the words that came along.
    const finds = async (begin: () => Promise<void>, query = "") => {
        await begin();
        await me.see(
            `document.querySelectorAll('.find-input').length === 1 && ${one$(".find-input")}.value === '${query}'`,
        );
        await me.back();
    };

    const mod = (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true";

    await finds(() => me.press(one$(".find-toggle")));
    await finds(() => page.press(mod ? "Meta+f" : "Control+f"));
    await finds(async () => {
        await me.launch("Find in this session");
        await me.see(launcher$("Find in this session"));
        await page.press("Enter");
    });
    await finds(async () => {
        await me.press(one$(".title-open"));
        await me.press(one$('.nav-menu [data-place="find"]'));
    });
    await me.go(Number(id));
    await finds(async () => {
        await me.type("/find ready");
        await page.press("Enter");
    }, "ready");

    // A guest: the app's own, from the title and the launcher, and none of the owner's code.
    const { token } = app.config.addUser("Greta", "guest");
    const tab = await browsers.open(2, { viewport: DESKTOP });

    await enter(tab, token, source);
    await waitForModules(tab, "pocket-sessions", "pocket-topbar");
    me = person(tab, false);
    assert.deepEqual(
        await me.read(
            `(await import('/store.js')).store.state.server.ui.map(({ module }) => module).filter((each) => ['session-next', 'branch', 'broken', 'pocket-session-menu'].includes(each))`,
        ),
        [],
    );
    await stock();
    writes.length = 0;
    await me.title();
    await me.press(item$("Archive"));
    await me.at(null);
    await until(() => archived(source), "archived by the guest");
    await me.press(notice$("Archived"));
    await me.at(source);
    assert.deepEqual(writes, Array(2).fill(`POST /api/sessions/${source}`));

    assert.deepEqual(
        [page, tab].flatMap((each) =>
            each.logs().filter(({ level, text }) => level === "error" && !text.includes("broken")),
        ),
        [],
    );
});
