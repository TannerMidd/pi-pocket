/**
 * What a person typed into a widget and nothing saved, when its page ends and another one starts: a sleep, its own
 * window, a new version, a reload of the widget and of the app. The new page starts with the shared data only, whatever
 * savers it has, and the app offers the text in one line (`thing-frame.ts`, "Drafts").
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
    let drawn = "";
    pi.state.watch(({ note = "" }) => { if (note !== drawn) $("note").value = drawn = note; });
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
        if (data.other) pi.state.change((draft) => { draft.other = (draft.other ?? 0) + 1; });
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
type Doing = { into?: string; type?: string; deaf?: boolean; blur?: boolean; other?: boolean };

/** The same page with savers of its own, which look at the fields again and again and save what is new to them. */
const SAVES = [1000, 3100, 10_000];
const saving = (words: string) =>
    page(words).replace(
        "</script>",
        `const save = () => {
            const text = $("note").value, now = pi.state.value;
            if (deaf || !now || text === (now.note ?? "")) return;
            pi.state.change((draft) => { draft.note = text; draft.lines = text.split("\\n"); draft.loud = text.toUpperCase(); draft.size = text.length * 60; });
        };
        for (const ms of ${JSON.stringify(SAVES)}) {
            setInterval(save, ms);
            $("note").addEventListener("input", () => setTimeout(save, ms));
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
        // Again when the app moved the page meanwhile, as when a line comes over it.
        await until(async () => {
            const { at: point, active } = await tell({ into: what.into! });

            if (active === what.into) {
                return true;
            }

            const { x, y } = JSON.parse(
                await tab.evaluate(`const outer = ${doc}.defaultView.frameElement?.getBoundingClientRect() ?? { x: 0, y: 0 };
                const frames = ${doc}.querySelectorAll(${at});
                const { x, y } = frames[frames.length - 1].getBoundingClientRect();
                return JSON.stringify({ x: outer.x + x, y: outer.y + y })`),
            ) as { x: number; y: number };

            await tab.input([{ type: "click", x: x + point![0], y: y + point![1] }]);

            return (await tell({})).active === what.into;
        }, "the focus in the field");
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

const button = (label: string) =>
    `[...document.querySelectorAll(".widget-ask button")].some((each) => each.textContent.trim() === "${label}")`;
const revisionOf = async (id: string) => (await stored(id)).revision;
const has = (view: Window, id: string, note: string) =>
    until(async () => (await view.ask(id)).note === note, `the note ${note}`);
const lineIs = (view: Window, id: string, line: string) =>
    until(async () => (await view.line(id)) === line, `the line "${line}"`);

/** Open ten others, so that `id` is the widget that nobody looked at for longest. */
async function crowd(view: Window, id: string) {
    const others: string[] = [];

    for (let at = 0; at < 10; at++) {
        others.push(await make(`Other ${at}`));
    }

    await view.layer(`layer.foldWidget("${id}", true)`);

    for (const other of others) {
        await view.layer(`layer.openWidget("${other}", null, { place: "bottom" })`);
        await pause(60);
    }

    return () =>
        view.layer(
            `for (const id of ${JSON.stringify(others)}) layer.closeWidget(id); layer.foldWidget("${id}", false)`,
        );
}

const asleep = (id: string) =>
    `!document.querySelector('.widget-box[data-id="${id}"] .widget-page')`;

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
        await view.ask(id, { blur: true, deaf: true });

        const back = await crowd(view, id);

        await until(() => view.is(asleep(id)), "the sleep");
        await between();
        await back();
    },
    "a new version": async (view, id, between, next = page) => {
        await view.ask(id, { blur: true, deaf: true });
        await between();
        await app.things.writeVersion(owner(app), id, { html: next("two") });
        await until(async () => {
            const { words } = await view.ask(id).catch(() => ({ words: "" }));

            // It waits for the person when the page has a text that nothing saved.
            if (words === "one" && (await view.is(button("Show")))) {
                await view.press(id, "Show");
            }

            return words === "two";
        }, "the new version");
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

/** A widget with the note A, open at the right. */
async function begin(name: string, html = page("one")) {
    const id = await make(name, html);
    const tab = await browsers.open(1);
    const view = await open(tab);

    await write(id, "A");
    await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
    await view.ready(id);
    await has(view, id, "A");

    return { id, tab, view };
}

for (const [name, path] of Object.entries(PATHS)) {
    test(`${name}: what the page drew itself is no text of the person`, real, async () => {
        const { id, view } = await begin(name);

        await path(view, id, () => write(id, "B"));
        await view.ready(id);
        await has(view, id, "B");
        await pause(300);
        assert.equal((await stored(id)).value.note, "B");
        assert.equal((await view.ask(id)).heard, 0);
        assert.equal(await view.line(id), "");
    });

    // A page with a text that nothing saved does not sleep.
    if (name === "a sleep") {
        continue;
    }

    test(
        `${name}: the new page starts with the shared data, and "Put back" is an edit`,
        real,
        async () => {
            const { id, view } = await begin(name);

            await view.ask(id, { into: "add", type: "milk", deaf: true });
            await view.ask(id, { into: "rich", type: "bold plan", deaf: true });
            await view.ask(id, { into: "note", type: "A and more", deaf: true });
            await path(view, id, async () => {});
            await view.ready(id);
            await until(async () => (await view.line(id)) !== "", "the line");

            const revision = await revisionOf(id);

            await pause(400);
            const seen = await view.ask(id);

            assert.deepEqual([seen.note, seen.add, seen.heard], ["A", "", 0]);

            for (const text of ["milk", "bold plan", "A and more"]) {
                assert.ok((await view.line(id)).includes(text), text);
            }

            assert.equal(await revisionOf(id), revision);
            await view.press(id, "Put back");
            await until(async () => {
                const { value } = await stored(id);

                return (
                    JSON.stringify([value.note, value.add, value.rich]) ===
                    '["A and more","milk","bold plan"]'
                );
            }, "the save");
            await lineIs(view, id, "");
        },
    );

    test(
        `${name}: no saver of the page writes the text, however late; "Drop" only drops it`,
        real,
        async () => {
            const { id, view } = await begin(name, saving("one"));

            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await path(view, id, () => write(id, "B"), saving);
            await view.ready(id);
            await has(view, id, "B");
            await lineIs(view, id, "Not saved: mine");

            const revision = await revisionOf(id);

            await pause(SAVES.at(-1)! + 500);
            assert.equal(await view.line(id), "Not saved: mine");
            await view.press(id, "Drop");
            await lineIs(view, id, "");
            await pause(1500);
            assert.equal(await revisionOf(id), revision);
            assert.equal((await view.ask(id)).note, "B");
            await view.start();
            await view.ready(id);
            await has(view, id, "B");
            assert.equal(await view.line(id), "");
        },
    );

    test(`${name}: "Put back" goes over newer data, as the person asks for it`, real, async () => {
        const { id, view } = await begin(name, saving("one"));

        await view.ask(id, { into: "note", type: "mine", deaf: true });
        await path(view, id, () => write(id, "B"), saving);
        await view.ready(id);
        await has(view, id, "B");
        await lineIs(view, id, "Not saved: mine");
        await view.press(id, "Put back");
        await until(async () => (await stored(id)).value.note === "mine", "the person's text");
        await lineIs(view, id, "");
        assert.equal((await view.ask(id)).note, "mine");
    });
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

/** Give the widget its own window, and what a test does there. */
async function detach(tab: BrowserPage, view: Window, id: string) {
    await view.layer(WINDOWS);
    await view.layer(
        `document.querySelector('.widget-box[data-id="${id}"] .widget-do button:nth-child(2)').click()`,
    );
    await until(
        () => view.is(`window.child?.document.querySelector(".widget-frame[data-ready]")`),
        "the window",
    );

    return {
        ask: (what: Doing = {}) =>
            talk(tab, `".widget-frame[data-ready]"`, what, "window.child.document"),
        line: () =>
            tab.evaluate(
                `return window.child.document.querySelector(".widget-aside")?.textContent ?? ""`,
            ),
    };
}

test("its own window and back: the same rules both ways", real, async () => {
    const { id, tab, view } = await begin("Window", saving("one"));

    await view.ask(id, { into: "note", type: "mine", deaf: true });

    const win = await detach(tab, view, id);

    await until(async () => (await win.line()) === "Not saved: mine", "the line in the window");
    assert.equal((await win.ask()).note, "A");
    await write(id, "B");
    await until(async () => (await win.ask()).note === "B", "the newer note");
    await pause(SAVES.at(-1)! + 500);
    assert.deepEqual([await revisionOf(id), (await stored(id)).value.note], [2, "B"]);
    await view.layer(`child.document.querySelector(".widget-back button").click()`);
    await view.ready(id);
    await lineIs(view, id, "Not saved: mine");
    await has(view, id, "B");
    assert.equal(await revisionOf(id), 2);
    await view.press(id, "Put back");
    await until(async () => (await stored(id)).value.note === "mine", "the person's text");
});

test("its own window closes: the line has the last words, also the newest", real, async () => {
    const { id, tab, view } = await begin("Closing");
    const win = await detach(tab, view, id);

    // Long enough for the snapshot that the app makes each second.
    await pause(1300);

    for (const type of ["first", "first and last words"]) {
        await win.ask({ into: "note", type, deaf: true });
    }

    await view.layer(`window.child.close()`);
    await view.ready(id);
    await lineIs(view, id, "Not saved: first and last words");
    assert.equal(await revisionOf(id), 1);
});

test(
    "the line shows the newest text of a field, and Put back restores it; the older one comes after it",
    real,
    async () => {
        const { id, tab, view } = await begin("Order");

        await view.ask(id, { into: "note", type: "mine", deaf: true });

        const win = await detach(tab, view, id);

        await until(async () => (await win.line()) === "Not saved: mine", "the line in the window");
        await win.ask({ into: "note", type: "final words", deaf: true });
        await view.layer(`window.child.close()`);
        await view.ready(id);
        await lineIs(view, id, "Not saved: final words");
        assert.equal(await revisionOf(id), 1);

        for (const [text, line] of [
            ["final words", "Not saved: mine"],
            ["mine", ""],
        ] as const) {
            await view.press(id, "Put back");
            await until(async () => (await stored(id)).value.note === text, text);
            await lineIs(view, id, line);
            assert.equal((await view.ask(id)).note, text);
        }
    },
);

test(
    "Drop takes the newest text only, and a text that a newer one starts with is not offered",
    real,
    async () => {
        const { id, view } = await begin("Newest");

        for (const type of ["old", "old words", "new"]) {
            await view.ask(id, { into: "note", type, deaf: true });
            await view.start();
            await view.ready(id);
            await lineIs(view, id, `Not saved: ${type}`);
        }

        await view.ask(id, { into: "add", type: "milk", deaf: true });
        await view.start();
        await view.ready(id);
        await lineIs(view, id, "Not saved: new\n\nmilk");

        for (const line of ["Not saved: old words", ""]) {
            await view.press(id, "Drop");
            await lineIs(view, id, line);
        }

        assert.deepEqual([await revisionOf(id), (await view.ask(id)).note], [1, "A"]);
    },
);

/** It draws every field at each change, also over what the person types: at once, or a moment later. */
const drawsAll = (how: string) => (words: string) =>
    page(words).replace(
        "let timer;",
        `const draw = ({ note = "", add = "" }) => { $("note").value = note; $("add").value = add; };
        pi.state.watch((state) => { ${how} });
        let timer;`,
    );
const DRAWS = {
    "keeps its fields": page,
    "draws all at once": drawsAll("draw(state);"),
    "draws all in a microtask": drawsAll("Promise.resolve().then(() => draw(state));"),
    "draws all in the next frame": drawsAll("requestAnimationFrame(() => draw(state));"),
};
const refuse = `window.send ??= window.fetch.bind(window);
    window.fetch = (url, init) => String(url).endsWith("/state") && init?.method === "POST"
        ? Promise.resolve(Response.json({ error: "Try again" }, { status: 503 })) : window.send(url, init)`;

for (const [how, html] of Object.entries(DRAWS)) {
    test(
        `a save of another field saves nothing of this one: a page that ${how}`,
        real,
        async () => {
            const { id, view } = await begin("Two fields", html("one"));

            // The text is in its field or in the line, now and after what can still come.
            const safe = async (step: string) => {
                const there = async () =>
                    (await view.ask(id)).note === "mine" || (await view.line(id)).includes("mine");

                await until(there, `the text after ${step}`);
                await pause(200);
                assert.ok(await there(), step);
            };

            let turn = 0;

            // Type in the first field, and save the second one.
            const again = async () => {
                const add = `milk ${++turn}`;

                if ((await view.line(id)) !== "") {
                    await view.press(id, "Drop");
                    await lineIs(view, id, "");
                }

                await view.ask(id, { into: "note", type: "mine", deaf: true });
                await view.ask(id, { into: "add", type: add });
                await until(async () => (await stored(id)).value.add === add, "the other save");
                await safe("the other save");
                assert.notEqual((await stored(id)).value.note, "mine");
            };

            await again();
            await view.layer(refuse);
            await view.ask(id, { into: "add", type: "refused" });
            await safe("a refused save");
            await view.layer(`window.fetch = window.send`);

            await again();
            await write(id, "B");
            await safe("a redraw from outside");

            // Another text waits in the line.
            await view.ask(id, { into: "rich", type: "bold plan", deaf: true });
            await view.start();
            await view.ready(id);
            await until(async () => (await view.line(id)).includes("bold plan"), "the line");
            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await view.ask(id, { into: "add", type: "eggs" });
            await view.press(id, "Put back");
            await safe("Put back");
            // Where the line had that text too, the click saved it.
            await write(id, "B");

            await again();

            const back = await crowd(view, id);

            await pause(500);
            await back();
            await view.ready(id);
            await safe("many other widgets");

            await again();
            await PATHS["a new version"]!(view, id, async () => {}, html);
            await view.ready(id);
            await safe("a new version");

            await again();
            await PATHS["a reload of the widget"]!(view, id, async () => {});
            await view.ready(id);
            await safe("a reload of the widget");

            await again();
            await view.start();
            await view.ready(id);
            await safe("a reload of the app");
        },
    );
}

test(
    "a text is saved when a save has it as whole words, in as many places as fields",
    real,
    async () => {
        const { id, view } = await begin("Words");

        const waits = async () => {
            await view.start();
            await view.ready(id);
            await pause(300);

            return view.line(id);
        };

        // "12" is not "2", and "2 eggs" is.
        await view.ask(id, { into: "add", type: "2", deaf: true });
        await view.ask(id, { into: "note", type: "12" });
        await until(async () => (await stored(id)).value.note === "12", "the save");
        assert.equal(await waits(), "Not saved: 2");
        await view.press(id, "Drop");
        await lineIs(view, id, "");
        await view.ask(id, { into: "note", type: " 2 eggs " });
        await until(async () => (await stored(id)).value.note === " 2 eggs ", "the save");
        await view.ask(id, { blur: true });
        // Nothing waits, so the new version comes by itself.
        await app.things.writeVersion(owner(app), id, { html: page("two") });
        await until(async () => (await view.ask(id)).words === "two", "the new version");
        assert.equal(await view.line(id), "");
    },
);

test("the question for a new version goes when that version is dropped", real, async () => {
    const { id, view } = await begin("Asks");

    await view.ask(id, { into: "note", type: "mine", deaf: true });
    await view.layer(`window.send ??= window.fetch.bind(window)`);
    await app.things.writeVersion(owner(app), id, { html: page("two") });
    await until(() => view.is(button("Show")), "the question");
    // The next version does not start.
    await view.layer(`window.fetch = (url, init) => String(url).endsWith("/frame")
        ? Promise.resolve(Response.json({ error: "Not now" }, { status: 503 })) : window.send(url, init)`);
    await app.things.writeVersion(owner(app), id, { html: page("three") });
    await until(async () => !(await view.is(button("Show"))), "the end of the question");
    await pause(2500);
    assert.equal(await view.is(button("Show")), false);
    assert.deepEqual([(await view.ask(id)).words, (await view.ask(id)).note], ["one", "mine"]);
});

test(
    "a page with a text that nothing saved does not sleep, and a new version waits for a click",
    real,
    async () => {
        const { id, view } = await begin("Stays");

        await view.ask(id, { into: "note", type: "mine", deaf: true });
        await view.ask(id, { blur: true, deaf: true });

        const back = await crowd(view, id);

        await pause(1000);
        assert.equal(await view.is(asleep(id)), false);
        await back();
        assert.equal((await view.ask(id)).note, "mine");

        await app.things.writeVersion(owner(app), id, { html: page("two") });
        await until(() => view.is(button("Show")), "the question");
        await pause(2500);
        assert.deepEqual([(await view.ask(id)).words, (await view.ask(id)).note], ["one", "mine"]);

        // Saved: now it comes by itself, once the person is out of the field.
        await view.ask(id, { into: "note", type: "mine too" });
        await until(async () => (await stored(id)).value.note === "mine too", "the save");
        await view.ask(id, { blur: true });
        await until(async () => (await view.ask(id)).words === "two", "the new version");
        await has(view, id, "mine too");
        assert.equal(await view.line(id), "");
    },
);

test("a save that fails keeps the text, through the rollback and a reload", real, async () => {
    const { id, view } = await begin("Refused");

    await view.layer(`const send = window.fetch.bind(window);
        window.fetch = (url, init) => String(url).endsWith("/state") && init?.method === "POST"
            ? Promise.resolve(Response.json({ error: "Try again" }, { status: 503 })) : send(url, init)`);
    await view.ask(id, { into: "note", type: "mine" });
    await has(view, id, "A");
    await lineIs(view, id, "Not saved: mine");
    await view.start();
    await view.ready(id);
    await lineIs(view, id, "Not saved: mine");
    assert.equal((await stored(id)).value.note, "A");
    await view.press(id, "Put back");
    await until(async () => (await stored(id)).value.note === "mine", "the person's text");
});

test(
    "a widget that the person closed offers their text again; one that is gone keeps nothing",
    real,
    async () => {
        const { id, view } = await begin("Closed");
        const kept = `Object.keys(sessionStorage).some((key) => key.includes("${id}"))`;

        await view.ask(id, { into: "note", type: "mine", deaf: true });
        await view.layer(`layer.closeWidget("${id}")`);
        await until(
            () => view.is(`!document.querySelector(".widget-box")`),
            "the end of the widget",
        );
        assert.ok(await view.is(kept));
        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);
        await lineIs(view, id, "Not saved: mine");
        assert.equal((await view.ask(id)).note, "A");

        await app.things.remove(owner(app), id);
        await until(
            () => view.is(`!document.querySelector(".widget-box")`),
            "the end of the widget",
        );
        await until(() => view.is(`!(${kept})`), "nothing kept");
    },
);

test("a new version without the field gives the text to copy", real, async () => {
    const { id, view } = await begin("Gone");

    await view.ask(id, { into: "add", type: "milk", deaf: true });
    await PATHS["a new version"]!(
        view,
        id,
        async () => {},
        (words) => page(words, "other"),
    );
    await lineIs(view, id, "Not saved: milk");
    assert.ok(await view.is(button("Copy")));
});

/** It saves nothing more while it waits for a save, and has no `finally`. */
const BUSY = `let busy = false;
    const save = async () => {
        const text = $("note").value;
        if (deaf || busy || text === (pi.state.value?.note ?? "")) return;
        busy = true;
        await pi.state.change((draft) => { draft.note = text; });
        busy = false;
    };
    $("note").oninput = () => setTimeout(save, 300);
    setInterval(save, 500);
</script>`;

for (const newer of [false, true]) {
    test(
        `a widget that waits for its save goes on after a restart, ${newer ? "with" : "without"} newer data`,
        real,
        async () => {
            const { id, view } = await begin("Busy", page("one").replace("</script>", BUSY));

            await view.ask(id, { into: "note", type: "mine", deaf: true });
            await view.start();
            await view.ready(id);
            await lineIs(view, id, "Not saved: mine");

            if (newer) {
                await write(id, "B");
                await has(view, id, "B");
            }

            await pause(1500);
            assert.equal((await stored(id)).value.note, newer ? "B" : "A");
            await view.press(id, "Put back");
            await until(async () => (await stored(id)).value.note === "mine", "the person's text");

            for (const words of ["mine again", "and again"]) {
                await view.ask(id, { into: "note", type: words });
                await until(async () => (await stored(id)).value.note === words, "the save");
            }

            await lineIs(view, id, "");
        },
    );
}

test(
    "a draft belongs to its field: a save of the same text in another one does not end it",
    real,
    async () => {
        const { id, view } = await begin("Same");

        await view.ask(id, { into: "add", type: "2", deaf: true });
        await view.ask(id, { into: "note", type: "2" });
        await until(async () => (await stored(id)).value.note === "2", "the save");
        await view.start();
        await view.ready(id);
        await has(view, id, "2");
        // The note shows what it saved. The other one has not.
        await lineIs(view, id, "Not saved: 2");
        assert.deepEqual([(await view.ask(id)).add, await revisionOf(id)], ["", 2]);
        await view.press(id, "Put back");
        await until(async () => (await stored(id)).value.add === "2", "the other save");
        await lineIs(view, id, "");
    },
);

/** Rows with no name of their own, and a field that Enter empties. */
const LIST = `<!doctype html><p>list</p><ul></ul><input id="new" placeholder="Add"><script>
    let deaf = false;
    const $ = (id) => document.getElementById(id);
    const list = document.querySelector("ul");
    pi.state.watch(({ items = [] }) => {
        list.replaceChildren(...items.map((text, at) => {
            const row = document.createElement("li"), field = document.createElement("input");
            field.value = text;
            field.oninput = () => deaf || pi.state.change((draft) => { draft.items[at] = field.value; });
            row.append(field);
            return row;
        }));
    });
    $("new").onkeydown = ({ key }) => {
        if (key !== "Enter") return;
        const text = $("new").value;
        $("new").value = "";
        pi.state.change((draft) => { draft.items = [...(draft.items ?? []), text]; });
    };
    addEventListener("message", ({ data, ports: [port] }) => {
        const field = data.into === "row" ? list.lastChild.firstChild : $("new");
        if (data.deaf !== undefined) deaf = data.deaf;
        if (data.type !== undefined) {
            document.execCommand("selectAll");
            document.execCommand("insertText", false, data.type);
        }
        const { x, y, width, height } = field.getBoundingClientRect();
        port.postMessage({ words: "list", at: [x + width / 2, y + height / 2],
            active: document.hasFocus() && document.activeElement === field && data.into !== "row" ? "new" : document.activeElement.parentElement?.localName === "li" ? "row" : "",
            rich: [...list.querySelectorAll("input")].map((each) => each.value).join() });
    });
</script>`;

test(
    "a list: what Enter saved leaves no line, and a row that can be another one now is only copied",
    real,
    async () => {
        const id = await make("List", LIST);
        const tab = await browsers.open(1);
        const view = await open(tab);
        const items = async () =>
            (
                (await app.things.getState(owner(app), id)).value as { items?: string[] }
            ).items?.join();

        await view.layer(`layer.openWidget("${id}", null, { place: "right" })`);
        await view.ready(id);

        for (const text of ["milk", "eggs"]) {
            await view.ask(id, { into: "new", type: text });
            await tab.press("Enter");
            await until(async () => (await items())?.endsWith(text) === true, text);
        }

        await view.start();
        await view.ready(id);
        await until(async () => (await view.ask(id)).rich === "milk,eggs", "the list");
        await pause(300);
        assert.equal(await view.line(id), "");

        await view.ask(id, { into: "row", type: "ten eggs", deaf: true });
        await app.things.changeState(owner(app), id, {
            ops: [["s", ["items"], ["bread", "milk", "eggs", "salt"]]],
        });
        await until(async () => (await view.ask(id)).rich.startsWith("bread"), "the new rows");
        await view.start();
        await view.ready(id);
        await lineIs(view, id, "Not saved: ten eggs");
        assert.ok(await view.is(button("Copy")));
        assert.ok(await view.is(`!(${button("Put back")})`));
        assert.equal(await items(), "bread,milk,eggs,salt");
        assert.equal(await revisionOf(id), 3);
    },
);
