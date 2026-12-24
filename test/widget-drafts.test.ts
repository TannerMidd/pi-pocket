/**
 * What a person typed into a widget and nothing saved, when its page ends and another one starts: a sleep, its own
 * window, a new version, a reload of the widget and of the app, and a second window. It never writes shared data by
 * itself, never hides newer data, and is never lost without a word (`thing-frame.ts`, "Drafts").
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium-based browser" : false };

/**
 * Three fields that save themselves: at once, after an `await`, and a moment later. `deaf`: this one did not save yet.
 * `execCommand` types as a person does: the browser marks its event as trusted, which no other script can.
 */
const page = (words: string, box = "add") => `<!doctype html><p>${words}</p>
<textarea id="note"></textarea><input id="${box}"><div id="rich" contenteditable></div>
<script>
    let deaf = false, heard = 0;
    const $ = (id) => document.getElementById(id);
    pi.state.watch((state) => { if ($("note").value !== (state.note ?? "")) $("note").value = state.note ?? ""; });
    $("note").oninput = () => { heard++; if (!deaf) pi.state.change((draft) => { draft.note = $("note").value; }); };
    $("${box}").oninput = async () => { await null; if (!deaf) pi.state.change((draft) => { draft.add = $("${box}").value; }); };
    let timer;
    $("rich").oninput = () => {
        clearTimeout(timer);
        if (!deaf) timer = setTimeout(() => pi.state.change((draft) => { draft.rich = $("rich").textContent; }), 100);
    };
    addEventListener("message", ({ data, ports: [port] }) => {
        if (data.type !== undefined) {
            deaf = data.deaf === true;
            $(data.into).focus();
            document.execCommand("selectAll");
            document.execCommand("insertText", false, data.type);
        }
        if (data.blur) document.activeElement.blur();
        port.postMessage({ words: document.querySelector("p").textContent, heard, note: $("note").value,
            add: $("${box}").value, rich: $("rich").textContent, state: pi.state.value });
    });
</script>`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: ReturnType<typeof createServer>;
let browsers: Browsers;
let base: string;
let session: number;

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "widget-drafts-")),
        load: async () => undefined,
        save: () => {},
    });
    session = await newSession(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    if (!real.skip) {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }

    cleanUp();
});

type Seen = { words: string; heard: number; note: string; add: string; rich: string };

/** One browser window with the app, and what a test does in it. */
async function open(tab: BrowserPage) {
    const start = async () => {
        await tab.navigate(`${base}/s/${session}`);
        await until(
            async () =>
                (await tab.evaluate(`return !!document.querySelector(".composer")`)) === "true",
            "the app",
        );
        await tab.evaluate(`window.layer = await import("/widget-target.js"); return 1`);
    };

    await tab.setViewport(VIEWPORTS.desktop);
    await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await start();
    await tab.evaluate(
        `for (const { id } of layer.widgets().widgets) layer.closeWidget(id); return 1`,
    );

    const box = (id: string) => `.widget-box[data-id="${id}"]`;
    const is = async (code: string) =>
        (await tab.evaluate(`return String(!!(${code}))`)) === "true";

    const self = {
        start,
        is,
        layer: (code: string) => tab.evaluate(`${code}; return 1`),
        ready: (id: string) =>
            until(
                () => is(`document.querySelector('${box(id)} .widget-frame[data-ready]')`),
                "the widget's page",
            ),
        /** Do something in the widget's page, and see what it shows then. */
        ask: async (id: string, what: object = {}): Promise<Seen> =>
            JSON.parse(
                await tab.evaluate(`return await new Promise((resolve, reject) => {
                    const { port1, port2 } = new MessageChannel();
                    const frames = document.querySelectorAll('${box(id)} .widget-frame[data-ready]');
                    port1.onmessage = ({ data }) => resolve(JSON.stringify(data));
                    setTimeout(reject, 3000, new Error("The page did not answer"));
                    frames[frames.length - 1].contentWindow.postMessage(${JSON.stringify(what)}, "*", [port2]);
                })`),
            ) as Seen,
        /** The quiet line with the person's text, or "". */
        line: (id: string) =>
            tab.evaluate(
                `return document.querySelector('${box(id)} .widget-aside')?.textContent ?? ""`,
            ),
        press: (id: string, label: string) =>
            tab.evaluate(
                `[...document.querySelectorAll('${box(id)} button')].find((each) => each.textContent.trim() === ${JSON.stringify(label)}).click(); return 1`,
            ),
    };

    return self;
}

