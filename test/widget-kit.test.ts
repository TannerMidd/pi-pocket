import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import { kitFor } from "../src/server/http/thing-kit.ts";
import { framedThingPage, sharedThingPage } from "../src/server/http/thing-frame.ts";
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium-based browser" : false };
const META = '<meta name="pocket-kit" content="1">';

after(cleanUp);

test("only a page that asks in its head gets the kit, and a public link gets no bridge", () => {
    const asks = `<!doctype html><html>${META}<p>Hi</p>`;

    for (const plain of [
        "<!doctype html><p>Hi</p>",
        `<!doctype html><script>const text = '${META}';</script>`,
        `<!doctype html><style></style>${META}`,
        '<!doctype html><meta name="pocket-kit" content="2">',
    ]) {
        assert.ok(!framedThingPage(plain).includes("pocket-kit-1"));
        assert.ok(!framedThingPage(plain).includes('<style id="pocket-kit">'));
        assert.equal(sharedThingPage(plain), plain);
    }

    const framed = framedThingPage(asks);
    const shared = sharedThingPage(asks);

    assert.match(framed, /^<!doctype html><style id="pocket-kit">/);
    assert.ok(framed.endsWith(asks.slice(15)));
    assert.ok(framed.includes("pocket-html-widget"));
    assert.ok(shared.includes('<style id="pocket-kit">'));
    assert.ok(!shared.includes("pocket-html-widget"));
    // Small enough to be in each page.
    assert.ok(framed.length - framedThingPage("<!doctype html>").length < 26_000);
});

const PARTS = [
    "pi-tabs",
    "pi-chart",
    "pi-ring",
    "pi-number",
    "pi-line",
    "pi-meter",
    "pi-heat",
    "pi-fader",
    "kit.cheer",
];

test("a page gets only the parts that it names, and all of them stay small", () => {
    const sizeOf = (names: string[]) => {
        const { style, script } = kitFor(`${META}<p>${names.join(" ")}</p>`)!;

        // It is put on one line: a comment after code would take the rest of the kit away.
        assert.ok(!/\/\/|\/\*/.test(script), "no comment is left");
        assert.doesNotThrow(
            () => new Function(script.slice("<script>".length, -"</script>".length)),
        );

        for (const name of PARTS.filter((each) => each.startsWith("pi-"))) {
            assert.equal(script.includes(`define("${name}"`), names.includes(name), name);
        }

        return style.length + script.length;
    };

    const plain = sizeOf([]);

    assert.ok(plain < 15 * 1024, `the kit alone is ${plain}`);

    for (const name of PARTS) {
        assert.ok(sizeOf([name]) > plain, name);
    }

    const all = sizeOf(PARTS);

    assert.ok(all < 40 * 1024, `all parts are ${all}`);
});

const page = (words: string) => `<!doctype html>${META}<title>Kit</title>
<main><h1>${words}</h1><form><input placeholder="Draft"></form><input id="code" type="password">
<label class="field"><input type="checkbox" name="size"><output>10</output></label>
<ul class="list" id="rows" data-empty="Nothing"></ul><p style="height:2000px"></p></main>
<script>
    const probe = (extra) => pi.presence.set({
        words: ${JSON.stringify(words)}, draft: document.querySelector("form input").value,
        size: document.querySelector("output").textContent, ticked: document.querySelector("[name=size]").checked, top: scrollY,
        focus: document.activeElement.getAttribute("placeholder"),
        bg: getComputedStyle(document.documentElement).backgroundColor, mode: pi.theme.value.mode,
        font: document.fonts.check("14px Geist") && [...document.fonts].length,
        memory: pi.memory.value, place: pi.view.value?.place, named: window.name, extra });
    document.querySelector("[name=size]").oninput = (event) => { document.querySelector("output").textContent = event.target.checked ? "40" : "10"; };
    pi.memory.set({ starts: (pi.memory.value?.starts ?? 0) + 1 });
    pi.short("${words}");
    addEventListener("message", ({ data }) => {
        if (data === "hold" || data === "let go") pi.hold(data === "hold");
        if (data === "type") {
            document.querySelector("[name=size]").click();
            // As typed by a person: the browser trusts the events of these two, and of no other script.
            document.querySelector("form input").focus();
            document.execCommand("insertText", false, "half a sentence");
            scrollTo(0, 300);
        }
    });
    pi.state.watch((state) => {
        if (state.secret !== undefined) document.querySelector("#code").value = state.secret;
    });
    setInterval(probe, 100);
</script>`;

