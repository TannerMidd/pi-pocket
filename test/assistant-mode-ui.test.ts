// Assistant mode end-to-end in a real Chromium browser (desktop and phone viewports), using drop-in fake dictation
// (`pocket.dictation`) and fake speech (`pocket.speech`) extensions and a scripted model for PiP.
import { type App, cleanUp, newSession, openApp, owner, root, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");

const FAKE_DICTATION_TS = `/** Fake dictation provider for Assistant mode UI tests. */
export default function (_host, web) {
    web.client("fake-dictation.js");
}
`;

const FAKE_DICTATION_JS = `export const pocketApi = 2;

export default function (pocket) {
    let added = null;
    const state = {
        starts: 0,
        stops: 0,
        aborts: 0,
        stopDelayMs: 20,
        current: null,
        register() {
            if (added !== null) {
                return;
            }
            added = pocket.dictation({
                id: "fake-hush",
                label: "Fake Hush",
                recognition() {
                    const rec = {
                        lang: "",
                        continuous: true,
                        interimResults: true,
                        onresult: null,
                        onlevel: null,
                        onerror: null,
                        onend: null,
                        _results: [],
                        start() {
                            state.starts++;
                            state.current = this;
                        },
                        stop() {
                            state.stops++;
                            setTimeout(() => {
                                this.onend?.();
                            }, state.stopDelayMs);
                        },
                        abort() {
                            state.aborts++;
                        },
                        emit(items) {
                            this._results = items.map(([transcript, isFinal]) => ({
                                isFinal,
                                0: { transcript },
                            }));
                            this.onresult?.({ results: this._results });
                        },
                        level(value) {
                            this.onlevel?.(value);
                        },
                    };
                    return rec;
                },
            });
        },
        unregister() {
            added?.remove();
            added = null;
        },
    };
    window.fakeDictation = state;
    state.register();
}
`;

const FAKE_SPEECH_TS = `/** Fake speech provider for Assistant mode UI tests. */
export default function (_host, web) {
    web.client("fake-speech.js");
}
`;

const FAKE_SPEECH_JS = `export const pocketApi = 2;

export default function (pocket) {
    let added = null;
    const state = {
        prepared: [],
        calls: [],
        finishers: [],
        register() {
            if (added !== null) {
                return;
            }
            added = pocket.speech({
                id: "fake-tts",
                label: "Fake Pocket TTS",
                prepare(text) {
                    state.prepared.push({ text, callsAtPrepare: state.calls.length });
                },
                speak(text, { signal, onlevel }) {
                    const record = {
                        text,
                        aborted: false,
                        settled: false,
                        hasOnLevel: typeof onlevel === "function",
                        emitLevel: (value) => onlevel?.(value),
                    };
                    state.calls.push(record);
                    return new Promise((resolve, reject) => {
                        const finish = () => {
                            if (record.settled) return;
                            record.settled = true;
                            clearTimeout(timer);
                            resolve();
                        };
                        const onAbort = () => {
                            if (record.settled) return;
                            record.aborted = true;
                            record.settled = true;
                            clearTimeout(timer);
                            const err = new Error("Aborted");
                            err.name = "AbortError";
                            reject(err);
                        };
                        if (signal.aborted) {
                            onAbort();
                            return;
                        }
                        signal.addEventListener("abort", onAbort, { once: true });
                        const timer = setTimeout(finish, 8000);
                        state.finishers.push(finish);
                    });
                },
            });
        },
        unregister() {
            added?.remove();
            added = null;
        },
    };
    window.fakeSpeech = state;
}
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;
let pipRequests: string[] = [];

/** Optional gates so tests can hold an earlier PiP turn or report turn in flight. */
let holdEarlyStarted: (() => void) | null = null;
let releaseEarlyTurn: (() => void) | null = null;
let holdReportStarted: (() => void) | null = null;
let releaseReportTurn: (() => void) | null = null;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const see = (condition: string, what: string) =>
    until(() => inPage<boolean>(`return JSON.stringify(Boolean(${condition}))`), what, 20_000);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "fake-dictation.ts"), FAKE_DICTATION_TS);
    writeFileSync(join(dropIns, "fake-dictation.js"), FAKE_DICTATION_JS);
    writeFileSync(join(dropIns, "fake-speech.ts"), FAKE_SPEECH_TS);
    writeFileSync(join(dropIns, "fake-speech.js"), FAKE_SPEECH_JS);

    const route: FauxResponseStep = async (context) => {
        const last = [...context.messages].reverse().find((msg) => msg.role === "user");
        const text =
            typeof last?.content === "string"
                ? last.content
                : (last?.content
                      ?.filter(
                          (part): part is { type: "text"; text: string } => part.type === "text",
                      )
                      .map((part) => part.text)
                      .join(" ") ?? "");

        pipRequests.push(text);

        if (text.includes("busy earlier request")) {
            await new Promise<void>((resolve) => {
                releaseEarlyTurn = resolve;
                holdEarlyStarted?.();
            });
            releaseEarlyTurn = null;

            return fauxAssistantMessage([fauxText("Earlier busy answer that must not show.")]);
        }

        if (text.includes("earlier queued inbox message")) {
            return fauxAssistantMessage([
                fauxText("Earlier queued inbox reply that must not show."),
            ]);
        }

        if (text.includes("check report isolation")) {
            await new Promise<void>((resolve) => {
                releaseReportTurn = resolve;
                holdReportStarted?.();
            });
            releaseReportTurn = null;

            return fauxAssistantMessage([fauxText("Primary answer for report isolation.")]);
        }

        if (text.startsWith("[report] Later background")) {
            return fauxAssistantMessage([
                fauxText("Second background report reply that must not show."),
            ]);
        }

        if (text.startsWith("[report] ")) {
            return fauxAssistantMessage([
                fauxText("Background report reply that must never show or speak."),
            ]);
        }

        if (text.includes("markdown")) {
            return fauxAssistantMessage([
                fauxText(
                    "Here is **status** with [a link](https://example.com/x) and a little extra streaming prose so preparation runs first.\n\n```js\nconsole.log(1);\n```\n\nAll done.",
                ),
            ]);
        }

        return fauxAssistantMessage([fauxText(`PiP reply to: ${text}`)]);
    };

    const faux = fauxProvider({
        tokensPerSecond: 180,
        models: [
            { id: "faux-1" },
            { id: "faux-2" },
            { id: "faux-vision", input: ["text", "image"] },
            { id: "faux-native" },
        ],
    });

    faux.setResponses(Array.from({ length: 200 }, () => route));
    app = await openApp(faux, dataDir);

    const me = owner(app);

    session = await newSession(app);
    await app.setExtensionEnabled(me, "fake-dictation.ts", true);
    await app.setExtensionEnabled(me, "fake-speech.ts", true);

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "assistant-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${session}`);
    await see(
        `Boolean(window.fakeDictation) && Boolean(window.fakeSpeech) && document.querySelector(".composer textarea") !== null`,
        "app and fake extensions loaded",
    );
});

