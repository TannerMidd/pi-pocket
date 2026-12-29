// Real-Chromium UI tests for Assistant mode's tap-to-toggle and hold-to-talk mic gestures (`web/assistant-mode.js`,
// `web/assistant-state.js`, `web/assistant-mic-gesture.js`, `web/assistant-hold.js`): quick tap starts and stays
// listening, second tap sends once, long press holds and sends on release, drag-away cancels, bottom-bar button stays
// tap-to-open / hold-to-talk, Esc / Close / Back cancel without sending, 60 s limit applies, and Space/Enter works.
import { waitForModules } from "./browser-modules.ts";
import { cleanUp, lastText, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const PHONE = VIEWPORTS.mobile;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let sessionId: ConversationId;
const asks: string[] = [];

const PAGE_HELPERS = `
    const $ = (sel, node = document) => node.querySelector(sel);
    const raf = (n = 1) => new Promise((done) => {
        const step = () => (--n <= 0 ? done() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitUntil = async (fn, label = "condition", ms = 4000) => {
        const end = performance.now() + ms;
        while (performance.now() < end) {
            const value = fn();
            if (value) return value;
            await raf();
        }
        const last = fn();
        if (!last) throw new Error("waitUntil timed out: " + label);
        return last;
    };
    const installFakeDictation = async () => {
        const { setDictations } = await import("/voice.js");
        const state = { starts: 0, stops: 0, aborts: 0, current: null };
        setDictations(() => [{
            label: "Fake Hush",
            recognition() {
                let ended = false;
                const rec = {
                    start() { state.starts++; state.current = rec; },
                    stop() {
                        state.stops++;
                        if (ended) return;
                        ended = true;
                        rec.onend?.();
                    },
                    abort() {
                        state.aborts++;
                        if (ended) return;
                        ended = true;
                        rec.onend?.();
                    },
                    say(text, isFinal = true) {
                        const result = Object.assign([{ transcript: text }], { isFinal });
                        rec.onresult?.({ results: [result] });
                    },
                };
                return rec;
            },
        }]);
        window.__fakeDictation = state;
        return state;
    };
    const uninstallFakeDictation = async () => {
        const { setDictations } = await import("/voice.js");
        setDictations(() => []);
        delete window.__fakeDictation;
    };
    const pointer = (el, type, init = {}) =>
        el.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 1,
            pointerType: "touch",
            isPrimary: true,
            clientX: 100,
            clientY: 100,
            ...init,
        }));
`;

const inPage = async <T = unknown>(body: string): Promise<T> =>
    JSON.parse(
        await page.evaluate(`JSON.stringify(await (async () => {\n${PAGE_HELPERS}\n${body}\n})())`),
    ) as T;

const ready = (expr: string) =>
    until(async () => (await page.evaluate(`String(Boolean(${expr}))`)) === "true", expr);

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(
        scriptedModel((request) => {
            const { text } = lastText(request as never);
            const clean = text.replace(/^\[from: [^\]]+\] /, "");

            asks.push(clean);

            return fauxAssistantMessage([fauxText(`reply: ${clean}`)]);
        }),
    );
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "assistant-mode-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    sessionId = await newSession(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sessionId}`)}`,
    );
    // This click only gives the page its first gesture. On a slow machine the app's own plain message box shows first and
    // the module's replaces it: click the one that stays. The voice screen is the `pip` module's.
    await waitForModules(page, "pocket-workspace", "pocket-composer", "pip");
    await ready(`document.querySelector(".composer textarea")`);
    await page.click({ selector: ".composer textarea" });
    await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "reduced" })`);
});

beforeEach(async () => {
    if (real.skip) {
        return;
    }

    asks.length = 0;
    await page.setViewport(DESKTOP);
    await page.evaluate(`
        const { closeAssistant } = await import("/assistant-mode.js");
        const { setDictations } = await import("/voice.js");
        closeAssistant();
        setDictations(() => []);
    `);
    await ready(`!document.querySelector(".assistant-overlay")`);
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
    "quick tap starts and keeps listening after pointerup; second tap stops and sends once",
    real,
    async () => {
        const result = await inPage<{
            readyPlaceholder: string;
            readyLabel: string;
            afterFirstTapPhase: string;
            afterFirstTapSource: string | null;
            afterFirstTapHint: string;
            afterFirstTapLabel: string;
            afterFirstTapTitle: string;
            afterFirstTapMode: string | null;
            afterFirstTapPressed: boolean;
            afterFirstTapActive: boolean;
            stillListeningAfterWait: boolean;
            finalPhase: string;
            answerText: string;
            starts: number;
            stops: number;
        }>(`
            const fake = await installFakeDictation();
            const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
            const { getAssistantState } = await import("/assistant-state.js");
            try {
                openAssistant();
                await waitUntil(() => $(".assistant-hold"));
                const mic = $(".assistant-hold");
                const readyPlaceholder = $(".assistant-question")?.textContent?.trim() ?? "";
                const readyLabel = mic.getAttribute("aria-label") ?? "";

                // Quick tap (< 250 ms) starts listening and stays listening after pointerup.
                pointer(mic, "pointerdown", { pointerId: 1 });
                await sleep(40);
                pointer(mic, "pointerup", { pointerId: 1 });
                await raf(2);

                const latched = getAssistantState();
                const afterFirstTapHint = $(".assistant-hint")?.textContent?.trim() ?? "";
                const afterFirstTapLabel = mic.getAttribute("aria-label") ?? "";
                const afterFirstTapTitle = mic.getAttribute("title") ?? "";
                const afterFirstTapMode = mic.dataset.listenMode ?? null;
                const afterFirstTapPressed = mic.classList.contains("pressed");
                const afterFirstTapActive = mic.classList.contains("active");

                // Wait past the 250 ms hold threshold to prove listening stays latched.
                await sleep(300);
                const stillListeningAfterWait = getAssistantState().phase === "listening";

                fake.current.say("check tap dictation");
                await raf();

                // Second quick tap stops listening and sends once.
                pointer(mic, "pointerdown", { pointerId: 2 });
                await sleep(40);
                pointer(mic, "pointerup", { pointerId: 2 });

                await waitUntil(() => getAssistantState().phase === "done");
                const finalState = getAssistantState();
                const answerText = $(".assistant-answer")?.textContent?.trim() ?? "";

                closeAssistant();
                return {
                    readyPlaceholder,
                    readyLabel,
                    afterFirstTapPhase: latched.phase,
                    afterFirstTapSource: latched.holdSource,
                    afterFirstTapHint,
                    afterFirstTapLabel,
                    afterFirstTapTitle,
                    afterFirstTapMode,
                    afterFirstTapPressed,
                    afterFirstTapActive,
                    stillListeningAfterWait,
                    finalPhase: finalState.phase,
                    answerText,
                    starts: fake.starts,
                    stops: fake.stops,
                };
            } finally {
                await uninstallFakeDictation();
            }
        `);

        assert.equal(result.readyPlaceholder, "Tap or hold to talk to PiP");
        assert.equal(result.readyLabel, "Tap or hold to talk");
        assert.equal(result.afterFirstTapPhase, "listening");
        assert.equal(result.afterFirstTapSource, "tap");
        assert.equal(result.afterFirstTapHint, "Tap to send");
        assert.equal(result.afterFirstTapLabel, "Tap to send");
        assert.equal(result.afterFirstTapTitle, "Tap to send");
        assert.equal(result.afterFirstTapMode, "tap");
        assert.equal(result.afterFirstTapPressed, false);
        assert.equal(result.afterFirstTapActive, true);
        assert.equal(result.stillListeningAfterWait, true);
        assert.equal(result.finalPhase, "done");
        assert.match(result.answerText, /reply: check tap dictation/);
        assert.equal(result.starts, 1);
        assert.equal(result.stops, 1);
        assert.deepEqual(asks, ["check tap dictation"]);
    },
);

test(
    "long press holds to talk and sends on release; drag-away cancels without sending",
    real,
    async () => {
        const result = await inPage<{
            duringHoldHint: string;
            duringHoldMode: string | null;
            duringHoldPressed: boolean;
            afterHoldPhase: string;
            answerText: string;
            afterDragPhase: string;
            aborts: number;
        }>(`
            const fake = await installFakeDictation();
            const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
            const { getAssistantState } = await import("/assistant-state.js");
            try {
                openAssistant();
                await waitUntil(() => $(".assistant-hold"));
                const mic = $(".assistant-hold");

                // Long press (>= 250 ms) holds and sends on release.
                pointer(mic, "pointerdown", { pointerId: 1 });
                await raf(2);
                const duringHoldHint = $(".assistant-hint")?.textContent?.trim() ?? "";
                const duringHoldMode = mic.dataset.listenMode ?? null;
                const duringHoldPressed = mic.classList.contains("pressed");

                fake.current.say("held message");
                await sleep(300);
                pointer(mic, "pointerup", { pointerId: 1 });

                await waitUntil(() => getAssistantState().phase === "done");
                const afterHoldPhase = getAssistantState().phase;
                const answerText = $(".assistant-answer")?.textContent?.trim() ?? "";

                // Dragging > 72 px away while holding cancels without sending.
                pointer(mic, "pointerdown", { pointerId: 2, clientX: 100, clientY: 100 });
                await raf();
                fake.current.say("cancelled by drag");
                pointer(mic, "pointermove", { pointerId: 2, clientX: 200, clientY: 100 });
                pointer(mic, "pointerup", { pointerId: 2, clientX: 200, clientY: 100 });
                await raf(2);
                const afterDragPhase = getAssistantState().phase;

                closeAssistant();
                return {
                    duringHoldHint,
                    duringHoldMode,
                    duringHoldPressed,
                    afterHoldPhase,
                    answerText,
                    afterDragPhase,
                    aborts: fake.aborts,
                };
            } finally {
                await uninstallFakeDictation();
            }
        `);

        assert.equal(result.duringHoldHint, "Release to send");
        assert.equal(result.duringHoldMode, "hold");
        assert.equal(result.duringHoldPressed, true);
        assert.equal(result.afterHoldPhase, "done");
        assert.match(result.answerText, /reply: held message/);
        assert.equal(result.afterDragPhase, "ready");
        assert.equal(result.aborts, 1);
        assert.deepEqual(asks, ["held message"]);
    },
);

test(
    "long press on the mic while tap-listening stops and sends once; tap during a hold stops and sends once",
    real,
    async () => {
        const result = await inPage<{
            firstAnswer: string;
            secondAnswer: string;
            stops: number;
        }>(`
            const fake = await installFakeDictation();
            const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
            const { getAssistantState, startHold, releaseHold } = await import("/assistant-state.js");
            try {
                openAssistant();
                await waitUntil(() => $(".assistant-hold"));
                const mic = $(".assistant-hold");

                // Tap to start, then hold (>= 250 ms) on the stop control to send.
                pointer(mic, "pointerdown", { pointerId: 1 });
                await sleep(40);
                pointer(mic, "pointerup", { pointerId: 1 });
                fake.current.say("long stop press");
                pointer(mic, "pointerdown", { pointerId: 2 });
                await sleep(300);
                pointer(mic, "pointerup", { pointerId: 2 });
                await waitUntil(() => getAssistantState().phase === "done");
                const firstAnswer = $(".assistant-answer")?.textContent?.trim() ?? "";

                // Start listening by keyboard shortcut hold, then tap the mic to stop and send.
                startHold("key");
                await raf(2);
                fake.current.say("tap during hold");
                pointer(mic, "pointerdown", { pointerId: 3 });
                await sleep(40);
                pointer(mic, "pointerup", { pointerId: 3 });
                // Releasing the shortcut afterwards must be a no-op.
                releaseHold("key");
                await waitUntil(() => getAssistantState().phase === "done");
                const secondAnswer = $(".assistant-answer")?.textContent?.trim() ?? "";

                closeAssistant();
                return { firstAnswer, secondAnswer, stops: fake.stops };
            } finally {
                await uninstallFakeDictation();
            }
        `);

        assert.match(result.firstAnswer, /reply: long stop press/);
        assert.match(result.secondAnswer, /reply: tap during hold/);
        assert.equal(result.stops, 2);
        assert.deepEqual(asks, ["long stop press", "tap during hold"]);
    },
);

test("phone bottom-bar Assistant button stays tap-to-open and hold-to-talk", real, async () => {
    await page.setViewport(PHONE);
    await ready(`document.querySelector('[data-assistant-trigger="rail"]')`);

    const result = await inPage<{
        afterTapPhase: string;
        phoneHint: string;
        duringRailHoldPhase: string;
        duringRailHoldSource: string | null;
        afterRailHoldPhase: string;
        answerText: string;
    }>(`
            const fake = await installFakeDictation();
            const { closeAssistant } = await import("/assistant-mode.js");
            const { getAssistantState } = await import("/assistant-state.js");
            try {
                const trigger = $('[data-assistant-trigger="rail"]');

                // Quick tap on the bottom-bar button opens Assistant mode in ready (not listening).
                pointer(trigger, "pointerdown", { pointerId: 10, pointerType: "touch" });
                await sleep(40);
                pointer(trigger, "pointerup", { pointerId: 10, pointerType: "touch" });
                trigger.click();
                await waitUntil(() => $(".assistant-hold"));
                const afterTapPhase = getAssistantState().phase;
                const phoneHint = $(".assistant-hint .assistant-phone")?.textContent?.trim() ?? "";

                closeAssistant();
                await waitUntil(() => !$(".assistant-overlay"));

                // Holding the bottom-bar button (>= 250 ms) enters listening directly and sends on release.
                pointer(trigger, "pointerdown", { pointerId: 11, pointerType: "touch" });
                await sleep(310);
                const during = getAssistantState();
                fake.current.say("bottom bar hold");
                pointer(trigger, "pointerup", { pointerId: 11, pointerType: "touch" });
                // Simulate the browser's post-touch click, which startTouchHold suppresses.
                trigger.click();
                await waitUntil(() => getAssistantState().phase === "done");
                const afterRailHoldPhase = getAssistantState().phase;
                const answerText = $(".assistant-answer")?.textContent?.trim() ?? "";

                closeAssistant();
                return {
                    afterTapPhase,
                    phoneHint,
                    duringRailHoldPhase: during.phase,
                    duringRailHoldSource: during.holdSource,
                    afterRailHoldPhase,
                    answerText,
                };
            } finally {
                await uninstallFakeDictation();
            }
        `);

    assert.equal(result.afterTapPhase, "ready");
    assert.equal(result.phoneHint, "Tap or hold to talk");
    assert.equal(result.duringRailHoldPhase, "listening");
    assert.equal(result.duringRailHoldSource, "touch-entry");
    assert.equal(result.afterRailHoldPhase, "done");
    assert.match(result.answerText, /reply: bottom bar hold/);
    assert.deepEqual(asks, ["bottom bar hold"]);
});

test(
    "Escape, close button, and back cancel tap-started listening without sending",
    real,
    async () => {
        const result = await inPage<{
            afterEsc: string;
            afterClose: string;
            afterBack: string;
            aborts: number;
            stops: number;
        }>(`
        const fake = await installFakeDictation();
        const { openAssistant } = await import("/assistant-mode.js");
        const { getAssistantState } = await import("/assistant-state.js");
        const startByTap = async (words, pointerId) => {
            openAssistant();
            await waitUntil(() => $(".assistant-hold"));
            const mic = $(".assistant-hold");
            pointer(mic, "pointerdown", { pointerId });
            await sleep(40);
            pointer(mic, "pointerup", { pointerId });
            await waitUntil(() => getAssistantState().holdSource === "tap");
            fake.current.say(words);
            await raf();
        };
        try {
            // 1. Escape cancels tap-started listening without sending.
            await startByTap("cancel with escape", 1);
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            await waitUntil(() => getAssistantState().phase === "closed" && !$(".assistant-overlay"), "closed after Esc");
            const afterEsc = getAssistantState().phase;

            // 2. Close button cancels tap-started listening without sending.
            await startByTap("cancel with close button", 2);
            $(".assistant-close").click();
            await waitUntil(() => getAssistantState().phase === "closed" && !$(".assistant-overlay"), "closed after Close");
            const afterClose = getAssistantState().phase;

            // 3. Browser/Android back cancels tap-started listening without sending.
            await startByTap("cancel with back", 3);
            await waitUntil(() => (history.state?.pocket?.layers ?? 0) > 0, "history layer pushed");
            history.back();
            await waitUntil(() => getAssistantState().phase === "closed" && !$(".assistant-overlay"), "closed after Back");
            const afterBack = getAssistantState().phase;

            return {
                afterEsc,
                afterClose,
                afterBack,
                aborts: fake.aborts,
                stops: fake.stops,
            };
        } finally {
            await uninstallFakeDictation();
        }
    `);

        assert.equal(result.afterEsc, "closed");
        assert.equal(result.afterClose, "closed");
        assert.equal(result.afterBack, "closed");
        assert.equal(result.aborts, 3);
        assert.equal(result.stops, 0);
        assert.deepEqual(asks, []);
    },
);

test(
    "60-second limit still stops and sends tap-started listening automatically",
    real,
    async () => {
        const result = await inPage<{
            scheduledLimitMs: boolean;
            phaseBeforeLimit: string;
            sourceBeforeLimit: string | null;
            finalPhase: string;
            answerText: string;
        }>(`
        const fake = await installFakeDictation();
        const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
        const { getAssistantState } = await import("/assistant-state.js");
        const realSetTimeout = window.setTimeout;
        let scheduledLimitMs = false;
        window.setTimeout = (fn, delay, ...args) => {
            if (delay === 60_000) {
                scheduledLimitMs = true;
                return realSetTimeout(fn, 180, ...args);
            }
            return realSetTimeout(fn, delay, ...args);
        };
        try {
            openAssistant();
            await waitUntil(() => $(".assistant-hold"));
            const mic = $(".assistant-hold");

            pointer(mic, "pointerdown", { pointerId: 1 });
            await sleep(40);
            pointer(mic, "pointerup", { pointerId: 1 });
            await raf();
            fake.current.say("auto sent at limit");

            const before = getAssistantState();
            await waitUntil(() => getAssistantState().phase === "done");
            const finalPhase = getAssistantState().phase;
            const answerText = $(".assistant-answer")?.textContent?.trim() ?? "";

            closeAssistant();
            return {
                scheduledLimitMs,
                phaseBeforeLimit: before.phase,
                sourceBeforeLimit: before.holdSource,
                finalPhase,
                answerText,
            };
        } finally {
            window.setTimeout = realSetTimeout;
            await uninstallFakeDictation();
        }
    `);

        assert.equal(result.scheduledLimitMs, true);
        assert.equal(result.phaseBeforeLimit, "listening");
        assert.equal(result.sourceBeforeLimit, "tap");
        assert.equal(result.finalPhase, "done");
        assert.match(result.answerText, /reply: auto sent at limit/);
        assert.deepEqual(asks, ["auto sent at limit"]);
    },
);

test(
    "keyboard Space and Enter on the focused mic toggle on quick press and hold on long press",
    real,
    async () => {
        const result = await inPage<{
            afterSpaceTapSource: string | null;
            spaceAnswer: string;
            afterEnterTapSource: string | null;
            enterAnswer: string;
            longSpaceAnswer: string;
        }>(`
            const fake = await installFakeDictation();
            const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
            const { getAssistantState } = await import("/assistant-state.js");
            const pressKey = (el, type, key) =>
                el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
            try {
                openAssistant();
                await waitUntil(() => $(".assistant-hold"));
                const mic = $(".assistant-hold");
                mic.focus();

                // 1. Quick Space starts and stays listening; second Space stops and sends.
                pressKey(mic, "keydown", " ");
                await sleep(40);
                pressKey(mic, "keyup", " ");
                await raf();
                const afterSpaceTapSource = getAssistantState().holdSource;
                fake.current.say("space toggle");
                pressKey(mic, "keydown", " ");
                await sleep(40);
                pressKey(mic, "keyup", " ");
                await waitUntil(() => getAssistantState().phase === "done");
                const spaceAnswer = $(".assistant-answer")?.textContent?.trim() ?? "";

                // 2. Quick Enter starts and stays listening; second Enter stops and sends.
                mic.focus();
                pressKey(mic, "keydown", "Enter");
                await sleep(40);
                pressKey(mic, "keyup", "Enter");
                await raf();
                const afterEnterTapSource = getAssistantState().holdSource;
                fake.current.say("enter toggle");
                pressKey(mic, "keydown", "Enter");
                await sleep(40);
                pressKey(mic, "keyup", "Enter");
                await waitUntil(() => getAssistantState().phase === "done");
                const enterAnswer = $(".assistant-answer")?.textContent?.trim() ?? "";

                // 3. Long Space (>= 250 ms) holds to talk and sends on keyup.
                mic.focus();
                pressKey(mic, "keydown", " ");
                fake.current.say("space hold");
                await sleep(300);
                pressKey(mic, "keyup", " ");
                await waitUntil(() => getAssistantState().phase === "done");
                const longSpaceAnswer = $(".assistant-answer")?.textContent?.trim() ?? "";

                closeAssistant();
                return {
                    afterSpaceTapSource,
                    spaceAnswer,
                    afterEnterTapSource,
                    enterAnswer,
                    longSpaceAnswer,
                };
            } finally {
                await uninstallFakeDictation();
            }
        `);

        assert.equal(result.afterSpaceTapSource, "tap");
        assert.match(result.spaceAnswer, /reply: space toggle/);
        assert.equal(result.afterEnterTapSource, "tap");
        assert.match(result.enterAnswer, /reply: enter toggle/);
        assert.match(result.longSpaceAnswer, /reply: space hold/);
        assert.deepEqual(asks, ["space toggle", "enter toggle", "space hold"]);
    },
);

test(
    "real browser click (with pointer capture) and real Space/Enter key presses toggle listening",
    real,
    async () => {
        await inPage(`
            await installFakeDictation();
            const { openAssistant } = await import("/assistant-mode.js");
            openAssistant();
            await waitUntil(() => $(".assistant-hold"), "mic ready");
            return true;
        `);

        try {
            // 1. Real CDP click on the mic exercises real setPointerCapture / lostpointercapture ordering.
            await page.click({ selector: ".assistant-hold" });
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="tap"]')`);
            await page.evaluate(`window.__fakeDictation.current.say("real click tap")`);
            await page.click({ selector: ".assistant-hold" });
            await ready(
                `document.querySelector(".assistant-answer")?.textContent?.includes("reply: real click tap")`,
            );

            // 2. Real CDP Space press on the focused mic starts and latches; second Space sends once.
            await page.evaluate(`document.querySelector(".assistant-hold").focus()`);
            await page.press("Space");
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="tap"]')`);
            await page.evaluate(`window.__fakeDictation.current.say("real space tap")`);
            await page.press("Space");
            await ready(
                `document.querySelector(".assistant-answer")?.textContent?.includes("reply: real space tap")`,
            );

            // 3. Real CDP Enter press on the focused mic starts and latches; second Enter sends once.
            await page.evaluate(`document.querySelector(".assistant-hold").focus()`);
            await page.press("Enter");
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="tap"]')`);
            await page.evaluate(`window.__fakeDictation.current.say("real enter tap")`);
            await page.press("Enter");
            await ready(
                `document.querySelector(".assistant-answer")?.textContent?.includes("reply: real enter tap")`,
            );

            assert.deepEqual(asks, ["real click tap", "real space tap", "real enter tap"]);
        } finally {
            await inPage(`
                const { closeAssistant } = await import("/assistant-mode.js");
                closeAssistant();
                await uninstallFakeDictation();
                return true;
            `);
        }
    },
);