test(
    "the theme is live, and a new version takes over in place with what was typed",
    real,
    async () => {
        const app = await openApp(scriptedModel());
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "widget-kit-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const session = await newSession(app);

            await say(app, session, "hello");
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const tab = await browsers.open(1);

            await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await tab.navigate(`${base}/s/${session}`);

            await tab.evaluate(`return await (async () => {
            const { setPrefs } = await import("/theme.js");
            const { mountWidget } = await import("/widget-frame.js");
            const call = async (path, body) => {
                const answer = await fetch("/api/" + path, body && { method: "POST", body: JSON.stringify(body),
                    headers: { "X-Pocket": "1", "content-type": "application/json" } });
                return answer.json();
            };
            const { thing } = await call("things", { name: "Kit", html: ${JSON.stringify(page("one"))} });
            const path = "things/" + thing.id;
            const seen = async (test, what) => {
                for (let i = 0; i < 300; i++) {
                    const value = (await call(path + "/presence")).people[0]?.value;
                    if (value && test(value)) return value;
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                throw Error("Never seen: " + what + " " + JSON.stringify((await call(path + "/presence")).people));
            };
            const { watchWidget } = await import("/widget-live.js");
            const holder = document.body.appendChild(document.createElement("div"));
            holder.className = "widget-stage";
            holder.style = "position:fixed;inset:20px auto auto 20px;width:340px;height:420px;z-index:9999;background:rgb(1, 2, 3)";
            const log = { short: [], ready: [], failed: [], frames: 0 };
            let memory = null;
            setPrefs({ theme: "pocket-neutral" });
            const widget = mountWidget(holder, { id: thing.id, kept: () => memory, memory: (json) => { memory = JSON.parse(json); },
                short: (value) => log.short.push(value), ready: (version) => log.ready.push(version),
                failed: (text) => log.failed.push(text), report() {}, review() {} });
            const stop = watchWidget(thing.id, (live) => widget.update(live));
            widget.show({ place: "float", width: 340, height: 420, visible: true });
            widget.open(1);
            const first = await seen((v) => v.words === "one" && v.font, "the first version");
            const wasFrame = holder.querySelector("iframe");
            setPrefs({ theme: "pocket-neutral-light" });
            const light = await seen((v) => v.mode === "light", "the light theme");
            const sameFrame = wasFrame === holder.querySelector("iframe");

            Object.assign(window, { kit: { call, path, seen, holder, log, widget, stop, first, light, sameFrame, memory: () => memory } });
        })()`);
            // A real click: a browser gives a page in a frame the focus only from the person.
            await tab.click({ x: 150, y: 75 });

            const result = await tab.evaluate(`return await (async () => {
            const { call, path, seen, holder, log, widget, stop, first, light, sameFrame, memory } = window.kit;
            holder.querySelector("iframe").contentWindow.postMessage("hold", "*");
            holder.querySelector("iframe").contentWindow.postMessage("type", "*");
            await seen((v) => v.draft, "a draft");
            await new Promise((resolve) => setTimeout(resolve, 200));
            const { version } = await call(path + "/versions", { html: ${JSON.stringify(page("two"))} });
            widget.open(version.version ?? version);
            await new Promise((resolve) => setTimeout(resolve, 1500));
            log.frames = holder.querySelectorAll("iframe").length;
            const waited = log.ready.length === 1;
            holder.querySelector("iframe").contentWindow.postMessage("let go", "*");
            const second = await seen((v) => v.words === "two" && v.draft && v.focus, "the second version");
            await new Promise((resolve) => setTimeout(resolve, 400));
            const left = holder.querySelectorAll("iframe").length;
            widget.putBack();
            const back = await seen((v) => v.size === "40", "the page to hear of it");
            const plain = await widget.leave();
            await call(path + "/state", { ops: [["s", ["secret"], "hunter2"]] });
            await new Promise((resolve) => setTimeout(resolve, 200));
            const secret = await widget.leave();
            stop();
            widget.dispose();
            return JSON.stringify({ first, light, sameFrame, waited, second, back, left, log, memory: memory(),
                lost: [plain.lost, secret.lost], leaks: JSON.stringify(secret).includes("hunter2"), empty: holder.children.length });
        })()`);
            const seen = JSON.parse(result as string);

            assert.equal(seen.first.mode, "dark");
            assert.equal(seen.first.bg, "rgb(1, 2, 3)", "the page has the colour of its place");
            assert.equal(seen.first.place, "float");
            assert.equal(seen.first.named, "", "the first script empties the frame's name");
            assert.ok(seen.first.font >= 1, "the app's font is on the page");
            assert.ok(seen.sameFrame, "a new theme loads no page again");
            assert.ok(seen.waited, "a held page keeps its place");
            assert.equal(seen.log.frames, 2);
            assert.equal(seen.second.draft, "half a sentence");
            assert.equal(seen.second.ticked, true, "a control that nothing saved keeps its value");
            assert.equal(seen.second.size, "10", "the page does not hear of it without the person");
            assert.equal(seen.back.ticked, true);
            assert.equal(seen.second.top, 300);
            assert.equal(seen.second.focus, "Draft");
            assert.equal(seen.second.mode, "light");
            assert.equal(seen.second.memory.starts, 2);
            assert.equal(seen.left, 1);
            assert.deepEqual(seen.log.ready, [1, 2]);
            assert.deepEqual(
                seen.log.short,
                ["one", "two"],
                "a version is heard from when it shows",
            );
            assert.deepEqual(seen.log.failed, []);
            assert.deepEqual(seen.lost, [false, true]);
            assert.equal(seen.leaks, false, "a password stays in its page");
            assert.equal(seen.empty, 0);
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        }
    },
);

