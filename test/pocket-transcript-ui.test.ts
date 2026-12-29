// The conversation's module: it stands on what any module gets, a person can replace each part of it, and the app's own
// plain page, approvals, place and focus are there without it.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import ts from "typescript";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
// @ts-expect-error A browser file, with no types.
import * as words from "../src/server/extensions/pocket-transcript/words.js";

const shipped = join(import.meta.dirname, "../src/server/extensions/pocket-transcript");
const WIDE = { width: 1280, height: 860, scale: 1, mobile: false };
const PHONE = { width: 390, height: 844, scale: 2, mobile: true };
const real = { skip: findBrowser() === undefined ? "no Chromium" : false };

after(cleanUp);

test("the conversation's module imports only its own files, and the app does not import it", () => {
    const files = readdirSync(shipped).filter((file) => file.endsWith(".js"));

    for (const file of files) {
        const code = readFileSync(join(shipped, file), "utf8");
        const { importedFiles } = ts.preProcessFile(code, true, true);

        for (const { fileName } of importedFiles) {
            assert.ok(files.includes(fileName.replace("./", "")), `${file} imports ${fileName}`);
        }

        assert.doesNotMatch(code, /\b(?:openSheet|fetch|localStorage|pocket\.api)\b/, file);
    }

    for (const file of ["", "-messages", "-entries", "-shared", "-views"]) {
        const code = readFileSync(join(import.meta.dirname, `../web/transcript${file}.js`), "utf8");

        assert.doesNotMatch(code, /(?:from|import\()\s*["'][^"']*pocket-transcript/);
    }
});

test("a message's words fall into code, files and widgets, and lose nothing", () => {
    const id = "thg_12345678-1234-1234-1234-123456789012";

    assert.deepEqual(words.codeParts("a `b` c\n```js\nx > 1\n```\nd ``e ` f`` `open"), [
        { text: "a " },
        { code: "b" },
        { text: " c" },
        { block: "x > 1", lang: "js" },
        { text: "d " },
        { code: "e ` f" },
        { text: " `open" },
    ]);
    assert.deepEqual(words.namedParts(`See @src/a.ts, @"my b.md" @sam [Clock](/?widget=${id})!`), [
        { text: "See " },
        { text: "@src/a.ts", file: "src/a.ts" },
        { text: ", " },
        { text: '@"my b.md"', file: "my b.md" },
        { text: " @sam " },
        { text: "Clock", widget: id },
        { text: "!" },
    ]);
});

const MINE = `export default (pocket) => {
    const { h, useMemo } = pocket;
    globalThis.drawn = {};
    const count = (name) => { drawn[name] = (drawn[name] ?? 0) + 1; };
    const add = (slot, id, component) => pocket.view({ slot, id, title: id, component });

    // A page of its own, from the rows' facts and mounts alone.
    add("conversation", "rows", ({ model, actions, parts }) => {
        globalThis.page = { model, actions };
        return h("section", { id: "mine" }, model.items.map((item) =>
            h("div", { key: item.key, id: item.anchor ?? undefined, "data-kind": item.kind }, h(parts[item.key]))));
    });
    // It never draws its part again by itself.
    add("conversation", "kept", ({ parts }) => useMemo(() => h("section", { id: "kept" }, h(parts.Transcript)), []));
    add("conversation", "whole", ({ BuiltIn }) => useMemo(() => h("section", { id: "whole" }, h(BuiltIn)), []));
    add("conversation", "blind", ({ model }) => h("p", { id: "blind" }, model.rows.length));
    add("conversation", "bad", () => { throw new Error("no page today"); });
    add("message", "message", ({ model, parts }) => {
        count("m" + model.id);
        globalThis.message = model;
        return h("div", { class: "counted" }, h(parts.Header), h(parts.Body));
    });
    add("turn", "turn", ({ model, actions, parts }) => {
        count("t" + (model.id ?? "live"));
        globalThis.turn = { model, actions };
        return h("div", { class: "counted" }, h(parts.Text), h(parts.Actions));
    });
    pocket.contribute("pocket-transcript.text", { id: "text", title: "Counted words",
        component: ({ text, BuiltIn }) => { count("w:" + text.slice(0, 12)); return h("i", { class: "own-words" }, h(BuiltIn)); } });
};`;

async function start(t: { after: (run: () => Promise<void>) => void }) {
    const drop = join(root, "data", "extensions");

    mkdirSync(drop, { recursive: true });
    writeFileSync(join(drop, "mine.ts"), `export default (_, web) => { web.client("mine.js"); };`);
    writeFileSync(join(drop, "mine.js"), MINE);
    // The shipped files as they are, under another name.
    copyFileSync(`${shipped}.ts`, join(drop, "copy.ts"));
    cpSync(shipped, join(drop, "pocket-transcript"), { recursive: true });

    const app = await openApp(
        scriptedModel(() =>
            fauxAssistantMessage([fauxText(`Fine. ${"All stops are open. ".repeat(60)}`)]),
        ),
    );
    const id = await newSession(app);

    await say(app, id, "Look at @src/app.ts and `code`");

    for (let round = 0; round < 6; round++) {
        await say(app, id, `Round ${round}`);
    }

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers: Browsers[] = [];

    t.after(async () => {
        for (const each of browsers) {
            await each.closeAll({ final: true });
        }

        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    /** A browser of its own, signed in with `token`. */
    const open = async (token: string) => {
        const mine = new Browsers({
            dataDir: join(root, `browser-${browsers.length}`),
            load: async () => undefined,
            save: () => {},
        });

        browsers.push(mine);

        const page = await mine.open(1);
        const read = async <T>(script: string) =>
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify((await (async () => { ${script} })()) ?? null)`,
                ),
            ) as T;
        const see = (expression: string) =>
            until(
                () => read<boolean>(`return Boolean(${expression})`).catch(() => false),
                expression,
                10_000,
            );

        await page.setViewport(WIDE);
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await page.navigate(`${base}/s/${id}`);

        return { page, read, see };
    };

    return { app, base, drop, id, open };
}

const PLUGIN = 'document.querySelector(".transcript > .user-row > .prompt[title]")';
const PLAIN = `document.querySelector(".transcript > .user-row > .prompt") && !${PLUGIN}`;
/** What the rows show, without what a draw leaves behind. */
const MARKUP = `
    const copy = document.querySelector(".transcript").cloneNode(true);
    for (const each of copy.querySelectorAll("*")) {
        each.removeAttribute("data-arrived");
        each.removeAttribute("data-reply-arrive");
        each.classList.remove("sent", "enter");
    }
    return copy.innerHTML;`;

test(
    "each part of the conversation can be a person's own, kept parts stay fresh, and only what changed draws again",
    real,
    async (t) => {
        const { app, id, open } = await start(t);
        const { page, read, see } = await open(app.config.ownerToken);
        const choose = (views: Record<string, string>) =>
            page.evaluate(
                `(await import("/view-choices.js")).setViewChoices(${JSON.stringify(views)})`,
            );

        await see(PLUGIN);
        assert.equal(
            await read(`return (await import("/views.js")).hasView("conversation")`),
            false,
        );
        await app.setExtensionEnabled(owner(app), "mine.ts", true);
        await see(`(await import("/views.js")).viewOptions("conversation").length === 5`);
        assert.equal(await read(`return document.querySelectorAll("#mine, .own-words").length`), 0);

        // A page from the facts alone: every row in its place once, with its anchor.
        await choose({
            conversation: "ext:mine:rows",
            message: "ext:mine:message",
            turn: "ext:mine:turn",
        });
        await see(
            `document.querySelectorAll("#mine > [data-kind=answer] .answer-actions").length === 7`,
        );
        assert.deepEqual(
            await read(
                `return [...new Set([...document.querySelectorAll("#mine > *")].map((each) => each.dataset.kind))]`,
            ),
            ["message", "answer"],
        );
        assert.ok(
            await read(`const { model } = globalThis.page;
                return [model, model.items, ...model.items].every(Object.isFrozen) &&
                    model.items.every((item) => !item.anchor || document.querySelectorAll("#" + item.anchor).length === 1)`),
        );
        assert.equal(await read(`return globalThis.page.model.part`), "Body");

        // Words that stream in draw their own row, and none of the others: not their views, and not what is in them.
        const stream = (text: string) =>
            page.evaluate(`
                const { store } = await import("/store.js");
                const blocks = [{ type: "text", text: ${JSON.stringify(text)} }];
                store.set(({ view }) => ({ view: { ...view, live: { ...view.live, busy: true, generation: { message: { blocks } } } } }));
                await new Promise((done) => setTimeout(done, 40));`);
        const settled = () =>
            read<Record<string, number>>(
                `return Object.fromEntries(Object.entries(drawn).filter(([name]) => name !== "tlive"))`,
            );

        const layouts: Record<string, string>[] = [
            { conversation: "ext:mine:rows", message: "ext:mine:message", turn: "ext:mine:turn" },
            // The shipped page and message, with the words alone replaced.
            { turn: "ext:mine:turn", "pocket-transcript.text": "ext:mine:text" },
        ];

        for (const views of layouts) {
            await choose(views);
            await stream("One");
            await page.evaluate("await new Promise((done) => setTimeout(done, 100))");

            const before = await settled();
            const live = await read<number>("return drawn.tlive");

            await stream("One two");
            await stream("One two three");
            assert.deepEqual(await settled(), before, JSON.stringify(views));
            assert.ok((await read<number>("return drawn.tlive")) >= live + 2);
            assert.equal(
                await read(
                    `return [...document.querySelectorAll(".transcript .counted .md")].at(-1).textContent.trim()`,
                ),
                "One two three",
            );
        }

        assert.ok(
            await read(
                `return Object.keys(drawn).some((name) => name.startsWith("w:Look at @src"))`,
            ),
        );
        assert.equal(
            await read(`return document.querySelector(".own-words .file-mention").textContent`),
            "@src/app.ts",
        );

        // A part or the whole page that a view keeps in a memo still gets what is new.
        for (const [view, frame] of [
            ["kept", "#kept"],
            ["whole", "#whole"],
        ]) {
            await choose({ conversation: `ext:mine:${view}` });
            await see(`document.querySelector("${frame} > .user-row .prompt[title]")`);
            await stream(`Kept in ${view}`);
            await see(`document.querySelector("${frame}").innerText.includes("Kept in ${view}")`);
            await stream(`Kept in ${view} and on`);
            await see(
                `document.querySelector("${frame}").innerText.includes("Kept in ${view} and on")`,
            );
            await page.evaluate(`document.querySelector("${frame} .answer-pin").click()`);
            await see(`document.querySelector('${frame} .answer-pin[aria-pressed="true"]')`);
            await page.evaluate(`document.querySelector('${frame} .answer-pin').click()`);
            await see(`!document.querySelector('${frame} .answer-pin[aria-pressed="true"]')`);
        }

        // Find goes to a row that a page left out; a page that throws gives way to the shipped one.
        await choose({ conversation: "ext:mine:blind" });
        await see(`document.querySelector("#blind") && !document.querySelector(".reply")`);

        const first = await read<number>(
            `return (await import("/store.js")).store.state.view.order[0]`,
        );

        await page.evaluate(`await (await import("/chat.js")).jumpToEntry(${first})`);
        await see(`document.querySelector("#entry-${first} .prompt[title]")`);
        await choose({ conversation: "ext:mine:bad" });
        await see(PLUGIN);
        await see(`!document.querySelector("#blind")`);

        // What a view gets of words that are not only words: names, never a path or what came from outside.
        await choose({ message: "ext:mine:message" });
        await page.evaluate(`
            const { store } = await import("/store.js");
            globalThis.kept = store.state.view;
            globalThis.drawn = {};
            const { view, me } = store.state;
            const entries = new Map(view.entries);
            const last = Math.max(...view.order);
            const add = (n, text) => entries.set(last + n, { kind: "user", id: last + n, text, images: 0, at: 1 });
            add(1, '<skill name="deploy" location="/private/skills/deploy/SKILL.md">\\nprivate steps\\n</skill>\\n\\nnow');
            add(2, '[via X hook] <webhook-payload name="x">\\nprivate payload\\n</webhook-payload>');
            store.set({ view: { ...view, live: { ...view.live, busy: false, generation: undefined }, entries,
                order: [...view.order, last + 1, last + 2], authors: { ...view.authors, [last + 1]: me.id } } });`);
        await see(`document.querySelector(".counted .skill-chip")`);

        const facts = await read<Record<string, unknown>>("return globalThis.message");

        assert.equal(facts.text, "/skill:deploy now");
        assert.doesNotMatch(JSON.stringify(facts), /private/);
        // The webhook's row is the shipped message, not this person's.
        await see(
            `[...document.querySelectorAll(".user-row")].at(-1).innerText.includes("private payload")`,
        );
        assert.equal(
            await read(
                `return [...document.querySelectorAll(".user-row")].at(-1).querySelector(".counted")`,
            ),
            null,
        );
        await page.evaluate(`(await import("/store.js")).store.set({ view: globalThis.kept })`);

        // Kept actions belong to the session that they were given for.
        await choose({ conversation: "ext:mine:rows", turn: "ext:mine:turn" });
        await see("globalThis.turn?.model.items.length > 0");

        const other = await newSession(app);

        await page.evaluate(`globalThis.stale = { page: globalThis.page.actions, turn: globalThis.turn.actions };
            globalThis.staleId = globalThis.page.model.rows[0].id;
            (await import("/store.js")).navigate(${Number(other)})`);
        await see(
            `document.querySelector(".composer textarea") && globalThis.page.model.conversationId === ${Number(other)}`,
        );
        await page.evaluate(
            `stale.page.open(staleId); stale.page.earlier(); stale.page.current(); stale.turn.open(); stale.turn.react("👍")`,
        );
        assert.equal(await read(`return (await import("/store.js")).store.state.sheet`), null);
        await page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);
        await see(`document.querySelectorAll("#mine .answer-actions").length === 7`);
        assert.equal(await read(`return document.querySelectorAll(".answer-reactions").length`), 0);
    },
);

test(
    "the shipped files as a drop-in: the same conversation, a live update in place, and a plain page without any",
    real,
    async (t) => {
        const { app, base, drop, id, open } = await start(t);
        const { page, read, see } = await open(app.config.ownerToken);
        const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
        const choose = (views: Record<string, string>) =>
            page.evaluate(
                `(await import("/view-choices.js")).setViewChoices(${JSON.stringify(views)})`,
            );
        const copy = {
            conversation: "ext:copy:page",
            message: "ext:copy:message",
            turn: "ext:copy:answer",
        };
        const edited = join(drop, "pocket-transcript", "message.js");
        const code = readFileSync(edited, "utf8");
        /** How far under the top of the view a row begins: the one there, or the one that was. */
        const place = (id?: string) =>
            read<{ id: string; at: number }>(`
                await new Promise((done) => setTimeout(done, 150));
                const top = document.querySelector(".scroller").getBoundingClientRect().top;
                const row = document.getElementById(${JSON.stringify(id ?? "")}) ??
                    [...document.querySelectorAll(".transcript > [id]")]
                        .find((each) => each.getBoundingClientRect().bottom > top + 1);
                return { id: row.id, at: Math.round(row.getBoundingClientRect().top - top) };`);

        const near = (now: { id: string; at: number }, was: { id: string; at: number }) => {
            assert.equal(now.id, was.id);
            assert.ok(Math.abs(now.at - was.at) <= 1, JSON.stringify({ now, was }));
        };

        await see(PLUGIN);
        await see(`document.querySelectorAll(".transcript .answer-actions").length === 7`);

        const markup = await read<string>(MARKUP);

        // Its name gives it nothing: it is off, then one more choice.
        await turn("copy.ts", true);
        await see(
            `(await import("/views.js")).viewOptions("conversation").some((each) => each.id === "ext:copy:page")`,
        );
        assert.equal(await read(`return (await import("/views.js")).hasView("message")`), false);
        await choose(copy);
        await see(`(await import("/views.js")).hasView("message") && ${PLUGIN}`);
        assert.equal(await read<string>(MARKUP), markup);

        // Reading back, with a draft, as each version comes and goes.
        await page.evaluate(`
            globalThis.box = document.querySelector(".composer textarea");
            box.value = "Unsent words";
            box.dispatchEvent(new Event("input", { bubbles: true }));
            const scroller = document.querySelector(".scroller");
            scroller.scrollTop = scroller.scrollHeight * 0.45;`);

        const was = await place();
        const focus = `[...document.querySelectorAll(".prompt")].find((each) => each.getBoundingClientRect().top > 0)`;

        await page.evaluate(
            `const at = ${focus}; globalThis.focusRow = at.parentElement.id; at.focus({ preventScroll: true })`,
        );
        writeFileSync(edited, code.replace("Edit, send again, or copy", "My message"));
        await app.loader.reload("copy.ts");
        await see(`document.querySelector('.prompt[title="My message"]')`);
        near(await place(was.id), was);
        assert.ok(
            await read(
                `return document.activeElement.matches(".prompt") && document.activeElement.parentElement.id === focusRow`,
            ),
        );

        // One that breaks as it draws leaves the shipped message; the next save is back.
        writeFileSync(
            edited,
            code.replace(
                "return function Message({ model, actions, parts }) {",
                "return function Message() { throw new Error('broken');",
            ),
        );
        await app.loader.reload("copy.ts");
        await see(`document.querySelector('.prompt[title="Edit, send again, or copy"]')`);
        near(await place(was.id), was);
        writeFileSync(edited, code.replace("Edit, send again, or copy", "My message"));
        await app.loader.reload("copy.ts");
        await see(`document.querySelector('.prompt[title="My message"]')`);

        // Alone, without the shipped one.
        await turn("pocket-transcript.ts", false);
        await see(
            `document.querySelector('.prompt[title="My message"]') && document.querySelector(".answer-actions .answer-pin")`,
        );
        near(await place(was.id), was);

        // With neither: every word is there, at the same place, and each message still leads to its sheet.
        await turn("copy.ts", false);
        await see(PLAIN);

        near(await place(was.id), was);
        assert.deepEqual(
            await read(`return [document.querySelectorAll(".transcript > .user-row[id]").length,
                document.querySelectorAll(".transcript > .reply[id] > .md").length,
                document.querySelectorAll(".transcript .answer-more").length]`),
            [7, 7, 7],
        );
        await page.evaluate(`${focus}.focus({ preventScroll: true })`);
        await page.press("Enter");
        await see(`(await import("/store.js")).store.state.sheet?.type === "message"`);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);

        // What the app keeps does not need a page: a failure, with its way on.
        await page.evaluate(`
            const { store } = await import("/store.js");
            const { view } = store.state;
            globalThis.kept = view;
            const last = view.order.at(-1);
            const entries = new Map(view.entries);
            entries.set(last, { ...entries.get(last), stopReason: "aborted" });
            store.set({ view: { ...view, entries } });`);
        await see(
            `document.querySelector(".transcript > .reply .stopped-end .turn-recovery button")`,
        );
        await page.evaluate(`(await import("/store.js")).store.set({ view: globalThis.kept })`);

        await choose({});
        await turn("pocket-transcript.ts", true);
        await see(PLUGIN);
        near(await place(was.id), was);
        assert.ok(await read(`return box.isConnected && box.value === "Unsent words"`));

        // New words follow at the bottom again, on a phone too.
        await page.setViewport(PHONE);
        await see(`document.querySelector(".topbar .jump")`);
        await page.evaluate(`document.querySelector(".topbar .jump").click()`);
        await say(app, id, "One more");
        await see(`document.querySelectorAll(".transcript > .reply").length === 8`);
        await see(
            `(() => { const s = document.querySelector(".scroller"); return s.scrollHeight - s.clientHeight - s.scrollTop < 2; })()`,
        );

        // Safe mode: the plain page, Find, and the way out.
        await page.navigate(`${base}/s/${id}?noext=1`);
        await see(PLAIN);

        const first = await read<number>(
            `return (await import("/store.js")).store.state.view.order[0]`,
        );

        assert.equal(
            await read(`return await (await import("/chat.js")).jumpToEntry(${first})`),
            true,
        );
        await see(`document.querySelector("#entry-${first}").getBoundingClientRect().top >= 0`);
        await page.evaluate(`(await import("/safe-mode.js")).leaveSafeMode()`);
        await see(PLUGIN);

        // Someone invited to this session gets the shipped page, and no drop-in.
        await turn("copy.ts", true);

        const guest = await open(app.config.addUser("Vic", "viewer", [String(id)]).token);

        await guest.see(PLUGIN);
        assert.equal(
            await guest.read(`return document.querySelectorAll(".transcript > .user-row").length`),
            8,
        );
        assert.ok(
            await guest.read(`const { store } = await import("/store.js");
                return store.state.server.ui.some((each) => each.module === "pocket-transcript") &&
                    !store.state.server.ui.some((each) => each.module === "copy")`),
        );
    },
);