type Window = Awaited<ReturnType<typeof open>>;

const make = async (name: string) =>
    (await app.things.create(owner(app), { name, html: page("one") })).thing.id as string;
const stored = async (id: string) =>
    (await app.things.getState(owner(app), id)) as { revision: number; value: { note?: string } };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (id: string, note: string) =>
    app.things.changeState(owner(app), id, { ops: [["s", ["note"], note]] });

/** Ways for a page to end and another one to start. `between` runs when a change of someone else would come. */
const PATHS: Record<
    string,
    (view: Window, id: string, between: () => Promise<unknown>) => Promise<void>
> = {
    "a sleep": async (view, id, between) => {
        const others: string[] = [];

        for (let at = 0; at < 10; at++) {
            others.push(await make(`Other ${at}`));
        }

        // Each one is seen for a moment, so this widget is the one that nobody looked at for longest.
        await view.layer(`layer.foldWidget("${id}", true)`);

        for (const other of others) {
            await view.layer(`layer.openWidget("${other}", null, { place: "bottom" })`);
            await pause(60);
        }

        await until(
            () => view.is(`!document.querySelector('.widget-box[data-id="${id}"] .widget-page')`),
            "the sleep",
        );
        await between();
        await view.layer(
            `for (const id of ${JSON.stringify(others)}) layer.closeWidget(id); layer.foldWidget("${id}", false)`,
        );
    },
    "a new version": async (view, id, between) => {
        await between();
        await app.things.writeVersion(owner(app), id, { html: page("two") });
        await until(
            async () => (await view.ask(id).catch(() => null))?.words === "two",
            "the new version",
        );
    },
    "a reload of the widget": async (view, id, between) => {
        await between();
        await view.layer(
            `window.old = document.querySelector('.widget-box[data-id="${id}"] .widget-frame'); document.querySelector('.widget-box[data-id="${id}"] .widget-do [aria-label=More]').click()`,
        );
        await until(() => view.is(`document.querySelector(".widget-moves")`), "the menu");
        await view.layer(
            `[...document.querySelectorAll(".widget-moves button")].find((each) => each.textContent === "Reload").click()`,
        );
        await until(() => view.is(`!window.old.isConnected`), "the old page's end");
    },
    "a reload of the app": async (view, _id, between) => {
        await between();
        await view.start();
    },
};

for (const [name, path] of Object.entries(PATHS)) {
    test(
        `${name}: shared data that somebody changed stays, and nothing is written`,
        real,
        async () => {
            const id = await make(name);
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            // The page wrote A into the field itself: that is no text of the person.
            assert.equal((await view.ask(id)).note, "A");
            await path(view, id, () => write(id, "B"));
            await view.ready(id);
            await until(async () => (await view.ask(id)).note === "B", "the newer note");
            await pause(400);

            const { revision, value } = await stored(id);

            assert.deepEqual([revision, value.note], [2, "B"]);
            assert.equal((await view.ask(id)).heard, 0);
            assert.equal(await view.line(id), "");
        },
    );

    test(
        `${name}: a draft comes back when nobody changed the data, and is not written by itself`,
        real,
        async () => {
            const id = await make(name);
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            await view.ask(id, { into: "add", type: "milk", deaf: true });
            await view.ask(id, { into: "rich", type: "bold plan", deaf: true });
            await view.ask(id, { into: "note", type: "A and more", deaf: true });
            await pause(150);
            await path(view, id, async () => {});
            await view.ready(id);
            await until(async () => (await view.ask(id)).note === "A and more", "the draft");
            await pause(400);

            const seen = await view.ask(id);

            assert.deepEqual([seen.add, seen.rich], ["milk", "bold plan"]);
            assert.deepEqual((await stored(id)).revision, 1);
            assert.equal(await view.line(id), "");
            // The person goes on: now it is saved, once and whole.
            await view.ask(id, { into: "note", type: "A and more words" });
            await until(
                async () => (await stored(id)).value.note === "A and more words",
                "the save",
            );
        },
    );

    test(
        `${name}: a draft that newer data keeps out waits in one line, and goes back when asked`,
        real,
        async () => {
            const id = await make(name);
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await view.ask(id, { blur: true });
            await pause(150);
            await path(view, id, () => write(id, "B"));
            await view.ready(id);
            await until(async () => (await view.line(id)) === "Not saved: mine", "the line");
            assert.equal((await view.ask(id)).note, "B");
            assert.deepEqual((await stored(id)).revision, 2);

            await view.press(id, "Put back");
            await until(async () => (await stored(id)).value.note === "mine", "the person's text");
            await until(async () => (await view.line(id)) === "", "the end of the line");
            assert.deepEqual((await stored(id)).revision, 3);
            assert.equal((await view.ask(id)).note, "mine");
        },
    );
}

