// Pocket Models in a real Chromium: the sheet of Pi Pocket's own local models, with Hush and Pippen voice set up for
// real through stand-in releases (`pocket-models-fake.ts`), so their downloads show their progress, fail, update, and
// come back with Retry. Pulse Nano and LANCET Guard show what their status says; their statuses are stood in for in
// the page, as the tests download neither. Network blips and a server that lost a download are stood in for by the
// page's own `fetch`, which a test can make fail or answer for a moment.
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
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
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
const opened: Browsers[] = [];
let page: BrowserPage;
let base = "";
let session: ConversationId;
let guestToken = "";
let viewerToken = "";

const inPage = async <T>(script: string, on = page): Promise<T> =>
    JSON.parse(await on.evaluate(script)) as T;

const see = (condition: string, what: string, on = page, timeoutMs = 30_000) =>
    until(
        () => inPage<boolean>(`return JSON.stringify(Boolean(${condition}))`, on),
        what,
        timeoutMs,
    );

const run = (script: string, on = page) => inPage(`${script}; return "null"`, on);

const card = (id: string) => `document.querySelector('.models-card[data-model="${id}"]')`;
const hero = `document.querySelector('[data-part="assistant-hero"]')`;
const titleIs = (text: string) =>
    `document.querySelector("#models-hero-title")?.textContent.replace(/\\s+/g, " ").trim() === ${JSON.stringify(text)}`;
const cardState = (id: string, on = page) =>
    inPage<string | null>(`return JSON.stringify(${card(id)}?.dataset.state ?? null)`, on);
const heroTitle = (on = page) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector("#models-hero-title")?.textContent.replace(/\\s+/g, " ").trim() ?? "")`,
        on,
    );
const textOf = (selector: string, on = page) =>
    inPage<string>(
        `return JSON.stringify(${selector}?.textContent.replace(/\\s+/g, " ") ?? "")`,
        on,
    );
/** The first button in `scope` whose words, name, or menu row's name are `text`. */
const button = (scope: string, text: string) =>
    `[...(${scope}?.querySelectorAll("button") ?? [])].find((each) => [each.getAttribute("aria-label"), each.textContent.trim(), each.querySelector(".menu-name")?.textContent.trim()].includes(${JSON.stringify(text)}))`;

/** Click that button once it shows and takes clicks (a card's buttons are off while its action runs). */
async function click(scope: string, text: string, on = page) {
    await see(`${button(scope, text)}?.disabled === false`, `${text}, to click`, on);
    await run(`${button(scope, text)}.click()`, on);
}

/** A card's buttons and switches, by their names. */
const foot = (id: string, on = page) =>
    inPage<string>(
        `return JSON.stringify([...(${card(id)}?.querySelectorAll(".models-card-foot button") ?? [])].map((each) => each.getAttribute("aria-label") ?? each.textContent.trim()).join(" · "))`,
        on,
    );
const openModels = (on = page, focus = "") =>
    run(
        `(await import("/store.js")).openSheet({ type: "models"${focus ? `, focus: "${focus}"` : ""} })`,
        on,
    );
const pocketApi = (path: string, method = "GET", on = page) =>
    run(
        `await (await import("/store.js")).api(${JSON.stringify(path)}, undefined, { method: ${JSON.stringify(method)} })`,
        on,
    );

/** Close the sheet, and wait until it and its step back are gone. */
async function closeSheets(on = page) {
    await run(`(await import("/store.js")).closeSheet()`, on);
    await see(`document.querySelector(".sheet-host .sheet") === null`, "the sheet closed", on);
    await new Promise((resolve) => setTimeout(resolve, 300));
}

const enabled = (file: string) =>
    app.loader.list().find((each) => each.file === file)?.enabled === true;

/**
 * Stand in for the server in the page: `fakes` are `{ match, method, times, fail, json, delay }`, tried in order on
 * each `fetch` whose address has `match`; `fail` throws as a lost connection does, and `delay` answers late. `calls`
 * keeps what each answered.
 */
const FETCH = `
    window.realFetch ??= window.fetch;
    window.fakes ??= [];
    window.calls ??= [];
    window.fetch = async (url, init) => {
        const address = String(url);
        const method = init?.method ?? "GET";
        const fake = window.fakes.find(
            (each) => address.includes(each.match) && (each.method ?? "GET") === method && each.times !== 0,
        );

        if (fake === undefined) {
            return window.realFetch(url, init);
        }

        if (typeof fake.times === "number") {
            fake.times--;
        }

        window.calls.push({ address, method, body: init?.body ?? null });

        if (fake.delay) {
            await new Promise((resolve) => setTimeout(resolve, fake.delay));
        }

        if (fake.fail) {
            throw new TypeError("Failed to fetch");
        }

        return new Response(JSON.stringify(fake.json ?? {}), {
            status: fake.status ?? 200,
            headers: { "content-type": "application/json" },
        });
    };