const moving = `<!doctype html>${META}<main><pi-ring id="ring"><pi-number id="count" class="big">0</pi-number></pi-ring>
<pi-meter id="level"></pi-meter><pi-fader id="fader" label="Bass" rest="0.75" value="0.2"></pi-fader><pi-dial id="pan"></pi-dial>
<pi-line id="line"></pi-line><pi-heat id="days"></pi-heat></main>
<script>
    let frames = 0;
    const heard = [];
    const $ = (id) => document.getElementById(id);
    kit.frame(() => { frames++; });
    $("fader").oninput = $("fader").onchange = ({ type }) => heard.push(type);
    $("ring").value = 0.5; $("count").value = 1733; $("line").push(4); $("days").data = { [new Date().toLocaleDateString("en-CA")]: 2 };
    setInterval(() => { $("level").value = 0.8; }, 50);
    let pressed = false;
    pi.state.watch(({ fader, key }) => {
        if (key && !pressed) {
            pressed = true;
            $("fader").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        } else if (fader !== undefined && !key) { $("fader").value = fader; }
    });
    setInterval(() => pi.presence.set({ frames, heard, fader: $("fader").value, at: $("fader").style.getPropertyValue("--at"),
        ring: $("ring").querySelector(".done").style.strokeDashoffset, words: $("count").ariaLabel,
        level: $("level").style.getPropertyValue("--level"), days: $("days").children.length }), 100);
</script>`;

test("the visual parts move, rest while nobody sees them, and take a hand", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "widget-parts-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const session = await newSession(app);

        await say(app, session, "hello");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const tab = await browsers.open(1);
        const { thing } = (await app.things.create(owner(app), {
            name: "Moving",
            html: moving,
        })) as { thing: { id: string } };
        const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const value = async () =>
            (await app.things.people(owner(app), thing.id))[0]?.value as Record<string, any>;

        await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await tab.navigate(`${base}/s/${session}`);
        const layer = (code: string) =>
            tab.evaluate(`return await (async () => {
                const layer = await import("/widget-target.js");
                ${code}
            })()`);

        await layer(`layer.openWidget("${thing.id}", null, { place: "right" })`);
        await until(async () => (await value())?.ring === "500", "the ring is half full");

        const first = await value();

        assert.equal(first.words, "1,733");
        assert.ok(first.days > 1);
        assert.ok(Number(first.level) > 0.7);

        // A value from the shared data: the fader goes there by itself, and says nothing.
        await app.things.changeState(owner(app), thing.id, { ops: [["s", ["fader"], 0.5]] });
        await until(async () => (await value()).at === "0.5000", "the fader is there");
        assert.deepEqual((await value()).heard, []);

        // The key is pressed in the widget's page: this browser's mouse does not reach into a sandboxed frame.
        await app.things.changeState(owner(app), thing.id, { ops: [["s", ["key"], "ArrowUp"]] });
        await until(async () => (await value()).heard.includes("input"), "a key moves it");
        assert.ok(Math.abs((await value()).fader - 0.55) < 0.001);

        const show = (visible: boolean) => layer(`layer.foldWidget("${thing.id}", ${!visible})`);

        await show(false);
        await pause(400);

        const { frames } = await value();

        await pause(500);
        assert.equal((await value()).frames, frames, "nothing is drawn while nobody sees it");
        await show(true);
        await until(async () => (await value()).frames > frames, "it goes on");
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