after(async () => {
    releaseEarlyTurn?.();
    releaseReportTurn?.();
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "without Hush, Assistant mode shows setup message, records nothing, and opens Extensions",
    real,
    async () => {
        const sentBefore = pipRequests.length;

        try {
            await inPage(`
            window.__browserSrCreated = 0;
            window.SpeechRecognition = class { constructor() { window.__browserSrCreated++; } };
            window.fakeDictation.unregister();
            return "null";
        `);

            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null`,
                "no-hush overlay shown",
            );

            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);

            const info = await inPage<{ text: string; browserSr: number; starts: number }>(`
            return JSON.stringify({
                text: document.querySelector(".assistant-notice-text")?.textContent ?? "",
                browserSr: window.__browserSrCreated,
                starts: window.fakeDictation.starts,
            });
        `);

            assert.match(info.text, /Assistant mode listens with Hush/);
            assert.match(info.text, /Menu → Extensions/);
            assert.equal(info.browserSr, 0, "must not fall back to browser cloud recognizer");
            assert.equal(info.starts, 0);
            assert.equal(pipRequests.length, sentBefore);

            await inPage(
                `document.querySelector(".assistant-notice-actions button").click(); return "null"`,
            );
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
            await see(
                `(await import("/store.js")).store.state.sheet?.type === "extension-detail" && (await import("/store.js")).store.state.sheet?.file === "hush.ts" && document.querySelector('.library-row[data-file="hush.ts"][aria-current="true"]') !== null`,
                "Extensions sheet opened directly on Hush",
            );

            const extDetail = await inPage<{ label: string; text: string }>(`
                const detail = document.querySelector(".library-detail");
                return JSON.stringify({
                    label: detail?.getAttribute("aria-label") ?? "",
                    text: detail?.textContent ?? "",
                });
            `);

            assert.match(extDetail.label, /Hush/i, "inspector selects Hush");
            assert.match(extDetail.text, /Hush/, "Hush details rendered");
            assert.doesNotMatch(
                extDetail.label,
                /Agent Teams/i,
                "must not land on the first extension (Agent Teams)",
            );
        } finally {
            await inPage(`
            (await import("/store.js")).closeSheet();
            (await import("/assistant-mode.js")).closeAssistant();
            window.fakeDictation.register();
            return "null";
        `);
            await see(
                `document.querySelector(".sheet-host .sheet") === null`,
                "Extensions sheet closed",
            );
        }
    },
);

test(
    "hold Alt+Space, speak, release sends to PiP; follow-up shows only the second answer; SR live regions do not flood",
    real,
    async () => {
        const startsBefore = await inPage<number>(
            `return JSON.stringify(window.fakeDictation.starts)`,
        );

        await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
        return "null";
    `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "overlay listening",
        );

        // Partial words must NOT be inside an aria-live region (no screen-reader flood).
        await inPage(`
        window.fakeDictation.current.level(0.75);
        window.fakeDictation.current.emit([["check my builds", false]]);
        return "null";
    `);
        await see(
            `document.querySelector(".assistant-words")?.textContent?.includes("check my builds")`,
            "live partial words shown",
        );

        const srListening = await inPage<{
            questionLive: string | null;
            labelLive: string | null;
            srStatus: string;
        }>(`
        return JSON.stringify({
            questionLive: document.querySelector(".assistant-question")?.getAttribute("aria-live") ?? null,
            labelLive: document.querySelector(".assistant-state-label")?.getAttribute("aria-live") ?? null,
            srStatus: document.querySelector('.assistant-sr[role="status"]')?.textContent?.trim() ?? "",
        });
    `);

        assert.equal(srListening.questionLive, null, "live question must not be aria-live");
        assert.equal(srListening.labelLive, null, "state label must not be aria-live");
        assert.equal(srListening.srStatus, "Listening", "discrete Listening state announced");

        await inPage(`
        window.fakeDictation.current.emit([["check my builds", true]]);
        window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
        return "null";
    `);

        await see(
            `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: check my builds")`,
            "PiP answer rendered in overlay",
        );
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "overlay settled to done",
        );

        const check = await inPage<{
            starts: number;
            pipPanel: boolean;
            answerLive: string | null;
            srAnswer: string;
        }>(`
        const srs = [...document.querySelectorAll(".assistant-sr")];
        return JSON.stringify({
            starts: window.fakeDictation.starts,
            pipPanel: document.querySelector(".pip-panel") !== null,
            answerLive: document.querySelector(".assistant-answer")?.getAttribute("aria-live") ?? null,
            srAnswer: srs[1]?.textContent?.trim() ?? "",
        });
    `);

        assert.equal(check.starts, startsBefore + 1);
        assert.equal(check.pipPanel, false, "PiP panel stays closed");
        assert.equal(check.answerLive, null, "streaming answer card must not be aria-live");
        assert.match(check.srAnswer, /PiP reply to: check my builds/);

        // Follow-up via Alt+Shift+Space in the same overlay: must show ONLY the second answer.
        await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        return "null";
    `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "follow-up listening in same overlay",
        );
        await inPage(`
        window.fakeDictation.current.emit([["second question", true]]);
        window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, shiftKey: true, bubbles: true }));
        return "null";
    `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: second question")`,
            "follow-up answer shown",
        );

        const followUpText = await inPage<string>(
            `return JSON.stringify(document.querySelector(".assistant-answer")?.textContent ?? "")`,
        );

        assert.ok(followUpText.includes("PiP reply to: second question"));
        assert.ok(
            !followUpText.includes("PiP reply to: check my builds"),
            "follow-up must show only the second answer",
        );

        // Unrelated store changes must not emit new assistant snapshots (no re-render on other sessions).
        const emitsOnUnrelated = await inPage<number>(`
        const stateMod = await import("/assistant-state.js");
        const { store } = await import("/store.js");
        let count = 0;
        const stop = stateMod.subscribeAssistant(() => { count++; });
        store.set({ notices: [...store.state.notices] });
        store.set({ view: { ...store.state.view } });
        stop();
        return JSON.stringify(count);
    `);

        assert.equal(emitsOnUnrelated, 0, "unrelated store changes must not emit snapshots");

        // Close with Escape.
        await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        return "null";
    `);
        await see(
            `document.querySelector(".assistant-overlay") === null`,
            "overlay closed via Escape",
        );
    },
);

test(
    "isAssistantShortcut matches platform Option+Space and Alt+Space event shapes",
    real,
    async () => {
        const results = await inPage<Record<string, boolean>>(`
        const { isAssistantShortcut } = await import("/assistant-state.js");
        const ev = ({
            code = "Space",
            key = " ",
            altKey = false,
            shiftKey = false,
            ctrlKey = false,
            metaKey = false,
            altGraph = false,
        }) => ({
            code,
            key,
            altKey,
            shiftKey,
            ctrlKey,
            metaKey,
            getModifierState(name) {
                if (name === "AltGraph") return altGraph;
                if (name === "Alt") return altKey;
                if (name === "Shift") return shiftKey;
                if (name === "Control") return ctrlKey;
                if (name === "Meta") return metaKey;
                return false;
            },
        });
        return JSON.stringify({
            // Linux & Windows (apple = false)
            linuxAltSpace: isAssistantShortcut(ev({ altKey: true }), false),
            linuxAltShiftSpace: isAssistantShortcut(ev({ altKey: true, shiftKey: true }), false),
            windowsAltGrSpace: isAssistantShortcut(ev({ altKey: true, ctrlKey: true, altGraph: true }), false),
            linuxAltGrSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: false, altGraph: true }), false),
            linuxCtrlAltSpace: isAssistantShortcut(ev({ altKey: true, ctrlKey: true }), false),
            linuxMetaAltSpace: isAssistantShortcut(ev({ altKey: true, metaKey: true }), false),
            linuxPlainSpace: isAssistantShortcut(ev({}), false),
            linuxAltA: isAssistantShortcut(ev({ code: "KeyA", key: "a", altKey: true }), false),
            // macOS (apple = true): Chromium, Safari, Firefox, and AltGraph-only Option shapes
            macChromiumOptionSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: true, altGraph: false }), true),
            macSafariOptionShiftSpace: isAssistantShortcut(ev({ key: " ", altKey: true, shiftKey: true, altGraph: false }), true),
            macFirefoxOptionSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: true, altGraph: true }), true),
            macFirefoxOptionShiftSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: true, shiftKey: true, altGraph: true }), true),
            macAltGraphOnlyOptionSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: false, altGraph: true }), true),
            macCmdOptionSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: true, metaKey: true }), true),
            macCtrlOptionSpace: isAssistantShortcut(ev({ key: "\\u00a0", altKey: true, ctrlKey: true }), true),
            macPlainSpace: isAssistantShortcut(ev({}), true),
            macOptionA: isAssistantShortcut(ev({ code: "KeyA", key: "å", altKey: true, altGraph: true }), true),
        });
    `);

        assert.equal(results.linuxAltSpace, true);
        assert.equal(results.linuxAltShiftSpace, true);
        assert.equal(results.windowsAltGrSpace, false);
        assert.equal(results.linuxAltGrSpace, false);
        assert.equal(results.linuxCtrlAltSpace, false);
        assert.equal(results.linuxMetaAltSpace, false);
        assert.equal(results.linuxPlainSpace, false);
        assert.equal(results.linuxAltA, false);

        assert.equal(results.macChromiumOptionSpace, true);
        assert.equal(results.macSafariOptionShiftSpace, true);
        assert.equal(results.macFirefoxOptionSpace, true);
        assert.equal(results.macFirefoxOptionShiftSpace, true);
        assert.equal(results.macAltGraphOnlyOptionSpace, true);
        assert.equal(results.macCmdOptionSpace, false);
        assert.equal(results.macCtrlOptionSpace, false);
        assert.equal(results.macPlainSpace, false);
        assert.equal(results.macOptionA, false);
    },
);

test(
    "PiP busy with an earlier person message queued in inbox shows only the reply to this Assistant request",
    real,
    async () => {
        const origGetSettings = app.settings.getSettings.bind(app.settings);

        app.settings.getSettings = () => ({
            ...origGetSettings(),
            steeringMode: "one-at-a-time",
        });

        const earlyStarted = new Promise<void>((resolve) => {
            holdEarlyStarted = resolve;
        });

        // Start an earlier PiP request directly via sendToPip and wait until the model holds it in flight.
        await inPage(`
        const { sendToPip } = await import("/pip.js");
        void sendToPip("busy earlier request");
        return "null";
    `);
        await earlyStarted;
        holdEarlyStarted = null;

        try {
            // Queue a second person message in PiP's inbox BEFORE Assistant mode sends its own request.
            // Because PiP is busy, this message sits in pipView.inbox (not entries yet) and will be committed
            // AFTER Assistant mode captures turnAnchorId.
            await inPage(`
            const { sendToPip, watchPip } = await import("/pip.js");
            window.__unwatchBusyTest = watchPip();
            await sendToPip("earlier queued inbox message");
            return "null";
        `);
            await see(
                `((await import("/store.js")).store.state.pipView.inbox ?? []).some((item) => (item.text ?? "").includes("earlier queued inbox message"))`,
                "earlier person message queued in PiP inbox",
            );

            // Now ask a new question in Assistant mode while the earlier person message is still queued in inbox.
            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "overlay listening while PiP busy",
            );
            await inPage(`
            window.fakeDictation.current.emit([["my urgent request", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="thinking"]') !== null && ((await import("/store.js")).store.state.pipView.inbox ?? []).some((item) => (item.text ?? "").includes("my urgent request"))`,
                "Assistant request queued behind earlier inbox message",
            );

            // Release the busy turn: PiP answers the earlier turn, then the queued inbox message (with its own
            // reply), and finally Assistant mode's request. Only Assistant mode's reply may appear.
            releaseEarlyTurn?.();

            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: my urgent request")`,
                "only this request's reply rendered",
            );

            const answerText = await inPage<string>(
                `return JSON.stringify(document.querySelector(".assistant-answer")?.textContent ?? "")`,
            );

            assert.ok(answerText.includes("PiP reply to: my urgent request"));
            assert.ok(
                !answerText.includes("Earlier busy answer that must not show."),
                "earlier busy reply must not leak into Assistant mode",
            );
            assert.ok(
                !answerText.includes("Earlier queued inbox reply that must not show."),
                "earlier queued inbox message's reply must not leak into Assistant mode",
            );
        } finally {
            app.settings.getSettings = origGetSettings;
            releaseEarlyTurn?.();
            await inPage(`
            window.__unwatchBusyTest?.();
            delete window.__unwatchBusyTest;
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "reports arriving during or after a turn do not join the overlay answer or get spoken",
    real,
    async () => {
        const origGetSettings = app.settings.getSettings.bind(app.settings);

        app.settings.getSettings = () => ({
            ...origGetSettings(),
            steeringMode: "one-at-a-time",
        });

        const reportTurnStarted = new Promise<void>((resolve) => {
            holdReportStarted = resolve;
        });

        await inPage(`
            window.fakeSpeech.register();
            (await import("/theme.js")).setPrefs({ assistantSpeak: true });
            return "null";
        `);
        const speechBefore = await inPage<number>(
            `return JSON.stringify(window.fakeSpeech.calls.length)`,
        );

        try {
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before report isolation turn",
            );
            await inPage(`
                window.fakeDictation.current.emit([["check report isolation", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await reportTurnStarted;
            holdReportStarted = null;

            // Queue a [report]-style user entry while PiP is still answering our request.
            await inPage(`
                const { sendToPip } = await import("/pip.js");
                await sendToPip("[report] Session /s/1 finished: build green.");
                return "null";
            `);
            await see(
                `((await import("/store.js")).store.state.pipView.inbox ?? []).some((item) => (item.text ?? "").startsWith("[report] "))`,
                "report queued behind active Assistant turn",
            );

            // Release our request: PiP finishes it and immediately processes the queued [report].
            releaseReportTurn?.();

            // Wait until PiP has committed and finished replying to the queued [report].
            await until(
                () =>
                    inPage<boolean>(`
                        const { store } = await import("/store.js");
                        const view = store.state.pipView;
                        const entries = [...view.entries.values()];
                        const hasReportReply = entries.some(
                            (entry) =>
                                entry.kind === "assistant" &&
                                (entry.blocks ?? []).some((block) =>
                                    (block.text ?? "").includes("Background report reply that must never show or speak."),
                                ),
                        );
                        return JSON.stringify(hasReportReply && !view.live?.busy);
                    `),
                "PiP finished replying to queued report",
                20_000,
            );

            // Wait for speech to start for the primary answer, then finish playback so overlay enters done.
            await see(
                `window.fakeSpeech.calls.length >= ${speechBefore + 1}`,
                "primary answer spoken",
            );
            await inPage(`window.fakeSpeech.finishers.at(-1)?.(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "overlay settled to done",
            );

            // Also send a second [report] AFTER the turn completed (tests the turnComplete guard).
            await inPage(`
                const { sendToPip } = await import("/pip.js");
                await sendToPip("[report] Later background update.");
                return "null";
            `);
            await until(
                () =>
                    inPage<boolean>(`
                        const { store } = await import("/store.js");
                        const view = store.state.pipView;
                        const entries = [...view.entries.values()];
                        const hasLaterReply = entries.some(
                            (entry) =>
                                entry.kind === "assistant" &&
                                (entry.blocks ?? []).some((block) =>
                                    (block.text ?? "").includes("Second background report reply that must not show."),
                                ),
                        );
                        return JSON.stringify(hasLaterReply && !view.live?.busy);
                    `),
                "PiP finished replying to later report",
                20_000,
            );

            const reportCheck = await inPage<{
                answer: string;
                spoken: string[];
            }>(`
                return JSON.stringify({
                    answer: document.querySelector(".assistant-answer")?.textContent ?? "",
                    spoken: window.fakeSpeech.calls.slice(${speechBefore}).map((call) => call.text),
                });
            `);

            assert.ok(
                reportCheck.answer.includes("Primary answer for report isolation."),
                "primary answer shown",
            );
            assert.ok(
                !reportCheck.answer.includes("Background report reply"),
                "queued report reply must not join overlay answer",
            );
            assert.ok(
                !reportCheck.answer.includes("Second background report reply"),
                "later report reply must not join overlay answer after completion",
            );
            assert.equal(reportCheck.spoken.length, 1, "only the primary answer may be spoken");
            assert.ok(
                reportCheck.spoken[0]!.includes("Primary answer for report isolation."),
                "spoken text is the primary answer",
            );
            assert.ok(
                !reportCheck.spoken[0]!.includes("Background report reply"),
                "queued report reply must not be spoken",
            );
            assert.ok(
                !reportCheck.spoken[0]!.includes("Second background report reply"),
                "later report reply must not be spoken",
            );
        } finally {
            app.settings.getSettings = origGetSettings;
            releaseReportTurn?.();
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantSpeak: false });
                window.fakeSpeech.unregister();
                window.fakeSpeech.prepared.length = 0;
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.finishers.length = 0;
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("empty or whitespace-only result sends nothing, closes, and notifies", real, async () => {
    const sentBefore = pipRequests.length;

    await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
        return "null";
    `);
    await see(
        `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
        "overlay listening",
    );
    await inPage(`
        window.fakeDictation.current.emit([["   ", true]]);
        window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
        return "null";
    `);

    await see(
        `document.querySelector(".assistant-overlay") === null`,
        "overlay closed on empty result",
    );
    await see(
        `document.querySelector(".notices")?.textContent?.includes("Heard nothing.")`,
        "heard nothing notice shown",
    );
    assert.equal(pipRequests.length, sentBefore, "nothing sent to PiP");
});

test("Escape cancels while listening without sending anything", real, async () => {
    const sentBefore = pipRequests.length;
    const abortsBefore = await inPage<number>(`return JSON.stringify(window.fakeDictation.aborts)`);

    await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
        return "null";
    `);
    await see(
        `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
        "overlay listening",
    );
    await inPage(`
        window.fakeDictation.current.emit([["do not send this", false]]);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        return "null";
    `);

    await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed on Escape");
    const abortsAfter = await inPage<number>(`return JSON.stringify(window.fakeDictation.aborts)`);

    assert.equal(abortsAfter, abortsBefore + 1, "dictation aborted");
    assert.equal(pipRequests.length, sentBefore, "nothing sent to PiP");
});

test(
    "hold during transcribing does not abort the first request, and focus stays off body",
    real,
    async () => {
        try {
            await inPage(`window.fakeDictation.stopDelayMs = 350; return "null"`);
            await inPage(`(await import("/assistant-mode.js")).openAssistant(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "overlay opened in ready state",
            );

            const before = await inPage<{ starts: number; aborts: number }>(`
            return JSON.stringify({
                starts: window.fakeDictation.starts,
                aborts: window.fakeDictation.aborts,
            });
        `);

            // Hold via keyboard Space on the focused hold button, speak, and release into "transcribing".
            await inPage(`
            const btn = document.querySelector(".assistant-hold");
            btn.focus();
            btn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening from hold button",
            );
            await inPage(`
            window.fakeDictation.current.emit([["keep first settling request", true]]);
            const btn = document.querySelector(".assistant-hold");
            btn.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="transcribing"]') !== null`,
                "overlay in transcribing state",
            );

            // While transcribing: focus must not drop to body, button uses aria-disabled (not disabled),
            // and pressing Alt+Space again must NOT abort or restart dictation.
            const during = await inPage<{
                activeTag: string;
                ariaDisabled: string | null;
                nativeDisabled: boolean;
                starts: number;
                aborts: number;
            }>(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            const btn = document.querySelector(".assistant-hold");
            return JSON.stringify({
                activeTag: document.activeElement?.tagName ?? "",
                ariaDisabled: btn?.getAttribute("aria-disabled") ?? null,
                nativeDisabled: Boolean(btn?.disabled),
                starts: window.fakeDictation.starts,
                aborts: window.fakeDictation.aborts,
            });
        `);

            assert.notEqual(during.activeTag, "BODY", "focus must not drop to body");
            assert.equal(during.ariaDisabled, "true");
            assert.equal(during.nativeDisabled, false);
            assert.equal(during.starts, before.starts + 1, "must not start a second dictation");
            assert.equal(during.aborts, before.aborts, "must not abort the settling dictation");

            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: keep first settling request")`,
                "first settling request completed and rendered",
            );
        } finally {
            await inPage(`
            window.fakeDictation.stopDelayMs = 20;
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "lost keyup releases on window blur and on a later key event without altKey",
    real,
    async () => {
        try {
            // 1) Window blur releases the hold and sends.
            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before blur",
            );
            await inPage(`
            window.fakeDictation.current.emit([["released by window blur", true]]);
            window.dispatchEvent(new Event("blur"));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: released by window blur")`,
                "window blur released hold and sent",
            );

            // 2) A later keydown without altKey also releases a stuck keyboard hold.
            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before non-alt key",
            );
            await inPage(`
            window.fakeDictation.current.emit([["released by non alt key", true]]);
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", altKey: false, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: released by non alt key")`,
                "non-alt key released hold and sent",
            );

            // 3) Tab becoming hidden (visibilitychange) also releases an active hold and sends.
            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before visibilitychange",
            );
            await inPage(`
            window.fakeDictation.current.emit([["released by hidden tab", true]]);
            Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
            document.dispatchEvent(new Event("visibilitychange"));
            delete document.hidden;
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: released by hidden tab")`,
                "visibilitychange released hold and sent",
            );
            // 4) 60-second maximum hold limit auto-releases, notifies, and sends without a keyup.
            await inPage(`
            window.__origSetTimeout = window.setTimeout;
            window.__holdLimitDelay = null;
            window.setTimeout = (fn, delay, ...args) => {
                if (delay === 60_000) {
                    window.__holdLimitDelay = delay;
                    return window.__origSetTimeout(fn, 80, ...args);
                }
                return window.__origSetTimeout(fn, delay, ...args);
            };
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before 60-second hold limit",
            );
            await inPage(`
            window.fakeDictation.current.emit([["released by hold limit", true]]);
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: released by hold limit")`,
                "60-second limit released hold and sent",
            );
            await see(
                `document.querySelector(".notices")?.textContent?.includes("Reached the 60-second limit; sending.")`,
                "60-second limit notice shown",
            );

            const holdLimitDelay = await inPage<number | null>(
                `return JSON.stringify(window.__holdLimitDelay)`,
            );

            assert.equal(
                holdLimitDelay,
                60_000,
                "hold limit timer must be scheduled for 60,000 ms",
            );
        } finally {
            await inPage(`
            if (window.__origSetTimeout) {
                window.setTimeout = window.__origSetTimeout;
                delete window.__origSetTimeout;
            }
            delete document.hidden;
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "shortcut works inside a focused textarea (including macOS Option+Space) without inserting text",
    real,
    async () => {
        try {
            const result = await inPage<{ prevented: boolean; value: string }>(`
            const box = document.querySelector(".composer textarea");
            box.focus();
            box.value = "draft ";
            const event = new KeyboardEvent("keydown", {
                key: "\\u00a0",
                code: "Space",
                altKey: true,
                bubbles: true,
                cancelable: true,
            });
            box.dispatchEvent(event);
            return JSON.stringify({ prevented: event.defaultPrevented, value: box.value });
        `);

            assert.equal(result.prevented, true, "preventDefault must stop character insertion");
            assert.equal(result.value, "draft ", "textarea text must stay untouched");
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Assistant mode opened from focused textarea",
            );
        } finally {
            await inPage(`
            (await import("/assistant-mode.js")).closeAssistant();
            const box = document.querySelector(".composer textarea");
            if (box) box.value = "";
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "shortcut opens Assistant mode over App settings sheet and launcher, and logs console.debug when ignored",
    real,
    async () => {
        try {
            // 1) With App settings open (desktop side-panel sheet), Alt+Space opens Assistant mode over it.
            await inPage(`
                (await import("/store.js")).openSheet({ type: "menu", section: "settings" });
                return "null";
            `);
            await see(
                `document.querySelector(".sheet-host .sheet") !== null`,
                "App settings sheet opened",
            );

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Assistant overlay opened while App settings sheet is open",
            );

            // Escape closes Assistant mode only, keeping App settings open underneath.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-overlay") === null`,
                "Assistant overlay closed by Escape",
            );
            await see(
                `document.querySelector(".sheet-host .sheet") !== null`,
                "App settings sheet remained open underneath",
            );

            // 2) With the launcher open, Alt+Space closes the launcher and opens Assistant mode.
            await inPage(`
                const { closeSheet, store } = await import("/store.js");
                closeSheet();
                store.set({ launcher: true });
                return "null";
            `);
            await see(`document.querySelector(".launcher-overlay") !== null`, "launcher opened");

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Assistant overlay opened from launcher",
            );

            const launcherClosed = await inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.launcher === false)`,
            );

            assert.equal(launcherClosed, true, "launcher closes when Assistant mode opens");

            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");

            // 3) When Assistant mode is disabled, a matched Alt+Space logs why via console.debug.
            const debugLogs = await inPage<string[]>(`
                const { setPrefs } = await import("/theme.js");
                const logs = [];
                const origDebug = console.debug;
                console.debug = (...args) => {
                    logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
                };
                try {
                    setPrefs({ assistantMode: false });
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                } finally {
                    console.debug = origDebug;
                    setPrefs({ assistantMode: true });
                }
                return JSON.stringify(logs);
            `);

            assert.ok(
                debugLogs.some(
                    (line) =>
                        line.includes("Assistant shortcut ignored") && line.includes("disabled"),
                ),
                `expected console.debug reason when disabled, got: ${JSON.stringify(debugLogs)}`,
            );
        } finally {
            await inPage(`
                const { closeSheet, store } = await import("/store.js");
                (await import("/theme.js")).setPrefs({ assistantMode: true });
                (await import("/assistant-mode.js")).closeAssistant();
                closeSheet();
                store.set({ launcher: false });
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-overlay") === null && document.querySelector(".sheet-host .sheet") === null`,
                "overlay and sheet closed",
            );
        }
    },
);

