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
let base = "";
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

    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pippen-voice-ui-")),
        load: async () => undefined,
        save: () => {},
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
    "Assistant mode with Pippen voice unlocks a shared AudioContext on gesture, reuses it, moves onlevel, and Stop silences it",
    real,
    async () => {
        // Wrap real AudioContext to count creations/closes without altering Web Audio or autoplay behavior.
        await inPage(`
            const RealAudioContext = window.AudioContext;
            window.__audioStats = { created: 0, closed: 0, contexts: [] };
            window.AudioContext = class TrackedAudioContext extends RealAudioContext {
                constructor(...args) {
                    super(...args);
                    window.__audioStats.created++;
                    window.__audioStats.contexts.push(this);
                }
                close() {
                    window.__audioStats.closed++;
                    return super.close();
                }
            };
            return "null";
        `);

        // Enable Spoken replies in App settings via a real trusted click gesture (no autoplay-policy bypass flag).
        await inPage(
            `(await import("/store.js")).openSheet({ type: "menu", section: "settings" }); return "null"`,
        );
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.disabled === false`,
            "Spoken replies toggle enabled with Pippen voice",
        );
        await page.click({ selector: '[aria-label="Spoken replies"]' });
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.getAttribute("aria-checked") === "true"`,
            "Spoken replies turned on",
        );
        await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
        await see(`document.querySelector(".sheet-host .sheet") === null`, "settings sheet closed");

        await see(
            `window.__audioStats.created === 1 && window.__audioStats.contexts[0]?.state === "running"`,
            "shared AudioContext created and running after user gesture",
        );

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

        // Click Stop: silences playback at once, leaves overlay open, and keeps the shared AudioContext open.
        await page.click({ selector: ".assistant-stop" });
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "Stop transitions speaking to done",
        );

        const afterStop = await inPage<{
            level: number;
            hasLevel: boolean;
            overlayOpen: boolean;
            created: number;
            closed: number;
        }>(`
            const state = await import("/assistant-state.js");
            return JSON.stringify({
                level: state.getOutputLevel(),
                hasLevel: state.hasOutputLevel(),
                overlayOpen: document.querySelector(".assistant-overlay") !== null,
                created: window.__audioStats.created,
                closed: window.__audioStats.closed,
            });
        `);

        assert.equal(afterStop.overlayOpen, true, "overlay remains open on answer after Stop");
        assert.equal(afterStop.level, 0, "output level resets to 0 on Stop");
        assert.equal(afterStop.hasLevel, false, "hasOutputLevel resets to false on Stop");
        assert.equal(afterStop.created, 1, "one shared AudioContext created");
        assert.equal(afterStop.closed, 0, "shared AudioContext is not closed after a reply");

        // Second reply reuses the same shared AudioContext without creating or closing another.
        await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "overlay listening for second turn",
        );
        await inPage(`
            window.fakeDictation.current.emit("Second check.");
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null`,
            "second reply enters speaking state",
        );
        await see(
            `(await import("/assistant-state.js")).hasOutputLevel() && (await import("/assistant-state.js")).getOutputLevel() > 0.1`,
            "onlevel moves on second reply",
        );
        await page.click({ selector: ".assistant-stop" });
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "second reply stopped cleanly",
        );

        const afterSecond = await inPage<{ created: number; closed: number }>(`
            return JSON.stringify({
                created: window.__audioStats.created,
                closed: window.__audioStats.closed,
            });
        `);

        assert.equal(afterSecond.created, 1, "second reply reused the exact same AudioContext");
        assert.equal(afterSecond.closed, 0, "shared AudioContext remains open after second reply");

        // Pre-fetch check: prepare(text, { prefetch: true }) starts the queued speak fetch immediately,
        // and the subsequent speak(text) reuses it without issuing a second request.
        const prefetchResult = await inPage<{
            fetchBodies: unknown[];
            levelSeen: boolean;
        }>(`
            const { speechProvider } = await import("/speech.js");
            const provider = speechProvider();
            const origFetch = window.fetch;
            const fetchBodies = [];
            window.fetch = (input, init) => {
                if (String(input).includes("/api/x/pippen-voice/speak")) {
                    fetchBodies.push(JSON.parse(String(init?.body ?? "{}")));
                }
                return origFetch(input, init);
            };
            try {
                provider.prepare("Pre-fetched part two.", { prefetch: true });
                await new Promise((resolve) => setTimeout(resolve, 120));
                const abort = new AbortController();
                let levelSeen = false;
                const speaking = provider.speak("Pre-fetched part two.", {
                    signal: abort.signal,
                    onlevel(v) {
                        if (v > 0.1) {
                            levelSeen = true;
                            abort.abort();
                        }
                    },
                });
                const timeout = setTimeout(() => abort.abort(), 3000);
                await speaking;
                clearTimeout(timeout);
                return JSON.stringify({ fetchBodies, levelSeen });
            } finally {
                window.fetch = origFetch;
            }
        `);

        assert.deepEqual(
            prefetchResult.fetchBodies,
            [{ text: "Pre-fetched part two.", queue: true }],
            "speak reused the pre-fetched queued stream without a second fetch",
        );
        assert.equal(prefetchResult.levelSeen, true, "pre-fetched stream played with live onlevel");
    },
);