`;

const fake = (each: Record<string, unknown>, on = page) =>
    run(`${FETCH}; window.fakes.push(${JSON.stringify(each)})`, on);
const unfake = (on = page) => run(`window.fakes = []; window.calls = []`, on);
const calls = (on = page) =>
    inPage<{ address: string; method: string; body: string | null }[]>(
        `return JSON.stringify(window.calls ?? [])`,
        on,
    );

/** Another browser of its own, signed in with `token`. */
async function browserFor(token: string, viewport = VIEWPORTS.desktop): Promise<BrowserPage> {
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "models-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    opened.push(browsers);

    const other = await browsers.open(1);

    await other.setViewport(viewport);
    await other.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
    await other.navigate(`${base}/s/${session}`);
    await see(`(await import("/store.js")).store.state.me !== null`, "another app loaded", other);

    return other;
}

/** Remove a model through its own route, as its card's Remove does, and wait until the sheet shows it. */
async function removeOnServer(id: "hush" | "pippen") {
    await pocketApi(`x/${id === "hush" ? "hush" : "pippen-voice"}/setup`, "DELETE");
    await see(`${card(id)}?.dataset.state === "missing"`, `${id}'s model removed`);
}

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
    viewerToken = app.config.addUser("Vic", "viewer").token;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    page = await browserFor(app.config.ownerToken);
    await see(`document.querySelector(".composer textarea") !== null`, "the owner's app loaded");
});

after(async () => {
    for (const browsers of opened) {
        await browsers.closeAll({ final: true });
    }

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

        const shown = await inPage<{ button: string; checkbox: boolean; size: string }>(`
            return JSON.stringify({
                button: ${hero}.querySelector(".models-go")?.textContent.trim() ?? "",
                checkbox: ${hero}.querySelector('input[type="checkbox"]')?.checked === true,
                size: ${hero}.textContent,
            });
        `);

        assert.equal(shown.button, "Get assistant ready");
        assert.equal(shown.checkbox, true, "spoken replies are included by default");
        assert.match(shown.size, /Downloads about 112 MB/);
        assert.ok(!enabled("hush.ts") && !enabled("pippen-voice.ts"), "nothing turned on yet");
    },
);

test("the Menu, App settings, the launcher, and Providers open Pocket Models", real, async () => {
    const opensModels = async (what: string, focused: boolean) => {
        await see(
            `(await import("/store.js")).store.state.sheet?.type === "models" && document.querySelector(".models-sheet") !== null${focused ? ` && document.activeElement?.classList.contains("models-go")` : ""}`,
            what,
        );
        await closeSheets();
    };

    await run(`(await import("/store.js")).openSheet({ type: "menu" })`);
    await see(`document.querySelector(".menu-row") !== null`, "the menu");
    await click(`document.querySelector(".sheet")`, "Pocket Models");
    await opensModels("Menu → Pocket Models", false);

    await run(`(await import("/store.js")).openSheet({ type: "menu", section: "settings" })`);
    await see(`document.querySelector(".shortcut-field") !== null`, "App settings");
    await click(`document.querySelector(".sheet")`, "Set up…");
    await opensModels("App settings → Set up… opens it, its button focused", true);

    await run(`(await import("/store.js")).store.set({ launcher: true })`);
    await see(`document.querySelector(".launcher input") !== null`, "the launcher");
    await run(`
            const input = document.querySelector(".launcher input");
            input.value = "Set up Assistant";
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
    await see(
        `[...document.querySelectorAll(".launcher-item")].some((row) => row.textContent.includes("Set up Assistant"))`,
        "the launcher's Set up Assistant",
    );
    await run(
        `[...document.querySelectorAll(".launcher-item")].find((row) => row.textContent.includes("Set up Assistant")).click()`,
    );
    await opensModels("the launcher's Set up Assistant opens it, its button focused", true);

    await run(`(await import("/store.js")).openSheet({ type: "providers" })`);
    await see(
        `[...document.querySelectorAll(".sheet button.link")].some((each) => each.textContent.trim() === "Pocket Models")`,
        "Providers' link",
    );
    assert.match(
        await textOf(`document.querySelector(".sheet")`),
        /images and custom schemas still need a cloud classifier/,
    );
    await run(
        `[...document.querySelectorAll(".sheet button.link")].find((each) => each.textContent.trim() === "Pocket Models").click()`,
    );
    await opensModels("Providers → Pocket Models", false);
    await openModels();
    await see(`document.querySelector(".models-go") !== null`, "the sheet again");
});

test(
    "Get assistant ready turns on Hush, then Pippen voice, with each download's progress",
    real,
    async () => {
        releases.hold("hush");
        releases.hold("pippen");
        await run(`document.querySelector(".models-go").click()`);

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
        await openModels();
        await see(
            `${card("pippen")}?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "50" && document.querySelector('.models-step[data-step="pippen"]')?.textContent.includes("2 of 4 MB")`,
            "Pippen voice's progress again, in its card and its step",
        );

        releases.release("pippen");
        await see(`${card("pippen")}?.dataset.state === "ready"`, "Pippen voice ready");
        await see(titleIs("Ready to talk"), "ready");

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
                spoken: ${hero}.querySelector('[role="switch"][aria-label="Spoken replies"]')?.getAttribute("aria-checked") === "true",
            });
        `);

        assert.deepEqual(after, { speak: true, mic: true, voice: true, spoken: true });
        assert.ok(existsSync(join(dataDir, "models", "hush", "moonshine-base-int8", "vocab.json")));
    },
);

