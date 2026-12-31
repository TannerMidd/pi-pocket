import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
let app: Awaited<ReturnType<typeof openApp>>;
let server: ReturnType<typeof createServer>;
let browsers: Browsers;
let page: BrowserPage;
let loads = 0;
let login: string;
let release: string | undefined;

async function reconnect(version: string) {
    release = version;
    await page.evaluate(`
        const { store } = await import("/store.js");
        window.previous = store.state.streamId;
        store.reconnectNow();
    `);
    await until(
        async () =>
            (await page.evaluate(
                `return (await import("/store.js")).store.state.streamId !== window.previous`,
            )) === "true",
        "the next hello",
    );
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    const original = app.hello.bind(app);

    app.hello = async (user) => {
        const hello = await original(user);

        // An extension can change the session cache build without changing the app's release.
        if (release !== undefined) {
            hello.server.build = "0123456789abcdef";
            hello.server.pocketVersion = release || hello.server.pocketVersion;
        }

        return hello;
    };

    const path = `/s/${await newSession(app)}`;
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (request.url === path) {
            loads++;
        }

        return handle(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    // A loopback subdomain lets Chromium use the normal remote polling path without an external host.
    const base = `http://pocket.localhost:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "stale-tab-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    login = `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(path)}`;
});

beforeEach(async () => {
    if (real.skip) {
        return;
    }

    loads = 0;
    release = undefined;
    await page.navigate(login);
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a notice in the old layout takes no width from the pane", real, async () => {
    for (const viewport of [
        { width: 2550, height: 1440, scale: 1, mobile: false },
        { width: 390, height: 844, scale: 2, mobile: true },
    ]) {
        await page.setViewport(viewport);
        const geometry = await page.evaluate(`
            const { notify, dismiss } = await import("/notices.js");
            const id = notify("info", "An update is available.");
            await new Promise(requestAnimationFrame);
            const pane = document.querySelector(".layout > .pane");
            const row = pane.querySelector(":scope > .topbar + .notices[role=status]");
            const width = pane.offsetWidth;
            const legacy = row.cloneNode(true);
            pane.parentElement.append(legacy);
            try {
                const box = legacy.getBoundingClientRect();
                return JSON.stringify({
                    lost: width - pane.offsetWidth,
                    visible: box.height > 0 && box.left >= 0 && box.right <= innerWidth,
                    current: getComputedStyle(row).position === "relative" && row.offsetWidth <= width,
                });
            } finally {
                legacy.remove();
                dismiss(id);
            }
        `);

        assert.deepEqual(JSON.parse(geometry), { lost: 0, visible: true, current: true });
    }
});

test(
    "a changed release on reconnect reloads once, after typing and the update notice",
    real,
    async () => {
        await reconnect("");
        await delay(1500);
        assert.equal(loads, 1, "same release");
        await page.fill({ selector: ".composer textarea" }, "still writing");
        await reconnect("99.0.0");
        await delay(1500);
        assert.equal(loads, 1, "typing");
        await page.evaluate(`
            const { notify } = await import("/notices.js");
            window.notice = notify("info", "Updated.");
        `);
        await page.fill({ selector: ".composer textarea" }, "");
        await page.evaluate("document.activeElement.blur()");
        await delay(1500);
        assert.equal(loads, 1, "the update outcome is still visible");
        // Even a stale /api/me on the next load must not cause a reload loop on the same version mismatch.
        const old = new Set(app.clients);

        release = undefined;
        await page.evaluate(`(await import("/notices.js")).dismiss(window.notice)`);
        await until(() => loads === 2, "the updated page");
        await until(
            () => [...app.clients].some((client) => !old.has(client)),
            "the new connection",
        );
        assert.ok(await page.waitFor({ selector: ".composer textarea" }));
        await reconnect("99.0.0");
        await delay(1500);
        assert.equal(loads, 2, "no reload loop");
    },
);

test("a release reload waits for a send in the session just left", real, async () => {
    const sender = await newSession(app);
    const first = await page.evaluate(
        `return (await import("/store.js")).store.state.conversationId`,
    );

    await page.evaluate(`
        const { actions, navigate } = await import("/store.js");
        const submit = actions.submit;

        actions.submit = async (...args) => {
            const receipt = await submit(...args);

            // The server accepted the message. Hold its receipt before it reaches the composer.
            await new Promise(resolve => { window.finishSend = resolve; });

            return receipt;
        };
        navigate(${sender});
    `);
    await until(
        async () =>
            (await page.evaluate(`return (await import("/store.js")).viewSynced(${sender}) &&
                !!document.querySelector(".composer textarea")`)) === "true",
        "the sending session",
    );
    await page.fill({ selector: ".composer textarea" }, "Check the example");
    assert.ok(await page.waitFor({ selector: ".composer .send-button.ready" }));
    await page.evaluate(`document.querySelector(".composer .send-button.ready").click()`);
    await until(async () => (await page.evaluate(`!!window.finishSend`)) === "true", "the receipt");
    await page.evaluate(`(await import("/store.js")).navigate(${first})`);
    await until(
        async () =>
            (await page.evaluate(`return (await import("/store.js")).viewSynced(${first}) &&
                document.querySelector(".composer textarea")?.value === ""`)) === "true",
        "an empty composer in the other session",
    );
    await reconnect("99.0.3");
    await delay(1500);
    assert.equal(loads, 1, "the send is still pending off screen");
    const old = new Set(app.clients);

    await page.evaluate("window.finishSend()");
    await until(
        () => loads === 2 && [...app.clients].some((client) => !old.has(client)),
        "the release reload after the receipt",
    );
    assert.equal(
        await page.evaluate(`
            const { drafts, store } = await import("/store.js");
            const { keptRequest } = await import("/composer-drafts.js");

            return !!store.state.me && !drafts.get(${sender}) && !keptRequest(${sender});
        `),
        "true",
        "no copy of the confirmed send after reload",
    );
});

test("a reload waits for files and sends in a closed PiP panel", real, async () => {
    // Loaded once, so no import is pending while the panel comes or goes: Chrome can drop that promise's answer.
    await page.evaluate(`window.pip = await import("/pip.js"); undefined`);

    const open = async () => {
        await page.evaluate("void window.pip.openPip()");
        assert.ok(await page.waitFor({ selector: ".pip-composer:has(.pip-file-picker:enabled)" }));
    };

    const close = async () => {
        await page.evaluate("void window.pip.closePip()");
        await until(
            async () => (await page.evaluate(`!document.querySelector(".pip-panel")`)) === "true",
            "closed PiP",
        );
    };

    await open();
    await page.evaluate(`
        const input = document.querySelector(".pip-file-picker");
        const data = new DataTransfer();
        data.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
        input.files = data.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
    `);
    assert.ok(await page.waitFor({ selector: ".pip-send.ready" }));
    await close();
    await reconnect("99.0.1");
    await delay(1500);
    assert.equal(loads, 1, "the file stays in the closed panel");
    await open();
    assert.equal(
        await page.evaluate(`document.querySelector(".pip-attachment-name").textContent`),
        "notes.txt",
    );
    await page.evaluate(`
        window.sent = [];
        const real = window.fetch;
        window.fetch = (url, options) => {
            if (!String(url).endsWith("/submit")) {
                return real(url, options);
            }

            window.sent.push({ url: String(url), body: JSON.parse(options.body) });

            return new Promise(resolve => { window.finishSend = () => resolve(Response.json({})); });
        };
    `);
    await until(
        async () =>
            (await page.evaluate(
                `document.querySelector(".pip-panel").getAnimations().every((each) => each.playState === "finished")`,
            )) === "true",
        "the panel at rest",
    );
    await page.type({ selector: ".pip-composer textarea" }, "Still sending");
    // A text-only send leaves no file to protect the draft while the request is pending. The focus stays in the box,
    // which protects it until then.
    await page.evaluate(`document.querySelector(".pip-attachment-remove").click()`);
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(`
                const box = document.querySelector(".pip-composer textarea");

                return JSON.stringify({
                    focused: document.activeElement === box,
                    text: box.value,
                    files: document.querySelectorAll(".pip-attachment").length,
                });
            `),
        ),
        { focused: true, text: "Still sending", files: 0 },
    );
    await page.press("Enter");
    const { pip, sent } = JSON.parse(
        await page.evaluate(`
            const { store } = await import("/store.js");

            return JSON.stringify({ pip: store.state.pip.id, sent: window.sent });
        `),
    );

    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, `/api/c/${pip}/submit`);
    assert.equal(sent[0].body.text, "Still sending");
    assert.equal(sent[0].body.attachments, undefined);
    await close();
    await delay(1500);
    assert.equal(loads, 1, "the send is still pending");
    await page.evaluate("window.finishSend()");
    await until(() => loads === 2, "reload after PiP's send finishes");
    await delay(1500);
    assert.equal(loads, 2);
});

test("a resumed poll without a hello reloads the new release once", real, async () => {
    await page.evaluate(`
        localStorage.setItem("pocket.transport", "poll");
        const real = window.fetch;
        const retry = new Promise(resolve => { window.resumePoll = resolve; });
        window.fetch = async (url, options) => {
            if (String(url).startsWith("/api/poll?") && url.includes("&session=")) {
                if (!window.dropped) {
                    window.dropped = true;
                    return new Response(null, { status: 503 });
                }
                await retry;
            }
            return real(url, options);
        };
    `);
    await reconnect("99.0.2");
    const state = () => page.evaluate(`(await import("/store.js")).store.state.connection`);
    const revision = () => page.evaluate(`(await import("/store.js")).helloRevision()`);

    await until(async () => (await state()) === "closed", "the dropped poll");
    const hello = await revision();

    await delay(1500);
    assert.equal(loads, 1, "no reload offline");

    // Give the existing poll session an event to return immediately on retry, but no new hello.
    for (const client of app.clients) {
        client.send("seen", {});
    }

    await page.evaluate("window.resumePoll()");
    await until(async () => (await state()) === "open", "the same poll session to recover");
    assert.equal(await revision(), hello);
    await until(() => loads === 2, "reload after recovery without a second hello");
    await delay(1500);
    assert.equal(loads, 2, "no reload loop");
});