test(
    "trusted CDP pointer capture: release outside sends, drag past 72 px cancels, quick press-release latches",
    real,
    async () => {
        const micBox = await inPage<{
            cx: number;
            cy: number;
            right: number;
        }>(`
            await installFakeDictation();
            const { openAssistant } = await import("/assistant-mode.js");
            openAssistant();
            const mic = await waitUntil(() => $(".assistant-hold"), "mic ready");
            window.__captures = [];
            window.__lastPointerId = null;
            mic.addEventListener("pointerdown", (event) => {
                window.__lastPointerId = event.pointerId;
            });
            mic.addEventListener("gotpointercapture", (event) => {
                window.__captures.push({ pointerId: event.pointerId, held: mic.hasPointerCapture(event.pointerId) });
            });
            const rect = mic.getBoundingClientRect();
            return {
                cx: Math.round(rect.left + rect.width / 2),
                cy: Math.round(rect.top + rect.height / 2),
                right: Math.round(rect.right),
            };
        `);

        // 52 px from center is outside the 72x72 button (radius 36 px) but within CANCEL_DRAG_PX (72 px).
        const outsideInsideCancel = { x: micBox.cx + 52, y: micBox.cy };
        // 110 px from center is well past CANCEL_DRAG_PX (72 px) and outside the button.
        const outsidePastCancel = { x: micBox.cx + 110, y: micBox.cy };

        assert.ok(outsideInsideCancel.x > micBox.right, "release point is outside the mic button");

        try {
            // 1. Hold-to-talk: press on mic, wait > 250 ms, release outside button box (<= 72 px) -> sends once.
            await page.input([
                { type: "mouse", action: "move", x: micBox.cx, y: micBox.cy },
                { type: "mouse", action: "down", x: micBox.cx, y: micBox.cy, button: "left" },
            ]);
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="hold"]')`);

            const holdCaptured = await inPage<{
                hasPendingCapture: boolean;
                releasePointOutsideMic: boolean;
                cx: number;
            }>(`
                const mic = $(".assistant-hold");
                const rect = mic.getBoundingClientRect();
                const hit = document.elementFromPoint(${outsideInsideCancel.x}, ${outsideInsideCancel.y});
                return {
                    hasPendingCapture: window.__lastPointerId !== null && mic.hasPointerCapture(window.__lastPointerId),
                    releasePointOutsideMic: !mic.contains(hit),
                    cx: Math.round(rect.left + rect.width / 2),
                };
            `);

            // The hint beside it is shorter now: the button stays under the pointer.
            assert.equal(holdCaptured.cx, micBox.cx);
            assert.equal(holdCaptured.hasPendingCapture, true);
            assert.equal(holdCaptured.releasePointOutsideMic, true);

            await page.evaluate(`window.__fakeDictation.current.say("trusted hold outside")`);
            await new Promise((resolve) => setTimeout(resolve, 300));

            await page.input([
                {
                    type: "mouse",
                    action: "move",
                    x: outsideInsideCancel.x,
                    y: outsideInsideCancel.y,
                    button: "left",
                    pressed: true,
                },
            ]);
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="hold"]')`);

            const activeCapture = await inPage<{ captureCount: number; held: boolean }>(`
                return {
                    captureCount: window.__captures.length,
                    held: window.__captures.at(-1)?.held === true,
                };
            `);

            assert.equal(activeCapture.captureCount, 1);
            assert.equal(activeCapture.held, true);

            await page.input([
                {
                    type: "mouse",
                    action: "up",
                    x: outsideInsideCancel.x,
                    y: outsideInsideCancel.y,
                    button: "left",
                },
            ]);
            await ready(
                `document.querySelector(".assistant-answer")?.textContent?.includes("reply: trusted hold outside")`,
            );

            // 2. Hold-to-talk drag-cancel: press on mic, move > 72 px away while held, release outside -> cancels without sending.
            await page.input([
                { type: "mouse", action: "move", x: micBox.cx, y: micBox.cy },
                { type: "mouse", action: "down", x: micBox.cx, y: micBox.cy, button: "left" },
            ]);
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="hold"]')`);
            await page.evaluate(`window.__fakeDictation.current.say("trusted drag cancel")`);

            await page.input([
                {
                    type: "mouse",
                    action: "move",
                    x: outsidePastCancel.x,
                    y: outsidePastCancel.y,
                    button: "left",
                    pressed: true,
                },
                {
                    type: "mouse",
                    action: "up",
                    x: outsidePastCancel.x,
                    y: outsidePastCancel.y,
                    button: "left",
                },
            ]);

            const afterDrag = await inPage<{
                phase: string;
                captureCount: number;
                aborts: number;
                stops: number;
            }>(`
                const { getAssistantState } = await import("/assistant-state.js");
                await waitUntil(() => getAssistantState().phase === "ready", "cancelled to ready");
                return {
                    phase: getAssistantState().phase,
                    captureCount: window.__captures.length,
                    aborts: window.__fakeDictation.aborts,
                    stops: window.__fakeDictation.stops,
                };
            `);

            assert.equal(afterDrag.phase, "ready");
            assert.equal(afterDrag.captureCount, 2);
            assert.equal(afterDrag.aborts, 1);
            assert.equal(afterDrag.stops, 1);

            // 3. Quick real mouse press + release (< 250 ms) latches listening; second real press-release sends once.
            await page.input([
                { type: "mouse", action: "move", x: micBox.cx, y: micBox.cy },
                { type: "mouse", action: "down", x: micBox.cx, y: micBox.cy, button: "left" },
            ]);
            await new Promise((resolve) => setTimeout(resolve, 40));
            await page.input([
                { type: "mouse", action: "up", x: micBox.cx, y: micBox.cy, button: "left" },
            ]);
            await ready(`document.querySelector('.assistant-hold[data-listen-mode="tap"]')`);

            await new Promise((resolve) => setTimeout(resolve, 300));
            const stillLatched = await inPage<boolean>(`
                const { getAssistantState } = await import("/assistant-state.js");
                return getAssistantState().phase === "listening" && getAssistantState().holdSource === "tap";
            `);

            assert.equal(stillLatched, true);

            await page.evaluate(`window.__fakeDictation.current.say("trusted quick tap")`);
            await page.input([
                { type: "mouse", action: "down", x: micBox.cx, y: micBox.cy, button: "left" },
                { type: "mouse", action: "up", x: micBox.cx, y: micBox.cy, button: "left" },
            ]);
            await ready(
                `document.querySelector(".assistant-answer")?.textContent?.includes("reply: trusted quick tap")`,
            );

            assert.deepEqual(asks, ["trusted hold outside", "trusted quick tap"]);
        } finally {
            await inPage(`
                const { closeAssistant } = await import("/assistant-mode.js");
                closeAssistant();
                delete window.__captures;
                delete window.__lastPointerId;
                await uninstallFakeDictation();
                return true;
            `);
        }
    },
);
