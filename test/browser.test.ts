import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { SHOT_MAX } from "../src/server/browser/page.ts";
import { normalizeUrl } from "../src/server/browser/urls.ts";
import { blockedInPlanMode } from "../src/server/extensions/plan.ts";

/** A JPEG's size in pixels, from its first frame header. */
function jpegSize(data: string): { width: number; height: number } {
    const bytes = Buffer.from(data, "base64");

    for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
        const marker = bytes[at + 1]!;

        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
        }
    }

    throw new Error("no JPEG frame header");
}

test("addresses as people type them become URLs the browser may open", () => {
    assert.equal(normalizeUrl("localhost:5173"), "http://localhost:5173/");
    assert.equal(normalizeUrl("example.com/docs"), "https://example.com/docs");
    assert.equal(normalizeUrl("about:blank"), "about:blank");

    for (const refused of [
        "javascript:alert(1)",
        "chrome://settings",
        "view-source:https://example.com",
        "file:///etc/hosts",
        "/etc/hosts",
        "data:text/html,hi",
    ]) {
        assert.equal(normalizeUrl(refused), undefined, refused);
    }

    // Pi and the owner may open files on this machine.
    assert.equal(normalizeUrl("file:///etc/hosts", { trusted: true }), "file:///etc/hosts");
    assert.equal(
        normalizeUrl("./site/index.html", { trusted: true, cwd: "/work" }),
        "file:///work/site/index.html",
    );
    assert.equal(normalizeUrl("data:text/html,hi", { trusted: true }), "data:text/html,hi");
    assert.equal(normalizeUrl("javascript:alert(1)", { trusted: true }), undefined);
});

test("plan mode lets Pi look at pages but not act on them", () => {
    for (const action of ["navigate", "snapshot"]) {
        assert.equal(blockedInPlanMode("browser", { action }), undefined, action);
    }

    for (const action of ["click", "type", "press", "select", "evaluate"]) {
        assert.match(
            blockedInPlanMode("browser", { action }) ?? "",
            /Plan mode is on: The browser's \w+ can change things/,
            action,
        );
    }

    // A data: page is one Pi writes, scripts and all.
    assert.match(
        blockedInPlanMode("browser", {
            action: "navigate",
            url: "data:text/html,<script>fetch('/x')</script>",
        }) ?? "",
        /Plan mode is on/,
    );
});

// ─── With a real browser ────────────────────────────────────────────────

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const PAGE = "<!doctype html><title>Smoke test</title><button>Send</button>";
const saved = new Map<number, { url?: string }>();
let browsers: Browsers;
let site: Server;
let base = "";

before(async () => {
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "engine-")),
        load: async (id) => saved.get(id),
        save: (id, value) => saved.set(id, value),
    });
    site = createServer((request, response) => {
        response.writeHead(200, { "content-type": "text/html" });

        response.end(request.url === "/two" ? "<title>Two</title><h1>Second</h1>" : PAGE);
    });
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
});

after(async () => {
    await browsers.closeAll({ final: true });
    site.close();
    cleanUp();
});

test(
    "the engine limits large screenshots, denies local file popups and restores the URL and viewport",
    real,
    async () => {
        const page = await browsers.open(1);

        assert.deepEqual(await page.navigate(`${base}/`), { status: 200 });
        await until(() => page.title === "Smoke test", "the title");

        // A huge page comes back small enough for a model to take: too large an image breaks the conversation.
        await page.evaluate("document.body.style.cssText = 'width: 2600px; height: 6000px'; 1");
        const whole = await page.screenshot({ fullPage: true });
        const image = jpegSize(whole.data);

        assert.ok(whole.width >= 2600 && whole.height >= 6000, `${whole.width}×${whole.height}`);
        assert.ok(Math.max(image.width, image.height) <= SHOT_MAX, JSON.stringify(image));
        await page.evaluate("document.body.style.cssText = ''; scrollTo(0, 0); 1");

        // A web page cannot use a new tab to open a file here, which it could not open itself.
        await page.evaluate("window.open('file:///etc/hosts'); 1");
        // Chromium refuses it by itself; the page's own rule refuses it too, should a tab open anyway.
        await until(
            () =>
                page
                    .logs()
                    .some((entry) =>
                        /^(Not allowed to load local resource: |A new tab for )file:\/\/\/etc\/hosts/.test(
                            entry.text,
                        ),
                    ),
            "the refused tab",
        );
        await new Promise((done) => setTimeout(done, 500));
        assert.equal(page.url, `${base}/`);

        // A size saved as numbers stays that size, even if it was once a preset.
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await browsers.close(1);
        const restored = await browsers.open(1);

        assert.equal(restored.url, `${base}/`);
        assert.equal(await restored.evaluate("`${innerWidth}×${innerHeight}`"), "1280×800");
        assert.equal(browsers.state(1).preset, undefined);
    },
);