test("its own window and back: the same rules, and the draft goes both ways", real, async () => {
    const id = await make("Window");
    const tab = await browsers.open(1);
    const view = await open(tab);
    // The window is a frame here: this browser gives a test no window of its own, and the layer only needs its document.
    const windows = `window.open = () => {
        const frame = document.body.appendChild(document.createElement("iframe"));
        const win = frame.contentWindow;
        Object.defineProperty(window, "child", { value: win, configurable: true });
        win.close = () => { win.dispatchEvent(new Event("pagehide")); frame.remove(); };
        return win;
    }; Object.defineProperty(window, "documentPictureInPicture", { value: undefined, configurable: true })`;
    const inside = async (what: object = {}) =>
        JSON.parse(
            await tab.evaluate(`return await new Promise((resolve, reject) => {
                const { port1, port2 } = new MessageChannel();
                port1.onmessage = ({ data }) => resolve(JSON.stringify(data));
                setTimeout(reject, 3000, new Error("The page did not answer"));
                child.document.querySelector(".widget-frame[data-ready]").contentWindow.postMessage(${JSON.stringify(what)}, "*", [port2]);
            })`),
        ) as Seen;
    const line = () =>
        tab.evaluate(
            `return window.child.document.querySelector(".widget-aside")?.textContent ?? ""`,
        );

    const detach = async () => {
        await view.layer(
            `document.querySelector('.widget-box[data-id="${id}"] .widget-do button:nth-child(2)').click()`,
        );
        await until(
            () => view.is(`window.child?.document.querySelector(".widget-frame[data-ready]")`),
            "the window",
        );
    };

    await write(id, "A");
    await view.layer(windows);
    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await view.ask(id, { into: "note", type: "mine", deaf: true });
    await detach();
    await until(async () => (await inside()).note === "mine", "the draft in the window");
    await pause(300);
    assert.equal((await stored(id)).revision, 1);

    // Somebody else writes while it is there: their note shows, and the text waits beside it, also after the way back.
    await write(id, "B");
    await until(async () => (await line()) === "Not saved: mine", "the line in the window");
    assert.equal((await inside()).note, "B");
    await view.layer(`child.document.querySelector(".widget-back button").click()`);
    await view.ready(id);
    await until(async () => (await view.line(id)) === "Not saved: mine", "the line in the app");
    assert.deepEqual([(await view.ask(id)).note, (await stored(id)).revision], ["B", 2]);
    await view.press(id, "Put back");
    await until(async () => (await stored(id)).value.note === "mine", "the person's text");
});

test("two windows: each keeps its own text, and neither writes over the other", real, async () => {
    const id = await make("Two");
    const one = await open(await browsers.open(1));
    const two = await open(await browsers.open(2));

    await write(id, "A");

    for (const view of [one, two]) {
        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
    }

    await one.ask(id, { into: "note", type: "first window", deaf: true });
    await one.ask(id, { into: "add", type: "milk", deaf: true });
    await two.ask(id, { into: "note", type: "second window" });
    await until(async () => (await one.line(id)) === "Not saved: first window", "the line");

    const seen = await one.ask(id);

    // What nothing drew over stays where it was typed.
    assert.deepEqual([seen.note, seen.add], ["second window", "milk"]);
    assert.equal(await two.line(id), "");
    assert.deepEqual((await stored(id)).revision, 2);
});

test("a new version without the field gives the text to copy", real, async () => {
    const id = await make("Gone");
    const view = await open(await browsers.open(1));

    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await view.ask(id, { into: "add", type: "milk", deaf: true });
    await pause(150);
    await app.things.writeVersion(owner(app), id, { html: page("two", "other") });
    await until(async () => (await view.line(id)) === "Not saved: milk", "the line");
    assert.ok(
        await view.is(
            `[...document.querySelectorAll(".widget-ask button")].some((each) => each.textContent.trim() === "Copy")`,
        ),
    );
});
