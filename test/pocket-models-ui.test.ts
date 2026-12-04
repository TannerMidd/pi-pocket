// Pocket Models in a real Chromium: the sheet of Pi Pocket's own local models, with Hush and Pippen voice set up for
// real through stand-in releases (`pocket-models-fake.ts`), so their downloads show their progress, fail, and come back
// with Retry. Pulse Nano and LANCET Guard show what their status says; their statuses are stood in for in the page,
// as the tests download neither.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { type FakeReleases, fakeReleases } from "./pocket-models-fake.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dataDir = join(root, "data");

let app: App;
let server: Server;
let releases: FakeReleases;
let browsers: Browsers;
let guestBrowsers: Browsers;
let page: BrowserPage;
let guestPage: BrowserPage;
let base = "";
let session: ConversationId;
let guestToken = "";

const inPage = async <T>(script: string, on = page): Promise<T> =>
    JSON.parse(await on.evaluate(script)) as T;

const see = (condition: string, what: string, on = page, timeoutMs = 20_000) =>
    until(
        () => inPage<boolean>(`return JSON.stringify(Boolean(${condition}))`, on),
        what,
        timeoutMs,
    );

const card = (id: string) => `document.querySelector('.models-card[data-model="${id}"]')`;
const cardState = (id: string, on = page) =>
    inPage<string | null>(`return JSON.stringify(${card(id)}?.dataset.state ?? null)`, on);
const heroTitle = (on = page) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector("#models-hero-title")?.textContent.replace(/\\s+/g, " ").trim() ?? "")`,
        on,
    );
const openModels = (on = page, focus = "") =>
    inPage(
        `(await import("/store.js")).openSheet({ type: "models"${focus ? `, focus: "${focus}"` : ""} }); return "null"`,
        on,
    );

/** Close the sheet, and wait until it and its step back are gone. */
async function closeSheets(on = page) {
    await inPage(`(await import("/store.js")).closeSheet(); return "null"`, on);
    await see(`document.querySelector(".sheet-host .sheet") === null`, "the sheet closed", on);
    await new Promise((resolve) => setTimeout(resolve, 300));
}

const enabled = (file: string) =>
    app.loader.list().find((each) => each.file === file)?.enabled === true;

before(async () => {
    if (chromium === undefined) {
        return;
    }

    releases = await fakeReleases(dataDir);
    process.env.PI_POCKET_HUSH_URL = releases.hushUrl;
    process.env.PI_POCKET_PIPPEN_VOICE_URL = releases.pippenUrl;
    app = await openApp(scriptedModel(), dataDir);
    session = await newSession(app);
    guestToken = app.config.addUser("Gale", "guest").token;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "models-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${session}`);
    await see(`document.querySelector(".composer textarea") !== null`, "the owner's app loaded");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    await guestBrowsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    await releases?.close();
    delete process.env.PI_POCKET_HUSH_URL;
    delete process.env.PI_POCKET_PIPPEN_VOICE_URL;
    cleanUp();
});

test(
    "a fresh owner sees every model's real state, and the Assistant's group ready to set up",
    real,
    async () => {
        await openModels();
        await see(`${card("hush")}?.dataset.state === "off"`, "Hush, off");

        assert.equal(await cardState("pippen"), "off");
        // Pulse Nano's own status, as the server sends it to the owner: not set up (or unavailable on this platform).
        assert.match(String(await cardState("pulse")), /^(missing|unavailable)$/);
        // Tests run with PI_POCKET_GUARD=off: the guard says it is unavailable.
        assert.equal(await cardState("lancet"), "unavailable");
        assert.equal(await heroTitle(), "Talk to PiP, on this server");

        const hero = await inPage<{ button: string; checkbox: boolean; size: string }>(`
        const hero = document.querySelector('[data-part="assistant-hero"]');
        return JSON.stringify({
            button: hero.querySelector(".models-go")?.textContent.trim() ?? "",
            checkbox: hero.querySelector('input[type="checkbox"]')?.checked === true,
            size: hero.textContent,
        });
    `);

        assert.equal(hero.button, "Get assistant ready");
        assert.equal(hero.checkbox, true, "spoken replies are included by default");
        assert.match(hero.size, /Downloads about 112 MB/);
        assert.ok(!enabled("hush.ts") && !enabled("pippen-voice.ts"), "nothing turned on yet");
    },
);

