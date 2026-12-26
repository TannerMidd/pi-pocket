/**
 * What the reviews of the widgets found: where a widget's message goes, what a device keeps of one, what it may write
 * into a notification, a menu that no dock cuts off, what an app without widgets pays, and writes that outlive a page.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium-based browser" : false };

/** It does what a test posts to it: `{ do: "code" }`. */
const PAGE = `<!doctype html><p>Page</p><script>
    addEventListener("message", ({ data }) => { if (data.do) new Function(data.do)(); });
</script>`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: ReturnType<typeof createServer>;
let browsers: Browsers;
let base: string;
let session: number;
let tab: BrowserPage;

const run = (code: string) => tab.evaluate(code);
const is = async (code: string) => (await run(`return String(!!(${code}))`)) === "true";
const see = (code: string) => until(() => is(code), code);
const box = (id: string) => `.widget-box[data-id="${id}"]`;
const make = async (name: string, html = PAGE) =>
    (await app.things.create(owner(app), { name, html })).thing.id as string;

const start = async (at = `/s/${session}`) => {
    await tab.navigate(`${base}${at}`);
    await see(`document.querySelector(".composer")`);
    await run(
        `window.layer = await import("/widget-target.js"); window.store = (await import("/store.js")).store; return 1`,
    );
};

const show = async (id: string, place = "right") => {
    await run(`layer.openWidget("${id}", null, { place: "${place}" }); return 1`);
    await see(`document.querySelector('${box(id)} .widget-frame[data-ready]')`);
};