test(
    "failed send preserves transcript, saves to PiP box, and Retry clears the saved draft",
    real,
    async () => {
        try {
            // Make the next /submit request fail with 500.
            await inPage(`
            window.__origFetch = window.fetch;
            window.__failNextSubmit = true;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (window.__failNextSubmit && url.includes("/submit")) {
                    window.__failNextSubmit = false;
                    return new Response(JSON.stringify({ error: "Simulated send failure" }), {
                        status: 500,
                        headers: { "content-type": "application/json" },
                    });
                }
                return window.__origFetch(input, init);
            };
            return "null";
        `);

            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before failed send",
            );
            await inPage(`
            window.fakeDictation.current.emit([["save these spoken words", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);

            await see(
                `document.querySelector('.assistant-overlay[data-state="error"]') !== null`,
                "overlay shows error state on failed send",
            );

            const failedState = await inPage<{
                words: string;
                hasRetry: boolean;
                pipDraft: string;
            }>(`
            const { personStorage } = await import("/person-storage.js");
            return JSON.stringify({
                words: document.querySelector(".assistant-words")?.textContent ?? "",
                hasRetry: document.querySelector(".assistant-retry") !== null,
                pipDraft: personStorage.get("pip.draft") ?? "",
            });
        `);

            assert.equal(failedState.words, "save these spoken words", "transcript preserved");
            assert.equal(failedState.hasRetry, true, "Retry button offered");
            assert.ok(
                failedState.pipDraft.includes("save these spoken words"),
                "words saved in PiP's box",
            );

            // Click Retry: send succeeds, PiP's reply renders, and the saved draft is removed from PiP's box.
            await inPage(`document.querySelector(".assistant-retry").click(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: save these spoken words")`,
                "Retry succeeded and rendered reply",
            );

            const pipDraftAfterRetry = await inPage<string>(`
            const { personStorage } = await import("/person-storage.js");
            return JSON.stringify(personStorage.get("pip.draft") ?? "");
        `);

            assert.equal(
                pipDraftAfterRetry,
                "",
                "successful Retry must clear the saved draft from PiP's box",
            );
        } finally {
            await inPage(`
            if (window.__origFetch) {
                window.fetch = window.__origFetch;
                delete window.__origFetch;
            }
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("failed /api/pip while watching does not retry in a loop", real, async () => {
    try {
        await inPage(`
            const { store } = await import("/store.js");
            window.__origFetch = window.fetch;
            window.__pipCalls = 0;
            window.__noticesBefore = store.state.notices.length;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (url.endsWith("/api/pip") || url.includes("/api/pip?")) {
                    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
                    if (body.on === true) {
                        window.__pipCalls++;
                        return new Response(JSON.stringify({ error: "PiP watch failed once" }), {
                            status: 500,
                            headers: { "content-type": "application/json" },
                        });
                    }
                }
                return window.__origFetch(input, init);
            };
            (await import("/assistant-mode.js")).openAssistant();
            return "null";
        `);

        await see(`window.__pipCalls >= 1`, "initial /api/pip call fired");
        // Trigger unrelated store changes and wait to ensure no retry storm occurs.
        await inPage(`
            const { store } = await import("/store.js");
            store.set({ notices: [...store.state.notices] });
            await new Promise((resolve) => setTimeout(resolve, 350));
            return "null";
        `);

        const stats = await inPage<{ pipCalls: number; errorNotices: number }>(`
            const { store } = await import("/store.js");
            const added = store.state.notices.filter((n) => n.message.includes("PiP watch failed once"));
            return JSON.stringify({ pipCalls: window.__pipCalls, errorNotices: added.length });
        `);

        assert.equal(stats.pipCalls, 1, "must not retry /api/pip in a loop");
        assert.equal(stats.errorNotices, 1, "must show only one error notice");
    } finally {
        await inPage(`
            if (window.__origFetch) {
                window.fetch = window.__origFetch;
                delete window.__origFetch;
            }
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
        await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
    }
});

