// Assistant mode end-to-end in a real Chromium browser (desktop and phone viewports), using drop-in fake dictation
// (`pocket.dictation`) and fake speech (`pocket.speech`) extensions and a scripted model for PiP.
import { type App, cleanUp, context, newSession, openApp, owner, root, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { requestFor } from "../src/server/requests.ts";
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
    // The instant acknowledgements are recorded apart, so the tests of PiP's own speech keep their exact counts.
    const INSTANT = ["One moment.", "Right away.", "Let me see.", "On it.", "Just a moment."];
    const state = {
        prepared: [],
        failNext: null,
        warmups: 0,
        instant: [],
        calls: [],
        finishers: [],
        register() {
            if (added !== null) {
                return;
            }
            added = pocket.speech({
                id: "fake-tts",
                label: "Fake Pocket TTS",
                prepare(text, options) {
                    if (text === "") {
                        state.warmups++;
                        return;
                    }
                    state.prepared.push({
                        text,
                        prefetch: options?.prefetch === true,
                        callsAtPrepare: state.calls.length,
                    });
                },
                speak(text, { signal, onlevel }) {
                    if (INSTANT.includes(text)) {
                        state.instant.push({ text, callsBefore: state.calls.length });
                        return Promise.resolve();
                    }
                    if (state.failNext) {
                        const { name, message } =
                            typeof state.failNext === "string"
                                ? { name: "Error", message: state.failNext }
                                : state.failNext;
                        state.failNext = null;
                        state.calls.push({ text, aborted: false, settled: true, failed: message });
                        const error = new Error(message);
                        error.name = name;
                        return Promise.reject(error);
                    }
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

/** The server masks this value in people's messages, so PiP stores other words than the overlay sent. */
const HIDDEN_VALUE = "zebra-quartz-7731";

const FAKE_HIDE_TS = `/** Hides one value, for Assistant mode UI tests. */
export default function (host, web) {
    web.onDispose(host.hide({ value: ${JSON.stringify(HIDDEN_VALUE)}, label: "test value" }));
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
let holdAckToolStarted: (() => void) | null = null;
let releaseAckFinal: (() => void) | null = null;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const see = (condition: string, what: string) =>
    until(() => inPage<boolean>(`return JSON.stringify(Boolean(${condition}))`), what, 20_000);

let otherSeq = 0;
const pipOf = () => app.pip.ensure(owner(app));

/** A message from PiP's box, sent on the server: it waits in PiP's queue while PiP works. */
async function boxToPip(text: string): Promise<void> {
    await app.commands.submit(await pipOf(), owner(app), { text, requestId: `box-${++otherSeq}` });
}

/** A follow's report to PiP, as `pip.ts` sends one: after the run at work. */
async function reportToPip(text: string): Promise<void> {
    const pip = (await app.harness.conversation(await pipOf(), context))!;

    await pip.submit(
        {
            type: "input",
            content: text,
            whenBusy: "followUp",
            requestId: requestFor(owner(app).id, `report-${++otherSeq}`),
        },
        context,
    );
}

/** Whether PiP's queue holds a message with these words. */
const queuedInPip = async (text: string) =>
    ((await app.harness.snapshot(InboxDoc, await pipOf(), context))?.items ?? []).some((item) =>
        JSON.stringify(item).includes(text),
    );

/** Whether PiP has answered with these words, and is idle. */
const pipSaidAndIdle = async (text: string) =>
    !app.isBusy(await pipOf()) &&
    (await app.transcripts.allEntries(await pipOf(), true)).some(
        (entry) => entry.kind === "assistant" && JSON.stringify(entry.blocks).includes(text),
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    // A prompt template: a slash command the server expands into other words before it stores them.
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR!, "prompts"), { recursive: true });
    writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "prompts", "askpip.md"),
        "Please answer this for me: $@",
    );
    writeFileSync(join(dropIns, "fake-dictation.ts"), FAKE_DICTATION_TS);
    writeFileSync(join(dropIns, "fake-dictation.js"), FAKE_DICTATION_JS);
    writeFileSync(join(dropIns, "fake-speech.ts"), FAKE_SPEECH_TS);
    writeFileSync(join(dropIns, "fake-speech.js"), FAKE_SPEECH_JS);
    writeFileSync(join(dropIns, "fake-hide.ts"), FAKE_HIDE_TS);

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

        if (text.includes("unread dot check")) {
            await new Promise<void>((resolve) => setTimeout(resolve, 200));

            return fauxAssistantMessage([fauxText("Reply for unread dot verification.")]);
        }

        if (text.includes("slow plain thinking")) {
            await new Promise<void>((resolve) => setTimeout(resolve, 350));

            return fauxAssistantMessage([fauxText("Plain reply after thinking briefly.")]);
        }

        if (text.includes("check release branch with tools")) {
            const afterTool = context.messages.at(-1)?.role === "toolResult";

            if (!afterTool) {
                return fauxAssistantMessage(
                    [fauxText("Checking the release branch now."), fauxToolCall("sessions", {})],
                    { stopReason: "toolUse" },
                );
            }

            await new Promise<void>((resolve) => {
                releaseAckFinal = resolve;
                holdAckToolStarted?.();
            });
            releaseAckFinal = null;

            return fauxAssistantMessage([fauxText("The release branch has three new commits.")]);
        }

        if (text.includes("check stop both spoken parts")) {
            const afterTool = context.messages.at(-1)?.role === "toolResult";

            if (!afterTool) {
                return fauxAssistantMessage(
                    [fauxText("Looking into that now."), fauxToolCall("sessions", {})],
                    { stopReason: "toolUse" },
                );
            }

            await new Promise<void>((resolve) => {
                releaseAckFinal = resolve;
                holdAckToolStarted?.();
            });
            releaseAckFinal = null;

            return fauxAssistantMessage([fauxText("All checks are green.")]);
        }

        if (text.includes("check fast tool queued second part")) {
            const afterTool = context.messages.at(-1)?.role === "toolResult";

            if (!afterTool) {
                return fauxAssistantMessage(
                    [fauxText("Checking quickly now."), fauxToolCall("sessions", {})],
                    { stopReason: "toolUse" },
                );
            }

            await new Promise<void>((resolve) => {
                releaseAckFinal = resolve;
                holdAckToolStarted?.();
            });
            releaseAckFinal = null;

            return fauxAssistantMessage([fauxText("Everything looks ready.")]);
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
    await app.setExtensionEnabled(me, "fake-hide.ts", true);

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
    "without Hush, Assistant mode shows setup message, records nothing, and opens Pocket Models",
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
            assert.match(info.text, /Set it up in Pocket Models/);
            assert.equal(info.browserSr, 0, "must not fall back to browser cloud recognizer");
            assert.equal(info.starts, 0);
            assert.equal(pipRequests.length, sentBefore);

            await inPage(
                `document.querySelector(".assistant-notice-actions button").click(); return "null"`,
            );
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
            await see(
                `(await import("/store.js")).store.state.sheet?.type === "models" && document.querySelector('.models-sheet [data-part="assistant-hero"]') !== null`,
                "Pocket Models opened, with the Assistant's group",
            );
            await see(
                `document.activeElement?.closest('[data-part="assistant-hero"]') !== null`,
                "the Assistant's group has focus",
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
                "Pocket Models closed",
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
        window.fakeDictation.current.emit([["check my builds in src/server/app.ts", true]]);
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
        // A screen reader says paths its own way: the live region keeps them as written (`plainText`).
        assert.match(check.srAnswer, /in src\/server\/app\.ts/);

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

        // An earlier message from PiP's box, which the model holds in flight.
        await boxToPip("busy earlier request");
        await earlyStarted;
        holdEarlyStarted = null;

        try {
            // A second message of the person waits in PiP's queue before Assistant mode sends its own request.
            await boxToPip("earlier queued inbox message");
            await until(
                () => queuedInPip("earlier queued inbox message"),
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
            await until(() => queuedInPip("my urgent request"), "Assistant request queued");
            await see(
                `document.querySelector('.assistant-overlay[data-state="thinking"]') !== null && document.querySelector(".assistant-activity")?.textContent?.includes("Waiting for PiP")`,
                "the overlay says the request waits for PiP",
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

            // A follow's report arrives while PiP is still answering our request.
            await reportToPip("[report] Session /s/1 finished: build green.");
            await until(
                () => queuedInPip("[report] "),
                "report queued behind active Assistant turn",
            );

            // Release our request: PiP finishes it and immediately processes the queued [report].
            releaseReportTurn?.();

            // Wait until PiP has finished replying to the queued [report].
            await until(
                () => pipSaidAndIdle("Background report reply that must never show or speak."),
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

            // A second report AFTER the turn completed.
            await reportToPip("[report] Later background update.");
            await until(
                () => pipSaidAndIdle("Second background report reply that must not show."),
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
                if (window.__failNextSubmit && url.includes("/api/pip/ask")) {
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

test(
    "a lost answer and Retry find the same turn: PiP gets the words once, and no pipview stream opens",
    real,
    async () => {
        try {
            pipRequests = [];
            await inPage(`
            window.fakeSpeech.register();
            (await import("/theme.js")).setPrefs({ assistantSpeak: true });
            window.fakeSpeech.instant.length = 0;
            window.fakeSpeech.calls.length = 0;
            window.__origFetch = window.fetch;
            window.__asks = [];
            window.__pipWatches = 0;
            window.__loseNextAnswer = true;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
                if (url.endsWith("/api/pip") && body.on === true) {
                    window.__pipWatches++;
                }
                if (url.includes("/api/pip/ask")) {
                    window.__asks.push(body);
                    const response = await window.__origFetch(input, init);
                    if (window.__loseNextAnswer) {
                        // The server took the request; its answer never arrives.
                        window.__loseNextAnswer = false;
                        return new Response(JSON.stringify({ error: "Bad gateway" }), {
                            status: 502,
                            headers: { "content-type": "application/json" },
                        });
                    }
                    return response;
                }
                return window.__origFetch(input, init);
            };
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before the lost answer",
            );
            await inPage(`
            window.fakeDictation.current.emit([["lost answer request", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="error"]') !== null`,
                "the lost answer shows as a failed send",
            );
            // A line break in a template is no space in htm: the hint must read "Esc closes", not "Esccloses".
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".assistant-hint .assistant-desk")?.textContent ?? "")`,
                ),
                /to try again · Esc closes$/,
            );
            // PiP answered the request all the same.
            await until(
                () => pipSaidAndIdle("PiP reply to: lost answer request"),
                "PiP answered the request whose answer was lost",
            );

            await inPage(`document.querySelector(".assistant-retry").click(); return "null"`);
            await see(
                `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: lost answer request") && window.fakeSpeech.calls.length >= 1`,
                "Retry shows the first turn's answer",
            );
            await inPage(`window.fakeSpeech.finishers.at(-1)?.(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "done after the answer was spoken",
            );
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".assistant-hint .assistant-desk")?.textContent ?? "")`,
                ),
                /to follow up · Esc closes$/,
            );

            const check = await inPage<{
                asks: { text: string; requestId: string }[];
                watches: number;
                instant: number;
                spoken: string[];
            }>(`
            return JSON.stringify({
                asks: window.__asks,
                watches: window.__pipWatches,
                instant: window.fakeSpeech.instant.length,
                spoken: window.fakeSpeech.calls.map((call) => call.text),
            });
        `);

            assert.equal(check.asks.length, 2);
            assert.equal(check.asks[0]!.requestId, check.asks[1]!.requestId, "Retry keeps the id");
            assert.equal(
                pipRequests.filter((text) => text.includes("lost answer request")).length,
                1,
                "PiP got the words once",
            );
            assert.equal(
                check.instant,
                0,
                "a Retry that finds a finished turn says no 'One moment.'",
            );
            assert.deepEqual(check.spoken, ["PiP reply to: lost answer request"]);
            assert.equal(check.watches, 0, "the overlay opens no pipview stream");
        } finally {
            await inPage(`
            if (window.__origFetch) {
                window.fetch = window.__origFetch;
                delete window.__origFetch;
            }
            (await import("/theme.js")).setPrefs({ assistantSpeak: false });
            window.fakeSpeech.unregister();
            window.fakeSpeech.calls.length = 0;
            window.fakeSpeech.finishers.length = 0;
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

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
        await inPage(
            `window.fakeSpeech.register(); window.fakeSpeech.instant.length = 0; window.fakeSpeech.warmups = 0; return "null"`,
        );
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
            warmups: number;
            instant: { text: string; callsBefore: number }[];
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
            warmups: window.fakeSpeech.warmups,
            instant: window.fakeSpeech.instant,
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

        assert.ok(speech.warmups >= 1, "the voice warms up while the person still speaks");
        assert.equal(
            speech.instant.length,
            1,
            "one instant acknowledgement when the request is sent",
        );
        assert.equal(
            speech.instant[0]!.callsBefore,
            0,
            "the acknowledgement comes before PiP's answer",
        );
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
        assert.ok(speech.calls[0]!.text.includes("a code block"));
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
    "polls that fail are tried again: the overlay shows and speaks only this request's reply",
    real,
    async () => {
        // Spoken replies is still ON from the previous test.
        const speechCallsBefore = await inPage<number>(
            `return JSON.stringify(window.fakeSpeech.calls.length)`,
        );

        try {
            await inPage(`
            window.__origFetch = window.fetch;
            window.__failedPolls = 0;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (url.includes("/api/pip/turns/") && window.__failedPolls < 2) {
                    window.__failedPolls++;
                    throw new TypeError("Failed to fetch");
                }
                return window.__origFetch(input, init);
            };
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before failing polls",
            );
            await inPage(`
            window.fakeDictation.current.emit([["request during failing polls", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
            await see(
                `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: request during failing polls") && window.fakeSpeech.calls.length > ${speechCallsBefore}`,
                "the reply arrives after the failed polls",
            );
            await inPage(`window.fakeSpeech.finishers.at(-1)?.(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "done",
            );

            const check = await inPage<{ failed: number; spoken: string[]; answer: string }>(`
            return JSON.stringify({
                failed: window.__failedPolls,
                spoken: window.fakeSpeech.calls.slice(${speechCallsBefore}).map((call) => call.text),
                answer: document.querySelector(".assistant-answer")?.textContent ?? "",
            });
        `);

            assert.ok(check.failed >= 1, "at least one poll failed");
            assert.deepEqual(check.spoken, ["PiP reply to: request during failing polls"]);
            assert.equal(
                (check.answer.match(/PiP reply to:/g) ?? []).length,
                1,
                "no other reply shows",
            );
        } finally {
            await inPage(`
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
    "html[data-assistant] survives .layout re-renders, app is inert and background shortcuts are ignored, and canvas rAF stops when closed or reduced",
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

            const beforeOpen = await inPage<{ attr: string | null; inert: boolean }>(`
                return JSON.stringify({
                    attr: document.documentElement.dataset.assistant ?? null,
                    inert: Boolean(document.querySelector('[data-part="app"]')?.inert),
                });
            `);

            assert.equal(beforeOpen.attr, null, "html[data-assistant] unset before opening");
            assert.equal(beforeOpen.inert, false, "app root must not be inert before opening");

            await inPage(`(await import("/assistant-mode.js")).openAssistant(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "overlay opened in ready state",
            );

            // Force Preact to rewrite `.layout`'s `class` attribute while open (e.g., toggling filing).
            await inPage(`
                const { store } = await import("/store.js");
                store.set({ filesOpen: true });
                await new Promise((resolve) => setTimeout(resolve, 60));
                return "null";
            `);

            // Try background app shortcuts while open: Mod+K (Launcher), Alt+A (PiP), Mod+F (Find), and ?.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", altKey: true, bubbles: true, cancelable: true }));
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", code: "Slash", shiftKey: true, bubbles: true, cancelable: true }));
                await new Promise((resolve) => setTimeout(resolve, 100));
                return "null";
            `);

            const whileOpen = await inPage<{
                attr: string | null;
                appInert: boolean;
                overlayInert: boolean;
                layoutHasFiling: boolean;
                paneOpacity: string;
                launcherOpen: boolean;
                pipOpen: boolean;
                sheetType: string | null;
                hasCanvas: boolean;
                canvasWidth: number;
                rafRan: number;
            }>(`
                const { store } = await import("/store.js");
                const app = document.querySelector('[data-part="app"]');
                const pane = document.querySelector('[data-part="pane"]');
                const overlay = document.querySelector(".assistant-overlay");
                const canvas = document.querySelector("canvas.assistant-line");
                return JSON.stringify({
                    attr: document.documentElement.dataset.assistant ?? null,
                    appInert: Boolean(app?.inert),
                    overlayInert: Boolean(overlay?.closest("[inert]")),
                    layoutHasFiling: Boolean(app?.classList.contains("filing")),
                    paneOpacity: pane ? getComputedStyle(pane).opacity : "",
                    launcherOpen: Boolean(store.state.launcher),
                    pipOpen: Boolean(store.state.pipOpen),
                    sheetType: store.state.sheet?.type ?? null,
                    hasCanvas: canvas !== null,
                    canvasWidth: canvas?.width ?? 0,
                    rafRan: window.__rafRan,
                });
            `);

            assert.equal(whileOpen.attr, "open", "html gets data-assistant='open' while open");
            assert.equal(
                whileOpen.layoutHasFiling,
                true,
                "Preact rewrote .layout class while overlay remained open",
            );
            assert.equal(
                whileOpen.paneOpacity,
                "0",
                "app pane stays receded after .layout class rewrite",
            );
            assert.equal(whileOpen.appInert, true, "app layout is inert while overlay shows");
            assert.equal(whileOpen.overlayInert, false, "Assistant overlay itself is not inert");
            assert.equal(whileOpen.launcherOpen, false, "Mod+K ignored while Assistant is open");
            assert.equal(whileOpen.pipOpen, false, "Alt+A ignored while Assistant is open");
            assert.equal(whileOpen.sheetType, null, "Mod+F and ? ignored while Assistant is open");
            assert.equal(whileOpen.hasCanvas, true, "Line canvas is mounted");
            assert.ok(whileOpen.canvasWidth > 0, "Line canvas has non-zero backing store width");
            assert.ok(
                whileOpen.rafRan >= 3,
                `canvas rAF loop runs while open (ran ${whileOpen.rafRan})`,
            );

            // Close via Escape: data-assistant transitions to "closing" (reverse animation) and inert comes off immediately.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                await new Promise((resolve) => setTimeout(resolve, 40));
                return "null";
            `);

            const rightAfterClose = await inPage<{ attr: string | null; appInert: boolean }>(`
                return JSON.stringify({
                    attr: document.documentElement.dataset.assistant ?? null,
                    appInert: Boolean(document.querySelector('[data-part="app"]')?.inert),
                });
            `);

            assert.equal(
                rightAfterClose.attr,
                "closing",
                "closing enters data-assistant='closing' for reverse animation even after .layout class change",
            );
            assert.equal(
                rightAfterClose.appInert,
                false,
                "app layout loses inert immediately on close",
            );

            await see(`document.querySelector(".assistant-overlay") === null`, "overlay unmounted");

            const afterClose = await inPage<{
                attrAfterWait: string | null;
                assistantRafDelta: number;
                totalRafAfterRestore: number;
                activeIds: number;
            }>(`
                const assistantStart = window.__assistantRafRan;
                // Wait for the leave restore attribute to clear, then confirm zero rAFs of any kind run.
                await new Promise((resolve) => setTimeout(resolve, 550));
                const totalStart = window.__rafRan;
                await new Promise((resolve) => setTimeout(resolve, 350));
                return JSON.stringify({
                    attrAfterWait: document.documentElement.dataset.assistant ?? null,
                    assistantRafDelta: window.__assistantRafRan - assistantStart,
                    totalRafAfterRestore: window.__rafRan - totalStart,
                    activeIds: window.__activeRafIds.size,
                });
            `);

            assert.equal(
                afterClose.attrAfterWait,
                null,
                "data-assistant attribute clears after restore animation",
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
                const { store } = await import("/store.js");
                store.set({ filesOpen: false });
                (await import("/theme.js")).setPrefs({ motion: "reduced" });
                (await import("/assistant-mode.js")).openAssistant();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "overlay opened in reduced motion",
            );
            await inPage(`
                await new Promise((resolve) => setTimeout(resolve, 350));
                window.__assistantRafRan = 0;
                window.__rafRan = 0;
                await new Promise((resolve) => setTimeout(resolve, 240));
                return "null";
            `);

            const reducedCheck = await inPage<{
                readyOpacity: number;
                assistantRafInReduced: number;
                rafRanInReduced: number;
            }>(`
                const canvas = document.querySelector("canvas.assistant-line");
                return JSON.stringify({
                    readyOpacity: Number(canvas?.style.opacity ?? "0"),
                    assistantRafInReduced: window.__assistantRafRan,
                    rafRanInReduced: window.__rafRan,
                });
            `);

            assert.ok(
                reducedCheck.readyOpacity > 0 && reducedCheck.readyOpacity < 0.7,
                `reduced motion still line uses muted opacity in ready state (got ${reducedCheck.readyOpacity})`,
            );
            assert.equal(
                reducedCheck.assistantRafInReduced,
                0,
                `reduced motion must not run any assistant-line rAF (ran ${reducedCheck.assistantRafInReduced})`,
            );
            assert.equal(
                reducedCheck.rafRanInReduced,
                0,
                `reduced motion must not run a continuous rAF loop (ran ${reducedCheck.rafRanInReduced})`,
            );
        } finally {
            await inPage(`
                const { store } = await import("/store.js");
                store.set({ filesOpen: false });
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

test(
    "idle canvas settles to 0 fps in done, scopes --lvl/--glow off overlay root, and wakes on follow-up",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
            "desktop viewport ready for idle check",
        );

        try {
            await inPage(`
                window.__origClearRect = CanvasRenderingContext2D.prototype.clearRect;
                window.__lineDraws = 0;
                CanvasRenderingContext2D.prototype.clearRect = function (...args) {
                    if (this.canvas?.classList?.contains("assistant-line")) {
                        window.__lineDraws++;
                    }
                    return window.__origClearRect.apply(this, args);
                };
                return "null";
            `);

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening started",
            );
            await inPage(`
                window.fakeDictation.current.emit([["idle test question", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "turn reached done",
            );

            // Let the Line waveform ease into its resting still frame, then measure draws over 600ms.
            const idleCheck = await inPage<{
                drawsWhileIdle: number;
                overlayHasLvl: boolean;
                overlayHasGlow: boolean;
                haloGlow: string;
                holdLvl: string;
            }>(`
                await new Promise((resolve) => setTimeout(resolve, 2100));
                const before = window.__lineDraws;
                await new Promise((resolve) => setTimeout(resolve, 600));
                const overlay = document.querySelector(".assistant-overlay");
                const halo = document.querySelector(".assistant-halo");
                const hold = document.querySelector(".assistant-hold");
                return JSON.stringify({
                    drawsWhileIdle: window.__lineDraws - before,
                    overlayHasLvl: overlay?.style.getPropertyValue("--lvl") !== "",
                    overlayHasGlow: overlay?.style.getPropertyValue("--glow") !== "",
                    haloGlow: halo?.style.getPropertyValue("--glow") ?? "",
                    holdLvl: hold?.style.getPropertyValue("--lvl") ?? "",
                });
            `);

            assert.equal(
                idleCheck.drawsWhileIdle,
                0,
                `settled done state must stop drawing canvas frames (drew ${idleCheck.drawsWhileIdle})`,
            );
            assert.equal(
                idleCheck.overlayHasLvl,
                false,
                "--lvl must not be written on .assistant-overlay",
            );
            assert.equal(
                idleCheck.overlayHasGlow,
                false,
                "--glow must not be written on .assistant-overlay",
            );
            assert.notEqual(idleCheck.haloGlow, "", ".assistant-halo receives --glow directly");
            assert.equal(idleCheck.holdLvl, "0", ".assistant-hold receives --lvl directly");

            // Starting a follow-up + emitting audio level must wake the loop and update --lvl on .assistant-hold.
            const wakeCheck = await inPage<{
                drawsAfterWake: number;
                holdLvlWhileListening: number;
                overlayStillClean: boolean;
            }>(`
                const before = window.__lineDraws;
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                await new Promise((resolve) => setTimeout(resolve, 50));
                window.fakeDictation.current.level(0.85);
                await new Promise((resolve) => setTimeout(resolve, 140));
                const overlay = document.querySelector(".assistant-overlay");
                const hold = document.querySelector(".assistant-hold");
                return JSON.stringify({
                    drawsAfterWake: window.__lineDraws - before,
                    holdLvlWhileListening: Number(hold?.style.getPropertyValue("--lvl") || "0"),
                    overlayStillClean:
                        overlay?.style.getPropertyValue("--lvl") === "" &&
                        overlay?.style.getPropertyValue("--glow") === "",
                });
            `);

            assert.ok(
                wakeCheck.drawsAfterWake >= 3,
                `loop must restart on follow-up state/level (drew ${wakeCheck.drawsAfterWake})`,
            );
            assert.ok(
                wakeCheck.holdLvlWhileListening > 0.1,
                `--lvl on .assistant-hold reacts to voice level (got ${wakeCheck.holdLvlWhileListening})`,
            );
            assert.equal(
                wakeCheck.overlayStillClean,
                true,
                ".assistant-overlay stays free of --lvl/--glow during active listening",
            );
        } finally {
            await inPage(`
                if (window.__origClearRect) {
                    CanvasRenderingContext2D.prototype.clearRect = window.__origClearRect;
                    delete window.__origClearRect;
                }
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("canvas resizes when devicePixelRatio changes without CSS box resize", real, async () => {
    await page.setViewport({ ...VIEWPORTS.desktop, scale: 1 });
    await page.navigate(`${base}/s/${session}`);
    await see(
        `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
        "desktop viewport at 1x DPR",
    );

    try {
        // Capture `(resolution: ...dppx)` MediaQueryList instances registered by assistant-line.js so we can
        // verify registration/re-arming and deliver the browser's `change` event after CDP DPR emulation
        // (headless CDP `Emulation.setDeviceMetricsOverride` updates `devicePixelRatio` without dispatching `change`).
        await inPage(`
            window.__origMatchMedia = window.matchMedia.bind(window);
            window.__dprQueries = [];
            window.matchMedia = (query) => {
                const mql = window.__origMatchMedia(query);
                if (typeof query === "string" && query.includes("resolution:") && query.includes("dppx")) {
                    window.__dprQueries.push({ query, mql });
                }
                return mql;
            };
            return "null";
        `);

        await inPage(`(await import("/assistant-mode.js")).openAssistant(); return "null"`);
        await see(
            `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
            "overlay opened at 1x DPR",
        );

        const at1x = await inPage<{
            dpr: number;
            cssW: number;
            bufW: number;
            queries: string[];
        }>(`
            const c = document.querySelector("canvas.assistant-line");
            return JSON.stringify({
                dpr: window.devicePixelRatio,
                cssW: Math.round(c.getBoundingClientRect().width),
                bufW: c.width,
                queries: window.__dprQueries.map((entry) => entry.query),
            });
        `);

        assert.equal(at1x.dpr, 1, "initial devicePixelRatio is 1");
        assert.equal(at1x.bufW, at1x.cssW, "backing width matches 1x DPR");
        assert.ok(
            at1x.queries.some((query) => query.includes("1dppx")),
            `assistant-line.js must watch (resolution: 1dppx) (saw ${JSON.stringify(at1x.queries)})`,
        );

        // Change ONLY scale (1 -> 2) with identical CSS width/height, then fire the media query change event.
        await page.setViewport({ ...VIEWPORTS.desktop, scale: 2 });
        await inPage(`
            const entry = window.__dprQueries.at(-1);
            entry?.mql.dispatchEvent(new MediaQueryListEvent("change", { media: entry.query, matches: entry.mql.matches }));
            return "null";
        `);

        const at2x = await inPage<{ dpr: number; bufW: number; queries: string[] }>(`
            const c = document.querySelector("canvas.assistant-line");
            return JSON.stringify({
                dpr: window.devicePixelRatio,
                bufW: c.width,
                queries: window.__dprQueries.map((entry) => entry.query),
            });
        `);

        assert.equal(at2x.dpr, 2, "devicePixelRatio updated to 2");
        assert.equal(
            at2x.bufW,
            at1x.cssW * 2,
            "canvas backing store doubled on 2x DPR change without CSS resize",
        );
        assert.ok(
            at2x.queries.some((query) => query.includes("2dppx")),
            `DPR watcher re-armed for (resolution: 2dppx) (saw ${JSON.stringify(at2x.queries)})`,
        );

        // Change scale back (2 -> 1) and fire the re-armed watcher.
        await page.setViewport({ ...VIEWPORTS.desktop, scale: 1 });
        await inPage(`
            const entry = window.__dprQueries.at(-1);
            entry?.mql.dispatchEvent(new MediaQueryListEvent("change", { media: entry.query, matches: entry.mql.matches }));
            return "null";
        `);

        const backTo1x = await inPage<number>(
            `return JSON.stringify(document.querySelector("canvas.assistant-line")?.width ?? 0)`,
        );

        assert.equal(
            backTo1x,
            at1x.cssW,
            "canvas backing store returned to 1x after second DPR change",
        );
    } finally {
        await page.setViewport(VIEWPORTS.desktop);
        await inPage(`
            if (window.__origMatchMedia) {
                window.matchMedia = window.__origMatchMedia;
                delete window.__origMatchMedia;
                delete window.__dprQueries;
            }
            (await import("/assistant-mode.js")).closeAssistant();
            return "null";
        `);
        await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
    }
});

test(
    "completing an Assistant turn leaves no PiP unread dot after close, while a later unseen PiP reply shows it",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
            "desktop viewport ready for PiP unread check",
        );

        try {
            // Ensure PiP panel is closed before starting so this test does not depend on prior session state.
            await inPage(`
                const { closePip } = await import("/pip.js");
                closePip();
                return "null";
            `);

            // 1) Complete an Assistant turn, wait past the server's 400ms `#scheduleSessions` debounce while reading,
            //    then close: no unread dot may remain on the rail or corner bubble.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for unread check 1",
            );
            await inPage(`
                window.fakeDictation.current.emit([["unread dot check 1", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "Assistant turn 1 completed",
            );
            await inPage(`
                await new Promise((resolve) => setTimeout(resolve, 650));
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed 1");

            const afterReadClose = await inPage<{
                pipEndedAt: number | null;
                unread: boolean;
                railDot: boolean;
                bubbleDot: boolean;
            }>(`
                const { store } = await import("/store.js");
                const { pipUnread } = await import("/pip.js");
                return JSON.stringify({
                    pipEndedAt: store.state.pip?.endedAt ?? null,
                    unread: pipUnread(),
                    railDot: document.querySelector(".rail .rail-news") !== null,
                    bubbleDot: document.querySelector(".pip-bubble .pip-dot") !== null,
                });
            `);

            assert.ok(afterReadClose.pipEndedAt !== null, "server delivered pip.endedAt");
            assert.equal(
                afterReadClose.unread,
                false,
                "pipUnread() is false after reading and closing",
            );
            assert.equal(
                afterReadClose.railDot,
                false,
                "rail shows no PiP unread dot after read+close",
            );
            assert.equal(
                afterReadClose.bubbleDot,
                false,
                "PiP bubble shows no unread dot after read+close",
            );

            // 2) Complete a second turn and close IMMEDIATELY (before the 400ms debounced `pip` SSE event arrives):
            //    once `pip.endedAt` arrives, it must still be marked seen.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for unread check 2",
            );
            await inPage(`
                window.fakeDictation.current.emit([["unread dot check 2", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "Assistant turn 2 completed",
            );
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed 2");

            // Wait past the server's 400ms `#scheduleSessions` debounce so the new `pip.endedAt` has arrived.
            const afterClose = await inPage<{
                pipEndedAt: number | null;
                unread: boolean;
                railDot: boolean;
                bubbleDot: boolean;
            }>(`
                await new Promise((resolve) => setTimeout(resolve, 650));
                const { store } = await import("/store.js");
                const { pipUnread } = await import("/pip.js");
                return JSON.stringify({
                    pipEndedAt: store.state.pip?.endedAt ?? null,
                    unread: pipUnread(),
                    railDot: document.querySelector(".rail .rail-news") !== null,
                    bubbleDot: document.querySelector(".pip-bubble .pip-dot") !== null,
                });
            `);

            assert.ok(
                afterClose.pipEndedAt !== null && afterClose.pipEndedAt > afterReadClose.pipEndedAt,
                "server delivered newer pip.endedAt for turn 2",
            );
            assert.equal(afterClose.unread, false, "pipUnread() is false after immediate close");
            assert.equal(
                afterClose.railDot,
                false,
                "rail shows no PiP unread dot after immediate close",
            );
            assert.equal(afterClose.bubbleDot, false, "PiP corner bubble does not show unread dot");

            // Now send a new unseen PiP message in the background (with both Assistant mode and PiP closed):
            // that unseen reply MUST show the unread dot on the rail and corner bubble.
            await reportToPip("[report] Later background news");

            await see(
                `document.querySelector(".rail .rail-news") !== null && document.querySelector(".pip-bubble .pip-dot") !== null`,
                "later unseen PiP reply shows the rail and bubble unread dots",
            );
        } finally {
            await inPage(`
                const { markPipSeen } = await import("/pip.js");
                markPipSeen();
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
        }
    },
);

test(
    "activity line shows 'Thought for X.X s' with no tool activity and keeps tool summary format otherwise",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
            "desktop viewport ready for activity check",
        );

        try {
            // End-to-end: delayed plain reply (>= 350ms, no tool calls) displays "Thought for X.X s".
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for activity wording check",
            );
            await inPage(`
                window.fakeDictation.current.emit([["slow plain thinking", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "delayed plain turn finished",
            );

            const activityText = await inPage<string>(
                `return JSON.stringify(document.querySelector(".assistant-activity")?.textContent?.trim() ?? "")`,
            );

            assert.match(
                activityText,
                /^Thought for \d+\.\d s$/,
                `activity line must say 'Thought for X.X s' without tool activity (got ${JSON.stringify(activityText)})`,
            );

            // Unit-check `formatActivityDone` directly for all combinations.
            const formatted = await inPage<Record<string, string>>(`
                const { formatActivityDone } = await import("/assistant-state.js");
                return JSON.stringify({
                    plain: formatActivityDone([], 1.5),
                    thoughtOnly: formatActivityDone(["Thinking", "Thought"], 1.5),
                    withTools: formatActivityDone(["Read git log", "checked CI"], 2.4),
                    tooFast: formatActivityDone([], 0.1),
                    toolsFast: formatActivityDone(["Read 1 file"], 0.1),
                });
            `);

            assert.equal(formatted.plain, "Thought for 1.5 s");
            assert.equal(formatted.thoughtOnly, "Thought for 1.5 s");
            assert.equal(formatted.withTools, "Read git log · checked CI · 2.4 s");
            assert.equal(formatted.tooFast, "");
            assert.equal(formatted.toolsFast, "Read 1 file");
        } finally {
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "tool-using turn speaks opening acknowledgement at once, thinks between parts, speaks only the rest, and Stop cancels both",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && Boolean(window.fakeSpeech) && document.querySelector(".composer textarea") !== null`,
            "desktop viewport ready for two-part speech check",
        );

        try {
            await inPage(`
                window.fakeSpeech.register();
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.finishers.length = 0;
                window.fakeSpeech.prepared.length = 0;
                (await import("/theme.js")).setPrefs({ assistantSpeak: true });
                return "null";
            `);

            // 1. Two-part spoken turn: acknowledgement speaks at once while tools run, strands return to thinking
            //    between parts, and final completion speaks only the unspoken remainder (no repeat).
            const toolReached = new Promise<void>((resolve) => {
                holdAckToolStarted = resolve;
            });

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for tool-using turn",
            );
            await inPage(`
                window.fakeDictation.current.emit([["check release branch with tools", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);

            await toolReached;
            holdAckToolStarted = null;

            // Acknowledgement starts speaking immediately while PiP is still running tools.
            await see(
                `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null && window.fakeSpeech.calls.length === 1`,
                "acknowledgement starts speaking immediately",
            );

            const duringAck = await inPage<{
                text: string;
                level: number;
                hasLevel: boolean;
                visualState: string | null;
            }>(`
                const stateMod = await import("/assistant-state.js");
                window.fakeSpeech.calls[0].emitLevel(0.62);
                return JSON.stringify({
                    text: window.fakeSpeech.calls[0].text,
                    level: stateMod.getOutputLevel(),
                    hasLevel: stateMod.hasOutputLevel(),
                    visualState: document.querySelector(".assistant-overlay")?.getAttribute("data-visual-state") ?? null,
                });
            `);

            assert.equal(duringAck.text, "Checking the release branch now.");
            assert.equal(duringAck.visualState, "speaking");
            assert.equal(duringAck.hasLevel, true, "strands follow speech level during part 1");
            assert.equal(duringAck.level, 0.62);

            // Finish part 1 while PiP is still running tools: overlay returns to thinking strands between parts.
            await inPage(`window.fakeSpeech.finishers[0](); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="thinking"][data-visual-state="thinking"]') !== null`,
                "between parts, overlay returns to thinking state",
            );

            // Release the tool result so PiP emits its final answer.
            releaseAckFinal?.();

            await see(
                `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null && window.fakeSpeech.calls.length === 2`,
                "final remainder starts speaking on completion",
            );

            const duringFinal = await inPage<{
                calls: string[];
                level: number;
                hasLevel: boolean;
                visualState: string | null;
            }>(`
                const stateMod = await import("/assistant-state.js");
                window.fakeSpeech.calls[1].emitLevel(0.74);
                return JSON.stringify({
                    calls: window.fakeSpeech.calls.map((c) => c.text),
                    level: stateMod.getOutputLevel(),
                    hasLevel: stateMod.hasOutputLevel(),
                    visualState: document.querySelector(".assistant-overlay")?.getAttribute("data-visual-state") ?? null,
                });
            `);

            assert.deepEqual(
                duringFinal.calls,
                ["Checking the release branch now.", "The release branch has three new commits."],
                "acknowledgement spoken first, only unspoken remainder spoken second (no repeat)",
            );
            assert.equal(duringFinal.visualState, "speaking");
            assert.equal(duringFinal.hasLevel, true, "strands follow speech level during part 2");
            assert.equal(duringFinal.level, 0.74);

            // Finish part 2 cleanly -> done.
            await inPage(`window.fakeSpeech.finishers[1](); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "turn settles to done after part 2",
            );

            // 2. Clicking Stop during part 1 aborts part 1 AND prevents part 2 from speaking when the turn finishes.
            await inPage(`
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.finishers.length = 0;
                return "null";
            `);

            const stopToolReached = new Promise<void>((resolve) => {
                holdAckToolStarted = resolve;
            });

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for Stop-both check",
            );
            await inPage(`
                window.fakeDictation.current.emit([["check stop both spoken parts", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);

            await stopToolReached;
            holdAckToolStarted = null;

            await see(
                `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null && window.fakeSpeech.calls.length === 1`,
                "part 1 speaking before Stop",
            );

            // Click Stop while part 1 speaks and tools are still running.
            await inPage(`document.querySelector(".assistant-stop").click(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="thinking"]') !== null`,
                "Stop during part 1 returns to thinking while PiP finishes",
            );

            // Let PiP finish the turn: final answer renders, overlay goes to done, and part 2 must NOT speak.
            releaseAckFinal?.();
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && (document.querySelector(".assistant-answer")?.textContent ?? "").includes("All checks are green.")`,
                "turn finishes silently after Stop",
            );

            const afterStopBoth = await inPage<{
                callCount: number;
                firstAborted: boolean;
                firstText: string;
            }>(`
                return JSON.stringify({
                    callCount: window.fakeSpeech.calls.length,
                    firstAborted: window.fakeSpeech.calls[0]?.aborted === true,
                    firstText: window.fakeSpeech.calls[0]?.text ?? "",
                });
            `);

            assert.equal(afterStopBoth.firstText, "Looking into that now.");
            assert.equal(afterStopBoth.firstAborted, true, "part 1 aborted by Stop");
            assert.equal(
                afterStopBoth.callCount,
                1,
                "part 2 must not speak after Stop cancelled part 1",
            );

            // 3. Turn completing while part 1 is still speaking starts pre-fetching part 2 immediately via
            //    `prepare(rest, { prefetch: true })` and plays part 2 the moment part 1 ends, in exact order.
            await inPage(`
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.finishers.length = 0;
                window.fakeSpeech.prepared.length = 0;
                return "null";
            `);

            const fastToolReached = new Promise<void>((resolve) => {
                holdAckToolStarted = resolve;
            });

            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for queued part 2 check",
            );
            await inPage(`
                window.fakeDictation.current.emit([["check fast tool queued second part", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);

            await fastToolReached;
            holdAckToolStarted = null;

            // Wait for part 1 to be actively speaking before releasing the tool result.
            await see(
                `document.querySelector('.assistant-overlay[data-state="speaking"]') !== null && window.fakeSpeech.calls.length === 1`,
                "part 1 speaking before tool finishes",
            );

            // Release the final answer WHILE part 1 is still playing.
            releaseAckFinal?.();

            // Final text renders and part 2 is pre-fetched immediately while part 1 is still playing.
            await see(
                `(document.querySelector(".assistant-answer")?.textContent ?? "").includes("Everything looks ready.") && window.fakeSpeech.prepared.some((entry) => entry.prefetch === true && entry.text === "Everything looks ready.")`,
                "part 2 pre-fetched immediately while part 1 still plays",
            );

            const beforePart1Ends = await inPage<{
                calls: string[];
                anyAborted: boolean;
                prefetched: { text: string; prefetch: boolean; callsAtPrepare: number }[];
            }>(`
                return JSON.stringify({
                    calls: window.fakeSpeech.calls.map((c) => c.text),
                    anyAborted: window.fakeSpeech.calls.some((c) => c.aborted),
                    prefetched: window.fakeSpeech.prepared.filter((entry) => entry.prefetch),
                });
            `);

            assert.deepEqual(
                beforePart1Ends.calls,
                ["Checking quickly now."],
                "part 2 must wait to speak until part 1 ends",
            );
            assert.equal(beforePart1Ends.anyAborted, false, "part 1 must not be aborted");
            assert.deepEqual(
                beforePart1Ends.prefetched,
                [{ text: "Everything looks ready.", prefetch: true, callsAtPrepare: 1 }],
                "part 2 pre-fetch started at once while part 1 was playing",
            );

            // Finish part 1: part 2 must start playing right away, in exact order.
            await inPage(`window.fakeSpeech.finishers[0](); return "null"`);
            await see(
                `window.fakeSpeech.calls.length === 2`,
                "queued part 2 started immediately when part 1 ended",
            );

            const fastResult = await inPage<{ calls: string[]; anyAborted: boolean }>(`
                return JSON.stringify({
                    calls: window.fakeSpeech.calls.map((c) => c.text),
                    anyAborted: window.fakeSpeech.calls.some((c) => c.aborted),
                });
            `);

            assert.equal(
                fastResult.anyAborted,
                false,
                "part 1 must not be cut off by fast completion",
            );
            assert.deepEqual(
                fastResult.calls,
                ["Checking quickly now.", "Everything looks ready."],
                "parts play in exact order with no repeats",
            );

            await inPage(`window.fakeSpeech.finishers[1](); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "overlay settles to done after queued part 2",
            );
        } finally {
            holdAckToolStarted = null;
            releaseAckFinal?.();
            releaseAckFinal = null;
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantSpeak: false });
                window.fakeSpeech.unregister();
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "mobile: hold PiP corner bubble starts listening with haptic tick and sends on release, tap opens PiP, drag away cancels",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".mobile-rail") !== null`,
            "mobile viewport ready for PiP bubble hold test",
        );

        try {
            await inPage(`
                const { store } = await import("/store.js");
                const { closePip } = await import("/pip.js");
                closePip();
                // Ensure the corner bubble shows in the unread news state.
                store.set({ pip: { ...(store.state.pip ?? { id: 999 }), busy: false, endedAt: Date.now() + 60_000 } });
                window._vibrateCalls = [];
                Object.defineProperty(navigator, "vibrate", {
                    configurable: true,
                    value: (pattern) => {
                        window._vibrateCalls.push(pattern);
                        return true;
                    },
                });
                return "null";
            `);
            await see(`document.querySelector(".pip-bubble") !== null`, "PiP bubble visible");

            // 1. Plain touch tap (< 250ms) keeps opening PiP as today.
            await inPage(`
                const bubble = document.querySelector(".pip-bubble");
                const rect = bubble.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                bubble.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 11, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                await new Promise((r) => setTimeout(r, 60));
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 11, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                bubble.click();
                return "null";
            `);
            await see(
                `document.querySelector(".pip-panel:not(.leaving)") !== null`,
                "plain tap opened PiP",
            );
            const afterTap = await inPage<{ assistant: boolean; vibrates: number }>(`
                return JSON.stringify({
                    assistant: document.querySelector(".assistant-overlay") !== null,
                    vibrates: window._vibrateCalls.length,
                });
            `);

            assert.equal(afterTap.assistant, false, "plain tap does not open Assistant mode");
            assert.equal(afterTap.vibrates, 0, "plain tap triggers no haptic tick");

            // Close PiP and wait for its leaving presence to unmount before restoring the unread bubble.
            await inPage(`(await import("/pip.js")).closePip(); return "null"`);
            await see(`document.querySelector(".pip-panel") === null`, "PiP panel unmounted");
            await inPage(`
                const { store } = await import("/store.js");
                store.set({ pip: { ...(store.state.pip ?? { id: 999 }), busy: false, endedAt: Date.now() + 120_000 } });
                return "null";
            `);
            await see(
                `document.querySelector(".pip-bubble") !== null`,
                "PiP bubble back after closing PiP",
            );

            // 2. Moving finger before the 250ms threshold cancels the pending hold.
            await inPage(`
                const bubble = document.querySelector(".pip-bubble");
                const rect = bubble.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                bubble.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 12, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                await new Promise((r) => setTimeout(r, 60));
                window.dispatchEvent(new PointerEvent("pointermove", {
                    pointerId: 12, pointerType: "touch", isPrimary: true, clientX: x, clientY: y - 30, bubbles: true, cancelable: true,
                }));
                await new Promise((r) => setTimeout(r, 260));
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 12, pointerType: "touch", isPrimary: true, clientX: x, clientY: y - 30, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".assistant-overlay") !== null)`,
                ),
                false,
                "moving finger before hold threshold cancels pending hold",
            );

            // 3. Holding past 250ms starts listening with vibrate(10), and dragging finger away cancels without sending.
            const requestsBeforeCancel = pipRequests.length;
            const abortsBefore = await inPage<number>(
                `return JSON.stringify(window.fakeDictation.aborts)`,
            );

            await inPage(`
                const bubble = document.querySelector(".pip-bubble");
                const rect = bubble.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                window._bubbleStart = { x, y };
                bubble.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 13, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "holding PiP bubble started Assistant listening",
            );
            assert.deepEqual(
                await inPage<unknown[]>(`return JSON.stringify(window._vibrateCalls)`),
                [10],
                "light haptic tick fired when listening started",
            );
            await inPage(`
                window.fakeDictation.current.emit([["cancelled bubble words", true]]);
                const { x, y } = window._bubbleStart;
                window.dispatchEvent(new PointerEvent("pointermove", {
                    pointerId: 13, pointerType: "touch", isPrimary: true, clientX: x - 110, clientY: y, bubbles: true, cancelable: true,
                }));
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 13, pointerType: "touch", isPrimary: true, clientX: x - 110, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-overlay") === null`,
                "drag away closed Assistant mode",
            );
            assert.ok(
                (await inPage<number>(`return JSON.stringify(window.fakeDictation.aborts)`)) >
                    abortsBefore,
                "dictation was aborted on drag away",
            );
            assert.equal(
                pipRequests
                    .slice(requestsBeforeCancel)
                    .some((each) => each.includes("cancelled bubble words")),
                false,
                "drag-away cancelled words were never sent to PiP",
            );

            // 4. Hold PiP bubble -> listening -> release sends, and synthetic post-hold click does not open PiP.
            await inPage(`
                const { store } = await import("/store.js");
                store.set({ pip: { ...(store.state.pip ?? { id: 999 }), busy: false, endedAt: Date.now() + 180_000 } });
                return "null";
            `);
            await see(
                `document.querySelector(".pip-bubble") !== null`,
                "PiP bubble visible for step 4",
            );
            await inPage(`
                const bubble = document.querySelector(".pip-bubble");
                const rect = bubble.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                window._bubbleStart = { x, y };
                bubble.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 14, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "second PiP bubble hold entered listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["mobile bubble question", true]]);
                const { x, y } = window._bubbleStart;
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 14, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                // Simulate the browser's synthetic click after touch release: must be suppressed.
                document.querySelector(".pip-bubble")?.click();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "release sent and PiP replied in Assistant mode",
            );

            const sentResult = await inPage<{
                answer: string;
                pipPanelOpen: boolean;
                vibrates: unknown[];
            }>(`
                return JSON.stringify({
                    answer: document.querySelector(".assistant-answer")?.textContent ?? "",
                    pipPanelOpen: document.querySelector(".pip-panel:not(.leaving)") !== null,
                    vibrates: window._vibrateCalls,
                });
            `);

            assert.match(sentResult.answer, /PiP reply to: mobile bubble question/);
            assert.equal(
                sentResult.pipPanelOpen,
                false,
                "synthetic click after hold did not open PiP panel",
            );
            assert.deepEqual(sentResult.vibrates, [10, 10]);
        } finally {
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/pip.js")).closePip();
                (await import("/pip.js")).markPipSeen();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "mobile: hold PipRailButton in Tools starts listening and sends on release, tap still opens PiP",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector('.mobile-rail [data-nav="tools"]') !== null`,
            "mobile rail ready for PipRailButton hold test",
        );

        try {
            await page.click({ selector: '.mobile-rail [data-nav="tools"]' });
            await see(
                `document.querySelector(".rail-pip") !== null`,
                "Tools sheet shows PipRailButton",
            );

            // 1. Plain touch tap (< 250ms) opens PiP.
            await inPage(`
                const btn = document.querySelector(".rail-pip");
                const rect = btn.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                btn.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 21, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                await new Promise((r) => setTimeout(r, 50));
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 21, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                btn.click();
                return "null";
            `);
            await see(
                `document.querySelector(".pip-panel:not(.leaving)") !== null`,
                "tap on PipRailButton opened PiP",
            );
            await inPage(`(await import("/pip.js")).closePip(); return "null"`);
            await see(`document.querySelector(".pip-panel") === null`, "PiP closed");
            // Wait past back.js's 280ms post-transition tap guard before the next trusted click.
            await new Promise((r) => setTimeout(r, 320));

            // 2. Press and hold PipRailButton >= 250ms closes Tools sheet, starts listening, and release sends.
            await page.click({ selector: '.mobile-rail [data-nav="tools"]' });
            await see(`document.querySelector(".rail-pip") !== null`, "Tools sheet reopened");
            await inPage(`
                window._railPipVibrate = [];
                Object.defineProperty(navigator, "vibrate", {
                    configurable: true,
                    value: (pattern) => {
                        window._railPipVibrate.push(pattern);
                        return true;
                    },
                });
                const btn = document.querySelector(".rail-pip");
                const rect = btn.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                window._railPipStart = { x, y };
                btn.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 22, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "holding PipRailButton started listening",
            );
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify((await import("/store.js")).store.state.sheet === null)`,
                ),
                true,
                "Tools sheet closed when hold started listening",
            );
            assert.deepEqual(
                await inPage<unknown[]>(`return JSON.stringify(window._railPipVibrate)`),
                [10],
                "haptic tick fired on PipRailButton hold",
            );

            await inPage(`
                window.fakeDictation.current.emit([["tools rail pip voice", true]]);
                const { x, y } = window._railPipStart;
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 22, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "PipRailButton release sent and received reply",
            );
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".assistant-answer")?.textContent ?? "")`,
                ),
                /PiP reply to: tools rail pip voice/,
            );
        } finally {
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/pip.js")).closePip();
                (await import("/store.js")).closeSheet();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "mobile: bottom rail Assistant button is always visible, taps open ready, holds talk; desktop mouse unchanged",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/`);
        await see(
            `Boolean(window.fakeDictation) && document.querySelector(".mobile-rail .rail-assistant") !== null`,
            "Assistant button visible in mobile bottom bar on home screen",
        );

        try {
            // Check 44px touch target and single-row alignment with the 4 nav destinations.
            const homeBar = await inPage<{ height: number; navCount: number; sameRow: boolean }>(`
                const assistant = document.querySelector(".mobile-rail .rail-assistant");
                const navs = [...document.querySelectorAll(".mobile-rail [data-nav]")];
                const aRect = assistant.getBoundingClientRect();
                return JSON.stringify({
                    height: aRect.height,
                    navCount: navs.length,
                    sameRow: navs.every((el) => Math.abs(el.getBoundingClientRect().y - aRect.y) <= 1),
                });
            `);

            assert.ok(
                homeBar.height >= 44,
                `Assistant rail button is a 44px+ touch target (got ${homeBar.height})`,
            );
            assert.equal(homeBar.navCount, 4, "4 primary nav destinations stay intact");
            assert.equal(
                homeBar.sameRow,
                true,
                "Assistant button aligns on the same row as nav destinations",
            );

            // Navigate into a session: Assistant button remains always visible.
            await page.navigate(`${base}/s/${session}`);
            await see(
                `document.querySelector(".mobile-rail .rail-assistant") !== null && document.querySelector(".composer textarea") !== null`,
                "Assistant button visible in mobile bottom bar inside a session",
            );

            // 1. Tap opens Assistant mode ready (not listening).
            await page.click({ selector: ".mobile-rail .rail-assistant" });
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && document.querySelector(".assistant-hold") !== null`,
                "tap opened Assistant mode ready",
            );
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(
                `document.querySelector(".assistant-overlay") === null`,
                "closed after tap check",
            );

            // 2. Touch press-and-hold talks at once and release sends.
            await inPage(`
                const btn = document.querySelector(".mobile-rail .rail-assistant");
                const rect = btn.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                window._railAssistStart = { x, y };
                btn.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 31, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "holding rail Assistant button started listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["bottom rail quick talk", true]]);
                const { x, y } = window._railAssistStart;
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 31, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                // Synthetic click must not reset listening/thinking back to ready.
                document.querySelector(".mobile-rail .rail-assistant")?.click();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "rail Assistant hold sent and received reply",
            );
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".assistant-answer")?.textContent ?? "")`,
                ),
                /PiP reply to: bottom rail quick talk/,
            );
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(
                `document.querySelector(".assistant-overlay") === null`,
                "closed after hold check",
            );

            // 3. Disabling Assistant mode hides the bottom bar button cleanly.
            await inPage(
                `(await import("/theme.js")).setPrefs({ assistantMode: false }); return "null"`,
            );
            await see(
                `document.querySelector(".mobile-rail .rail-assistant") === null`,
                "Assistant rail button hidden when disabled in App settings",
            );
            await inPage(
                `(await import("/theme.js")).setPrefs({ assistantMode: true }); return "null"`,
            );
            await see(
                `document.querySelector(".mobile-rail .rail-assistant") !== null`,
                "Assistant rail button returns when re-enabled",
            );

            // 4. Desktop behaviour unchanged: no desktop rail Assistant button, and mouse hold on PiP opens PiP (not Assistant).
            await page.setViewport(VIEWPORTS.desktop);
            await see(`document.querySelector(".desktop-rail") !== null`, "desktop rail visible");
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".desktop-rail .rail-assistant") !== null)`,
                ),
                false,
                "desktop rail does not add a mobile Assistant button",
            );

            await inPage(`
                const { store } = await import("/store.js");
                const { closePip } = await import("/pip.js");
                closePip();
                store.set({ pip: { ...(store.state.pip ?? { id: 999 }), busy: false, endedAt: Date.now() + 180_000 } });
                return "null";
            `);
            await see(
                `document.querySelector(".pip-bubble") !== null`,
                "desktop PiP bubble visible",
            );
            await inPage(`
                const bubble = document.querySelector(".pip-bubble");
                const rect = bubble.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                bubble.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 41, pointerType: "mouse", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                await new Promise((r) => setTimeout(r, 340));
                window.dispatchEvent(new PointerEvent("pointerup", {
                    pointerId: 41, pointerType: "mouse", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                }));
                bubble.click();
                return "null";
            `);
            await see(
                `document.querySelector(".pip-panel:not(.leaving)") !== null`,
                "mouse hold on desktop PiP bubble still opens PiP",
            );
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".assistant-overlay") !== null)`,
                ),
                false,
                "mouse hold on PiP never triggers touch hold-to-talk",
            );
        } finally {
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantMode: true });
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/pip.js")).closePip();
                (await import("/pip.js")).markPipSeen();
                return "null";
            `);
        }
    },
);

test(
    "mobile: /?assistant=1 home-screen shortcut opens Assistant mode ready and cleans the URL",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.mobile);

        try {
            await page.navigate(`${base}/?assistant=1`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && document.querySelector(".assistant-hold") !== null`,
                "/?assistant=1 opened Assistant mode in ready state",
            );

            const cleanUrl = await inPage<{ pathname: string; search: string; phase: string }>(`
                return JSON.stringify({
                    pathname: location.pathname,
                    search: location.search,
                    phase: document.querySelector(".assistant-overlay")?.dataset.state ?? "",
                });
            `);

            assert.equal(
                cleanUrl.phase,
                "ready",
                "shortcut opens ready, never listening without a gesture",
            );
            assert.equal(cleanUrl.pathname, "/");
            assert.equal(cleanUrl.search, "", "?assistant=1 removed via history.replaceState");

            // Unrelated query params and hash stay intact while only `assistant` is stripped.
            await page.navigate(`${base}/?assistant=1&keep=yes#top`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null`,
                "/?assistant=1&keep=yes#top opened Assistant mode ready",
            );

            const kept = await inPage<{ search: string; hash: string }>(`
                return JSON.stringify({ search: location.search, hash: location.hash });
            `);

            assert.equal(kept.search, "?keep=yes");
            assert.equal(kept.hash, "#top");
        } finally {
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "mobile: Android back closes Assistant mode without breaking the app's own back navigation",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/`);
        await see(
            `document.querySelector('.home-list .session-row[data-id="${session}"] .session') !== null`,
            "home session list loaded on phone",
        );

        try {
            // Enter the session with a real tap so history has `/` -> `/s/<session>` and user activation is active.
            await page.click({
                selector: `.home-list .session-row[data-id="${session}"] .session`,
            });
            await see(
                `location.pathname === "/s/${session}" && document.querySelector(".mobile-rail .rail-assistant") !== null`,
                "navigated into session on phone",
            );
            // Wait past back.js's 280ms post-navigation tap guard before tapping the bottom bar.
            await new Promise((r) => setTimeout(r, 320));

            // 1. Open Assistant mode ready -> history layer pushed -> Back closes Assistant and stays in the session.
            await page.click({ selector: ".mobile-rail .rail-assistant" });
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && (history.state?.pocket?.layers ?? 0) === 1`,
                "Assistant opened and pushed a back-stack layer",
            );
            await page.evaluate(`history.back()`);
            await see(
                `document.querySelector(".assistant-overlay") === null && (history.state?.pocket?.layers ?? 0) === 0`,
                "Android back closed Assistant mode",
            );
            assert.equal(
                await inPage<string>(`return JSON.stringify(location.pathname)`),
                `/s/${session}`,
                "Back stayed in the session rather than leaving it",
            );

            // 2. Back while actively listening aborts dictation without sending and stays in the session.
            const requestsBeforeBack = pipRequests.length;

            await new Promise((r) => setTimeout(r, 320));
            await page.click({ selector: ".mobile-rail .rail-assistant" });
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && (history.state?.pocket?.layers ?? 0) === 1`,
                "Assistant reopened with back layer",
            );
            await inPage(`
                const hold = document.querySelector(".assistant-hold");
                hold.dispatchEvent(new PointerEvent("pointerdown", {
                    pointerId: 51, pointerType: "touch", isPrimary: true, button: 0, clientX: 195, clientY: 740, bubbles: true, cancelable: true,
                }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening started before back",
            );
            await inPage(
                `window.fakeDictation.current.emit([["aborted by android back", true]]); return "null"`,
            );
            await page.evaluate(`history.back()`);
            await see(
                `document.querySelector(".assistant-overlay") === null && (history.state?.pocket?.layers ?? 0) === 0`,
                "Back closed Assistant while listening",
            );
            assert.equal(
                await inPage<string>(`return JSON.stringify(location.pathname)`),
                `/s/${session}`,
                "Back while listening still stays in the session",
            );
            assert.equal(
                pipRequests
                    .slice(requestsBeforeBack)
                    .some((each) => each.includes("aborted by android back")),
                false,
                "Back while listening cancelled without sending",
            );

            // 3. Closing Assistant via the close button pops its layer cleanly, so the next Back returns to `/`.
            await new Promise((r) => setTimeout(r, 320));
            await page.click({ selector: ".mobile-rail .rail-assistant" });
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && (history.state?.pocket?.layers ?? 0) === 1`,
                "Assistant opened before × close",
            );
            await new Promise((r) => setTimeout(r, 320));
            await page.click({ selector: ".assistant-close" });
            await see(
                `document.querySelector(".assistant-overlay") === null && (history.state?.pocket?.layers ?? 0) === 0`,
                "× closed Assistant and popped its history entry",
            );

            // One single Back now navigates cleanly from `/s/<session>` back to `/`!
            await page.evaluate(`history.back()`);
            await see(
                `location.pathname === "/" && document.querySelector('.home-list .session-row[data-id="${session}"]') !== null`,
                "app's own Back navigation returned cleanly to the session list",
            );
        } finally {
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
        }
    },
);

