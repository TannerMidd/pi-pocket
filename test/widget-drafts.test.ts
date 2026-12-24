/**
 * What a person typed into a widget and nothing saved, when its page ends and another one starts: a sleep, its own
 * window, a new version, a reload of the widget and of the app, and a second window. It never writes shared data by
 * itself, never hides newer data, and is never lost without a word (`thing-frame.ts`, "Drafts").
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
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
 * A widget's frame is a process of its own, and a browser without a window gives that process no click and no focus. In
 * the page's process it gets both, as in a browser that a person uses.
 */
function browserWithFocus() {
    const found = findBrowser();

    if (found === undefined || process.platform === "win32") {
        return;
    }

    const path = join(root, "browser-with-focus.sh");

    writeFileSync(
        path,
        `#!/bin/sh\nexec "${found}" "$@" --disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,IsolateSandboxedIframes\n`,
        { mode: 0o755 },
    );
    process.env.PI_POCKET_BROWSER = path;
}

/**
 * Three fields that save themselves: at once, after an `await`, and a moment later. `deaf`: this one did not save yet.
 * `execCommand` types as a person does: the browser marks its event as trusted, which no other script can.
 */
const page = (words: string, box = "add") => `<!doctype html><p>${words}</p>
<textarea id="note"></textarea><input id="${box}"><div id="rich" contenteditable>&nbsp;</div>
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
        const at = data.into && $(data.into).getBoundingClientRect();
        if (data.deaf !== undefined || data.type !== undefined) deaf = data.deaf === true;
        if (data.type !== undefined) {
            document.execCommand("selectAll");
            document.execCommand("insertText", false, data.type);
        }
        if (data.blur) document.activeElement.blur();
        port.postMessage({ words: document.querySelector("p").textContent, heard, note: $("note").value,
            add: $("${box}").value, rich: $("rich").textContent, state: pi.state.value,
            at: at && [at.x + at.width / 2, at.y + at.height / 2], active: document.hasFocus() && document.activeElement.id });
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

    browserWithFocus();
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

type Seen = {
    words: string;
    heard: number;
    note: string;
    add: string;
    rich: string;
    at?: [number, number];
    active?: string | false;
};
type Doing = { into?: string; type?: string; deaf?: boolean; blur?: boolean };

/** The same page with savers of its own: some look at the field, and some come a while after the typing. */
const SAVES = [1000, 3100, 10_000];
const saving = (words: string) =>
    page(words).replace(
        "</script>",
        `const save = (text) => deaf || text === (pi.state.value?.note ?? "") || pi.state.change((draft) => { draft.note = text; }).catch(() => {});
        for (const ms of ${JSON.stringify(SAVES)}) {
            setInterval(() => save($("note").value), ms);
            $("note").addEventListener("input", () => { const text = $("note").value; setTimeout(save, ms, text); });
        }</script>`,
    );

/** Do something in the page of the frame `at` (code for its selector) of `doc`. To type, the person clicks there first. */
async function talk(tab: BrowserPage, at: string, what: Doing, doc = "document"): Promise<Seen> {
    const tell = async (message: Doing) =>
        JSON.parse(
            await tab.evaluate(`return await new Promise((resolve, reject) => {
                const { port1, port2 } = new MessageChannel();
                const frames = ${doc}.querySelectorAll(${at});
                port1.onmessage = ({ data }) => resolve(JSON.stringify(data));
                setTimeout(reject, 3000, new Error("The page did not answer"));
                frames[frames.length - 1].contentWindow.postMessage(${JSON.stringify(message)}, "*", [port2]);
            })`),
        ) as Seen;

    if (what.type !== undefined) {
        const { at: point } = await tell({ into: what.into! });
        const { x, y } = JSON.parse(
            await tab.evaluate(`const outer = ${doc}.defaultView.frameElement?.getBoundingClientRect() ?? { x: 0, y: 0 };
                const frames = ${doc}.querySelectorAll(${at});
                const { x, y } = frames[frames.length - 1].getBoundingClientRect();
                return JSON.stringify({ x: outer.x + x, y: outer.y + y })`),
        ) as { x: number; y: number };

        await tab.input([{ type: "click", x: x + point![0], y: y + point![1] }]);
        await until(async () => (await tell({})).active === what.into, "the focus in the field");
    }

    return tell(what);
}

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
        ask: (id: string, what: Doing = {}) =>
            talk(tab, `'${box(id)} .widget-frame[data-ready]'`, what),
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

const make = async (name: string, html = page("one")) =>
    (await app.things.create(owner(app), { name, html })).thing.id as string;
const stored = async (id: string) =>
    (await app.things.getState(owner(app), id)) as {
        revision: number;
        value: { note?: string; add?: string; rich?: string };
    };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (id: string, note: string) =>
    app.things.changeState(owner(app), id, { ops: [["s", ["note"], note]] });

/** Ways for a page to end and another one to start. `between` runs when a change of someone else would come. */
const PATHS: Record<
    string,
    (
        view: Window,
        id: string,
        between: () => Promise<unknown>,
        next?: (words: string) => string,
    ) => Promise<void>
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
    "a new version": async (view, id, between, next = page) => {
        await between();
        await app.things.writeVersion(owner(app), id, { html: next("two") });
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

            // It stands in the field, and the page has heard nothing: the line says so.
            assert.deepEqual([seen.add, seen.rich, seen.heard], ["milk", "bold plan", 0]);
            assert.equal((await stored(id)).revision, 1);
            assert.match(await view.line(id), /^Not saved: [^]*A and more/);
            await view.press(id, "Put back");
            await until(async () => {
                const { value } = await stored(id);

                return (
                    JSON.stringify([value.note, value.add, value.rich]) ===
                    '["A and more","milk","bold plan"]'
                );
            }, "the save");
            await until(async () => (await view.line(id)) === "", "the end of the line");
        },
    );

    test(
        `${name}: no saver of the page writes a waiting text, however late, also over a newer note`,
        real,
        async () => {
            const id = await make(name, saving("one"));
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await pause(150);
            await path(view, id, async () => {}, saving);
            await view.ready(id);
            await until(async () => (await view.ask(id)).note === "mine", "the draft");
            await pause(3500);
            assert.equal((await stored(id)).revision, 1);
            await write(id, "B");
            await until(async () => (await view.ask(id)).note === "B", "the newer note");
            await pause(SAVES.at(-1)! + 500);
            assert.deepEqual(
                [(await stored(id)).revision, (await stored(id)).value.note],
                [2, "B"],
            );
            assert.equal(await view.line(id), "Not saved: mine");
        },
    );

    test(
        `${name}: the person types on in a text that was put back, and that saves it`,
        real,
        async () => {
            const id = await make(name, saving("one"));
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await pause(150);
            await path(view, id, async () => {}, saving);
            await view.ready(id);
            await until(async () => (await view.line(id)) === "Not saved: mine", "the line");
            await view.ask(id, { into: "note", type: "mine and more" });
            await until(async () => (await stored(id)).value.note === "mine and more", "the save");
            await until(async () => (await view.line(id)) === "", "the end of the line");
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

// The window is a frame here: this browser gives a test no window of its own, and the layer only needs its document.
const WINDOWS = `window.open = () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.style = "position:fixed;inset:0 auto auto 0;width:400px;height:400px;z-index:99";
    const win = frame.contentWindow;
    Object.defineProperty(window, "child", { value: win, configurable: true });
    win.close = () => { win.dispatchEvent(new Event("pagehide")); frame.remove(); };
    return win;
}; Object.defineProperty(window, "documentPictureInPicture", { value: undefined, configurable: true })`;

test("its own window and back: the same rules, and the draft goes both ways", real, async () => {
    const id = await make("Window", saving("one"));
    const tab = await browsers.open(1);
    const view = await open(tab);
    const inside = (what: Doing = {}) =>
        talk(tab, `".widget-frame[data-ready]"`, what, "window.child.document");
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
    await view.layer(WINDOWS);
    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await view.ask(id, { into: "note", type: "mine", deaf: true });
    await detach();
    await until(async () => (await inside()).note === "mine", "the draft in the window");
    await pause(3500);
    assert.equal((await stored(id)).revision, 1);

    // Somebody else writes while it is there: their note shows, and the text waits beside it, also after the way back.
    await write(id, "B");
    await until(async () => (await line()) === "Not saved: mine", "the line in the window");
    assert.equal((await inside()).note, "B");
    await pause(SAVES.at(-1)! + 500);
    assert.deepEqual([(await stored(id)).revision, (await stored(id)).value.note], [2, "B"]);
    await view.layer(`child.document.querySelector(".widget-back button").click()`);
    await view.ready(id);
    await until(async () => (await view.line(id)) === "Not saved: mine", "the line in the app");
    assert.deepEqual([(await view.ask(id)).note, (await stored(id)).revision], ["B", 2]);
    await view.press(id, "Put back");
    await until(async () => (await stored(id)).value.note === "mine", "the person's text");
});

test("its own window closes: the last words come along, also the newest", real, async () => {
    const id = await make("Closing");
    const tab = await browsers.open(1);
    const view = await open(tab);

    await view.layer(WINDOWS);
    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await view.layer(
        `document.querySelector('.widget-box[data-id="${id}"] .widget-do button:nth-child(2)').click()`,
    );
    await until(
        () => view.is(`window.child?.document.querySelector(".widget-frame[data-ready]")`),
        "the window",
    );
    // Long enough for the snapshot that the app makes each second.
    await pause(1300);

    for (const words of ["first", "first and last words"]) {
        await talk(
            tab,
            `".widget-frame[data-ready]"`,
            { into: "note", type: words, deaf: true },
            "window.child.document",
        );
    }

    await view.layer(`window.child.close()`);
    await view.ready(id);
    await until(async () => (await view.ask(id)).note === "first and last words", "the last words");
    assert.equal(await view.line(id), "Not saved: first and last words");
});

test("a save that fails keeps the text, through the rollback and a reload", real, async () => {
    const id = await make("Refused");
    const view = await open(await browsers.open(1));

    await write(id, "A");
    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await view.layer(`const send = window.fetch.bind(window);
        window.fetch = (url, init) => String(url).endsWith("/state") && init?.method === "POST"
            ? Promise.resolve(Response.json({ error: "Try again" }, { status: 503 })) : send(url, init)`);
    await view.ask(id, { into: "note", type: "mine" });
    await until(async () => (await view.ask(id)).note === "A", "the old note");
    await until(async () => (await view.line(id)) === "Not saved: mine", "the line");
    await view.start();
    await view.ready(id);
    await until(async () => (await view.line(id)) === "Not saved: mine", "the line again");
    assert.equal((await stored(id)).value.note, "A");
    await view.press(id, "Put back");
    await until(async () => (await stored(id)).value.note === "mine", "the person's text");
});

test(
    "a widget that the person closed offers their text again; one that is gone keeps nothing",
    real,
    async () => {
        const id = await make("Closed");
        const view = await open(await browsers.open(1));
        const kept = `Object.keys(sessionStorage).some((key) => key.includes("${id}"))`;

        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
        await view.ask(id, { into: "note", type: "mine", deaf: true });
        await view.layer(`layer.closeWidget("${id}")`);
        await until(
            () => view.is(`!document.querySelector(".widget-box")`),
            "the end of the widget",
        );
        assert.ok(await view.is(kept));
        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
        await until(async () => (await view.line(id)) === "Not saved: mine", "the line");
        assert.equal((await view.ask(id)).note, "mine");

        await app.things.remove(owner(app), id);
        await until(
            () => view.is(`!document.querySelector(".widget-box")`),
            "the end of the widget",
        );
        await until(() => view.is(`!(${kept})`), "nothing kept");
    },
);

test(
    "a click in the widget saves its form; the line drops a text that nobody wants",
    real,
    async () => {
        const form = `<button id="go" style="position:fixed;inset:auto 0 0 auto">Go</button><script>
        document.getElementById("go").onclick = () => pi.state.change((draft) => { draft.note = document.getElementById("note").value; });</script>`;
        const id = await make("Form", page("one") + form);
        const tab = await browsers.open(1);
        const view = await open(tab);

        await write(id, "A");

        const again = async (words: string) => {
            await view.ask(id, { into: "note", type: words, deaf: true });
            await pause(150);
            await view.start();
            await view.ready(id);
            await until(async () => (await view.line(id)) === `Not saved: ${words}`, "the line");
        };

        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
        await again("mine");
        const { x, y } = JSON.parse(
            await tab.evaluate(
                `const { right, bottom } = document.querySelector(".widget-frame[data-ready]").getBoundingClientRect(); return JSON.stringify({ x: right - 12, y: bottom - 10 })`,
            ),
        ) as { x: number; y: number };

        await tab.input([{ type: "click", x, y }]);
        await until(async () => (await stored(id)).value.note === "mine", "the save of the click");
        await until(async () => (await view.line(id)) === "", "the end of the line");

        await again("not this");
        await view.layer(
            `document.querySelector(".widget-ask [aria-label='Drop this text']").click()`,
        );
        await until(async () => (await view.ask(id)).note === "mine", "the saved note");
        await until(async () => (await view.line(id)) === "", "the end of the line");
        assert.equal((await stored(id)).value.note, "mine");
    },
);

/** It saves nothing more while it waits for a save, and has no `finally`. */
const BUSY = `let busy = false;
    const asked = [];
    const save = async () => {
        const text = $("note").value;
        if (deaf || busy || text === (pi.state.value?.note ?? "")) return;
        busy = true;
        asked.push(text);
        await pi.state.change((draft) => { draft.note = text; });
        busy = false;
        asked.push("done");
        document.querySelector("p").textContent = asked.slice(0, 2).join();
    };
    $("note").oninput = () => setTimeout(save, 300);
    setInterval(save, 500);