test(
    "Get assistant ready turns on Hush, then Pippen voice, with each download's progress",
    real,
    async () => {
        releases.hold("hush");
        releases.hold("pippen");
        await inPage(`document.querySelector(".models-go").click(); return "null"`);

        // Hush first: its step and its card show the same download, half done.
        await see(
            `document.querySelector('.models-step[data-step="hush"]')?.textContent.includes("3 of 6 MB")`,
            "Hush's step at 3 of 6 MB",
        );
        await see(
            `${card("hush")}?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "50"`,
            "Hush's card bar at 50%",
        );

        const during = await inPage<{
            title: string;
            pippen: string;
            live: string;
            voiceStep: string;
        }>(`
        return JSON.stringify({
            title: document.querySelector("#models-hero-title").textContent.replace(/\\s+/g, " ").trim(),
            pippen: ${card("pippen")}.dataset.state,
            live: document.querySelector('.models-hero [role="status"]').textContent.trim(),
            voiceStep: document.querySelector('.models-step[data-step="pippen"]').textContent,
        });
    `);

        assert.match(during.title, /^Getting ready \d+%$/);
        assert.equal(during.pippen, "waiting", "Pippen voice waits for Hush");
        assert.equal(
            during.live,
            "Hush: downloading.",
            "one live line per step, never each percent",
        );
        assert.match(during.voiceStep, /Next · 38 MB/);
        assert.ok(enabled("hush.ts"), "Hush is on");

        releases.release("hush");
        await see(`${card("hush")}?.dataset.state === "ready"`, "Hush ready");
        await see(
            `${card("pippen")}?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "50"`,
            "Pippen voice's download at 50%",
        );
        assert.ok(enabled("pippen-voice.ts"), "Pippen voice is on");
    },
);

test(
    "closing the sheet part-way leaves the setup going, and opening it again shows its progress",
    real,
    async () => {
        await closeSheets();
        await see(`document.querySelector(".models-sheet") === null`, "the sheet closed");
        await openModels();
        await see(
            `${card("pippen")}?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "50" && document.querySelector('.models-step[data-step="pippen"]')?.textContent.includes("2 of 4 MB")`,
            "Pippen voice's progress again, in its card and its step",
        );

        releases.release("pippen");
        await see(`${card("pippen")}?.dataset.state === "ready"`, "Pippen voice ready");
        await see(
            `document.querySelector("#models-hero-title")?.textContent.trim() === "Ready to talk"`,
            "ready",
        );

        const after = await inPage<{
            speak: boolean;
            mic: boolean;
            voice: boolean;
            spoken: boolean;
        }>(`
        return JSON.stringify({
            speak: (await import("/theme.js")).prefs().assistantSpeak === true,
            mic: (await import("/voice.js")).moduleDictationAvailable(),
            voice: (await import("/speech.js")).speechAvailable(),
            spoken: document.querySelector('[data-part="assistant-hero"] [role="switch"][aria-label="Spoken replies"]')?.getAttribute("aria-checked") === "true",
        });
    `);

        assert.deepEqual(after, { speak: true, mic: true, voice: true, spoken: true });
        assert.ok(existsSync(join(dataDir, "models", "hush", "moonshine-base-int8", "vocab.json")));
    },
);