test(
    "a phone that blocks sound gets a Play reply button, and the screen stays awake while PiP works",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `Boolean(window.fakeDictation) && Boolean(window.fakeSpeech) && document.querySelector(".composer textarea") !== null`,
            "ready for the blocked-sound check",
        );

        try {
            await inPage(`
                window.wakeLog = [];
                Object.defineProperty(navigator, "wakeLock", {
                    configurable: true,
                    value: {
                        request: async (type) => {
                            const lock = new EventTarget();
                            lock.release = async () => {
                                window.wakeLog.push("release");
                                lock.dispatchEvent(new Event("release"));
                            };
                            window.wakeLog.push("request:" + type);
                            return lock;
                        },
                    },
                });
                window.fakeSpeech.register();
                window.fakeSpeech.calls.length = 0;
                // Blocked by name alone, as a browser's own autoplay block is: its words say nothing of sound.
                window.fakeSpeech.failNext = { name: "NotAllowedError", message: "play() failed" };
                (await import("/theme.js")).setPrefs({ assistantSpeak: true });
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["blocked sound check", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-replay") !== null`,
                "Play reply offered after the sound was blocked",
            );

            const before = await inPage<{ wake: string[]; calls: number; notices: string }>(`
                return JSON.stringify({
                    wake: window.wakeLog,
                    calls: window.fakeSpeech.calls.length,
                    notices: document.querySelector(".notices")?.textContent ?? "",
                });
            `);

            assert.equal(before.wake[0], "request:screen", "the screen stays on while PiP works");
            assert.ok(
                before.wake.includes("release"),
                "the wake lock is released once PiP is done",
            );
            assert.equal(before.calls, 1, "one blocked attempt");
            assert.ok(
                !before.notices.includes("Spoken reply failed"),
                "no error notice for blocked sound",
            );

            await inPage(`document.querySelector(".assistant-replay").click(); return "null"`);
            await see(
                `window.fakeSpeech.calls.length === 2 && document.querySelector(".assistant-replay") === null`,
                "the tap plays the reply again, and the button goes",
            );

            const replayed = await inPage<{ first: string; second: string }>(`
                return JSON.stringify({
                    first: window.fakeSpeech.calls[0].text,
                    second: window.fakeSpeech.calls[1].text,
                });
            `);

            assert.equal(replayed.second, replayed.first, "the same reply is played again");
        } finally {
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/theme.js")).setPrefs({ assistantSpeak: false });
                window.fakeSpeech.failNext = null;
                window.fakeSpeech.finishers.forEach((finish) => finish());
                window.fakeSpeech.unregister();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "with sound blocked at PiP's first words, nothing more is tried, and Play reply has the whole answer once",
    real,
    async () => {
        const toolStarted = new Promise<void>((resolve) => {
            holdAckToolStarted = resolve;
        });

        try {
            await inPage(`
                window.fakeSpeech.register();
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.prepared.length = 0;
                window.fakeSpeech.failNext = "Tap to allow sound";
                (await import("/theme.js")).setPrefs({ assistantSpeak: true });
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["check release branch with tools", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await toolStarted;
            holdAckToolStarted = null;
            await see(`window.fakeSpeech.calls.length === 1`, "the acknowledgement was tried");
            releaseAckFinal?.();
            await see(
                `document.querySelector(".assistant-replay") !== null && document.querySelector('.assistant-overlay[data-state="done"]') !== null`,
                "Play reply offered once PiP is done",
            );

            const blocked = await inPage<{ calls: string[]; prefetched: number }>(`
                return JSON.stringify({
                    calls: window.fakeSpeech.calls.map((call) => call.text),
                    prefetched: window.fakeSpeech.prepared.filter((each) => each.prefetch).length,
                });
            `);

            assert.deepEqual(
                blocked.calls,
                ["Checking the release branch now."],
                "one blocked try",
            );
            assert.equal(blocked.prefetched, 0, "nothing is fetched for a voice that cannot play");

            await inPage(`document.querySelector(".assistant-replay").click(); return "null"`);
            await see(`window.fakeSpeech.calls.length === 2`, "the tap plays the reply");

            const replayed = await inPage<string>(
                `return JSON.stringify(window.fakeSpeech.calls[1].text)`,
            );

            assert.equal(
                replayed,
                "Checking the release branch now.\n\nThe release branch has three new commits.",
            );
        } finally {
            releaseAckFinal?.();
            holdAckToolStarted = null;
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/theme.js")).setPrefs({ assistantSpeak: false });
                window.fakeSpeech.failNext = null;
                window.fakeSpeech.finishers.forEach((finish) => finish());
                window.fakeSpeech.unregister();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "a dictation error keeps the words for review and sends nothing until Retry",
    real,
    async () => {
        try {
            pipRequests = [];
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before the dictation error",
            );
            // The microphone is lost partway: Hush reports an error, then ends with the words it has.
            await inPage(`
                const rec = window.fakeDictation.current;
                rec.emit([["half finished words", true]]);
                rec.onerror?.({ error: "audio-capture", message: "Microphone lost" });
                rec.onend?.();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="error"]') !== null`,
                "overlay shows the error state after a dictation error",
            );

            const failed = await inPage<{ words: string; hasRetry: boolean; pipDraft: string }>(`
                const { personStorage } = await import("/person-storage.js");
                return JSON.stringify({
                    words: document.querySelector(".assistant-words")?.textContent ?? "",
                    hasRetry: document.querySelector(".assistant-retry") !== null,
                    pipDraft: personStorage.get("pip.draft") ?? "",
                });
            `);

            assert.equal(failed.words, "half finished words", "the words stay visible");
            assert.equal(failed.hasRetry, true, "Retry is offered");
            assert.ok(failed.pipDraft.includes("half finished words"), "words saved in PiP's box");
            await new Promise<void>((resolve) => setTimeout(resolve, 300));
            assert.ok(
                !pipRequests.some((text) => text.includes("half finished words")),
                "unfinished words must not be sent to PiP",
            );

            await inPage(`document.querySelector(".assistant-retry").click(); return "null"`);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: half finished words")`,
                "Retry sends the words",
            );
        } finally {
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "Play reply goes away when a new hold starts, and cannot interrupt listening",
    real,
    async () => {
        try {
            await inPage(`
                window.fakeSpeech.register();
                window.fakeSpeech.calls.length = 0;
                window.fakeSpeech.failNext = "Tap to allow sound";
                (await import("/theme.js")).setPrefs({ assistantSpeak: true });
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for the first turn",
            );
            await inPage(`
                window.fakeDictation.current.emit([["replay guard check", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-replay") !== null`,
                "Play reply offered after the sound was blocked",
            );

            // A follow-up hold: the old reply's button must go, and replaying must not stop listening.
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening for the follow-up",
            );

            const during = await inPage<{ replay: boolean; state: string; calls: number }>(`
                const hasReplay = document.querySelector(".assistant-replay") !== null;
                (await import("/assistant-state.js")).replaySpokenReply();
                await new Promise((resolve) => setTimeout(resolve, 50));
                return JSON.stringify({
                    replay: hasReplay,
                    state: document.querySelector(".assistant-overlay")?.dataset.state ?? "",
                    calls: window.fakeSpeech.calls.length,
                });
            `);

            assert.equal(during.replay, false, "no Play reply button while listening");
            assert.equal(during.state, "listening", "replay must not leave the listening phase");
            assert.equal(during.calls, 1, "nothing is spoken while listening");
        } finally {
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/theme.js")).setPrefs({ assistantSpeak: false });
                window.fakeSpeech.failNext = null;
                window.fakeSpeech.finishers.forEach((finish) => finish());
                window.fakeSpeech.unregister();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "the answer shows when the server stores other words than the overlay sent",
    real,
    async () => {
        try {
            pipRequests = [];
            await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening before the masked request",
            );
            await inPage(`
            window.fakeDictation.current.emit([["the code is ${HIDDEN_VALUE} thanks", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: the code is [test value] thanks")`,
                "the reply to the masked words shows",
            );
            assert.ok(
                pipRequests.some(
                    (text) => text.includes("[test value]") && !text.includes(HIDDEN_VALUE),
                ),
                "the server stored the masked words",
            );
        } finally {
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("a slash command's expanded words still show only this request's reply", real, async () => {
    try {
        await inPage(`
            window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
            "listening before the slash command",
        );
        await inPage(`
            window.fakeDictation.current.emit([["/askpip the weather tomorrow", true]]);
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
            return "null";
        `);
        await see(
            `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: Please answer this for me: the weather tomorrow")`,
            "the reply to the expanded words shows",
        );
    } finally {
        await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
        await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
    }
});

test(
    "with an earlier message of the same person queued, a request with a hidden value shows only its own reply",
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

        await boxToPip("busy earlier request");
        await earlyStarted;
        holdEarlyStarted = null;

        try {
            // The earlier message waits in PiP's queue.
            await boxToPip("earlier queued inbox message");
            await until(
                () => queuedInPip("earlier queued inbox message"),
                "earlier person message queued in PiP inbox",
            );
            await inPage(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", altKey: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "overlay listening while PiP busy",
            );
            await inPage(`
                window.fakeDictation.current.emit([["my secret ${HIDDEN_VALUE} request", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", altKey: true, bubbles: true }));
                return "null";
            `);
            await until(
                () => queuedInPip("my secret [test value] request"),
                "the masked request queued behind the earlier message",
            );

            releaseEarlyTurn?.();

            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: my secret [test value] request")`,
                "only this request's reply rendered",
            );

            const answerText = await inPage<string>(
                `return JSON.stringify(document.querySelector(".assistant-answer")?.textContent ?? "")`,
            );

            assert.ok(
                !answerText.includes("Earlier busy answer that must not show."),
                "earlier busy reply must not show",
            );
            assert.ok(
                !answerText.includes("Earlier queued inbox reply that must not show."),
                "the earlier queued message's reply must not show",
            );
        } finally {
            app.settings.getSettings = origGetSettings;
            releaseEarlyTurn?.();
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

/** A keydown or keyup on `target` (an expression), with the given modifiers, as an in-page statement. */
const key = (
    type: "keydown" | "keyup",
    code: string,
    keyValue: string,
    mods: { ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = {},
    target = "window",
) =>
    `${target}.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, ${JSON.stringify({
        code,
        key: keyValue,
        ...mods,
        bubbles: true,
        cancelable: true,
    })}));`;

test(
    "a reserved shortcut is refused; a recorded one opens Assistant mode, the old one does not, hints show it, and it persists across a reload",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);

        try {
            await inPage(`
                (await import("/store.js")).openSheet({ type: "menu", section: "settings" });
                return "null";
            `);
            await see(`document.querySelector(".shortcut-field") !== null`, "Shortcut field shown");

            const before = await inPage<{ help: string; field: string }>(`
                return JSON.stringify({
                    help: document.querySelector(".shortcut-setting")?.closest(".sheet-list")?.textContent ?? "",
                    field: document.querySelector(".shortcut-field")?.textContent ?? "",
                });
            `);

            assert.match(before.help, /Hold Alt\+Space anywhere/, "help names the default");
            assert.match(before.help, /Some systems take certain keys/);
            assert.match(before.help, /Choose other keys here/);
            assert.equal(before.field.replace(/\s+/g, ""), "AltSpace");

            // Recording: a reserved combination is refused with its reason, and nothing is kept.
            const refused = await inPage<{
                recording: string;
                ctrlW: string;
                altA: string;
                kept: unknown;
            }>(`
                const field = document.querySelector(".shortcut-field");
                field.click();
                await new Promise((resolve) => setTimeout(resolve, 50));
                const recording = field.textContent;
                ${key("keydown", "ControlLeft", "Control", { ctrlKey: true }, "field")}
                ${key("keydown", "KeyW", "w", { ctrlKey: true }, "field")}
                await new Promise((resolve) => setTimeout(resolve, 50));
                const ctrlW = document.querySelector(".shortcut-status.refused")?.textContent ?? "";
                ${key("keydown", "KeyA", "a", { altKey: true }, "field")}
                await new Promise((resolve) => setTimeout(resolve, 50));
                const altA = document.querySelector(".shortcut-status.refused")?.textContent ?? "";
                return JSON.stringify({
                    recording,
                    ctrlW,
                    altA,
                    kept: (await import("/theme.js")).prefs().assistantShortcut,
                });
            `);

            assert.equal(refused.recording.trim(), "Press keys…");
            assert.match(refused.ctrlW, /Ctrl\+W closes the tab/);
            assert.match(refused.altA, /Alt\+A opens PiP/);
            assert.equal(refused.kept, null, "a refused combination is not kept");

            // A free combination is kept.
            await inPage(`
                const field = document.querySelector(".shortcut-field");
                ${key("keydown", "KeyJ", "j", { ctrlKey: true, altKey: true }, "field")}
                return "null";
            `);
            await see(
                `(await import("/theme.js")).prefs().assistantShortcut?.code === "KeyJ" && document.querySelector(".shortcut-field")?.textContent.replace(/\\s+/g, "") === "CtrlAltJ"`,
                "Ctrl+Alt+J recorded",
            );

            const kept = await inPage<Record<string, unknown>>(`
                return JSON.stringify((await import("/theme.js")).prefs().assistantShortcut);
            `);

            assert.deepEqual(kept, {
                code: "KeyJ",
                ctrl: true,
                alt: true,
                shift: false,
                meta: false,
            });
            await see(
                `document.querySelector(".shortcut-setting")?.closest(".sheet-list")?.textContent.includes("Hold Ctrl+Alt+J anywhere")`,
                "help names the chosen shortcut",
            );

            await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
            await see(`document.querySelector(".sheet-host .sheet") === null`, "sheet closed");

            // The old shortcut no longer opens Assistant mode.
            await inPage(`
                ${key("keydown", "Space", " ", { altKey: true })}
                ${key("keyup", "Space", " ", { altKey: true })}
                return "null";
            `);
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".assistant-overlay") !== null)`,
                ),
                false,
                "Alt+Space no longer opens Assistant mode",
            );

            // The new one does, holds while down, and its release sends.
            await inPage(
                `${key("keydown", "KeyJ", "j", { ctrlKey: true, altKey: true })} return "null";`,
            );
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Ctrl+Alt+J opens Assistant mode listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["custom shortcut question", true]]);
                ${key("keyup", "KeyJ", "j", { ctrlKey: true, altKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: custom shortcut question")`,
                "release of the main key sent",
            );

            const hint = await inPage<string>(
                `return JSON.stringify(document.querySelector(".assistant-hint .assistant-desk")?.textContent ?? "")`,
            );

            assert.match(hint, /Hold Ctrl Alt J to follow up/, "the hint shows the chosen keys");
            assert.doesNotMatch(hint, /Space/);

            // Letting go of a modifier ends a hold too.
            await inPage(
                `${key("keydown", "KeyJ", "j", { ctrlKey: true, altKey: true })} return "null";`,
            );
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "follow-up listening",
            );
            await inPage(`
                window.fakeDictation.current.emit([["released by ctrl", true]]);
                ${key("keyup", "ControlLeft", "Control", { altKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: released by ctrl")`,
                "release of a modifier sent",
            );
            await inPage(`(await import("/assistant-mode.js")).closeAssistant(); return "null"`);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");

            // After a reload, the choice stands, and the Shortcuts sheet shows it.
            await page.navigate(`${base}/s/${session}`);
            await see(
                `Boolean(window.fakeDictation) && Boolean(window.fakeSpeech) && document.querySelector(".composer textarea") !== null`,
                "app reloaded",
            );
            await see(
                `(await import("/assistant-shortcut.js")).shortcutText() === "Ctrl+Alt+J"`,
                "the shortcut persists across a reload",
            );
            await inPage(
                `(await import("/store.js")).openSheet({ type: "shortcuts" }); return "null"`,
            );
            await see(
                `[...document.querySelectorAll(".shortcuts dt")].some((dt) => dt.nextElementSibling?.textContent.includes("Assistant mode") && dt.textContent.replace(/\\s+/g, "") === "CtrlAltJ")`,
                "the Shortcuts sheet shows the chosen keys",
            );

            // Reset goes back to the default.
            await inPage(`
                const { closeSheet, openSheet } = await import("/store.js");
                closeSheet();
                openSheet({ type: "menu", section: "settings" });
                return "null";
            `);
            await see(`document.querySelector(".shortcut-field") !== null`, "settings again");
            await inPage(`
                [...document.querySelectorAll(".shortcut-setting button")].find((b) => b.textContent.trim() === "Reset").click();
                return "null";
            `);
            await see(
                `(await import("/theme.js")).prefs().assistantShortcut === null && document.querySelector(".shortcut-field")?.textContent.replace(/\\s+/g, "") === "AltSpace"`,
                "Reset restores Alt+Space",
            );
        } finally {
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantShortcut: null });
                (await import("/store.js")).closeSheet();
                (await import("/assistant-mode.js")).closeAssistant();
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
    "on Windows the default is Ctrl+Shift+Space, Alt+Space is refused, and reserved keys are refused with a reason",
    real,
    async () => {
        try {
            const result = await inPage<Record<string, unknown>>(`
                Object.defineProperty(navigator, "platform", { configurable: true, get: () => "Win32" });
                Object.defineProperty(navigator, "userAgentData", {
                    configurable: true,
                    get: () => ({ platform: "Windows", brands: [], mobile: false }),
                });
                const shortcuts = await import("/assistant-shortcut.js");
                const { isAssistantShortcut } = await import("/assistant-state.js");
                const ev = (code, mods = {}) => ({
                    code,
                    key: code,
                    altKey: false,
                    ctrlKey: false,
                    shiftKey: false,
                    metaKey: false,
                    ...mods,
                    getModifierState: () => false,
                });
                const reason = (code, mods) => shortcuts.recordKey(ev(code, mods), false, true).reason ?? "";
                return JSON.stringify({
                    windows: shortcuts.onWindows(),
                    text: shortcuts.shortcutText(),
                    chords: shortcuts.shortcutChords(),
                    ctrlShiftSpace: isAssistantShortcut(ev("Space", { ctrlKey: true, shiftKey: true }), false),
                    altSpace: isAssistantShortcut(ev("Space", { altKey: true }), false),
                    ctrlSpace: isAssistantShortcut(ev("Space", { ctrlKey: true }), false),
                    altSpaceRefused: reason("Space", { altKey: true }),
                    altShiftSpaceRefused: reason("Space", { altKey: true, shiftKey: true }),
                    winRefused: reason("KeyJ", { metaKey: true }),
                    ctrlT: reason("KeyT", { ctrlKey: true }),
                    ctrlK: reason("KeyK", { ctrlKey: true }),
                    altV: reason("KeyV", { altKey: true }),
                    plain: reason("KeyJ", {}),
                    free: shortcuts.recordKey(ev("KeyJ", { ctrlKey: true, altKey: true }), false, true).shortcut ?? null,
                    pending: shortcuts.recordKey({ ...ev("ShiftLeft", { shiftKey: true }), key: "Shift" }, false, true).pending === true,
                    cancel: shortcuts.recordKey({ ...ev("Escape"), key: "Escape" }, false, true).cancel === true,
                });
            `);

            assert.equal(result.windows, true);
            assert.equal(result.text, "Ctrl+Shift+Space");
            assert.equal(
                result.chords,
                "Ctrl Shift Space",
                "no Alt+Shift+Space alternative on Windows",
            );
            assert.equal(result.ctrlShiftSpace, true);
            assert.equal(result.altSpace, false);
            assert.equal(result.ctrlSpace, false);
            assert.match(String(result.altSpaceRefused), /window menu/);
            assert.match(String(result.altShiftSpaceRefused), /window menu/);
            assert.match(String(result.winRefused), /Windows key/);
            assert.match(String(result.ctrlT), /new tab/);
            assert.match(String(result.ctrlK), /launcher/);
            assert.match(String(result.altV), /dictation/);
            assert.equal(
                result.plain,
                "Hold Ctrl, Alt, or Shift with the key.",
                "Windows keeps the Win key",
            );
            assert.deepEqual(result.free, {
                code: "KeyJ",
                ctrl: true,
                alt: true,
                shift: false,
                meta: false,
            });
            assert.equal(result.pending, true, "a modifier alone keeps recording");
            assert.equal(result.cancel, true, "Esc cancels recording");

            // The Windows default opens Assistant mode, and the overlay's hint names it.
            await inPage(
                `${key("keydown", "Space", " ", { ctrlKey: true, shiftKey: true })} return "null";`,
            );
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Ctrl+Shift+Space opens Assistant mode on Windows",
            );
            await inPage(`
                window.fakeDictation.current.emit([["windows default question", true]]);
                ${key("keyup", "ShiftLeft", "Shift", { ctrlKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-hint .assistant-desk")?.textContent.includes("Hold Ctrl Shift Space to follow up")`,
                "the hint shows Ctrl Shift Space",
            );
        } finally {
            await inPage(`
                delete navigator.platform;
                delete navigator.userAgentData;
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

/** Stub the platform in the page, as `navigator.platform` and `navigator.userAgentData` say it. */
const stubPlatform = (platform: string, uaPlatform: string) => `
    Object.defineProperty(navigator, "platform", { configurable: true, get: () => ${JSON.stringify(platform)} });
    Object.defineProperty(navigator, "userAgentData", {
        configurable: true,
        get: () => ({ platform: ${JSON.stringify(uaPlatform)}, brands: [], mobile: false }),
    });
`;

const unstubPlatform = `delete navigator.platform; delete navigator.userAgentData;`;

/** Where the Shortcut row's parts are, in the App settings drawer. */
const shortcutLayout = () =>
    inPage<{ text: number; overflow: boolean; actionsInside: boolean }>(`
        const row = document.querySelector(".shortcut-setting");
        const box = row.getBoundingClientRect();
        const actions = row.querySelector(".shortcut-actions").getBoundingClientRect();
        return JSON.stringify({
            text: row.querySelector(".setting-text").getBoundingClientRect().width,
            overflow: row.scrollWidth > row.clientWidth + 1,
            actionsInside: actions.right <= box.right + 1 && actions.left >= box.left - 1,
        });
    `);

test(
    "the Shortcut field fits the desktop drawer, Tab leaves it, Esc cancels without closing App settings, what happens is announced, and it is off with Assistant mode",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);

        try {
            await inPage(`
                (await import("/store.js")).openSheet({ type: "menu", section: "settings" });
                return "null";
            `);
            await see(`document.querySelector(".shortcut-field") !== null`, "Shortcut field shown");

            // The help keeps a readable width beside the drawer's 320px, with Linux's keys and with Windows' wider ones.
            const linux = await shortcutLayout();

            await inPage(`
                ${stubPlatform("Win32", "Windows")}
                (await import("/theme.js")).setPrefs({ assistantShortcut: null });
                return "null";
            `);
            await see(
                `document.querySelector(".shortcut-field")?.textContent.replace(/\\s+/g, "") === "CtrlShiftSpace"`,
                "Windows keys shown",
            );

            const windows = await shortcutLayout();

            await inPage(
                `${unstubPlatform} (await import("/theme.js")).setPrefs({}); return "null"`,
            );

            for (const [name, layout] of [
                ["Linux", linux],
                ["Windows", windows],
            ] as const) {
                assert.ok(layout.text >= 200, `${name}: help is ${layout.text}px wide`);
                assert.equal(layout.overflow, false, `${name}: the row does not overflow`);
                assert.equal(layout.actionsInside, true, `${name}: the buttons stay in the row`);
            }

            const reset = await inPage<string | null>(`
                return JSON.stringify([...document.querySelectorAll(".shortcut-setting button")].at(-1)?.getAttribute("aria-label") ?? null);
            `);

            assert.equal(reset, "Reset shortcut");

            // Recording says so where it can be seen and heard, and Tab moves on, which cancels.
            await inPage(`document.querySelector(".shortcut-field").click(); return "null"`);
            await see(
                `document.querySelector(".shortcut-status")?.textContent.includes("Esc cancels") && document.querySelector(".shortcut-status")?.getAttribute("role") === "status"`,
                "recording is announced, with how to cancel",
            );
            await page.press("Tab");
            await see(
                `document.activeElement !== document.querySelector(".shortcut-field") && document.querySelector(".shortcut-field").textContent.replace(/\\s+/g, "") === "AltSpace" && document.querySelector(".shortcut-status").textContent.includes("Shortcut unchanged")`,
                "Tab left the field and cancelled",
            );

            // The same refusal twice is new words for a screen reader each time.
            const refusals = await inPage<string[]>(`
                const field = document.querySelector(".shortcut-field");
                field.click();
                await new Promise((resolve) => setTimeout(resolve, 50));
                const said = [];
                for (let i = 0; i < 2; i++) {
                    ${key("keydown", "KeyW", "w", { ctrlKey: true }, "field")}
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    said.push(document.querySelector(".shortcut-status.refused")?.textContent ?? "");
                }
                return JSON.stringify(said);
            `);

            assert.match(String(refusals[0]), /Ctrl\+W closes the tab/);
            assert.notEqual(refusals[0], refusals[1], "a second refusal changes the live text");

            // Esc cancels; Esc held down (repeats) does not close App settings after it.
            const esc = await inPage<{ first: boolean; repeat: boolean }>(`
                const field = document.querySelector(".shortcut-field");
                const first = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
                field.dispatchEvent(first);
                await new Promise((resolve) => setTimeout(resolve, 50));
                const repeat = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", repeat: true, bubbles: true, cancelable: true });
                field.dispatchEvent(repeat);
                await new Promise((resolve) => setTimeout(resolve, 50));
                return JSON.stringify({ first: first.defaultPrevented, repeat: repeat.defaultPrevented });
            `);

            assert.deepEqual(esc, { first: true, repeat: true });
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".shortcut-field") !== null && document.querySelector(".shortcut-status").textContent.includes("Shortcut unchanged"))`,
                ),
                true,
                "App settings stays open, and the cancel is announced",
            );

            // A save, and Reset, are announced.
            await inPage(`
                const field = document.querySelector(".shortcut-field");
                field.click();
                await new Promise((resolve) => setTimeout(resolve, 50));
                ${key("keydown", "KeyJ", "j", { ctrlKey: true, altKey: true }, "field")}
                return "null";
            `);
            await see(
                `document.querySelector(".shortcut-status")?.textContent.includes("Shortcut set to Ctrl+Alt+J.")`,
                "save announced",
            );
            await inPage(`
                [...document.querySelectorAll(".shortcut-setting button")].at(-1).click();
                return "null";
            `);
            await see(
                `document.querySelector(".shortcut-status")?.textContent.includes("Shortcut reset to Alt+Space.")`,
                "reset announced",
            );

            // With Assistant mode off, the field is off too.
            await inPage(
                `(await import("/theme.js")).setPrefs({ assistantMode: false }); return "null"`,
            );
            await see(
                `document.querySelector(".shortcut-field")?.disabled === true`,
                "field disabled with Assistant mode off",
            );
        } finally {
            await inPage(`
                ${unstubPlatform}
                (await import("/theme.js")).setPrefs({ assistantMode: true, assistantShortcut: null });
                (await import("/store.js")).closeSheet();
                return "null";
            `);
            await see(`document.querySelector(".sheet-host .sheet") === null`, "sheet closed");
        }
    },
);

