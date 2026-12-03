// Pippen voice in a real Chromium browser with Assistant mode and Spoken replies enabled: the real Pippen browser
// module registers `pocket.speech`, streams raw 24 kHz PCM16 audio from the real server route backed by the fake
// ONNX engine (`pippen-voice-fake.ts`), plays it through Web Audio, drives live `onlevel` updates, and stops at once
// when Stop is clicked.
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
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { fakeEngine } from "./pippen-voice-fake.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");
const pippenDir = join(dataDir, "models", "pippen-voice");

const FAKE_DICTATION_TS = `/** Fake dictation provider for Pippen voice UI test. */
export default function (_host, web) {
    web.client("fake-dictation.js");
}
`;

const FAKE_DICTATION_JS = `export const pocketApi = 2;

export default function (pocket) {
    const state = { current: null };

    pocket.dictation({
        id: "fake-hush",
        label: "Fake Hush",
        recognition() {
            return {
                lang: "",
                continuous: true,
                interimResults: true,
                onresult: null,
                onlevel: null,
                onerror: null,
                onend: null,
                start() {
                    state.current = this;
                },
                stop() {
                    setTimeout(() => this.onend?.(), 20);
                },
                abort() {},
                emit(text) {
                    this.onresult?.({ results: [{ isFinal: true, 0: { transcript: text } }] });
                },
            };
        },
    });

    window.fakeDictation = state;
}
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let session: ConversationId;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const see = (condition: string, what: string) =>
    until(() => inPage<boolean>(`return JSON.stringify(Boolean(${condition}))`), what, 20_000);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    // Long enough (~4.8s of audio) that speaking stays active while we observe onlevel and click Stop.
    process.env.PIPPEN_FAKE_FRAMES = "60";
    process.env.PIPPEN_FAKE_STEP_MS = "15";

    fakeEngine(pippenDir);
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "fake-dictation.ts"), FAKE_DICTATION_TS);
    writeFileSync(join(dropIns, "fake-dictation.js"), FAKE_DICTATION_JS);

    app = await openApp(
        scriptedModel(() =>
            fauxAssistantMessage([fauxText("Good evening, sir. All systems are quiet and ready.")]),
        ),
        dataDir,
    );
    session = await newSession(app);
    await app.setExtensionEnabled(owner(app), "fake-dictation.ts", true);
    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pippen-voice-ui-")),
        load: async () => undefined,
        save: () => {},
        args: ["--autoplay-policy=no-user-gesture-required"],
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${session}`);

    await see(`window.fakeDictation !== undefined`, "fake dictation loaded");
    await see(
        `(await import("/speech.js")).speechProvider()?.label === "Pippen"`,
        "Pippen speech provider registered",
    );
});

after(async () => {
    delete process.env.PIPPEN_FAKE_FRAMES;
    delete process.env.PIPPEN_FAKE_STEP_MS;

    await browsers?.closeAll({ final: true });

    if (server !== undefined) {
        server.closeAllConnections();
        server.close();
    }

    if (app !== undefined) {
        await app.close();
    }

    cleanUp();
});

test(
    "Assistant mode with Pippen voice starts speaking, moves onlevel, and Stop silences it",
    real,
    async () => {
        // Enable Spoken replies in App settings.
        await inPage(
            `(await import("/store.js")).openSheet({ type: "menu", section: "settings" }); return "null"`,
        );
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.disabled === false`,
            "Spoken replies toggle enabled with Pippen voice",
        );
        await inPage(
            `document.querySelector('[aria-label="Spoken replies"]').click(); return "null"`,
        );
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.getAttribute("aria-checked") === "true"`,
            "Spoken replies turned on",
        );
        await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
        await see(`document.querySelector(".sheet-host .sheet") === null`, "settings sheet closed");

        // Trigger Assistant mode via Alt+Space and dictate a turn.
        await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "overlay listening",
        );
        await inPage(`
            window.fakeDictation.current.emit("Status check, please.");
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);

        // Overlay enters speaking state via real Pippen voice browser module + server stream.
        await see(
            `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null`,
            "overlay enters speaking state",
        );

        // Live output level reported via `onlevel` rises above 0 as Web Audio plays the streamed 440 Hz tone.
        await see(
            `(await import("/assistant-state.js")).hasOutputLevel() && (await import("/assistant-state.js")).getOutputLevel() > 0.1`,
            "onlevel moves while Pippen voice plays",
        );

        const duringSpeech = await inPage<{ level: number; hasLevel: boolean }>(`
            const state = await import("/assistant-state.js");
            return JSON.stringify({ level: state.getOutputLevel(), hasLevel: state.hasOutputLevel() });
        `);

        assert.equal(duringSpeech.hasLevel, true, "hasOutputLevel is true during playback");
        assert.ok(
            duringSpeech.level > 0.1 && duringSpeech.level <= 1,
            `expected live output level in (0.1, 1], got ${duringSpeech.level}`,
        );

        // Click Stop: silences playback at once and leaves the overlay open on the answer.
        await inPage(`document.querySelector(".assistant-stop").click(); return "null"`);
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "Stop transitions speaking to done",
        );

        const afterStop = await inPage<{
            level: number;
            hasLevel: boolean;
            overlayOpen: boolean;
        }>(`
            const state = await import("/assistant-state.js");
            return JSON.stringify({
                level: state.getOutputLevel(),
                hasLevel: state.hasOutputLevel(),
                overlayOpen: document.querySelector(".assistant-overlay") !== null,
            });
        `);

        assert.equal(afterStop.overlayOpen, true, "overlay remains open on answer after Stop");
        assert.equal(afterStop.level, 0, "output level resets to 0 on Stop");
        assert.equal(afterStop.hasLevel, false, "hasOutputLevel resets to false on Stop");
    },
);