test("running Get assistant ready again changes nothing and downloads nothing", real, async () => {
    const downloads = releases.downloads();

    await inPage(
        `await (await import("/pocket-models.js")).getAssistantReady({ spoken: true }); return "null"`,
    );

    assert.equal(releases.downloads(), downloads, "no download started");
    assert.equal(await heroTitle(), "Ready to talk");
    assert.equal(await cardState("hush"), "ready");
    assert.equal(await cardState("pippen"), "ready");
    assert.ok(enabled("hush.ts") && enabled("pippen-voice.ts"));
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".models-go") === null)`,
        ),
        true,
        "no setup button once ready",
    );
});

test("a download that fails shows Failed with its reason, and Retry sets it up", real, async () => {
    // Remove asks first, and keeps focus in the card.
    await inPage(
        `${card("hush")}.querySelector(".models-card-foot .button.ghost").click(); return "null"`,
    );
    await see(
        `document.activeElement?.closest(".models-confirm") !== null`,
        "the question, with its first button focused",
    );
    await inPage(
        `${card("hush")}.querySelector(".models-confirm .button.danger").click(); return "null"`,
    );
    await see(`${card("hush")}?.dataset.state === "missing"`, "Hush's model removed");

    // The overlay's "Local dictation needed" opens this sheet, its group's button focused.
    await closeSheets();
    await see(
        `!(await import("/voice.js")).moduleDictationAvailable()`,
        "the mic no longer Hush's",
    );
    await inPage(`(await import("/assistant-mode.js")).openAssistant(); return "null"`);
    await see(
        `document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null`,
        "no-hush",
    );
    await inPage(
        `document.querySelector(".assistant-notice-actions button").click(); return "null"`,
    );
    await see(
        `document.querySelector(".models-sheet") !== null && document.activeElement?.classList.contains("models-go")`,
        "Pocket Models, with Get assistant ready focused",
    );

    releases.failOnce("hush");
    await inPage(`document.querySelector(".models-go").click(); return "null"`);
    await see(`${card("hush")}?.dataset.state === "failed"`, "Hush failed");
    await see(
        `document.querySelector("#models-hero-title")?.textContent.trim() === "Dictation did not set up"`,
        "the group says so",
    );

    const failed = await inPage<{ title: string; reason: string; retry: string }>(`
        return JSON.stringify({
            title: document.querySelector("#models-hero-title").textContent.trim(),
            reason: ${card("hush")}.querySelector(".error-box")?.textContent ?? "",
            retry: ${card("hush")}.querySelector(".models-card-foot .button.primary")?.textContent.trim() ?? "",
        });
    `);

    assert.equal(failed.title, "Dictation did not set up");
    assert.match(failed.reason, /answered 503/);
    assert.equal(failed.retry, "Retry");

    await inPage(
        `${card("hush")}.querySelector(".models-card-foot .button.primary").click(); return "null"`,
    );
    await see(`${card("hush")}?.dataset.state === "ready"`, "Hush ready after Retry");
    await see(
        `document.querySelector("#models-hero-title")?.textContent.trim() === "Ready to talk"`,
        "ready again",
    );
});

test(
    "Pulse Nano and LANCET Guard show each state their status gives, with its actions",
    real,
    async () => {
        const pulse = async (status: Record<string, unknown>) => {
            await inPage(`
            const { store } = await import("/store.js");
            store.set({ server: { ...store.state.server, localClassifier: ${JSON.stringify(status)} } });
            return "null";
        `);
        };

        const guard = async (status: Record<string, unknown>) => {
            await inPage(`
            const { store } = await import("/store.js");
            store.set({ guard: ${JSON.stringify(status)} });
            return "null";
        `);
        };

        // A card's buttons and switches, by their names.
        const foot = (id: string) =>
            inPage<string>(
                `return JSON.stringify([...(${card(id)}?.querySelectorAll(".models-card-foot button") ?? [])].map((each) => each.getAttribute("aria-label") ?? each.textContent.trim()).join(" · "))`,
            );

        // The page's own calls to Pulse Nano's and LANCET Guard's setup are kept here, and never download anything.
        await inPage(`
        window.setupCalls = [];
        window.realFetch ??= window.fetch;
        window.fetch = async (url, init) => {
            if (String(url).includes("/api/classifier/local/setup") || String(url).includes("/api/guard/model")) {
                window.setupCalls.push(String(url));
                return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            }
            return window.realFetch(url, init);
        };
        return "null";
    `);

        try {
            await pulse({
                state: "missing",
                spec: "local/pulse-nano",
                detail: "Pulse Nano is not set up yet.",
            });
            await see(`${card("pulse")}?.dataset.state === "missing"`, "Pulse Nano: not set up");
            assert.equal(await foot("pulse"), "Set up");
            await inPage(
                `${card("pulse")}.querySelector(".models-card-foot .button.primary").click(); return "null"`,
            );
            await see(
                `window.setupCalls.some((url) => url.endsWith("/api/classifier/local/setup"))`,
                "Pulse set up",
            );

            await pulse({
                state: "downloading",
                spec: "local/pulse-nano",
                detail: "Downloading model.onnx (118 MB, 2/3)…",
            });
            await see(`${card("pulse")}?.dataset.state === "installing"`, "Pulse Nano: setting up");

            const step = await inPage<{ line: string; known: boolean }>(`
            const bar = ${card("pulse")}.querySelector('[role="progressbar"]');
            return JSON.stringify({
                line: ${card("pulse")}.querySelector(".models-progress-line").textContent.trim(),
                known: bar.hasAttribute("aria-valuenow"),
            });
        `);

            assert.equal(step.line, "Downloading model.onnx (118 MB, 2/3)…");
            assert.equal(
                step.known,
                false,
                "a step line and a moving bar, with no made-up percent",
            );

            await pulse({
                state: "ready",
                spec: "local/pulse-nano",
                version: "0.4.2",
                latestVersion: "0.5.0",
                updateAvailable: true,
                sizeMb: 122.6,
                detail: "",
            });
            await see(`${card("pulse")}?.dataset.state === "update"`, "Pulse Nano: update");
            assert.equal(await foot("pulse"), "Update to v0.5.0 · Remove · Use as classifier");
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(${card("pulse")}.querySelector(".models-facts").textContent)`,
                ),
                /v0\.4\.2.*122\.6 MB/,
            );

            await pulse({
                state: "failed",
                spec: "local/pulse-nano",
                detail: "Pulse Nano setup failed: offline",
            });
            await see(`${card("pulse")}?.dataset.state === "failed"`, "Pulse Nano: failed");
            assert.equal(await foot("pulse"), "Retry");

            await guard({
                available: false,
                enabled: false,
                detail: "",
                model: {
                    state: "missing",
                    detail: "Installs specpi-lancet-guard and the LANCET Nano model.",
                },
            });
            await see(`${card("lancet")}?.dataset.state === "missing"`, "LANCET Guard: not set up");
            await inPage(
                `${card("lancet")}.querySelector(".models-card-foot .button.primary").click(); return "null"`,
            );
            await see(
                `window.setupCalls.some((url) => url.endsWith("/api/guard/model"))`,
                "LANCET set up",
            );

            await guard({
                available: false,
                enabled: false,
                detail: "",
                model: {
                    state: "downloading",
                    detail: "Checking the LANCET model against its checksums.",
                },
            });
            await see(
                `${card("lancet")}?.dataset.state === "installing"`,
                "LANCET Guard: setting up",
            );
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(${card("lancet")}.querySelector(".models-progress-line").textContent)`,
                ),
                /Checking the LANCET model/,
            );

            await guard({
                available: true,
                enabled: true,
                detail: "",
                model: { state: "ready", detail: "" },
            });
            await see(`${card("lancet")}?.dataset.state !== "installing"`, "LANCET Guard: set up");

            const ready = await inPage<{ size: string; manage: boolean }>(`
            return JSON.stringify({
                size: ${card("lancet")}.querySelector(".models-facts").textContent,
                manage: [...${card("lancet")}.querySelectorAll("button")].some((each) => each.textContent.includes("Manage in Extensions")),
            });
        `);

            assert.match(ready.size, /≈113 MB/);
            assert.equal(ready.manage, true, "its update and removal are in Extensions");
        } finally {
            await inPage(`window.fetch = window.realFetch; return "null"`);
            await closeSheets();
            // The server's own statuses come back with the next hello.
            await page.navigate(`${base}/s/${session}`);
            await see(`document.querySelector(".composer textarea") !== null`, "the app again");
        }
    },
);

test(
    "a non-owner sees what is ready, asks the owner for the rest, and keeps their own preferences",
    real,
    async () => {
        guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "models-guest-")),
            load: async () => undefined,
            save: () => {},
        });
        guestPage = await guestBrowsers.open(1);
        await guestPage.setViewport(VIEWPORTS.mobile);
        await guestPage.navigate(`${base}/login?token=${encodeURIComponent(guestToken)}`);
        await see(
            `(await import("/store.js")).store.state.me?.role === "guest"`,
            "the guest's app",
            guestPage,
        );
        await openModels(guestPage);
        await see(
            `${card("hush")}?.dataset.state === "ready"`,
            "Hush ready, for the guest",
            guestPage,
        );

        const seen = await inPage<{
            title: string;
            buttons: string[];
            switches: number;
            pulse: string;
            pulseText: string;
        }>(
            `
        const sheet = document.querySelector(".models-sheet");
        return JSON.stringify({
            title: document.querySelector("#models-hero-title").textContent.trim(),
            buttons: [...sheet.querySelectorAll(".models-card .button")].map((each) => each.textContent.trim()),
            switches: sheet.querySelectorAll('.models-card [role="switch"]').length,
            pulse: ${card("pulse")}.dataset.state,
            pulseText: ${card("pulse")}.textContent,
        });
    `,
            guestPage,
        );

        assert.equal(seen.title, "Dictation is ready");
        assert.deepEqual(seen.buttons, [], "no Set up, Update, or Remove for a guest");
        assert.equal(seen.switches, 0, "no module switches for a guest");
        assert.equal(seen.pulse, "locked");
        assert.match(seen.pulseText, /Owner only/);

        // The server refuses a guest's setup as before.
        const refused = await inPage<number>(
            `try { await (await import("/store.js")).api("x/hush/setup", {}); return "200"; } catch (error) { return JSON.stringify(error.status); }`,
            guestPage,
        );

        assert.equal(refused, 404);

        // Where PiP is theirs, their own settings show and change: here, a page that says it is (the server says so
        // again with each hello).
        const pipHere = () =>
            inPage(
                `const { store } = await import("/store.js"); store.set({ server: { ...store.state.server, pip: true } }); return "null"`,
                guestPage,
            );

        await pipHere();

        const spokenSwitch = `document.querySelector('[data-part="assistant-hero"] [role="switch"][aria-label="Spoken replies"]')`;

        await see(
            `${spokenSwitch}?.disabled === false`,
            "the guest's Spoken replies switch",
            guestPage,
        );

        const before = await inPage<boolean>(
            `return JSON.stringify((await import("/theme.js")).prefs().assistantSpeak === true)`,
            guestPage,
        );

        await inPage(`${spokenSwitch}.click(); return "null"`, guestPage);
        await see(
            `(await import("/theme.js")).prefs().assistantSpeak === ${!before}`,
            "the guest's own Spoken replies changed",
            guestPage,
        );

        // Pippen voice goes: the guest is asked to ask the owner, here and in its card.
        await app.setExtensionEnabled(owner(app), "pippen-voice.ts", false);
        await see(
            `${card("pippen")}?.dataset.state === "off"`,
            "Pippen voice off, for the guest",
            guestPage,
        );
        assert.match(
            await inPage<string>(`return JSON.stringify(${card("pippen")}.textContent)`, guestPage),
            /Ask the owner to set this up\./,
        );
        // The owner's change sends every tab a new hello, which says again that PiP is not theirs: say it is once more.
        await see(
            `(await (async () => { const { store } = await import("/store.js"); if (!store.state.server.pip) store.set({ server: { ...store.state.server, pip: true } }); await new Promise((r) => setTimeout(r, 100)); return document.querySelector('[data-part="assistant-hero"]').textContent.includes("Spoken replies need Pippen voice. Ask the owner to set this up."); })())`,
            "the guest asked to ask the owner for spoken replies",
            guestPage,
        );
        await inPage(
            `[...document.querySelectorAll(".models-hero-shortcut button")].find((each) => each.textContent.trim() === "Change").click(); return "null"`,
            guestPage,
        );
        await see(
            `document.activeElement?.classList.contains("shortcut-field")`,
            "App settings, with the guest's own Shortcut field focused",
            guestPage,
        );
        await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);
    },
);
