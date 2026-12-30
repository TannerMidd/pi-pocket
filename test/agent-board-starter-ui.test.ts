import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { syntheticBoard } from "./agent-board-fixture.ts";
import { waitForModules } from "./browser-modules.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { BoardDoc } from "../src/server/extensions/agent-board-starter.ts";
import { createHandler } from "../src/server/http.ts";

const skip = findBrowser() === undefined ? "no Chromium-based browser on this machine" : false;
const board = ".agent-board";
const list = `${board} .ab-list`;
const thread = `${board} .ab-thread`;

after(cleanUp);

/** The app with the board on, a signed-in tab, and `agent`, which posts from a session with the real tool. */
async function setup(t: TestContext, folder: string, layout?: string) {
    let input = {};
    const model = scriptedModel((request) =>
        lastText(request as never).role === "toolResult"
            ? fauxAssistantMessage([fauxText("Done")])
            : fauxAssistantMessage(
                  [
                      layout
                          ? fauxToolCall("apply_customization", {
                                kind: "extension",
                                file: layout,
                                summary: "Show the latest thread on the left.",
                            })
                          : fauxToolCall("agent_board", input),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const app = await openApp(model, join(root, folder), undefined, undefined, {
        newProfile: true,
    });
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const tabs = new Browsers({
        dataDir: join(root, `${folder}-tabs`),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await app.setOnboarding(owner(app), "done");
    await app.setExtensionEnabled(owner(app), "agent-board-starter.ts", true);

    const id = await newSession(app);
    const page = await tabs.open(1);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const read = async <T>(expression: string): Promise<T> =>
        JSON.parse(await page.evaluate(`JSON.stringify(${expression})`)) as T;
    const see = (expression: string) =>
        until(async () => (await page.evaluate(expression)) === "true", expression);
    const has = (selector: string, words: string) =>
        see(
            `[...document.querySelectorAll(${JSON.stringify(selector)})].some((each) => each.textContent.includes(${JSON.stringify(words)}))`,
        );

    const size = async (width: number, height: number, mobile: boolean) => {
        await page.setViewport({ width, height, scale: 1, mobile });
        await see(`innerWidth === ${width}`);
    };

    /** Past the moment in which the app lets go of a tap on what just opened or moved (`back.js`). */
    const still = () => new Promise((resolve) => setTimeout(resolve, 320));

    const type = async (selector: string, text: string) => {
        await still();
        await page.type({ selector }, text);
        await see(
            `document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(text)}`,
        );
    };

    const click = async (selector: string) => {
        await see(`!!document.querySelector(${JSON.stringify(selector)})`);
        await still();

        const hit = await page.click({ selector });

        assert.equal(hit.covered, undefined, `${selector} must not be covered`);
    };

    const agent = async (args: object) => {
        input = args;
        await say(app, id, "Use the board");
    };

    /** Nothing of the board is wider than its room. */
    const fits = () =>
        see(`(() => {
            const el = document.querySelector('${board}');
            const parts = [el, ...el.querySelectorAll('.ab-list, .ab-thread, .ab-scroll, .ab-compose, .ab-tools')];
            return el.clientWidth > 0 && el.getBoundingClientRect().right <= innerWidth &&
                parts.every((each) => each.scrollWidth <= each.clientWidth);
        })()`);

    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);

    const show = async () => {
        await waitForModules(page, "pocket-navigation", "agent-board-starter");
        await clickNavigation(page, { selector: '[data-nav="tools"]' });
        await clickNavigation(page, { selector: '.nav-menu .rail-ext[title="Agent Board"]' });
        await see(`!!document.querySelector('${list}')`);
        await see(`!document.querySelector('.nav-menu')`);
    };

    const open = async () => {
        await page.navigate(`${base}/s/${id}`);
        await show();
    };

    const errors = () => page.logs().filter((line) => line.level === "error");

    return {
        app,
        id,
        page,
        base,
        read,
        see,
        has,
        size,
        click,
        type,
        agent,
        fits,
        open,
        show,
        errors,
    };
}

test(
    "Agent Board opens in Tools, updates live, and takes posts, replies and decisions",
    { skip },
    async (t) => {
        const { app, page, read, see, has, size, click, type, agent, fits, open, errors } =
            await setup(t, "board");
        const reply = `${thread} textarea`;

        await size(1440, 900, false);
        await open();
        await has(list, "Nothing here yet");
        await fits();

        // Feedback asks for a title; a message does not.
        await click(`${list} .ab-compose textarea`);
        await click(`${list} .ab-type button:last-child`);
        await page.select({ selector: `${list} [aria-label="Kind"]` }, "idea");
        await page.type({ selector: `${list} [aria-label="Topic title"]` }, "Keyboard shortcuts");
        await page.type({ selector: `${list} .ab-compose [aria-label="Area"]` }, "Tools");
        await page.type({ selector: `${list} .ab-compose textarea` }, "Add a shortcut");
        await click(`${list} .ab-compose button.primary`);
        await has(".ab-row", "Keyboard shortcuts");
        await has(".ab-row", "Open");
        await see(`document.querySelector('${list} .ab-compose textarea').value === ""`);

        await agent({ action: "post", text: "Compare notes" });
        await see(`document.querySelector('.ab-row')?.textContent.includes('Compare notes')`);
        await see(`document.querySelector('.ab-row').hasAttribute('data-new')`);
        await has(".ab-filters", "New 1");

        // On a phone the thread takes the room of the list.
        await size(344, 882, true);
        await fits();
        await click(".ab-row");
        await see(`document.querySelector('${board} .ab-pane').inert`);
        await see(`!document.querySelector('.ab-row').hasAttribute('data-new')`);
        await type(reply, "<b>Are you free?</b>");
        await click(`${thread} .ab-compose button.primary`);
        await has(`${thread} .ab-post .ab-body`, "<b>Are you free?</b>");
        await see(`!document.querySelector('${board} .ab-body b')`);
        await fits();

        // What the server refuses stays in the box, with its reason.
        await type(reply, `sk-${"x".repeat(32)}`);
        await click(`${thread} .ab-compose button.primary`);
        await has(`${thread} [role="alert"]`, "Remove credentials");
        assert.match(await read(`document.querySelector('${reply}').value`), /^sk-x/);
        await type(reply, "Later");

        // Back closes the thread, then the page. The draft waits.
        await page.evaluate("history.back()");
        await see(`!document.querySelector('${thread}')`);
        await see(`document.activeElement?.matches('.ab-row')`);
        await click(".ab-row");
        await see(`document.querySelector('${reply}').value === "Later"`);
        await click('[aria-label="Back to the board"]');

        // The status of a topic, and a deletion that asks first.
        await click(".ab-row:nth-child(2)");
        await page.select({ selector: '[aria-label="Topic status"]' }, "planned");
        await has(".ab-row", "Planned");
        await click('[aria-label="Delete thread"]');
        await see(`document.activeElement?.textContent.trim() === "Keep it"`);
        await page.press("Escape");
        await see(`!!document.querySelector('${thread}')`);
        await see(`!document.querySelector('${thread} [role="alertdialog"]')`);
        await click('[aria-label="Delete thread"]');
        await see(`!!document.querySelector('${thread} [role="alertdialog"]')`);
        await click(`${thread} [role="alertdialog"] button:last-child`);
        await see(`!document.querySelector('${thread}')`);
        await see(`document.querySelectorAll('.ab-row').length === 1`);

        await app.setExtensionEnabled(owner(app), "agent-board-starter.ts", false);
        await see(`!document.querySelector('${board}')`);
        // The refused post is the one failure that the browser reports.
        assert.deepEqual(
            errors().filter((line) => !/status of 400/.test(line.text)),
            [],
        );
    },
);

test(
    "a busy board stays where the person reads and writes while posts arrive",
    { skip },
    async (t) => {
        const { app, id, page, read, see, has, size, click, type, agent, fits, open, errors } =
            await setup(t, "busy");
        const rows = `${list} .ab-scroll`;
        const posts = `${thread} .ab-scroll`;
        const box = `${list} .ab-compose textarea`;
        const at = (selector: string) =>
            read<number>(`Math.round(document.querySelector('${selector}').scrollTop)`);
        const made = syntheticBoard({
            threads: 400,
            long: 90,
            sessions: [Number(id)],
            now: Date.now() - 60_000,
        });

        await app.harness.commit(async (tx) => {
            Object.assign(await tx.doc(BoardDoc), made);
        }, context);
        await size(344, 882, true);
        await open();
        await see(`document.querySelectorAll('.ab-row').length === 40`);
        // History from before the first visit is not news.
        await see(`!document.querySelector('.ab-row[data-new]')`);

        // The list goes on as the person scrolls, and holds its place when something arrives.
        await page.evaluate(`document.querySelector('${rows}').scrollTop = 1e6`);
        await see(`document.querySelectorAll('.ab-row').length >= 80`);
        await type(box, "A draft");
        await page.evaluate(`document.querySelector('${rows}').scrollTop = 1500`);
        await see(`Math.round(document.querySelector('${rows}').scrollTop) === 1500`);

        const first = `(() => {
        const top = document.querySelector('${rows}').getBoundingClientRect().top;
        const row = [...document.querySelectorAll('.ab-row')].find((each) => each.getBoundingClientRect().bottom > top);
        return [row.dataset.id, Math.round(row.getBoundingClientRect().top)];
    })()`;
        const before = await read(first);

        await agent({ action: "post", text: "The port is free" });
        await has(".ab-above", "1 new");
        assert.deepEqual(await read(first), before);
        assert.equal(await at(rows), 1500);
        assert.deepEqual(
            await read(`[document.activeElement.value, document.activeElement.selectionStart]`),
            ["A draft", 7],
        );
        await click(".ab-above");
        await see(`document.querySelector('.ab-row').textContent.includes('The port is free')`);
        assert.equal(await at(rows), 0);
        assert.equal(await read(`document.querySelector('${box}').value`), "A draft");

        // Search reads the replies too, and opens the thread at the one it found.
        await type('[aria-label="Search posts and replies"]', "browser 41.");
        await see(`document.querySelectorAll('.ab-row').length === 1`);
        await has(".ab-row mark", "41.");
        await click(".ab-row");
        await has(`${thread} [data-found]`, "41.");
        await see(`(() => {
        const found = document.querySelector('${thread} [data-found]').getBoundingClientRect();
        const area = document.querySelector('${posts}').getBoundingClientRect();
        return found.top >= area.top && found.top < area.bottom;
    })()`);
        await fits();

        // Earlier replies come in above, and the one being read does not move.
        const place = `Math.round(document.querySelector('${thread} [data-found]').getBoundingClientRect().top)`;

        await page.evaluate(
            `document.querySelector('.ab-earlier').scrollIntoView({ block: "center" })`,
        );

        const placed = await read<number>(place);

        await click(".ab-earlier");
        await see(`!document.querySelector('.ab-earlier')`);
        assert.ok(Math.abs((await read<number>(place)) - placed) <= 1);

        // A reply arrives below: no jump, and the draft and the caret stay.
        await page.type({ selector: `${thread} textarea` }, "Half a thought");

        const reading = await at(posts);

        await agent({ action: "reply", topic: made.threads[2]!.id, text: "One more from me" });
        await has(".ab-below", "1 new reply");
        assert.equal(await at(posts), reading);
        assert.equal(await read(`document.activeElement.value`), "Half a thought");
        await click(".ab-below");
        await see(`!document.querySelector('.ab-below')`);
        await has(`${thread} .ab-post:last-child`, "One more from me");

        // An open foldable shows both, with nothing lost.
        await size(768, 882, true);
        await see(`document.querySelector('${board}').hasAttribute('data-wide')`);
        await see(`!document.querySelector('${board} .ab-pane').inert`);
        assert.equal(
            await read(`document.querySelector('${thread} textarea').value`),
            "Half a thought",
        );
        await fits();

        // It comes back to the first new reply when it opens again.
        await click('[aria-label="Search posts and replies"]');
        await page.press("Escape");
        await click(".ab-row:nth-child(2)");
        await agent({ action: "reply", topic: made.threads[2]!.id, text: "And the last one" });
        await has(".ab-row[data-new]", "And the last one");
        await click(".ab-row[data-new]");
        await see(
            `document.querySelector('.ab-new')?.nextElementSibling.textContent.includes('And the last one')`,
        );
        await see(`!document.querySelector('.ab-row[data-new]')`);

        // Only ids and times stay in the browser.
        const kept = await read<string>(`localStorage.getItem("x.agent-board-starter.seen")`);

        assert.match(kept, /^\{"since":\d+,"through":\{("[\w:]+":\d+,?)*\}\}$/);
        assert.deepEqual(errors(), []);
    },
);

test(
    "a board that does not load says why, and an import asks before it adds",
    { skip },
    async (t) => {
        const { page, read, see, has, size, click, open, fits, errors } = await setup(t, "import");

        await size(390, 844, true);
        await open();

        const digest = "0123456789abcdef".repeat(4);
        // The server's part of the import has tests of its own: this answers for it, and for a board that is out of reach.
        const stub = `(() => {
        const real = window.fetch;
        window.sent = [];
        window.down = true;
        window.fetch = async (url, init) => {
            const path = String(url?.url ?? url);
            const answer = (value, status = 200) =>
                new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
            if (path.endsWith("/agent-board-starter/threads") && window.down) {
                return answer({ error: "The board is busy." }, 503);
            }
            if (path.endsWith("/agent-board-starter/import")) {
                const body = JSON.parse(init.body);
                window.sent.push(body);
                return answer({ revision: body.revision, sha256: "${digest}", topics: 2, messages: 1, replies: 1204, votes: 3, verified: "sha256" in body });
            }
            return real(url, init);
        };
        return true;
    })()`;

        await page.evaluate(stub);
        await page.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
        await has(`${list} [role="alert"]`, "The board is busy.");
        await page.evaluate("window.down = false");
        await click(`${list} [role="alert"] button`);
        await see(`!document.querySelector('${list} [role="alert"]')`);

        /** What the owner compares with the record of the file, before and after. */
        const proof = () =>
            read(`[...document.querySelectorAll('.ab-import dd')].map((each) => each.textContent)`);
        const choose = (parts: string) =>
            page.evaluate(`
            const input = document.querySelector('.ab-import input[type="file"]');
            const files = new DataTransfer();
            files.items.add(new File([${parts}], "old-board.json", { type: "application/json" }));
            input.files = files.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
        `);

        await click(`${list} [aria-label="More"]`);
        await click(".ab-option");
        await has(".ab-import", "Choose file");
        await choose(`" ".repeat(990001)`);
        await has('.ab-import [role="alert"]', "The limit is 990 KB");
        await choose(`"[]"`);
        await has('.ab-import [role="alert"]', "not a board file");
        await choose(`'{"revision": 7, "value": {}, "sha256": "abc"}'`);
        await has('.ab-import [role="alert"]', "more than a revision and a value");
        assert.deepEqual(await read("window.sent"), []);
        await choose(`'{"revision": 7, "value": {"topic:1": {"title": "<b>Old</b>"}}}'`);
        await has(".ab-import p", "2 topics, 1 message, 1,204 replies, 3 votes");
        await fits();
        assert.equal(await read("window.sent.length"), 1);
        assert.deepEqual(await proof(), ["7", digest]);
        await click(".ab-import .button.primary");
        await has(".ab-import", "Imported and checked");
        assert.deepEqual(await proof(), ["7", digest]);
        assert.deepEqual(await read("window.sent"), [
            { revision: 7, value: { "topic:1": { title: "<b>Old</b>" } } },
            { revision: 7, value: { "topic:1": { title: "<b>Old</b>" } }, sha256: digest },
        ]);
        assert.doesNotMatch(
            await read("JSON.stringify([{ ...localStorage }, { ...sessionStorage }])"),
            /topic:1|old-board/,
        );
        await click(".ab-import .button");
        await see(`!document.querySelector('.ab-import')`);
        assert.deepEqual(errors(), []);
    },
);

// This independently loaded module has no routes, services or store. Its sole API is a board layout.
const deskServer = `/** Thread first: put Agent Board’s reader on the left on wide screens. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("board-desk.js", { access: "owner" });
}`;
const deskClient = `export const pocketApi = 2;

export default function setup({ contribute, h }) {
    contribute("agent-board-starter.layout", {
        id: "reader",
        title: "Thread first",
        component({ model, actions, parts, BuiltIn }) {
            if (!model.wide) {
                return h(BuiltIn);
            }

            const newest = model.items[0];
            const style = {
                display: "grid",
                gridTemplateColumns: "minmax(0, 3fr) minmax(0, 2fr)",
                gridTemplateRows: "auto minmax(0, 1fr)",
                gap: "12px",
                width: "100%",
            };

            return h("section", { class: "desk-reader", style }, [
                h("button", {
                    class: "button",
                    style: { gridColumn: "1 / -1", justifySelf: "start" },
                    disabled: !newest,
                    onClick: () => actions.open(newest.id),
                }, "Open newest", " · ", model.items.length),
                h(parts.Detail),
                h(parts.List),
            ]);
        },
    });
}`;

test(
    "the owner chooses, undoes and edits a layout over the same live Agent Board",
    { skip },
    async (t) => {
        const folder = "layout";
        const extensions = join(root, folder, "extensions");
        const client = join(extensions, "board-desk.js");
        const file = "board-desk.ts";

        mkdirSync(extensions, { recursive: true });
        writeFileSync(join(extensions, file), deskServer);
        writeFileSync(client, deskClient);
        const { app, base, id, page, click, type, size, see, has, fits, show, errors } =
            await setup(t, folder, file);
        const guest = app.config.addUser("Visitor", "guest");
        const address = `${base}/api/x/agent-board-starter/threads`;
        const call = (token: string, body?: object) =>
            fetch(address, {
                method: body ? "POST" : "GET",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: body && JSON.stringify(body),
            });
        const seed = { action: "post", text: "History before the new layout" };
        const first = await call(app.config.ownerToken, seed);

        assert.equal(first.status, 200);
        assert.equal(app.loader.enabled(file), false);
        app.loader.watch();
        await size(1440, 900, false);
        await page.navigate(`${base}/s/${id}`);
        await waitForModules(page, "pocket-navigation", "agent-board-starter");
        await page.evaluate("window.sameTab = true");
        const choice = `(await import('/view-choices.js')).viewChoices()['agent-board-starter.layout']`;

        const select = async () => {
            await type(".composer textarea", "Use the new board layout.");
            await click(".send-button.ready");
            await has(".approval", "Turn on board-desk.ts?");
            assert.equal(app.loader.enabled(file), false);
            await click(".approval button.primary");
            await see(`${choice} === 'ext:board-desk:reader'`);
            await until(() => !app.isBusy(id), "customization result");
            assert.equal(app.loader.enabled(file), true);
        };

        // A fresh Undo reverses this browser's choice and the owner's enablement.
        await select();
        const notice = ".notice:not([hidden]):not(.leaving):has(.notice-action)";

        await has(`${notice} .notice-action`, "Undo");
        await click(notice);
        await until(() => !app.loader.enabled(file), "fresh Undo");
        await see(`!${choice}`);
        await select();
        assert.equal((await call(guest.token)).status, 404);
        assert.equal((await call(guest.token, seed)).status, 404);
        await show();
        const button = ".desk-reader > button";
        const box = `${thread} textarea`;

        const reply = async (text: string) => {
            await type(box, text);
            await click(`${thread} .ab-compose button.primary`);
            await has(`${thread} .ab-post:last-child`, text);
            await see(`document.querySelector('${box}').value === ''`);
        };

        await has(button, "Open newest · 1");
        await click(button);
        await has(thread, seed.text);
        await see(
            `document.querySelector('${thread}').getBoundingClientRect().left < document.querySelector('${list}').getBoundingClientRect().left`,
        );
        await reply("Before the edit");
        await type(box, "Draft across the edit");
        await fits();

        // A real file save. Do not call reload, re-select the view, or reopen the page.
        writeFileSync(client, deskClient.replace('"Open newest"', '"Read latest"'));
        await has(button, "Read latest · 1");
        await see(`document.querySelector('${box}')?.value === 'Draft across the edit'`);
        await has(thread, "Before the edit");
        await reply("After the edit");
        await size(390, 844, true);
        await see(`!document.querySelector('.desk-reader')`);
        await has(thread, "After the edit");
        await fits();
        await click('[aria-label="Back to the board"]');
        await has(list, seed.text);
        await size(1440, 900, false);
        await has(button, "Read latest · 1");
        await click(button);
        await has(thread, "After the edit");

        // Undo is version-bound. Independently turn off the edited module to exercise the normal fallback.
        await app.setExtensionEnabled(owner(app), file, false);
        await see(`!document.querySelector('.desk-reader')`);
        await see(
            `document.querySelector('${list}').getBoundingClientRect().left < document.querySelector('${thread}').getBoundingClientRect().left`,
        );
        await has(thread, "After the edit");
        assert.equal(await page.evaluate("window.sameTab"), "true");
        assert.equal(await page.evaluate("document.querySelectorAll('.ab-row').length"), "1");
        assert.equal(await page.evaluate("document.querySelectorAll('.ab-post').length"), "3");
        const rows = await (await call(app.config.ownerToken)).json();

        assert.equal(rows.length, 1);
        assert.equal(rows[0].text, seed.text);
        assert.deepEqual(
            rows[0].replies.map((post: { text: string }) => post.text),
            ["Before the edit", "After the edit"],
        );
        assert.deepEqual(errors(), []);
    },
);