test(
    "a chosen shortcut wins over the launcher and the message box, and the Menu and launcher show it",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);

        try {
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantShortcut: { code: "KeyJ", ctrl: true, alt: true, shift: false, meta: false } });
                (await import("/store.js")).openSheet({ type: "menu" });
                return "null";
            `);
            await see(
                `[...document.querySelectorAll(".sheet .list-item, .sheet button")].some((row) => row.textContent.includes("Assistant") && row.textContent.includes("Hold Ctrl+Alt+J"))`,
                "the Menu's Assistant row names the chosen keys",
            );
            await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
            await see(`document.querySelector(".sheet-host .sheet") === null`, "menu closed");

            // In the launcher, Ctrl+J moves the selection: Ctrl+Alt+J is the shortcut's.
            await inPage(
                `(await import("/store.js")).store.set({ launcher: true }); return "null"`,
            );
            await see(`document.querySelector(".launcher input") !== null`, "launcher open");
            await page.type({ selector: ".launcher input" }, ">assistant");
            await see(
                `[...document.querySelectorAll(".launcher-item")].some((item) => item.textContent.includes("Assistant") && [...item.querySelectorAll("kbd")].map((k) => k.textContent).join(" ") === "Ctrl Alt J")`,
                "the launcher's Assistant action names the chosen keys",
            );
            await inPage(`
                ${key("keydown", "KeyJ", "j", { ctrlKey: true, altKey: true }, 'document.querySelector(".launcher input")')}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Ctrl+Alt+J in the launcher opens Assistant mode",
            );
            await inPage(`
                window.fakeDictation.current.emit([["", true]]);
                ${key("keyup", "KeyJ", "j", { ctrlKey: true, altKey: true })}
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/store.js")).store.set({ launcher: false });
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-overlay") === null && document.querySelector(".launcher-overlay") === null`,
                "overlay and launcher closed",
            );

            // In the message box, Alt+Enter as the shortcut does not send the words.
            const result = await inPage<{ prevented: boolean }>(`
                (await import("/theme.js")).setPrefs({ assistantShortcut: { code: "Enter", ctrl: false, alt: true, shift: false, meta: false } });
                const box = document.querySelector(".composer textarea");
                box.focus();
                box.value = "keep these words";
                box.dispatchEvent(new Event("input", { bubbles: true }));
                const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", altKey: true, bubbles: true, cancelable: true });
                box.dispatchEvent(event);
                return JSON.stringify({ prevented: event.defaultPrevented });
            `);

            assert.equal(result.prevented, true);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Alt+Enter in the message box opens Assistant mode",
            );
            await inPage(`
                ${key("keyup", "Enter", "Enter", { altKey: true }, 'document.querySelector(".composer textarea")')}
                return "null";
            `);
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".composer textarea")?.value ?? "")`,
                ),
                "keep these words",
                "the message box kept its words: nothing was sent",
            );
        } finally {
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantShortcut: null });
                (await import("/assistant-mode.js")).closeAssistant();
                (await import("/store.js")).store.set({ launcher: false });
                (await import("/store.js")).closeSheet();
                const box = document.querySelector(".composer textarea");
                if (box) {
                    box.value = "";
                    box.dispatchEvent(new Event("input", { bubbles: true }));
                }
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "on Windows, Ctrl+Shift+Space on the ready mic is a keyboard hold: letting go of Ctrl ends it, repeats start nothing, and blur ends it",
    real,
    async () => {
        try {
            await inPage(`
                ${stubPlatform("Win32", "Windows")}
                (await import("/assistant-mode.js")).openAssistant();
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="ready"]') !== null && document.activeElement?.closest(".assistant-overlay") !== null && document.activeElement?.tagName === "BUTTON"`,
                "ready, with the mic focused",
            );

            const startsBefore = await inPage<number>(
                `return JSON.stringify(window.fakeDictation.starts)`,
            );

            await inPage(`
                ${key("keydown", "Space", " ", { ctrlKey: true, shiftKey: true }, "document.activeElement")}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null && (await import("/assistant-state.js")).getAssistantState().holdSource === "key"`,
                "a keyboard hold, not the mic's",
            );
            await inPage(`
                document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true }));
                window.fakeDictation.current.emit([["ctrl comes up first", true]]);
                ${key("keyup", "ControlLeft", "Control", { shiftKey: true }, "document.activeElement")}
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: ctrl comes up first")`,
                "letting go of Ctrl sent",
            );
            assert.equal(
                await inPage<number>(`return JSON.stringify(window.fakeDictation.starts)`),
                startsBefore + 1,
                "the repeat started no second hold",
            );
            await inPage(`
                ${key("keyup", "Space", " ", { shiftKey: true })}
                ${key("keydown", "Space", " ", { ctrlKey: true, shiftKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "listening again",
            );
            await inPage(`
                window.fakeDictation.current.emit([["window blur ends it", true]]);
                window.dispatchEvent(new Event("blur"));
                return "null";
            `);
            await see(
                `document.querySelector(".assistant-answer")?.textContent?.includes("PiP reply to: window blur ends it")`,
                "blur sent",
            );
        } finally {
            await inPage(`
                ${unstubPlatform}
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "without Hush, the shortcut's key held after a modifier came up does not reach the focused button",
    real,
    async () => {
        try {
            await inPage(`
                window.fakeDictation.unregister();
                ${key("keydown", "Space", " ", { altKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null && document.activeElement?.closest(".assistant-notice-actions") !== null`,
                "no-hush, with its button focused",
            );

            const seen = await inPage<{ repeat: boolean; up: boolean }>(`
                ${key("keyup", "AltLeft", "Alt", {}, "document.activeElement")}
                const repeat = new KeyboardEvent("keydown", { code: "Space", key: " ", repeat: true, bubbles: true, cancelable: true });
                document.activeElement.dispatchEvent(repeat);
                const up = new KeyboardEvent("keyup", { code: "Space", key: " ", bubbles: true, cancelable: true });
                document.activeElement.dispatchEvent(up);
                return JSON.stringify({ repeat: repeat.defaultPrevented, up: up.defaultPrevented });
            `);

            assert.deepEqual(seen, { repeat: true, up: true });

            // A new press of Space alone is the page's again.
            const fresh = await inPage<boolean>(`
                const event = new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true });
                document.querySelector(".composer textarea").dispatchEvent(event);
                return JSON.stringify(event.defaultPrevented);
            `);

            assert.equal(fresh, false);
        } finally {
            await inPage(`
                (await import("/assistant-mode.js")).closeAssistant();
                window.fakeDictation.register();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "on macOS, read when the key comes: Firefox's Option (AltGraph) with Space opens Assistant mode, and the hint says Option Space",
    real,
    async () => {
        try {
            await inPage(`
                ${stubPlatform("MacIntel", "macOS")}
                window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: "\\u00a0", modifierAltGraph: true, bubbles: true, cancelable: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="listening"]') !== null`,
                "Option+Space as Firefox reports it opens Assistant mode",
            );
            await inPage(`
                window.fakeDictation.current.emit([["mac option space", true]]);
                window.dispatchEvent(new KeyboardEvent("keyup", { code: "AltRight", key: "AltGraph", bubbles: true }));
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="done"]') !== null && document.querySelector(".assistant-hint .assistant-desk")?.textContent.includes("Hold Option Space to follow up")`,
                "letting go of Option sent, and the hint says Option Space",
            );
        } finally {
            await inPage(`
                ${unstubPlatform}
                (await import("/assistant-mode.js")).closeAssistant();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test("the refusals cover system, browser, and text keys on each platform", real, async () => {
    const result = await inPage<Record<string, string | boolean>>(`
        const { recordKey, refusal, releasesShortcut, shortcutText, defaultShortcut } = await import("/assistant-shortcut.js");
        const combo = (code, mods = {}) => ({ code, ctrl: false, alt: false, shift: false, meta: false, ...mods });
        const ev = (code, mods = {}) => ({
            code,
            key: code,
            altKey: false,
            ctrlKey: false,
            shiftKey: false,
            metaKey: false,
            ...mods,
            getModifierState: () => false,
        });
        const win = (c) => refusal(c, false, true);
        const linux = (c) => refusal(c, false, false);
        const mac = (c) => refusal(c, true, false);
        return JSON.stringify({
            macCtrlR: mac(combo("KeyR", { ctrl: true })),
            winShiftF10: win(combo("F10", { shift: true })),
            linuxCtrlF4: linux(combo("F4", { ctrl: true })),
            shiftBackspace: linux(combo("Backspace", { shift: true })),
            shiftDelete: linux(combo("Delete", { shift: true })),
            shiftInsert: linux(combo("Insert", { shift: true })),
            ctrlInsert: win(combo("Insert", { ctrl: true })),
            shiftNumpadAdd: linux(combo("NumpadAdd", { shift: true })),
            ctrlCapsLock: win(combo("CapsLock", { ctrl: true })),
            winCtrlSpace: win(combo("Space", { ctrl: true })),
            macCmdJ: mac(combo("KeyJ", { meta: true })),
            macOptionF4: mac(combo("F4", { alt: true })),
            macOptionD: mac(combo("KeyD", { alt: true })),
            macOptionBackspace: mac(combo("Backspace", { alt: true })),
            macOptionU: mac(combo("KeyU", { alt: true })),
            linuxAltF4: linux(combo("F4", { alt: true })),
            winLabel: shortcutText(combo("KeyJ", { meta: true }), false, true),
            winPrompt: recordKey(ev("KeyJ"), false, true).reason ?? "",
            macPrompt: recordKey(ev("KeyJ"), true, false).reason ?? "",
            altGrUpKeepsAltHold: releasesShortcut({ key: "AltGraph", code: "AltRight", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, getModifierState: () => false }, defaultShortcut(), false),
            ctrlShiftSpaceFree: win(combo("Space", { ctrl: true, shift: true })),
        });
    `);

    assert.match(String(result.macCtrlR), /searches what you sent/);
    assert.match(String(result.winShiftF10), /context menu/);
    assert.match(String(result.linuxCtrlF4), /closes the tab/);

    for (const name of ["shiftBackspace", "shiftDelete", "shiftInsert", "shiftNumpadAdd"]) {
        assert.match(String(result[name]), /text/, name);
    }

    assert.match(String(result.ctrlInsert), /edits text/);
    assert.match(String(result.ctrlCapsLock), /cannot be held/);
    assert.match(String(result.winCtrlSpace), /Input methods/);
    assert.match(String(result.macCmdJ), /Cmd is held/);
    assert.equal(result.macOptionF4, "", "Option+F4 does nothing on macOS");
    assert.equal(result.macOptionD, "", "Option+D does nothing in macOS browsers");
    assert.match(String(result.macOptionBackspace), /deletes a word/);
    assert.match(String(result.macOptionU), /accent/);
    assert.match(String(result.linuxAltF4), /closes the window/);
    assert.equal(result.winLabel, "Win+J");
    assert.equal(result.winPrompt, "Hold Ctrl, Alt, or Shift with the key.");
    assert.equal(result.macPrompt, "Hold Ctrl, Option, or Shift with the key.");
    assert.equal(result.altGrUpKeepsAltHold, false, "AltGr is not Alt off Apple");
    assert.equal(result.ctrlShiftSpaceFree, "", "the Windows default is free");
});

test(
    "without Hush, the shortcut's key stays its own while held, also after another key goes down and the modifiers come up",
    real,
    async () => {
        try {
            await inPage(`
                window.fakeDictation.unregister();
                (await import("/theme.js")).setPrefs({ assistantShortcut: { code: "Enter", ctrl: false, alt: true, shift: false, meta: false } });
                ${key("keydown", "Enter", "Enter", { altKey: true })}
                return "null";
            `);
            await see(
                `document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null && document.activeElement?.closest(".assistant-notice-actions") !== null`,
                "no-hush, with Set up dictation focused",
            );

            const seen = await inPage<{ repeat: boolean; up: boolean }>(`
                ${key("keydown", "ShiftLeft", "Shift", { altKey: true, shiftKey: true }, "document.activeElement")}
                ${key("keyup", "AltLeft", "Alt", { shiftKey: true }, "document.activeElement")}
                ${key("keyup", "ShiftLeft", "Shift", {}, "document.activeElement")}
                const repeat = new KeyboardEvent("keydown", { code: "Enter", key: "Enter", repeat: true, bubbles: true, cancelable: true });
                document.activeElement.dispatchEvent(repeat);
                const up = new KeyboardEvent("keyup", { code: "Enter", key: "Enter", bubbles: true, cancelable: true });
                document.activeElement.dispatchEvent(up);
                return JSON.stringify({ repeat: repeat.defaultPrevented, up: up.defaultPrevented });
            `);

            assert.deepEqual(seen, { repeat: true, up: true });
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.assistant-overlay[data-state="no-hush"]') !== null)`,
                ),
                true,
                "Set up dictation was not pressed",
            );
        } finally {
            await inPage(`
                (await import("/theme.js")).setPrefs({ assistantShortcut: null });
                (await import("/assistant-mode.js")).closeAssistant();
                window.fakeDictation.register();
                return "null";
            `);
            await see(`document.querySelector(".assistant-overlay") === null`, "overlay closed");
        }
    },
);

test(
    "on a tablet (coarse pointer), App settings still has the Shortcut field and Reset, for a hardware keyboard",
    real,
    async () => {
        try {
            await page.setViewport(VIEWPORTS.tablet);
            await page.navigate(`${base}/s/${session}`);
            await see(
                `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null && matchMedia("(pointer: coarse)").matches`,
                "tablet loaded, with a coarse pointer",
            );
            await inPage(`
                (await import("/store.js")).openSheet({ type: "menu", section: "settings" });
                return "null";
            `);
            await see(
                `document.querySelector(".shortcut-field") !== null && document.querySelector('.shortcut-setting button[aria-label="Reset shortcut"]') !== null`,
                "the Shortcut field and Reset show on a tablet",
            );
        } finally {
            await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/s/${session}`);
            await see(
                `Boolean(window.fakeDictation) && document.querySelector(".composer textarea") !== null`,
                "desktop again",
            );
        }
    },
);
