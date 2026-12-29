// The boards, the work bar, a session's links and the peek tiles are views of modules. In a real Chromium: another
// module takes their place with the public API alone; a broken one falls back and comes back fixed in the open tab; and
// with the providers off, plain rows still open, answer and stop the work. The draft and the transcript stay throughout.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    offerSubagents,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import ts from "typescript";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
    timeout: 240_000,
};
const wide = { width: 1440, height: 900, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const folder = join(root, "data", "extensions");
const draft = "Keep the unsent words";
const editor = ".pane .composer textarea";
const MINE = {
    running: "ext:mine:running",
    subagents: "ext:mine:subagents",
    work: "ext:mine:work",
    links: "ext:mine:links",
    peeks: "ext:mine:peeks",
};

/** An ordinary drop-in: it imports nothing, and knows only what a view gets. `broken` throws until it is fixed. */
const mine = (broken: boolean) => `export default function setup(pocket) {
    const { h } = pocket;
    const frozen = (value) => value === null || typeof value !== 'object' ||
        (Object.isFrozen(value) && Object.values(value).every(frozen));
    const check = (model, actions, parts) => {
        if (!frozen(model) || !Object.isFrozen(actions) || !Object.isFrozen(parts)) throw new Error('not frozen');
        if (JSON.stringify(model) === undefined) throw new Error('not plain');
    };
    const button = (name, run) => h('button', { class: 'my-' + name, onClick: run }, name);
    const row = (key, id, ...rest) => h('div', { key, class: 'my-row', 'data-peek': id }, rest);

    pocket.contribute('running', { id: 'running', title: 'My running', component: ({ model, actions, parts }) => {
        check(model, actions, parts);
        return h('div', { class: 'my-running' }, h('button', { class: 'my-close', onClick: actions.close }, 'Back'),
            model.rows.map((each) => row(each.id, each.id, button('open', () => actions.open(each.id)), each.title,
                each.run?.busy && model.steer && button('stop', () => actions.stop(each.id)),
                model.asking?.session === each.id && h(parts.Question))));
    } });
    pocket.contribute('running', { id: 'broken', title: 'Broken', component: () => {
        if (${broken}) throw new Error('my mistake');
        return h('div', { class: 'my-fixed' }, 'Fixed');
    } });
    pocket.contribute('subagents', { id: 'subagents', title: 'My subagents', component: ({ model, actions, parts }) => {
        check(model, actions, parts);
        return h('div', { class: 'my-subagents' }, model.sessions.flatMap((session) => session.agents.map((agent) =>
            row(agent.id, agent.id, agent.name + ' ' + agent.state, button('open', () => actions.open(agent.id))))));
    } });
    pocket.contribute('work', { id: 'work', title: 'My work', component: ({ model, actions, parts }) => {
        check(model, actions, parts);
        return h('div', { class: 'my-work' }, model.items.map((item) => row(item.key, item.id,
            button('open', () => actions.open(item.key)), item.title + ' ' + item.state,
            item.call && h(parts['call:' + item.key]), item.call && h(parts['answer:' + item.key]),
            item.stoppable && model.steer && button('stop', () => actions.stop(item.key)),
            model.asking?.key === item.key && h(parts.Question))));
    } });
    pocket.contribute('links', { id: 'links', title: 'My links', component: ({ model, actions, parts }) => {
        check(model, actions, parts);
        return h('span', { class: 'my-links' }, model.lead && button('lead', actions.lead), String(model.linked));
    } });
    pocket.contribute('peeks', { id: 'peeks', title: 'My peeks', component: ({ model, actions, parts }) => {
        check(model, actions, parts);
        return h('div', { class: 'my-peeks ' + model.form }, model.tiles.map((tile) => row(tile.id, tile.id,
            button('open', () => actions.open(tile.id)), tile.title + ' ' + tile.status,
            tile.call && h(parts['call:' + tile.id]), tile.call && model.steer && h(parts['answer:' + tile.id]))));
    } });
    pocket.contribute('pocket-peeks.tile', { id: 'tile', title: 'My tile', component: ({ tile, BuiltIn }) =>
        h('div', { class: 'my-tile' }, h('i', null, tile.title), h(BuiltIn)) });
}`;

/** Words with HOLD keep Pi at work until it is stopped; HELPER starts a subagent that holds. */
const route: FauxResponseStep = (request, options) => {
    const { text, role } = lastText(request as never);

    if (role === "user" && text.includes("HELPER")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("subagent", {
                    action: "spawn",
                    name: "scout",
                    message: "HOLD and look around",
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (role === "user" && text.includes("HOLD")) {
        return new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () =>
                resolve(fauxAssistantMessage([fauxText("cut")], { stopReason: "aborted" })),
            );
        });
    }

    return fauxAssistantMessage([fauxText(`Answered: ${text.slice(0, 40)}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let lead: ConversationId;
let other: ConversationId;

const has = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

const read = async <T = unknown>(expression: string, on = page): Promise<T> =>
    JSON.parse(await on.evaluate(`return JSON.stringify(${expression})`)) as T;

const see = (expression: string, on = page) =>
    until(async () => await read<boolean>(`Boolean(${expression})`, on), expression, 20_000);

const click = (selector: string, on = page) => on.evaluate(`${has(selector)}.click()`);

/** A button by its words, in an element. */
const press = async (within: string, words: string, on = page) => {
    const button = `[...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((b) => b.innerText.trim() === ${JSON.stringify(words)} && !b.disabled)`;

    await see(button, on);
    await on.evaluate(`${button}.click()`);
};

const choose = (choices: Record<string, string>) =>
    page.evaluate(`(await import('/view-choices.js')).setViewChoices(${JSON.stringify(choices)})`);

const board = (name: string | false, on = page) =>
    on.evaluate(`(await import('/store.js')).store.set({ board: ${JSON.stringify(name)} })`);

const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

const go = async (id: ConversationId, on = page) => {
    await on.evaluate(`(await import('/store.js')).navigate(${id})`);
    await see(`${has('.pane [data-part="transcript"]')}?.textContent.length > 0`, on);
};

/** The words not sent, the transcript, and one of each. The page is never wider than the window. */
async function intact() {
    await see(`${has(editor)}?.value === ${JSON.stringify(draft)}`);
    assert.match(
        await read<string>(`${has('.pane [data-part="transcript"]')}.textContent`),
        /Answered: Lead the team/,
    );
    assert.deepEqual(
        await read(
            `[${JSON.stringify(editor)}, '[data-part="transcript"]'].map((s) => document.querySelectorAll(s).length)`,
        ),
        [1, 1],
    );
    assert.ok(await read("innerWidth >= document.documentElement.scrollWidth"), "no sideways page");
}

/** The stock providers in a wide window, whatever a test before this one left. */
async function fresh() {
    await turn("pocket-running.ts", true);
    await turn("pocket-peeks.ts", true);
    await page.setViewport(wide);
    await board(false);
    await choose({});
    await go(lead);
    await page.evaluate(`(await import('/theme.js')).setPrefs({ peeks: true })`);
}

let calls = 0;

async function worker(title: string) {
    const { session } = await app.linkedSessions.start(
        lead,
        { title, message: "HOLD until stopped" },
        `boards-${title}`,
    );

    await until(() => app.isBusy(session), `${title} at work`);

    return session;
}

/** A call that waits in a session, as the guard asks. */
function ask(id: ConversationId, subject: string) {
    return app.approvals.request(
        {
            id: `call-${++calls}`,
            conversationId: id,
            taskId: calls as unknown as TaskId,
            tool: "bash",
            subject,
            reason: "pushes to a remote",
            createdAt: Date.now(),
        },
        context,
    );
}

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "mine.ts"),
        `/** Mine. */\nexport default (_, web) => { web.client("mine.js", { access: "view" }); };`,
    );
    writeFileSync(join(folder, "mine.js"), mine(true));
    app = await openApp(scriptedModel(route));
    offerSubagents(app);
    lead = await newSession(app);
    other = await newSession(app);
    await say(app, lead, "Lead the team");
    await turn("mine.ts", true);
    app.loader.watch();
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "boards-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${lead}`,
    );
    await see(has(editor));
    await page.type({ selector: editor }, draft);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the providers use the public API alone, and the app keeps none of their drawing", () => {
    for (const module of ["pocket-running", "pocket-peeks"]) {
        const at = new URL(`../src/server/extensions/${module}/`, import.meta.url);

        for (const file of readdirSync(at).filter((name) => name.endsWith(".js"))) {
            const source = readFileSync(new URL(file, at), "utf8");
            const imports = ts.preProcessFile(source, true, true).importedFiles;

            assert.ok(
                imports.every(({ fileName }) => /^\.\/[a-z]+\.js$/.test(fileName)),
                `${module}/${file} imports only its own files`,
            );
            // What a drop-in could not do either, or what must stay the app's.
            assert.doesNotMatch(
                source,
                /\b(?:fetch|EventSource|localStorage|BuiltIn)\b|\bstore\.|\/api\/|approve/,
                `${module}/${file}`,
            );
        }
    }

    const running = readFileSync(new URL("../web/running-board.js", import.meta.url), "utf8");
    const peeks = readFileSync(new URL("../web/peeks.js", import.meta.url), "utf8");

    assert.doesNotMatch(running, /rb-row|running-timeline|pocket-running["/]/);
    assert.doesNotMatch(peeks, /peek-tile|peek-head|pocket-peeks["/]/);
});

test(
    "another module replaces each one live, acts through the app, and a broken one recovers",
    real,
    async () => {
        const one = await worker("Count files");

        // Pi Pocket's own, as the person knows them.
        await see(`${has(".team-bar .agents-summary")} && ${has(".family-context button")}`);
        await page.evaluate(`(await import('/theme.js')).setPrefs({ peeks: true })`);
        await see(has(`.layout > .peeks .peek[data-peek="${one}"]`));
        await page.evaluate(`${has(editor)}.focus()`);
        await board("running");
        await see(has(`[data-part="running-board"] .rb-row[data-row="${one}"]`));
        assert.equal(await read(`${has(".board")}.contains(document.activeElement)`), true);
        await page.press("Escape");
        await see(`!${has(".board")}`);
        await intact();

        // One tile's drawing alone, from a point of the provider.
        await choose({ "pocket-peeks.tile": "ext:mine:tile" });
        await see(`${has(".peeks .my-tile i")} && ${has(".peeks .my-tile .peek")}`);

        // All five, in the open tab.
        await choose(MINE);
        await see(
            `${has(`.agents-bar .my-work .my-row[data-peek="${one}"]`)} && ${has(".family-context .my-links")} && ${has(`.peeks .my-peeks.column [data-peek="${one}"]`)}`,
        );
        assert.equal(await read(`${has(".agents-summary, .peek, .lead-route")}`), null);
        await intact();

        // A call: the app's own words and answer, in the module's tile.
        const asked = ask(one, "git push origin main");

        await press(`.my-peeks [data-peek="${one}"]`, "Allow");
        assert.deepEqual(await asked, { allow: true, by: owner(app).name });

        // A long one cannot be allowed from a tile, whoever draws it.
        const long = ask(one, `git push ${"x".repeat(200)}`);

        await see(`${has(`.my-work [data-peek="${one}"] .team-acts`)}?.innerText.includes("Open")`);
        assert.doesNotMatch(
            await read<string>(`${has(`.my-work [data-peek="${one}"] .team-acts`)}.innerText`),
            /Allow/,
        );
        await press(`.my-work [data-peek="${one}"]`, "Deny");
        assert.equal((await long).allow, false);

        // Stop: the module asks for it, the app asks the person.
        await click(`.my-work [data-peek="${one}"] .my-stop`);
        await see(has(`.my-work [data-peek="${one}"] .team-confirm`));
        assert.equal(app.isBusy(one), true);
        await press(".my-work .team-confirm", "Keep");
        await see(`!${has(".team-confirm")}`);
        assert.equal(app.isBusy(one), true);
        await click(`.my-work [data-peek="${one}"] .my-stop`);
        await press(".my-work .team-confirm", "Stop");
        await until(() => !app.isBusy(one), "the worker to stop");

        // The boards, with the app's way out: Esc, and the focus back where it was.
        const two = await worker("Read notes");

        await page.evaluate(`${has(editor)}.focus()`);
        await board("running");
        await see(has(`.my-running [data-peek="${two}"]`));
        assert.equal(await read(has(".rb-row")), null);
        await click(`.my-running [data-peek="${two}"] .my-stop`);
        await press(".my-running .models-confirm", "Stop");
        await until(() => !app.isBusy(two), "the second worker to stop");
        // While the question stands, Esc is its own.
        await see(`!${has(".models-confirm")}`);
        await page.press("Escape");
        await see(`!${has(".board")}`);

        await say(app, other, "HELPER please");
        await board("subagents");
        await see(`${has(".my-subagents .my-row")}?.innerText.includes("scout")`);
        await click(".my-subagents .my-open");
        await see(
            `!${has(".board")} && (await import('/store.js')).store.state.conversationId !== ${lead}`,
        );
        await go(lead);
        await intact();

        // Broken: Pi Pocket's own stands in. Fixed: it draws, in the same tab, with no reload.
        await page.evaluate("globalThis.sameTab = true");
        await choose({ ...MINE, running: "ext:mine:broken" });
        await board("running");
        await see(has('[data-part="running-board"] .rb-scroll'));
        assert.equal(await read(has(".my-running")), null);
        writeFileSync(join(folder, "mine.js"), mine(false));
        await see(has('[data-part="running-board"] .my-fixed'));
        assert.equal(await read("globalThis.sameTab"), true);
        await board(false);

        // The module goes: the stock ones are back at once. It comes back: so does the person's choice.
        await turn("mine.ts", false);
        await see(`${has(".peeks .peeks-list")} && !${has(".my-peeks")}`);
        await turn("mine.ts", true);
        await see(has(".peeks .my-peeks"));
        await choose({});
        await see(has(".peeks .peeks-list"));
        await intact();
    },
);

test(
    "with the providers off, plain rows open, answer and stop the work, and nothing else goes",
    real,
    async () => {
        await fresh();
        const one = await worker("Sort photos");

        await see(
            `${has(".team-bar .agents-summary")} && ${has(`.peeks .peek[data-peek="${one}"]`)}`,
        );
        await turn("pocket-running.ts", false);
        await see(
            `${has(`.agents-bar .plain-row[data-peek="${one}"]`)} && !${has(".agents-summary")}`,
        );
        // The other provider, the box, the list and the bar are as they were.
        await see(`${has(".peeks .peek")} && ${has(".sidebar .session-row")} && ${has(".topbar")}`);
        await see(`${has(".family-context button")}?.innerText.includes("Linked sessions")`);
        await intact();

        await turn("pocket-peeks.ts", false);
        await see(`${has(`.peeks .plain-row[data-peek="${one}"]`)} && !${has(".peek")}`);

        const asked = ask(one, "git push origin main");

        await press(`.peeks .plain-row[data-peek="${one}"]`, "Allow");
        assert.equal((await asked).allow, true);

        // The boards open, name the work, and stop it after the same question.
        await board("running");
        await see(`${has(".board .plain-row")}`);
        await page.press("Escape");
        await see(`!${has(".board")}`);
        await board("subagents");
        await see(`${has(".board .plain-row")}?.innerText.includes("scout")`);
        await press(".board", "Stop");
        await until(
            () => !app.sessions().some((each) => (each.subagents?.working ?? 0) > 0),
            "the subagent to stop",
        );
        await board(false);
        await press(`.agents-bar .plain-row[data-peek="${one}"]`, "Stop");
        await press(".agents-bar .team-confirm", "Stop");
        await until(() => !app.isBusy(one), "the worker to stop");

        // Its saved history opens, and on a phone the page is no wider than the window.
        await page.setViewport(phone);
        await board("running");
        await see(has(".board.phone"));
        assert.ok(await read("innerWidth >= document.documentElement.scrollWidth"));
        await board(false);
        await go(one);
        assert.match(
            await read<string>(`${has('.pane [data-part="transcript"]')}.textContent`),
            /HOLD until stopped/,
        );
        await see(`${has(".family-context button")}?.innerText.includes("Lead: ")`);
        await go(lead);
        await page.setViewport(wide);

        await turn("pocket-running.ts", true);
        await turn("pocket-peeks.ts", true);
        await see(`${has(".peeks .peeks-list")} && ${has(".family-context .linked-word")}`);
        await intact();
    },
);

test(
    "a viewer and a phone: the same providers, only what they may see, and no way to act",
    real,
    async () => {
        await fresh();
        const one = await worker("Viewer can see");
        const hidden = await worker("Viewer cannot see");
        const { token } = app.config.addUser("Sam", "viewer", [String(lead), String(one)]);
        const viewer = await browsers.open(2);

        await viewer.setViewport(phone);
        await viewer.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${lead}`);
        await see(has(".team-bar .agents-summary"), viewer);
        await click(".team-bar .agents-summary", viewer);
        await see(has(`.team-bar .team-row[data-peek="${one}"]`), viewer);
        assert.equal(await read(has(`[data-peek="${hidden}"]`), viewer), null);
        assert.equal(
            await read(`document.querySelectorAll('.team-bar .team-stop').length`, viewer),
            0,
        );
        await viewer.evaluate(`(await import('/theme.js')).setPrefs({ peeks: true })`);
        await see(has(`.peek-strip .peek[data-peek="${one}"]`), viewer);

        void ask(one, "git push origin main");
        await see(has(`.peek-strip .peek[data-peek="${one}"] .peek-ask`), viewer);
        assert.doesNotMatch(
            await read<string>(`${has(`.peek-strip .peek[data-peek="${one}"]`)}.innerText`, viewer),
            /Allow|Deny/,
        );
        await board("running", viewer);
        await see(has(`.board.phone .rb-row[data-row="${one}"]`), viewer);
        assert.equal(await read(has(`.rb-row[data-row="${hidden}"]`), viewer), null);
        assert.ok(await read("innerWidth >= document.documentElement.scrollWidth", viewer));
        await viewer.press("Escape");
        await see(`!${has(".board")}`, viewer);

        // The owner's phone: the strip, a call answered on it, and a board with no sideways page.
        await page.setViewport(phone);
        await see(has(`.peek-strip .peek[data-peek="${one}"] .peek-ask`));
        await press(`.peek-strip .peek[data-peek="${one}"]`, "Deny");
        await see(`!${has(".peek-strip .peek-ask")}`);

        for (const name of ["running", "subagents"]) {
            await board(name);
            await see(has(`.board.phone[data-part="${name}-board"]`));
            assert.ok(await read("innerWidth >= document.documentElement.scrollWidth"), name);
            await page.press("Escape");
            await see(`!${has(".board")}`);
        }
    },
);