test("overlapping page evaluations keep their own results", real, async (t) => {
    const page = await browsers.open(2, { restore: false });
    const send = Connection.prototype.send;
    let polls = 0;

    // Finish a poll after Chromium returned an object but before the first call reads it.
    t.mock.method(Connection.prototype, "send", async function (this: Connection, ...given) {
        if (given[0] === "Runtime.callFunctionOn") {
            polls++;
            assert.equal(await page.evaluate("Boolean(document)"), "true");
        }

        return send.apply(this, given);
    } as typeof send);

    assert.deepEqual(JSON.parse(await page.evaluate("({ value: 1 })")), { value: 1 });
    assert.equal(polls, 1);
});

test("a command sent while a navigation swaps the page waits for it", real, async () => {
    const page = await browsers.open(3, { restore: false });

    // Across sites (to the test site and back to about:blank), Chromium moves the page to a new process and for a
    // moment refuses commands. A reload or stop sent right then used to fail: "Not attached to an active page".
    await page.navigate("about:blank");
    await page.navigate(`${base}/`);
    await page.go(-1, { wait: false });
    await page.reload({ wait: false });
    await page.navigate(`${base}/two`, { wait: false });
    await page.stop();
});

test(
    "a script whose document a navigation replaces says so, and does not run again",
    real,
    async () => {
        const page = await browsers.open(5, { restore: false });

        await page.navigate(`${base}/`);
        await page.evaluate("sessionStorage.setItem('runs', '0'); 1");

        // The script starts the navigation itself, and waits for ever: only the new document ends it.
        await assert.rejects(
            page.evaluate(`
                sessionStorage.setItem('runs', String(Number(sessionStorage.getItem('runs')) + 1));
                location.href = '/two';
                await new Promise(() => {});
            `),
            {
                message:
                    "The page loaded a new document, or closed, before the script finished: its result is lost. It did not run again.",
            },
        );
        await until(() => page.url === `${base}/two` && !browsers.state(5).loading, "the new page");
        assert.equal(await page.evaluate("sessionStorage.getItem('runs')"), "1");
    },
);

test(
    "a click waits for a moving target to stand still, and not for an endless animation",
    real,
    async () => {
        const page = await browsers.open(4, { restore: false });

        await page.navigate(`${base}/`);
        await page.setViewport({ width: 800, height: 900, scale: 1, mobile: false });
        // The button slides up fast, as a sheet does: a press sent to where it was measured
        // mid-slide lands on the floor behind it.
        await page.evaluate(`
            document.body.innerHTML = \`
                <style>
                    body { margin: 0; height: 100vh; overflow: hidden; }
                    #floor { position: fixed; inset: 0; }
                    #slide, #spin { position: fixed; left: 100px; width: 80px; height: 16px; }
                    #slide { top: 100px; }
                    #spin { top: 400px; height: 80px; animation: spin 700ms linear infinite; }
                    .moving #slide { animation: rise 500ms linear; }
                    @keyframes rise { from { transform: translateY(600px); } }
                    @keyframes spin { to { transform: rotate(360deg); } }
                </style>
                <button id="floor">Floor</button>
                <button id="slide">Slide</button>
                <button id="spin">Spin</button>\`;
            window.clicks = [];
            addEventListener("click", (event) => clicks.push(event.target.id));
            1
        `);

        for (let round = 0; round < 3; round++) {
            await page.evaluate("document.body.className = 'moving'; 1");
            assert.equal((await page.click({ selector: "#slide" })).label, 'button#slide "Slide"');
            await page.evaluate("document.body.className = ''; 1");
        }

        const started = Date.now();

        await page.click({ selector: "#spin" });
        assert.ok(
            Date.now() - started < 3000,
            `the spinner held the click for ${Date.now() - started} ms`,
        );
        assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify(clicks)")), [
            "slide",
            "slide",
            "slide",
            "spin",
        ]);
    },
);