test(
    "spoken replies call prepare once while streaming (before speak), speak plain text, and Stop aborts signal",
    real,
    async () => {
        // Open App settings: without a registered speech provider, Spoken replies is disabled/unavailable.
        await inPage(
            `(await import("/store.js")).openSheet({ type: "menu", section: "settings" }); return "null"`,
        );
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.disabled === true`,
            "Spoken replies disabled without speech provider",
        );

        // Register fake speech provider and enable Spoken replies.
        await inPage(`window.fakeSpeech.register(); return "null"`);
        await see(
            `document.querySelector('[aria-label="Spoken replies"]')?.disabled === false`,
            "Spoken replies enabled once provider registers",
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

        // Ask a question that streams Markdown with bold, a link, and a fenced code block.
        await inPage(`
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
        return "null";
    `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "overlay listening",
        );
        await inPage(`
        window.fakeDictation.current.emit([["show markdown reply", true]]);
        window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
        return "null";
    `);

        await see(
            `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null`,
            "overlay in speaking state",
        );

        const speech = await inPage<{
            prepared: { text: string; callsAtPrepare: number }[];
            calls: { text: string; aborted: boolean; settled: boolean; hasOnLevel: boolean }[];
            outputLevelBefore: number;
            outputLevelAfter: number;
            hasOutputLevelAfter: boolean;
        }>(`
        const stateMod = await import("/assistant-state.js");
        const before = stateMod.getOutputLevel();
        window.fakeSpeech.calls.at(-1)?.emitLevel(0.68);
        return JSON.stringify({
            prepared: window.fakeSpeech.prepared,
            calls: window.fakeSpeech.calls.map(({ text, aborted, settled, hasOnLevel }) => ({
                text,
                aborted,
                settled,
                hasOnLevel,
            })),
            outputLevelBefore: before,
            outputLevelAfter: stateMod.getOutputLevel(),
            hasOutputLevelAfter: stateMod.hasOutputLevel(),
        });
    `);

        assert.equal(speech.prepared.length, 1, "prepare called once when streaming started");
        assert.equal(
            speech.prepared[0]!.callsAtPrepare,
            0,
            "prepare must run while streaming, before speak is called",
        );
        assert.ok(speech.prepared[0]!.text.length > 0, "prepare received streaming text so far");
        assert.equal(speech.calls.length, 1, "speak called once on completion");
        assert.equal(speech.calls[0]!.hasOnLevel, true, "speak receives onlevel callback");
        assert.equal(speech.outputLevelBefore, 0);
        assert.equal(speech.outputLevelAfter, 0.68, "onlevel updates output level while speaking");
        assert.equal(speech.hasOutputLevelAfter, true, "hasOutputLevel tracks live speech level");
        assert.ok(speech.calls[0]!.text.includes("Here is status with a link"));
        assert.ok(speech.calls[0]!.text.includes("(code)"));
        assert.ok(!speech.calls[0]!.text.includes("console.log"));
        assert.ok(!speech.calls[0]!.text.includes("https://example.com/x"));

        // Click Stop: aborts signal and leaves overlay open on the answer.
        await inPage(`document.querySelector(".assistant-stop").click(); return "null"`);
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
            "speaking stopped cleanly",
        );

        const afterStop = await inPage<{
            aborted: boolean;
            overlayOpen: boolean;
            outputLevel: number;
            hasOutputLevel: boolean;
        }>(`
        const stateMod = await import("/assistant-state.js");
        return JSON.stringify({
            aborted: window.fakeSpeech.calls[0].aborted,
            overlayOpen: document.querySelector(".assistant-overlay") !== null,
            outputLevel: stateMod.getOutputLevel(),
            hasOutputLevel: stateMod.hasOutputLevel(),
        });
    `);

        assert.equal(afterStop.aborted, true, "AbortSignal aborted on Stop");
        assert.equal(afterStop.overlayOpen, true, "answer remains visible after Stop");
        assert.equal(afterStop.outputLevel, 0, "output level resets on Stop");
        assert.equal(afterStop.hasOutputLevel, false, "hasOutputLevel resets on Stop");

        // Clean up for next test.
        await inPage(`
        (await import("/assistant-mode.js")).closeAssistant();
        return "null";
    `);
        await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
    },
);

test(
    "slow PiP view never anchors at 0, shows no history replies, speaks nothing, and offers Open in PiP",
    real,
    async () => {
        // Spoken replies is still ON from the previous test (so any history bug would immediately speak!).
        const speechCallsBefore = await inPage<number>(
            `return JSON.stringify(window.fakeSpeech.calls.length)`,
        );

        try {
            // Clear pipView and hold /api/pip (on: true) so the live view never arrives before timeout.
            await inPage(`
            const { store } = await import("/store.js");
            store.set({
                pipView: {
                    conversation: null,
                    order: [],
                    entries: new Map(),
                    live: { busy: false },
                    approvals: [],
                    inbox: [],
                },
            });
            window.__origFetch = window.fetch;
            window.__releasePipWatch = null;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (url.endsWith("/api/pip") || url.includes("/api/pip?")) {
                    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
                    if (body.on === true) {
                        await new Promise((resolve) => { window.__releasePipWatch = resolve; });
                    }
                }
                return window.__origFetch(input, init);
            };
            return "null";
        `);

            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening with slow pipView",
            );
            await inPage(`
            window.fakeDictation.current.emit([["request during slow view", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);

            // After VIEW_WAIT_MS, overlay finishes with the Open in PiP fallback and NO history reply.
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "overlay settled to done without anchoring at 0",
            );

            // Even if pipView arrives afterward with full history, it must NOT show or speak old replies.
            await inPage(`
            window.__releasePipWatch?.();
            await new Promise((resolve) => setTimeout(resolve, 350));
            return "null";
        `);

            const check = await inPage<{
                answer: string;
                hasOpenPip: boolean;
                speechCalls: number;
            }>(`
            return JSON.stringify({
                answer: document.querySelector(".assistant-answer")?.textContent ?? "",
                hasOpenPip: document.querySelector(".assistant-open-pip") !== null,
                speechCalls: window.fakeSpeech.calls.length,
            });
        `);

            assert.equal(check.hasOpenPip, true, "Open in PiP button offered");
            assert.ok(
                !check.answer.includes("PiP reply to:"),
                "no history replies shown when view was slow",
            );
            assert.equal(
                check.speechCalls,
                speechCallsBefore,
                "nothing spoken when view never arrived in time",
            );
        } finally {
            await inPage(`
            window.__releasePipWatch?.();
            if (window.__origFetch) {
                window.fetch = window.__origFetch;
                delete window.__origFetch;
            }
            (await import("/theme.js")).setPrefs({ assistantSpeak: false });
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("phone press-and-hold button works from Menu at 390x844", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${session}`);
    await see(
        `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
        "phone viewport loaded",
    );

    // Open Menu and tap Assistant.
    await inPage(`(await import("/store.js")).openSheet({ type: "menu" }); return "null"`);
    await see(
        `[...document.querySelectorAll(".menu-row")].some((row) => row.textContent?.includes("Assistant"))`,
        "Assistant row in Menu",
    );
    await inPage(`
        const row = [...document.querySelectorAll(".menu-row")].find((each) => each.textContent?.includes("Assistant"));
        row.click();
        return "null";
    `);
    await see(
        `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
        "overlay opened in ready state",
    );

    // Check thumb-friendly height and no horizontal overflow.
    const layout = await inPage<{ holdHeight: number; overflow: boolean }>(`
        const btn = document.querySelector(".assistant-hold");
        const rect = btn.getBoundingClientRect();
        return JSON.stringify({
            holdHeight: Math.round(rect.height),
            overflow: document.documentElement.scrollWidth > window.innerWidth,
        });
    `);

    assert.ok(
        layout.holdHeight >= 48,
        `hold button should be thumb-friendly (got ${layout.holdHeight}px)`,
    );
    assert.equal(layout.overflow, false, "no horizontal overflow on phone");

    // Press and hold the button, speak, and release.
    await inPage(`
        const btn = document.querySelector(".assistant-hold");
        btn.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, bubbles: true, cancelable: true }));
        return "null";
    `);
    await see(
        `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
        "listening from press-and-hold",
    );
    await inPage(`
        window.fakeDictation.current.emit([["phone check", true]]);
        const btn = document.querySelector(".assistant-hold");
        btn.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerId: 1, bubbles: true }));
        return "null";
    `);
    await see(
        `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: phone check")`,
        "phone PiP answer rendered",
    );
    await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
    await see(`document.querySelector(".assistant-overlay") === null`, "phone overlay closed");
});