test(
    "suspended AudioContext rejects after 1 s with 'Tap to allow sound' and does not hang",
    real,
    async () => {
        // Reload cleanly with no user gesture on the new document so Pippen voice starts without a shared AudioContext.
        await page.navigate(`${base}/s/${session}`);
        await see(`window.fakeDictation !== undefined`, "fake dictation loaded after reload");
        await see(
            `(await import("/speech.js")).speechProvider()?.label === "Pippen"`,
            "Pippen speech provider registered after reload",
        );

        // Stub AudioContext to stay suspended (as iOS Safari / mobile autoplay policy does without a gesture).
        await inPage(`
            window.AudioContext = class SuspendedAudioContext {
                constructor() {
                    this.state = "suspended";
                    this.currentTime = 0;
                    this.destination = {};
                }
                resume() {
                    return Promise.resolve();
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
                createBuffer(_channels, length, sampleRate) {
                    return {
                        duration: length / sampleRate,
                        copyToChannel() {},
                    };
                }
                createBufferSource() {
                    return {
                        buffer: null,
                        onended: null,
                        connect() {},
                        start() {},
                        stop() {},
                        disconnect() {},
                    };
                }
            };
            window.webkitAudioContext = window.AudioContext;
            (await import("/theme.js")).setPrefs({ assistantSpeak: true });
            return "null";
        `);

        // Trigger a turn without a trusted gesture: playback must reject after ~1 s rather than hanging in speaking.
        const t0 = Date.now();

        await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "listening before suspended playback check",
        );
        await inPage(`
            window.fakeDictation.current.emit("Try speaking while suspended.");
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);

        await see(
            `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null`,
            "overlay enters speaking while waiting on AudioContext",
        );
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "overlay leaves speaking instead of hanging on suspended AudioContext",
        );
        await see(
            `document.querySelector(".assistant-replay") !== null`,
            "a Play reply button offers to play the blocked reply from a tap",
        );

        const elapsed = Date.now() - t0;

        assert.ok(
            elapsed < 8000,
            `expected suspended AudioContext to reject promptly (~1 s), took ${elapsed} ms`,
        );

        // Direct provider check: speak() itself rejects with "Tap to allow sound", named as a browser's autoplay block.
        const directError = await inPage<string>(`
            const { speechProvider } = await import("/speech.js");
            try {
                await speechProvider().speak("Direct check.", { signal: new AbortController().signal });
                return JSON.stringify("");
            } catch (error) {
                return JSON.stringify(error?.name + ": " + (error?.message ?? String(error)));
            }
        `);

        assert.equal(directError, "NotAllowedError: Tap to allow sound");
    },
);

test(
    "a speech stream that stalls after its first chunk ends playback instead of waiting forever",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await see(
            `(await import("/speech.js")).speechProvider()?.label === "Pippen"`,
            "Pippen speech provider registered after reload",
        );

        // A running context whose clock moves, and sources that never report their end.
        await inPage(`
            window.AudioContext = class RunningAudioContext {
                constructor() {
                    this.state = "running";
                    this.destination = {};
                    this.started = performance.now();
                }
                get currentTime() {
                    return (performance.now() - this.started) / 1000;
                }
                resume() {
                    return Promise.resolve();
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
                createBuffer(_channels, length, sampleRate) {
                    return { duration: length / sampleRate, copyToChannel() {} };
                }
                createBufferSource() {
                    return {
                        buffer: null,
                        onended: null,
                        connect() {},
                        start() {},
                        stop() {},
                        disconnect() {},
                    };
                }
            };
            window.webkitAudioContext = window.AudioContext;
            const realFetch = window.fetch;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (!url.includes("/api/x/pippen-voice/speak")) {
                    return realFetch(input, init);
                }
                // One short chunk of audio, then the stream stays open and sends nothing more.
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(4800));
                        init?.signal?.addEventListener("abort", () => {
                            controller.error(new DOMException("Aborted", "AbortError"));
                        });
                    },
                });
                return new Response(body, { status: 200, headers: { "x-sample-rate": "24000" } });
            };
            return "null";
        `);

        const result = await inPage<{ outcome: string; ms: number }>(`
            const { speechProvider } = await import("/speech.js");
            const t0 = performance.now();
            const outcome = await Promise.race([
                speechProvider()
                    .speak("Stalled stream check.", { signal: new AbortController().signal })
                    .then(() => "resolved", (error) => "rejected: " + (error?.message ?? error)),
                new Promise((resolve) => setTimeout(() => resolve("still waiting"), 16000)),
            ]);
            return JSON.stringify({ outcome, ms: Math.round(performance.now() - t0) });
        `);

        assert.equal(result.outcome, "resolved", "a stalled stream must end playback");
        assert.ok(result.ms >= 7000, `playback waited for the stall timeout, took ${result.ms} ms`);
    },
);