const tell = (id: string, code: string) =>
    run(
        `document.querySelector('${box(id)} .widget-frame[data-ready]').contentWindow.postMessage({ do: ${JSON.stringify(code)} }, "*"); return 1`,
    );

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "widget-safety-")),
        load: async () => undefined,
        save: () => {},
    });
    session = await newSession(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    tab = await browsers.open(1);
    await tab.setViewport(VIEWPORTS.desktop);
    await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

beforeEach(async () => {
    if (!real.skip) {
        await start();
        await run(`for (const { id } of layer.widgets().widgets) layer.closeWidget(id); return 1`);
    }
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

test(
    "a message goes only to a session that the person can read in the question",
    real,
    async () => {
        const hidden = await newSession(app);
        const id = await make("Sender");
        const review = `document.querySelector(".widget-review")`;
        const chosen = `${review}.querySelector("select").selectedOptions[0]`;
        const send = `${review}.querySelector(".primary")`;

        await run(
            `const { api } = await import("/store.js"); await api("sessions/${hidden}", { title: "Old plans", archived: true }); return 1`,
        );
        await start(`/s/${hidden}`);
        await show(id);
        await tell(id, `pi.send({ hello: 1 }).catch(() => {})`);
        await see(review);
        assert.equal(await run(`return ${chosen}.textContent`), "Old plans");
        assert.equal(await is(`${send}.disabled`), false);
        await run(`${review}.querySelector(".button").click(); return 1`);
        await see(`!${review}`);

        // Over a board, nobody sees that session: no default, and nothing to send to until they choose.
        await run(`store.set({ board: true }); return 1`);
        await tell(id, `pi.send({ hello: 2 }).catch(() => {})`);
        await see(review);
        assert.equal(await run(`return ${review}.querySelector("select").value`), "");
        assert.equal(await is(`${send}.disabled`), true);
        await run(
            `const list = ${review}.querySelector("select"); list.value = "${session}"; list.dispatchEvent(new Event("change", { bubbles: true })); return 1`,
        );
        await see(`!${send}.disabled`);
    },
);

test("a kept copy has no address to load, in whatever way the page wrote it", real, async () => {
    const still = await run(String.raw`return (await import("/widget-picture.js")).stillOf(
        '<style>@import "https://a.example/1.css"; @import url(https://a.example/2.css); p { color: red; background: url( "https://a.example/3.png" ) }' +
        'i { background: u\\72l(https://a.example/4.png); background-image: image-set("https://a.example/5.png" 1x) }' +
        '@font-face { font-family: x; src: url(//a.example/6.woff) } b { background: url(data:image/png;base64,AAAA) }' +
        'u { background: url("https://a.example/7.png</style>' +
        '<table background="https://a.example/8.png"><tr><td style="background:url(https://a.example/9.png)">Seen</td></tr></table>' +
        '<svg><rect fill="url(https://a.example/10.svg#x)"></rect><image href="https://a.example/11.png"></image></svg>' +
        '<link rel="preconnect" href="https://a.example"><img srcset="https://a.example/12.png 1x">')`);

    assert.match(still, /Seen/);
    assert.match(still, /color: ?red/);
    assert.match(still, /url\(data:image\/png;base64,AAAA\)/);
    assert.doesNotMatch(still, /a\.example|@import/i);
});

test("a page that Pi still writes opens no connection", real, async () => {
    assert.equal(
        await run(
            `return (await import("/widget-preview.js")).withoutLinks('<link rel="preconnect" href="https://a.example"><p>Text</p><LINK\\nrel=preconnect href=//b.example')`,
        ),
        "<p>Text</p>",
    );
});

test("no text that a page can write stops the app", real, async () => {
    // Each of these makes a regular expression that goes back for another try take from seconds to hours.
    const slow = await run(String.raw`
        const { withoutAddresses, stillOf } = await import("/widget-picture.js");
        const { hasBegun, withoutLinks } = await import("/widget-preview.js");
        const many = (text) => text.repeat(100000);
        const still = (css) => stillOf("<p style='" + css.replaceAll("'", '"') + "'>x</p>");
        const texts = {
            spaces: "url(" + many(" ") + '"', urls: many("url(") + '"', open: many('url("a'), marks: many("url('"),
            imports: many("@import ") + '"', quotes: many('@import "'), scheme: many("aaaa") + " b", slashes: many("//"),
            comments: many("/*"), escapes: many("\\6"), tags: many("<") + ">", html: many("<html "), types: many("<!doctype "),
            links: many("<link ") + '"', style: "<style" + many("</style "), ends: many("<!--"),
        };
        const found = [];
        for (const [name, text] of Object.entries(texts)) {
            for (const [by, read] of Object.entries({ withoutAddresses, hasBegun, withoutLinks, still })) {
                const from = performance.now();
                read(text);
                const took = Math.round(performance.now() - from);
                if (took > 1500) found.push(name + " in " + by + ": " + took + " ms");
            }
        }
        return found.join()`);

    assert.equal(slow, "");
});

test(
    "the copies and drafts of a person end with their sign-in, also when the server ends it",
    real,
    async () => {
        const kept = `await (async () => {
        const { onDisk } = await import("/widget-copies.js");
        return [...await onDisk("readonly", (pile) => pile.getAllKeys()), ...Object.keys(sessionStorage).filter((key) => key.startsWith("pocket.widget-drafts."))].map(String).sort().join();
    })()`;
        const fill = (who: string) => `{
        const { onDisk, keepDrafts } = await import("/widget-copies.js");
        await onDisk("readwrite", (pile) => pile.put("page", ${who} + ":thg_x"));
        keepDrafts(${who}, "thg_x", { drafts: [1], aside: [] });
    }`;

        // Someone else was here before: only what is this person's stays.
        await run(`${fill(`"someone"`)} ${fill("store.state.me.id")} return 1`);
        assert.match(await run(`return ${kept}`), /someone/);
        await start();
        await until(
            async () => !(await run(`return ${kept}`)).includes("someone"),
            "the clean device",
        );
        assert.match(await run(`return ${kept}`), /thg_x/);

        // The server ended the sign-in: the next answer is a 401.
        await run(`const send = window.fetch.bind(window);
        window.fetch = (url, init) => String(url).startsWith("/api/") ? Promise.resolve(Response.json({ error: "Sign in" }, { status: 401 })) : send(url, init);
        const { api } = await import("/store.js");
        await api("me").catch(() => {});
        dispatchEvent(new Event("online"));
        return 1`);
        await run(`await (await import("/store.js")).signOut?.().catch(() => {}); return 1`);
        await until(async () => (await run(`return ${kept}`)) === "", "nothing on the device");
    },
);

test("an alert is one short line, and one that is due rings", real, async () => {
    const id = await make("Timer");

    await show(id);
    // No sound in a test, and the notification only tells what it would show.
    await run(`window.AudioContext = undefined; window.rang = [];
        document.hasFocus = () => false;
        Object.defineProperty(navigator, "serviceWorker", { value: undefined, configurable: true });
        window.Notification = class { static permission = "granted"; constructor(name, { body }) { rang.push(body); } };
        (await import("/widget-alert.js")).allowAlerts("${id}", true); return 1`);
    await tell(
        id,
        `pi.short({ until: Date.now() + 300, alert: "Time\\n\\n  for a break " + "x".repeat(5000) })`,
    );
    await see(`rang.length === 1`);

    const text = await run(`return rang[0]`);

    assert.equal(text.length, 120);
    assert.match(text, /^Time for a break x+$/);

    // At zero the page clears its short value a moment before the app's own clock gets there.
    assert.equal(
        await run(`const { ringAt } = await import("/widget-alert.js"); let due = 0, later = 0, closed = 0;
            ringAt("a", Date.now() + 200, () => due++); ringAt("a", undefined, () => {});
            ringAt("b", Date.now() + 60000, () => later++); ringAt("b", undefined, () => {});
            ringAt("c", Date.now() + 200, () => closed++); ringAt("c");
            await new Promise((resolve) => setTimeout(resolve, 400));
            return [due, later, closed].join()`),
        "1,0,0",
    );
});

test("each line of the menu is in reach in every place", real, async () => {
    const id = await make("Menu");

    for (const [width, height] of [
        [1920, 1080],
        [1100, 620],
    ] as const) {
        await tab.setViewport({ ...VIEWPORTS.desktop, width, height });

        for (const place of ["bottom", "sidebar", "left", "right", "float"]) {
            await show(id, place);
            // Where a low window has no room for a dock, it is a pill: no bar, and so no menu.
            const got = await run(`return document.querySelector('${box(id)}').dataset.place`);

            if (got === "pill" && width < 1920) {
                continue;
            }

            assert.equal(got, place);
            await new Promise((resolve) => setTimeout(resolve, 400));
            await run(
                `document.querySelector('${box(id)} .widget-do [aria-label=More]').click(); return 1`,
            );
            await see(`document.querySelector(".widget-moves")`);

            const missed = await run(`const menu = document.querySelector(".widget-moves");
                return [...menu.querySelectorAll("button")].filter((each) => {
                    // Only the menu may scroll: nobody can scroll a dock that cuts it off.
                    menu.scrollTop = each.offsetTop - menu.clientHeight / 2;
                    const { left, top, width, height } = each.getBoundingClientRect();
                    return !each.contains(document.elementFromPoint(left + width / 2, top + height / 2));
                }).map((each) => each.textContent || each.ariaLabel).join()`);

            assert.equal(missed, "", `${place} at ${width}`);
            assert.ok(
                await is(
                    `[...document.querySelectorAll(".widget-moves button")].some((each) => each.textContent === "Close")`,
                ),
            );
            await tab.press("Escape");
            await see(`!document.querySelector(".widget-moves")`);
        }
    }

    await tab.setViewport(VIEWPORTS.desktop);
});

test("an app without a widget measures nothing for them", real, async () => {
    const id = await make("Room");
    const measures = `await (async () => {
        const names = ["getBoundingClientRect"], saved = Element.prototype.getBoundingClientRect;
        let count = 0;
        Element.prototype.getBoundingClientRect = function () {
            if (new Error().stack.includes("widget-layer.js")) count++;
            return saved.call(this);
        };
        for (let at = 0; at < 10; at++) {
            store.set({});
            await new Promise((resolve) => setTimeout(resolve, 30));
        }
        Element.prototype.getBoundingClientRect = saved;
        return String(count);
    })()`;

    await see(`!document.querySelector(".widget-box")`);
    assert.equal(await run(`return ${measures}`), "0");

    // With one it still follows what stands beside it: a narrower window gives a dock that fits.
    await show(id, "bottom");
    await tab.setViewport({ ...VIEWPORTS.desktop, width: 1300, height: 800 });
    await see(
        `(() => { const { right, bottom, width } = document.querySelector('${box(id)}').getBoundingClientRect(); return width > 200 && right <= innerWidth && bottom <= innerHeight; })()`,
    );
    await tab.setViewport(VIEWPORTS.desktop);
});

test("what a page asked to store is stored, also when it closes at once", real, async () => {
    const id = await make("Writer");

    await show(id);
    await run(`const send = window.fetch.bind(window);
        window.fetch = async (url, init) => {
            if (String(url).endsWith("/state") && init?.method === "POST") {
                window.writes = (window.writes ?? 0) + 1;
                await new Promise((resolve, reject) => {
                    setTimeout(resolve, 200);
                    init.signal?.addEventListener("abort", () => reject(init.signal.reason));
                });
            }
            return send(url, init);
        }; return 1`);
    await tell(
        id,
        `pi.state.change((draft) => { draft.one = 1; }); pi.state.change((draft) => { draft.two = 2; });`,
    );
    await see(`window.writes === 1`);
    await run(`layer.closeWidget("${id}"); return 1`);
    await until(async () => {
        const { value } = await app.things.getState(owner(app), id);

        return JSON.stringify(value) === '{"one":1,"two":2}';
    }, "both writes");
});

test(
    "a widget's memory stays when it closes, as another tab can have it open, up to a limit",
    real,
    async () => {
        const id = await make("Memory");
        const unit = `layer.widgetMemory("${id}")?.unit === "km"`;

        await show(id);
        await tell(id, `pi.memory.set({ unit: "km" })`);
        await see(unit);
        await run(`layer.closeWidget("${id}"); return 1`);
        assert.ok(await is(unit));
        await start();
        await show(id);
        assert.ok(await is(unit));

        // A hundred others wrote later: the oldest goes.
        await run(`const { personStorage } = await import("/person-storage.js");
        personStorage.set("widget-memories", JSON.stringify(["${id}", ...Array.from({ length: 99 }, (_, at) => "thg_" + at)]));
        return 1`);

        const other = await make("Newer");

        await show(other);
        await tell(other, `pi.memory.set(1)`);
        await see(`layer.widgetMemory("${other}") === 1`);
        await see(`layer.widgetMemory("${id}") === null`);
    },
);

test("a link opens a widget in the place it names", real, async () => {
    const id = await make("Linked");

    await start(`/?widget=${id}&place=float&session=${session}`);
    await see(`document.querySelector('${box(id)}')?.dataset.place === "float"`);
});

/** Start the app as an earlier visit left this device, or this tab. */
const startWith = async (where: "device" | "tab", key: string, kept: unknown) => {
    await run(`const { personStorage } = await import("/person-storage.js");
        const kept = ${JSON.stringify(JSON.stringify(kept))};
        personStorage.set("widgets", null);
        ${where === "device" ? "personStorage.set" : "sessionStorage.setItem"}("${key}", kept);
        return 1`);
    await start();
};

test("a widget whose window went with a reload stands in front in its dock", real, async () => {
    const [id, other] = [await make("Detached"), await make("Folded")];

    await startWith("device", "widgets", {
        v: 1,
        docks: { right: { active: other } },
        widgets: [
            { id: other, version: null, place: "right", back: "right", folded: true },
            { id, version: null, place: "window", back: "right", folded: false },
        ],
    });
    await see(`document.querySelector('${box(id)}')?.dataset.place === "right"`);
    await see(`document.querySelector('${box(id)} .widget-frame[data-ready]')`);
});

test(
    "the widgets that were a session's panel before the update are open after it, once",
    real,
    async () => {
        const [first, last] = [await make("First"), await make("Last")];
        const person = await run(`return String(store.state.me.id)`);
        const panel = (id: string, version: number | null) => ({
            panel: "widget",
            widget: { id, version },
            filesTab: "files",
        });

        await app.widgetLayouts.forget(owner(app).id);
        await startWith("tab", "pocket.layouts", {
            person,
            pairs: [
                [session + 1000, panel(first, 1)],
                [session + 1001, { panel: "files", filesTab: "files" }],
                [session + 1002, panel("broken", null)],
                [session, panel(last, null)],
            ],
        });
        await see(`document.querySelector('${box(last)}')?.dataset.place === "right"`);
        await see(`document.querySelector('.widget-pill[data-id="${first}"]')`);
        assert.equal(await run(`return String(layer.widgetOf("${first}").version)`), "1");
        await run(`layer.closeWidget("${first}"); layer.closeWidget("${last}"); return 1`);
        await start();
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(await run(`return String(layer.widgets().widgets.length)`), "0");
    },
);

test("one click opens a pill, also when its dock has no room", real, async () => {
    const id = await make("Pill");
    const pill = `document.querySelector('.widget-pill[data-id="${id}"]')`;

    const press = async () => {
        await see(pill);
        await run(`${pill}.click(); return 1`);
    };

    await tab.setViewport({ ...VIEWPORTS.desktop, width: 1100, height: 620 });
    await run(`layer.openWidget("${id}", null, { place: "left", folded: true }); return 1`);
    await press();
    await see(`document.querySelector('${box(id)}').dataset.place === "float"`);
    await tab.setViewport(VIEWPORTS.desktop);
    await run(`layer.placeWidget("${id}", "left"); layer.foldWidget("${id}", true); return 1`);
    await press();
    await see(`document.querySelector('${box(id)}').dataset.place === "left"`);
});