test(
    "app root recedes while overlay shows, loses receded class on close, and canvas rAF stops when closed or reduced",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
            "desktop viewport reloaded",
        );

        try {
            // Spy on requestAnimationFrame / cancelAnimationFrame to verify the canvas loop lifecycle.
            await inPage(`
                window.__origRaf = window.requestAnimationFrame.bind(window);
                window.__origCancelRaf = window.cancelAnimationFrame.bind(window);
                window.__rafScheduled = 0;
                window.__rafRan = 0;
                window.__assistantRafRan = 0;
                window.__activeRafIds = new Set();
                window.requestAnimationFrame = (cb) => {
                    window.__rafScheduled++;
                    const fromAssistant = (new Error("raf").stack ?? "").includes("assistant-line.js");
                    const id = window.__origRaf((ts) => {
                        window.__activeRafIds.delete(id);
                        window.__rafRan++;
                        if (fromAssistant) {
                            window.__assistantRafRan++;
                        }
                        cb(ts);
                    });
                    window.__activeRafIds.add(id);
                    return id;
                };
                window.cancelAnimationFrame = (id) => {
                    window.__activeRafIds.delete(id);
                    return window.__origCancelRaf(id);
                };
                return "null";
            `);

            const beforeOpen = await inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="app"]')?.classList.contains("assistant-receded") ?? false)`,
            );

            assert.equal(beforeOpen, false, "app root must not be receded before opening");

            await inPage(`(await import("/assistant-mode.js")).openAssistant(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "overlay opened in ready state",
            );

            // Let a few canvas animation frames execute.
            await inPage(`await new Promise((resolve) => setTimeout(resolve, 140)); return "null"`);

            const whileOpen = await inPage<{
                receded: boolean;
                hasCanvas: boolean;
                canvasWidth: number;
                rafRan: number;
            }>(`
                const canvas = document.querySelector("canvas.assistant-line");
                return JSON.stringify({
                    receded: document.querySelector('[data-part="app"]')?.classList.contains("assistant-receded") ?? false,
                    hasCanvas: canvas !== null,
                    canvasWidth: canvas?.width ?? 0,
                    rafRan: window.__rafRan,
                });
            `);

            assert.equal(
                whileOpen.receded,
                true,
                "app root gets receded class while overlay shows",
            );
            assert.equal(whileOpen.hasCanvas, true, "Line canvas is mounted");
            assert.ok(whileOpen.canvasWidth > 0, "Line canvas has non-zero backing store width");
            assert.ok(
                whileOpen.rafRan >= 3,
                `canvas rAF loop runs while open (ran ${whileOpen.rafRan})`,
            );

            // Close via Escape: receded class comes off, overlay unmounts, and NO rAF keeps running.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay unmounted");

            const afterClose = await inPage<{
                receded: boolean;
                restoringAfterWait: boolean;
                assistantRafDelta: number;
                totalRafAfterRestore: number;
                activeIds: number;
            }>(`
                const recededNow = document.querySelector('[data-part="app"]')?.classList.contains("assistant-receded") ?? false;
                const assistantStart = window.__assistantRafRan;
                // Wait for the leave restore class to finish and settle, then confirm zero rAFs of any kind run.
                await new Promise((resolve) => setTimeout(resolve, 550));
                const totalStart = window.__rafRan;
                await new Promise((resolve) => setTimeout(resolve, 350));
                return JSON.stringify({
                    receded: recededNow,
                    restoringAfterWait: document.querySelector('[data-part="app"]')?.classList.contains("assistant-restoring") ?? false,
                    assistantRafDelta: window.__assistantRafRan - assistantStart,
                    totalRafAfterRestore: window.__rafRan - totalStart,
                    activeIds: window.__activeRafIds.size,
                });
            `);

            assert.equal(afterClose.receded, false, "app root loses receded class after closing");
            assert.equal(
                afterClose.restoringAfterWait,
                false,
                "temporary restoring class cleans up after leave transition",
            );
            assert.equal(
                afterClose.assistantRafDelta,
                0,
                `no assistant-line requestAnimationFrame may run after closing (got ${afterClose.assistantRafDelta})`,
            );
            assert.equal(
                afterClose.totalRafAfterRestore,
                0,
                `no requestAnimationFrame may run after close settles (got ${afterClose.totalRafAfterRestore})`,
            );
            assert.equal(afterClose.activeIds, 0, "no dangling rAF ids remain after closing");

            // Reduced motion (`data-motion="reduced"`): still line changes opacity by state with zero continuous rAF loop.
            await inPage(`
                (await import("/theme.js")).setPrefs({ motion: "reduced" });
                (await import("/assistant-mode.js")).openAssistant();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "overlay opened in reduced motion",
            );
            await inPage(`
                await new Promise((resolve) => setTimeout(resolve, 60));
                window.__rafRan = 0;
                await new Promise((resolve) => setTimeout(resolve, 240));
                return "null";
            `);

            const reducedCheck = await inPage<{
                readyOpacity: number;
                rafRanInReduced: number;
            }>(`
                const canvas = document.querySelector("canvas.assistant-line");
                return JSON.stringify({
                    readyOpacity: Number(canvas?.style.opacity ?? "0"),
                    rafRanInReduced: window.__rafRan,
                });
            `);

            assert.ok(
                reducedCheck.readyOpacity > 0 && reducedCheck.readyOpacity < 0.7,
                `reduced motion still line uses muted opacity in ready state (got ${reducedCheck.readyOpacity})`,
            );
            assert.equal(
                reducedCheck.rafRanInReduced,
                0,
                `reduced motion must not run a continuous rAF loop (ran ${reducedCheck.rafRanInReduced})`,
            );
        } finally {
            await inPage(`
                (await import("/theme.js")).setPrefs({ motion: "auto" });
                (await import("/assistant-mode.js")).closeAssistant();
                if (window.__origRaf) {
                    window.requestAnimationFrame = window.__origRaf;
                    delete window.__origRaf;
                }
                if (window.__origCancelRaf) {
                    window.cancelAnimationFrame = window.__origCancelRaf;
                    delete window.__origCancelRaf;
                }
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);