test(
    "Pi uses the browser tool, and people watch and use the same page in the panel",
    real,
    async () => {
        const results: string[] = [];

        const route: FauxResponseStep = (context) => {
            const { role, text } = lastText(context as never);
            const call = (args: Parameters<typeof fauxToolCall>[1]) =>
                fauxAssistantMessage([fauxToolCall("browser", args)], { stopReason: "toolUse" });

            if (role === "toolResult") {
                results.push(text);

                return fauxAssistantMessage([fauxText("done")]);
            }

            if (text.includes("open the test page")) {
                return call({
                    action: "navigate",
                    url: base.replace("http://", ""),
                    snapshot: true,
                });
            }

            const resize = /resize to (1280x800|desktop)/.exec(text);

            if (resize) {
                return call({ action: "viewport", viewport: resize[1]! });
            }

            if (text.includes("take a screenshot")) {
                return call({ action: "screenshot" });
            }

            return fauxAssistantMessage([fauxText("ok")]);
        };

        const app: App = await openApp(scriptedModel(route), join(root, "app"));
        const { createHandler } = await import("../src/server/http.ts");
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
        const viewer = app.config.addUser("Vee", "viewer");
        const guest = app.config.addUser("Gus", "guest");
        const request = (token: string, path: string, body?: unknown) =>
            fetch(
                `${api}/${path}`,
                body === undefined
                    ? { headers: { authorization: `Bearer ${token}` } }
                    : {
                          method: "POST",
                          headers: {
                              authorization: `Bearer ${token}`,
                              "x-pocket": "1",
                              "content-type": "application/json",
                          },
                          body: JSON.stringify(body),
                      },
            );

        try {
            const id = await newSession(app);

            await loadTools(app, id, "browser");

            // A model that takes images keeps the screenshot in the transcript.
            await app.commands.configure(id, owner(app), {
                model: { provider: "faux", modelId: "faux-vision" },
            });
            const tab = fakeTab(id, owner(app));

            await app.attach(tab.client);
            assert.equal(tab.last("browser")?.open, false);

            await say(app, id, "open the test page");
            await until(() => results.length === 1, "the navigate result");
            assert.match(results[0]!, /\[e\d+\] button "Send"/);
            await until(() => tab.last("browser")?.url === `${base}/`, "the page reaching the tab");

            await say(app, id, "take a screenshot");
            await until(() => results.length === 2, "the screenshot result");
            const conversation = (await app.harness.conversation(id, BACKGROUND_CONTEXT))!;
            const entries = await conversation.entries({}, 256, undefined, BACKGROUND_CONTEXT);
            const shot = entries.items.find(
                (entry) =>
                    entry.kind === "pi.tool-result" &&
                    JSON.stringify(entry.model).includes("Screenshot of the viewport"),
            )!;

            assert.equal(
                (await app.transcripts.entryImage(id, shot.id as unknown as number, 0))?.mimeType,
                "image/jpeg",
                "Pi sees the screenshot",
            );

            const page = app.browsers.page(Number(id))!;
            const geometry = () => page.evaluate("`${innerWidth}×${innerHeight}`");

            assert.equal(await geometry(), "1920×1080", "fresh page uses Desktop");

            for (const [size, dimensions] of [
                ["1280x800", "1280×800"],
                ["desktop", "1920×1080"],
            ] as const) {
                const count = results.length;

                await say(app, id, `resize to ${size}`);
                await until(() => results.length > count, `the ${size} viewport result`);

                assert.equal(await geometry(), dimensions);
            }

            // Everyone who sees the session watches; only people who can steer use the page, and files are the owner's.
            await request(app.config.ownerToken, `c/${id}/browser/navigate`, { url: `${base}/` });
            const state = (await (await request(viewer.token, `c/${id}/browser`)).json()) as {
                open: boolean;
            };

            assert.equal(state.open, true);
            // The first frame comes a moment after the page opens: until then, the answer is 204.
            let frame = await request(viewer.token, `c/${id}/browser/frame?after=0`);

            await until(async () => {
                if (frame.status === 204) {
                    frame = await request(viewer.token, `c/${id}/browser/frame?after=0`);
                }

                return frame.status !== 204;
            }, "the first frame");
            assert.equal(frame.status, 200);
            assert.equal(frame.headers.get("content-type"), "image/jpeg");
            assert.equal(
                (await request(viewer.token, `c/${id}/browser/navigate`, { url: "example.com" }))
                    .status,
                403,
            );
            assert.equal(
                (await request(viewer.token, `c/${id}/browser/input`, { events: [] })).status,
                403,
            );
            const file = await request(guest.token, `c/${id}/browser/navigate`, {
                url: "file:///etc/hosts",
            });

            assert.equal(file.status, 400);
            assert.equal(
                (
                    await request(guest.token, `c/${id}/browser/navigate`, {
                        url: `${base.replace("http://", "")}/two`,
                    })
                ).status,
                200,
            );
            await until(
                () => app.browsers.page(Number(id))?.url === `${base}/two`,
                "the guest's address",
            );
            assert.deepEqual(await (await request(guest.token, `c/${id}/browser/servers`)).json(), {
                servers: [],
            });
            assert.equal((await request(guest.token, `c/${id}/browser/teleport`, {})).status, 404);
            app.detach(tab.client);
        } finally {
            server.closeAllConnections();
            server.close();
            await app.close();
        }
    },
);