test("running Get assistant ready again changes nothing and downloads nothing", real, async () => {
    const downloads = releases.downloads();

    await run(`await (await import("/pocket-models.js")).getAssistantReady({ spoken: true })`);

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

test("the owner's own settings: Spoken replies, and Change for the shortcut", real, async () => {
    const spoken = `${hero}.querySelector('[role="switch"][aria-label="Spoken replies"]')`;

    await run(`${spoken}.click()`);
    await see(`(await import("/theme.js")).prefs().assistantSpeak === false`, "Spoken replies off");
    await run(`${spoken}.click()`);
    await see(`(await import("/theme.js")).prefs().assistantSpeak === true`, "Spoken replies on");

    await click(`document.querySelector(".models-hero-shortcut")`, "Change");
    await see(
        `document.activeElement?.classList.contains("shortcut-field")`,
        "App settings, with the Shortcut field focused",
    );
    await closeSheets();
    await openModels();
    await see(titleIs("Ready to talk"), "the sheet again");
});

test(
    "an update that fails keeps the model and says why; the next one sets it up",
    real,
    async () => {
        // Hush's model from before the pinned version: its status offers an update.
        writeFileSync(
            join(dataDir, "models", "hush", "moonshine-base-int8", "manifest.json"),
            JSON.stringify({ schemaVersion: 1, version: "0.3.0" }),
        );
        await run(`await (await import("/pocket-models.js")).refreshModels()`);
        await see(`${card("hush")}?.dataset.state === "update"`, "Hush: update");
        assert.equal(await foot("hush"), "Update to v0.3.1 · Remove · Hush on");
        assert.match(await textOf(hero), /Hush v0\.3\.1 is out/);

        releases.failOnce("hush");
        await click(card("hush"), "Update to v0.3.1");
        await see(
            `${card("hush")}?.querySelector(".error-box")?.textContent.startsWith("Update failed:")`,
            "the update's failure, in its card",
        );
        assert.match(await textOf(`${card("hush")}.querySelector(".error-box")`), /503/);
        assert.equal(await cardState("hush"), "update", "the model before it still works");

        await click(card("hush"), "Update to v0.3.1");
        await see(`${card("hush")}?.dataset.state === "ready"`, "Hush updated");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(${card("hush")}.querySelector(".error-box") === null)`,
            ),
            true,
        );
    },
);

test(
    "Remove asks first; Esc and its answers keep focus in the card; a failed download says why, and Retry sets it up",
    real,
    async () => {
        const remove = `[...${card("hush")}.querySelectorAll(".models-card-foot button")].find((each) => each.textContent.trim() === "Remove")`;

        await see(`${remove}?.disabled === false`, "Remove, to click");
        await run(`${remove}.focus(); ${remove}.click()`);
        await see(
            `document.activeElement?.closest(".models-confirm") !== null`,
            "the question, with its first button focused",
        );
        await run(
            `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
        );
        await see(
            `${card("hush")}.querySelector(".models-confirm") === null && document.activeElement === ${remove}`,
            "Esc: no question, and focus back on Remove",
        );
        assert.ok(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".models-sheet") !== null)`,
            ),
            "Esc closed the question, not the sheet",
        );

        await run(`${remove}.click()`);
        await see(`${card("hush")}?.querySelector(".models-confirm") !== null`, "the question");
        await run(`${card("hush")}.querySelector(".models-confirm .button.danger").click()`);
        await see(`${card("hush")}?.dataset.state === "missing"`, "Hush's model removed");
        await see(
            `document.activeElement !== document.body && ${card("hush")}.contains(document.activeElement)`,
            "focus stays in the card",
        );

        // The overlay's "Local dictation needed" opens this sheet, its group's button focused.
        await closeSheets();
        await see(
            `!(await import("/voice.js")).moduleDictationAvailable()`,
            "the mic no longer Hush's",
        );
        await run(`(await import("/assistant-mode.js")).openAssistant()`);
        await see(
            `document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null`,
            "no-hush",
        );
        await run(`document.querySelector(".assistant-notice-actions button").click()`);
        await see(
            `document.querySelector(".models-sheet") !== null && document.activeElement?.classList.contains("models-go")`,
            "Pocket Models, with Get assistant ready focused",
        );

        releases.failOnce("hush");
        await run(`document.querySelector(".models-go").click()`);
        await see(`${card("hush")}?.dataset.state === "failed"`, "Hush failed");
        await see(titleIs("Dictation did not set up"), "the group says so");
        assert.match(await textOf(`${card("hush")}.querySelector(".error-box")`), /answered 503/);
        assert.equal(await foot("hush"), "Retry · Hush on");

        // A card's own failure keeps its words on the card until a later setup, from anywhere, makes it ready.
        releases.failOnce("hush");
        const asked = releases.downloads();

        await click(card("hush"), "Retry");

        for (let tries = 0; releases.downloads() === asked; tries++) {
            assert.ok(tries < 200, "Retry asked for the model again");
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        await see(
            `${card("hush")}?.dataset.state === "failed" && ${button(card("hush"), "Retry")}?.disabled === false && ${card("hush")}.querySelector(".error-box") !== null`,
            "Retry failed, and the card says why",
        );
        // The sheet draws again as the statuses come back: click the group's button once it is there.
        await see(
            `(() => { const go = document.querySelector(".models-go"); go?.disabled === false && go.click(); return go?.disabled === false; })()`,
            "the group's button, clicked",
        );
        await see(`${card("hush")}?.dataset.state === "ready"`, "Hush ready from the group");
        await see(
            `${card("hush")}.querySelector(".error-box") === null`,
            "the card's old failure is gone",
        );
        await see(titleIs("Ready to talk"), "ready again");
    },
);

test(
    "Pippen voice failing part-way: Try again; and without spoken replies, Set up spoken replies later",
    real,
    async () => {
        await removeOnServer("hush");
        await removeOnServer("pippen");
        await see(titleIs("Talk to PiP, on this server"), "fresh again");

        // Pippen voice fails after Hush is done: the group says which, and Try again finishes it.
        releases.failOnce("pippen");
        await run(`document.querySelector(".models-go").click()`);
        await see(titleIs("Spoken replies did not set up"), "Pippen voice failed");
        assert.equal(await cardState("hush"), "ready");
        assert.equal(await cardState("pippen"), "failed");
        await click(hero, "Try again");
        await see(titleIs("Ready to talk"), "ready after Try again");
        assert.equal(await cardState("pippen"), "ready");

        // Without spoken replies: Hush alone, then Set up spoken replies when wanted.
        await removeOnServer("hush");
        await removeOnServer("pippen");
        await run(`(await import("/theme.js")).setPrefs({ assistantSpeak: false })`);
        await run(`${hero}.querySelector('input[type="checkbox"]').click()`);
        assert.match(await textOf(hero), /Downloads about 74 MB: Hush only/);
        releases.hold("hush");
        await run(`document.querySelector(".models-go").click()`);
        await see(
            `document.querySelector('.models-step[data-step="hush"]')?.textContent.includes("3 of 6 MB")`,
            "Hush downloading",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll(".models-step").length)`,
            ),
            1,
            "Hush is the only step",
        );
        releases.release("hush");
        await see(titleIs("Ready to talk"), "dictation ready");
        assert.equal(await cardState("pippen"), "missing", "Pippen voice left as it was");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify((await import("/theme.js")).prefs().assistantSpeak)`,
            ),
            false,
        );

        await click(hero, "Set up spoken replies (≈38 MB)");
        await see(`${card("pippen")}?.dataset.state === "ready"`, "Pippen voice ready");
        await see(
            `(await import("/theme.js")).prefs().assistantSpeak === true`,
            "Spoken replies on",
        );
    },
);

test(
    "a download's status that fails for a moment is waited for; a lost download and a model turned off say so",
    real,
    async () => {
        const failedRun = () =>
            inPage<string | null>(
                `return JSON.stringify((await import("/pocket-models.js")).modelsState().run?.failed ?? null)`,
            );

        // Six reads of Hush's status fail as a lost connection does: the setup waits, and goes on.
        await removeOnServer("hush");
        releases.hold("hush");
        await run(`document.querySelector(".models-go").click()`);
        await see(
            `document.querySelector('.models-step[data-step="hush"]')?.dataset.phase === "downloading"`,
            "Hush downloading",
        );
        await fake({ match: "/api/x/hush/status", times: 6, fail: true });
        await see(`window.fakes[0].times === 0`, "six reads failed");
        releases.release("hush");
        await see(titleIs("Ready to talk"), "ready after the blips");
        assert.equal(await failedRun(), null, "the run did not stop");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify((await import("/pocket-models.js")).modelsState().run.steps.pippen)`,
            ),
            "done",
            "the run went on to Pippen voice",
        );
        await unfake();

        // The server answers as one that restarted mid-download: it has no model, and no download.
        await removeOnServer("hush");
        releases.hold("hush");
        await run(`document.querySelector(".models-go").click()`);
        await see(
            `document.querySelector('.models-step[data-step="hush"]')?.dataset.phase === "downloading"`,
            "Hush downloading",
        );
        // Every read for a moment: the setup's own, and the sheet's.
        await fake({
            match: "/api/x/hush/status",
            times: 3,
            json: {
                state: "missing",
                detail: "Set up downloads the Moonshine Base model (about 74 MB).",
            },
        });
        await see(titleIs("Dictation did not set up"), "the group says it stopped");
        assert.match(
            await textOf(`${hero}.querySelector(".error-box")`),
            /Hush's download stopped before it finished: the server may have restarted\. Try again\./,
        );
        await unfake();
        releases.release("hush");
        await see(`${card("hush")}?.dataset.state === "ready"`, "the server's download ended");

        // Hush turned off part-way, by another owner: the group says so, not the route's 404.
        await removeOnServer("hush");
        releases.hold("hush");
        await run(`document.querySelector(".models-go").click()`);
        await see(
            `document.querySelector('.models-step[data-step="hush"]')?.dataset.phase === "downloading" && ${card("hush")}?.dataset.state === "installing"`,
            "Hush downloading",
        );
        await app.setExtensionEnabled(owner(app), "hush.ts", false);
        await see(titleIs("Dictation did not set up"), "the group says it stopped");
        assert.match(
            await textOf(`${hero}.querySelector(".error-box")`),
            /^Hush was turned off during setup\.$/,
        );
        releases.release("hush");
        await click(hero, "Try again");
        await see(titleIs("Ready to talk"), "ready after Try again");
    },
);