</script>`;

for (const newer of [false, true]) {
    test(
        `a widget that waits for its save goes on after a restart, ${newer ? "with" : "without"} newer data`,
        real,
        async () => {
            const id = await make("Busy", page("one").replace("</script>", BUSY));
            const view = await open(await browsers.open(1));

            await write(id, "A");
            await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
            await view.ready(id);
            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await pause(150);
            await view.start();
            await view.ready(id);
            await until(async () => (await view.line(id)) === "Not saved: mine", "the line");
            // Its timer asked for a save that nobody clicked for: that ends, and saves nothing.
            await until(
                async () => (await view.ask(id)).words === "mine,done",
                "the end of the save",
            );

            if (newer) {
                await write(id, "B");
                await until(async () => (await view.ask(id)).note === "B", "the newer note");
            }

            await pause(1500);
            assert.equal((await stored(id)).value.note, newer ? "B" : "A");

            for (const words of ["mine again", "and again"]) {
                await view.ask(id, { into: "note", type: words });
                await until(async () => (await stored(id)).value.note === words, "the save");
            }

            // A text that newer data put aside is there until the person says so.
            await until(
                async () => (await view.line(id)) === (newer ? "Not saved: mine" : ""),
                "the line",
            );
        },
    );
}

test("two windows: each keeps its own text, and neither writes over the other", real, async () => {
    const id = await make("Two", saving("one"));
    const one = await open(await browsers.open(1));
    const two = await open(await browsers.open(2));

    await write(id, "A");

    for (const view of [one, two]) {
        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
    }

    await one.ask(id, { into: "add", type: "milk", deaf: true });
    // Its own savers come 1, 3.1, and 10 seconds after this, when the other window has written.
    await one.ask(id, { into: "note", type: "first window", deaf: true });
    await one.ask(id, { blur: true });
    await two.ask(id, { into: "note", type: "second window" });
    await until(async () => (await one.line(id)) === "Not saved: first window", "the line");

    const seen = await one.ask(id);

    // What nothing drew over stays where it was typed.
    assert.deepEqual([seen.note, seen.add], ["second window", "milk"]);
    assert.equal(await two.line(id), "");
    await one.ask(id, { deaf: false });
    await pause(SAVES.at(-1)! + 500);
    assert.deepEqual(
        [(await stored(id)).revision, (await stored(id)).value.note],
        [2, "second window"],
    );
    assert.equal(await one.line(id), "Not saved: first window");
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