test(
    "a download one tab starts shows in another, and the group follows a card's own Set up",
    real,
    async () => {
        const other = await browserFor(app.config.ownerToken);

        await openModels(other);
        await removeOnServer("hush");
        await see(`${card("hush")}?.dataset.state === "missing"`, "the other tab: missing", other);

        releases.hold("hush");
        await click(card("hush"), "Set up");
        // At once, before a download shows: the group shows the card's setup, with no button of its own.
        await see(
            `document.querySelector('.models-step[data-step="hush"]') !== null && document.querySelector(".models-go") === null`,
            "the group follows the card's Set up",
        );
        await see(
            `${card("hush")}?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "50" && document.querySelector('.models-step[data-step="hush"]') !== null && document.querySelector(".models-go") === null`,
            "the other tab follows the download",
            other,
        );
        releases.release("hush");
        await see(`${card("hush")}?.dataset.state === "ready"`, "ready here");
        await see(`${card("hush")}?.dataset.state === "ready"`, "ready there", other);
    },
);

test(
    "Pulse Nano and LANCET Guard show each state their status gives, with its actions",
    real,
    async () => {
        const pulse = (status: Record<string, unknown>, chosen: string | null = null) =>
            run(`
                const { store } = await import("/store.js");
                store.set({ server: { ...store.state.server, classifierModel: ${JSON.stringify(chosen)}, localClassifier: ${JSON.stringify(status)} } });
            `);
        const guard = (status: Record<string, unknown>) =>
            run(
                `const { store } = await import("/store.js"); store.set({ guard: ${JSON.stringify(status)} })`,
            );

        // The page's own calls to Pulse Nano's routes and LANCET Guard's setup are kept here; nothing downloads.
        for (const [match, method] of [
            ["/api/classifier/local/setup", "POST"],
            ["/api/classifier/local", "DELETE"],
            ["/api/settings", "POST"],
            ["/api/guard/model", "POST"],
        ]) {
            await fake({ match, method, times: null, json: {} });
        }

        try {
            await pulse({
                state: "missing",
                spec: "local/pulse-nano",
                detail: "Pulse Nano is not set up yet.",
            });
            await see(`${card("pulse")}?.dataset.state === "missing"`, "Pulse Nano: not set up");
            assert.equal(await foot("pulse"), "Set up");
            assert.match(
                await textOf(card("pulse")),
                /Images and custom schemas still need a cloud classifier\./,
            );
            await click(card("pulse"), "Set up");
            await see(
                `window.calls.some((call) => call.address.endsWith("/api/classifier/local/setup"))`,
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
                await textOf(`${card("pulse")}.querySelector(".models-facts")`),
                /v0\.4\.2.*122\.6 MB/,
            );

            // Set up, while another classifier is chosen: it says which, and the switch takes its place.
            await pulse(
                { state: "ready", spec: "local/pulse-nano", version: "0.5.0", detail: "" },
                "openrouter/some-classifier",
            );
            await see(`${card("pulse")}?.dataset.state === "ready"`, "Pulse Nano: ready");
            assert.match(
                await textOf(card("pulse")),
                /The features use openrouter\/some-classifier now: Use as classifier puts Pulse Nano in its place\./,
            );
            assert.match(
                await textOf(`${card("pulse")}.querySelector(".models-facts")`),
                /123 MB/,
                "a size from before the status said it",
            );
            await click(card("pulse"), "Use as classifier");
            await see(
                `window.calls.some((call) => call.address.endsWith("/api/settings") && JSON.parse(call.body).classifierModel === "local/pulse-nano")`,
                "Use as classifier chose Pulse Nano",
            );
            await see(
                `[...${card("pulse")}.querySelectorAll("button")].find((each) => each.textContent.trim() === "Remove")?.disabled === false`,
                "Remove again",
            );
            await click(card("pulse"), "Remove");
            await see(`${card("pulse")}?.querySelector(".models-confirm") !== null`, "Remove asks");
            assert.equal(
                (await calls()).filter((call) => call.method === "DELETE").length,
                0,
                "nothing removed before the answer",
            );
            await run(`${card("pulse")}.querySelector(".models-confirm .button.danger").click()`);
            await see(
                `window.calls.some((call) => call.method === "DELETE" && call.address.endsWith("/api/classifier/local"))`,
                "Remove removed",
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
            await click(card("lancet"), "Set up");
            await see(
                `window.calls.some((call) => call.address.endsWith("/api/guard/model"))`,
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
                await textOf(`${card("lancet")}.querySelector(".models-progress-line")`),
                /Checking the LANCET model/,
            );
        } finally {
            await unfake();
        }
    },
);

test(
    "LANCET Guard is Ready only when it checks; Guard on asks before it turns the guard off",
    real,
    async () => {
        const guard = (status: Record<string, unknown>) =>
            run(
                `const { store } = await import("/store.js"); store.set({ guard: ${JSON.stringify(status)} })`,
            );
        const ready = {
            available: true,
            enabled: true,
            detail: "",
            model: { state: "ready", detail: "" },
        };

        await app.setExtensionEnabled(owner(app), "guard.ts", true);
        await run(`await (await import("/pocket-models.js")).refreshModels()`);
        // The hello the switch sent has come: the guard's status from here on is the page's.
        await new Promise((resolve) => setTimeout(resolve, 1000));

        await guard(ready);
        await see(`${card("lancet")}?.dataset.state === "ready"`, "LANCET Guard: ready");
        assert.match(await foot("lancet"), /^Manage in Extensions → · LANCET Guard on$/);

        // On, but its classifier did not load: it fails closed, and the card says so.
        await guard({
            ...ready,
            available: false,
            detail: "Lancet Guard is on but its classifier failed to load: boom",
        });
        await see(`${card("lancet")}?.dataset.state === "failed"`, "LANCET Guard: failed");
        assert.match(
            await textOf(`${card("lancet")}.querySelector(".error-box")`),
            /classifier failed to load: boom/,
        );

        // Off in Pi's own settings: not Ready, though Pi Pocket's module is on.
        await guard({ ...ready, enabled: false, detail: "Lancet Guard is off in Pi's settings." });
        await see(`${card("lancet")}?.dataset.state === "off"`, "LANCET Guard: off in Pi");
        assert.match(await textOf(card("lancet")), /Off in Pi's own settings/);

        await guard(ready);
        await see(`${card("lancet")}?.dataset.state === "ready"`, "LANCET Guard: ready again");

        const toggle = `${card("lancet")}.querySelector('[role="switch"]')`;

        // The switch's call is kept in the page: the guard's module stays on, and its card as it is.
        // It answers late, so the switch is still off while it works when the question goes.
        await fake({
            match: "/api/extensions/guard.ts",
            method: "POST",
            times: null,
            json: {},
            delay: 1500,
        });

        await run(`${toggle}.focus(); ${toggle}.click()`);
        await see(
            `document.activeElement?.closest('.models-confirm[aria-label="Turn off LANCET Guard?"]') !== null`,
            "Turn off asks",
        );
        await run(
            `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
        );
        await see(
            `${card("lancet")}.querySelector(".models-confirm") === null && document.activeElement === ${toggle}`,
            "Esc keeps it on, and focus on its switch",
        );
        assert.ok(enabled("guard.ts"), "still on");

        await run(`${toggle}.click()`);
        await see(`${card("lancet")}?.querySelector(".models-confirm") !== null`, "asks again");
        await run(`${card("lancet")}.querySelector(".models-confirm .button.danger").click()`);
        await see(
            `window.calls.some((call) => call.address.endsWith("/api/extensions/guard.ts") && JSON.parse(call.body).enabled === false)`,
            "Turn off turned the module off",
        );
        await see(
            `document.activeElement !== document.body && ${card("lancet")}.contains(document.activeElement)`,
            "focus stays in the card, though its switch is off while it works",
        );
        await unfake();
        await app.setExtensionEnabled(owner(app), "guard.ts", false);
    },
);

test(
    "dictation the server has but this tab does not (safe mode), and a platform with none",
    real,
    async () => {
        await closeSheets();
        await page.navigate(`${base}/s/${session}?noext=1`);
        await see(`document.querySelector(".composer textarea") !== null`, "safe mode");
        await openModels();
        await see(titleIs("Dictation is ready on the server"), "not Ready to talk here");
        assert.match(await textOf(hero), /safe mode/);
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify([...${hero}.querySelectorAll("button")].some((each) => each.textContent.trim() === "Try it"))`,
            ),
            false,
            "no Try it that opens Local dictation needed",
        );
        await closeSheets();
        await page.navigate(`${base}/s/${session}?noext=0`);
        await see(
            `(await import("/voice.js")).moduleDictationAvailable()`,
            "out of safe mode, the mic is Hush's",
        );

        await openModels();
        await see(titleIs("Ready to talk"), "Ready to talk, with Try it");
        assert.ok(
            await inPage<boolean>(
                `return JSON.stringify([...${hero}.querySelectorAll("button")].some((each) => each.textContent.trim() === "Try it"))`,
            ),
        );

        await fake({
            match: "/api/x/hush/status",
            times: null,
            json: {
                state: "unavailable",
                detail: "The local ONNX runtime has no build for plan9-x64.",
            },
        });

        try {
            await run(`await (await import("/pocket-models.js")).refreshModels()`);
            await see(titleIs("Dictation is not available here"), "unavailable");
            assert.match(await textOf(hero), /no build for plan9-x64/);
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".models-go") === null)`,
                ),
                true,
                "no Get assistant ready that cannot work",
            );
        } finally {
            await unfake();
            await run(`await (await import("/pocket-models.js")).refreshModels()`);
        }

        await see(titleIs("Ready to talk"), "ready again");
    },
);

test(
    "a guest sees what is ready and asks the owner for the rest; a viewer is told dictation is not for them",
    real,
    async () => {
        const guest = await browserFor(guestToken, VIEWPORTS.mobile);

        await openModels(guest);
        await see(`${card("hush")}?.dataset.state === "ready"`, "Hush ready, for the guest", guest);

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
            guest,
        );

        assert.equal(seen.title, "Dictation is ready");
        assert.deepEqual(seen.buttons, [], "no Set up, Update, or Remove for a guest");
        assert.equal(seen.switches, 0, "no module switches for a guest");
        assert.equal(seen.pulse, "locked");
        assert.match(seen.pulseText, /Owner only/);

        // The server refuses a guest's setup as before.
        assert.equal(
            await inPage<number>(
                `try { await (await import("/store.js")).api("x/hush/setup", {}); return "200"; } catch (error) { return JSON.stringify(error.status); }`,
                guest,
            ),
            404,
        );

        // Pippen voice off, and Hush's model gone: the guest is asked to ask the owner.
        await app.setExtensionEnabled(owner(app), "pippen-voice.ts", false);
        await see(`${card("pippen")}?.dataset.state === "off"`, "Pippen voice off", guest);
        assert.match(await textOf(card("pippen"), guest), /Ask the owner to set this up\./);
        await removeOnServer("hush");
        await see(titleIs("Dictation is not set up"), "Hush missing, for the guest", guest);
        assert.match(
            await textOf(hero, guest),
            /Ask the owner to set up dictation in Pocket Models\./,
        );
        assert.match(await textOf(card("hush"), guest), /Ask the owner to set this up\./);

        const viewer = await browserFor(viewerToken, VIEWPORTS.mobile);

        await openModels(viewer);
        await see(titleIs("Dictation is not for viewers"), "the viewer's group", viewer);
        assert.equal(await cardState("hush", viewer), "unavailable");
        assert.match(
            await textOf(card("hush"), viewer),
            /Only people who can send messages use it\./,
        );

        await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);
        await click(card("hush"), "Set up");
        await see(`${card("hush")}?.dataset.state === "ready"`, "Hush set up again");
        await see(`${card("pippen")}?.dataset.state === "ready"`, "Pippen voice on again");
    },
);

test(
    "Hush's card offers Lite and Accurate with each one's size and memory, and a tap sets the owner's tier",
    real,
    async () => {
        const was = enabled("hush.ts");
        const tiers = (installed: boolean) => [
            {
                id: "lite",
                label: "Lite",
                engine: "Moonshine",
                sizeMb: 74,
                ramMb: 250,
                installed: true,
            },
            {
                id: "accurate",
                label: "Accurate",
                engine: "Parakeet",
                sizeMb: 344,
                ramMb: 700,
                installed,
            },
        ];
        const status = {
            state: "ready",
            detail: "Set up (v1.0.0). Dictation runs on this server.",
            model: "parakeet-tdt-0.6b-v2-int4",
            sizeMb: 344,
            version: "1.0.0",
            latestVersion: "1.0.0",
            tier: "accurate",
            tiers: tiers(true),
        };
        const tier = (id: string) =>
            `${card("hush")}?.querySelector('.models-tier[data-tier="${id}"]')`;

        await app.setExtensionEnabled(owner(app), "hush.ts", true);
        await fake({ match: "/api/x/hush/status", times: null, json: status });
        await fake({ match: "/api/extension-settings/hush", method: "PUT", times: null, json: {} });
        await openModels();
        await run(`await (await import("/pocket-models.js")).refreshModels()`);
        await see(
            `${tier("accurate")}?.getAttribute("aria-pressed") === "true"`,
            "Accurate chosen",
        );

        assert.equal(
            await inPage<string>(
                `return JSON.stringify(${tier("lite")}.getAttribute("aria-label"))`,
            ),
            "Lite, on disk: Moonshine · 74 MB · about 250 MB of memory",
        );
        assert.match(await textOf(tier("accurate")), /Parakeet · 344 MB · about 700 MB of memory/);
        assert.match(
            await textOf(`${card("hush")}.querySelector(".models-facts")`),
            /Engine ?Parakeet/i,
        );
        assert.match(await textOf(`${card("hush")}.querySelector(".models-credit")`), /CC-BY-4.0/);

        // A card action on Hush from before may still be reading statuses: the choice waits for it.
        await see(`${tier("lite")}?.disabled === false`, "the choice takes taps", page, 60_000);
        await run(`${tier("lite")}.click()`);
        await see(
            `window.calls.some((call) => call.method === "PUT" && JSON.parse(call.body).tier === "lite")`,
            "the tap set the tier to Lite",
        );
        await unfake();
        await app.setExtensionEnabled(owner(app), "hush.ts", was);
        await run(`await (await import("/pocket-models.js")).refreshModels()`);
        await closeSheets();
    },
);

test("on a touch screen every control in the sheet is a thumb's size", real, async () => {
    const small = () =>
        inPage<string[]>(`
            return JSON.stringify(
                [...document.querySelectorAll(".models-sheet .sheet-body button:not([role=switch]), .models-sheet .sheet-body label.check, .models-sheet .sheet-body summary")]
                    .filter((each) => each.offsetParent !== null && each.getBoundingClientRect().height < 44)
                    .map((each) => each.textContent.trim() || each.getAttribute("aria-label")),
            );
        `);

    await closeSheets();
    await page.setViewport(VIEWPORTS.mobile);

    try {
        await see(`matchMedia("(pointer: coarse)").matches`, "a touch screen");
        await openModels();
        await see(titleIs("Ready to talk"), "the sheet");
        assert.deepEqual(await small(), [], "ready: Try it, Change, Remove, the credits");

        await click(card("hush"), "Remove");
        await see(`${card("hush")}?.querySelector(".models-confirm") !== null`, "the question");
        assert.deepEqual(await small(), [], "the question's answers");
        await click(`${card("hush")}.querySelector(".models-confirm")`, "Keep it");

        await removeOnServer("hush");
        await removeOnServer("pippen");
        await see(`${hero}.querySelector("label.check") !== null`, "the checkbox");
        assert.deepEqual(await small(), [], "fresh: the checkbox, Set up");
    } finally {
        await closeSheets();
        await page.setViewport(VIEWPORTS.desktop);
    }
});
