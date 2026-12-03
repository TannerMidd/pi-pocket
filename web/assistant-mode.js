// Assistant mode: hold Alt+Space (or Alt+Shift+Space), or use the press-and-hold button on phones, to speak to PiP
// over a dimmed backdrop using local dictation (Hush) and optional spoken replies (`pocket.speech`).
// Leaf module: other modules call into it; it never creates import cycles.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import {
    linkPipSessions,
    markPipSeen,
    openPip,
    pipAvailable,
    pipSessionOf,
    sendToPip,
    waitForPipView,
    watchPip,
    writtenPipText,
} from "./pip.js";
import { markdownToSpeechText, speechAvailable, speechProvider } from "./speech.js";
import { closeSheet, isRow, navigate, notify, openSheet, store } from "./store.js";
import { motionLevel, prefs } from "./theme.js";
import { itemsOf, says, summarize } from "./turns.js";
import { html, Icon, Markdown, Spinner, usePresence } from "./ui.js";
import { dictationErrorText, moduleDictationAvailable, startModuleDictation } from "./voice.js";

const touch = matchMedia("(pointer: coarse)").matches;
const REPORT = "[report] ";
const SCHEDULED = "[scheduled] ";
const WEBHOOK = /^\[via webhook ([^\]\n]{1,300})\] /;
const REPO_WATCH = /^\[via watch ([^\]\n]{1,300})\] /;

const isPersonMessage = (entry) => {
    if (entry.kind !== "user") {
        return false;
    }

    const body = writtenPipText(entry.text ?? "");

    return (
        !body.startsWith(REPORT) &&
        !body.startsWith(SCHEDULED) &&
        !WEBHOOK.test(body) &&
        !REPO_WATCH.test(body)
    );
};

// ─── Module state ────────────────────────────────────────────────────────────

const listeners = new Set();

const state = {
    /** "closed" | "no-hush" | "ready" | "listening" | "transcribing" | "thinking" | "speaking" | "done" */
    phase: "closed",
    /** Incremented each time the overlay opens from closed, for fresh focus management. */
    openSeq: 0,
    /** Element that held focus before Assistant mode opened. */
    returnTo: null,
    /** Live settled transcript words while listening/transcribing. */
    settled: "",
    /** Live interim transcript words while listening. */
    interim: "",
    /** Last sent user prompt. */
    prompt: "",
    /** PiP's answer markdown (streaming or complete). */
    answer: "",
    /** Whether PiP is still streaming the answer. */
    streaming: false,
    /** Compact status while PiP runs tools or thinks. */
    activity: "",
    /** Error message if PiP's reply failed. */
    error: null,
    /** True if PiP's reply was aborted. */
    aborted: false,
    /** Pending approvals in PiP's view. */
    approvals: [],
    /** PiP's conversation id for Markdown links and images. */
    pipId: null,
    /** Whether the current hold came from the keyboard or pointer/button. */
    holdSource: null,
    /** Current normalized voice level (0..1) from `onlevel`. */
    level: 0,
};

let activeDictation = null;
let dictationSeq = 0;
let dictationHadError = false;
let speechController = null;
let unwatchPip = null;
let turnSeq = 0;
let turnAnchorId = 0;
let turnPipId = null;
let turnComplete = false;

function emit() {
    const snapshot = { ...state };

    for (const listener of listeners) {
        listener(snapshot);
    }
}

function setLevel(next) {
    state.level = next;

    for (const listener of levelListeners) {
        listener(next);
    }
}

const levelListeners = new Set();

function ensureWatchingPip() {
    if (unwatchPip === null && pipAvailable()) {
        unwatchPip = watchPip();
    }
}

function stopWatchingPip() {
    if (unwatchPip !== null) {
        const stop = unwatchPip;

        unwatchPip = null;
        stop();
    }
}

function abortSpeech() {
    if (speechController !== null) {
        const controller = speechController;

        speechController = null;
        controller.abort();
    }
}

function abortDictation() {
    dictationSeq++;

    if (activeDictation !== null) {
        const handle = activeDictation;

        activeDictation = null;
        handle.abort();
    }

    state.holdSource = null;
    setLevel(0);
}

function resetTurnDisplay() {
    state.prompt = "";
    state.answer = "";
    state.streaming = false;
    state.activity = "";
    state.error = null;
    state.aborted = false;
    state.approvals = [];
    turnPipId = null;
    turnComplete = false;
}

function openOverlayBase() {
    if (state.phase === "closed") {
        const active = document.activeElement;

        state.returnTo =
            active instanceof HTMLElement && !active.closest(".assistant-overlay") ? active : null;
        state.openSeq++;
    }

    if (store.state.launcher) {
        store.set({ launcher: false });
    }
}

/** Whether Assistant mode's overlay is currently open. */
export const isAssistantOpen = () => state.phase !== "closed";

/** Whether Assistant mode is enabled in App settings and PiP is available. */
export const assistantEnabled = () => pipAvailable() && prefs().assistantMode !== false;

/** Close Assistant mode cleanly at any step. Cancels listening without sending; stops speech; PiP keeps working. */
export function closeAssistant() {
    if (state.phase === "closed") {
        return;
    }

    turnSeq++;
    abortDictation();
    abortSpeech();
    stopWatchingPip();
    state.phase = "closed";
    state.settled = "";
    state.interim = "";
    resetTurnDisplay();
    emit();
}

/** Stop spoken reply playback while keeping the overlay and answer visible. */
export function stopSpeaking() {
    abortSpeech();

    if (state.phase === "speaking") {
        state.phase = "done";
        emit();
    }
}

/** Open Assistant mode from Menu or Launcher (ready state with large hold-to-talk button, or Hush guidance). */
export function openAssistant() {
    if (!pipAvailable()) {
        notify("info", "Assistant mode needs PiP.");

        return;
    }

    closeSheet();
    store.set({ launcher: false, drawer: false });
    openOverlayBase();
    abortDictation();
    abortSpeech();
    turnSeq++;
    state.settled = "";
    state.interim = "";
    resetTurnDisplay();

    if (!moduleDictationAvailable()) {
        stopWatchingPip();
        state.phase = "no-hush";
        emit();

        return;
    }

    ensureWatchingPip();
    state.phase = "ready";
    emit();
}

/** Begin a hold-to-talk dictation (from keyboard shortcut or press-and-hold button). */
export function startHold(source) {
    if (!pipAvailable()) {
        return false;
    }

    if (state.phase === "listening") {
        return true;
    }

    openOverlayBase();

    if (!moduleDictationAvailable()) {
        abortDictation();
        abortSpeech();
        stopWatchingPip();
        state.phase = "no-hush";
        state.holdSource = null;
        emit();

        return true;
    }

    ensureWatchingPip();
    abortSpeech();
    abortDictation();
    turnSeq++;
    resetTurnDisplay();

    const myDictation = ++dictationSeq;

    dictationHadError = false;
    state.settled = "";
    state.interim = "";
    state.phase = "listening";
    state.holdSource = source;
    setLevel(0);
    emit();

    const handle = startModuleDictation({
        onResult({ settled, interim }) {
            if (myDictation !== dictationSeq || state.phase === "closed") {
                return;
            }

            state.settled = settled;
            state.interim = interim;
            emit();
        },
        onLevel(level) {
            if (myDictation !== dictationSeq || state.phase !== "listening") {
                return;
            }

            setLevel(level);
        },
        onError(event) {
            if (myDictation !== dictationSeq || state.phase === "closed") {
                return;
            }

            if (event?.error === "aborted") {
                return;
            }

            if (event?.error === "no-speech") {
                return;
            }

            dictationHadError = true;
            notify("error", dictationErrorText(event));
        },
        onEnd({ text, aborted }) {
            if (myDictation !== dictationSeq || aborted || state.phase === "closed") {
                return;
            }

            activeDictation = null;
            state.holdSource = null;
            setLevel(0);

            const finalText = text.trim();

            if (finalText === "") {
                const hadError = dictationHadError;

                closeAssistant();

                if (!hadError) {
                    notify("info", "Heard nothing.");
                }

                return;
            }

            void sendTurn(finalText);
        },
    });

    if (handle === null) {
        state.holdSource = null;
        closeAssistant();

        return false;
    }

    activeDictation = handle;

    return true;
}

/** Release an active hold-to-talk session, letting local dictation settle before sending to PiP. */
export function releaseHold(source) {
    if (state.phase !== "listening") {
        return;
    }

    if (source && state.holdSource !== source) {
        return;
    }

    state.holdSource = null;
    state.phase = "transcribing";
    setLevel(0);
    emit();
    activeDictation?.stop(false);
}

async function sendTurn(text) {
    const myTurn = ++turnSeq;

    state.phase = "thinking";
    state.prompt = text;
    state.settled = "";
    state.interim = "";
    state.answer = "";
    state.streaming = false;
    state.activity = "Thinking";
    state.error = null;
    state.aborted = false;
    state.approvals = [];
    turnPipId = null;
    turnComplete = false;
    emit();

    const ready = await waitForPipView(1500);

    if (state.phase === "closed" || turnSeq !== myTurn) {
        return;
    }

    const view = store.state.pipView;

    turnAnchorId = ready ? (view.order.at(-1) ?? 0) : 0;

    const sent = await sendToPip(text);

    if (state.phase === "closed" || turnSeq !== myTurn) {
        return;
    }

    if (!sent.ok) {
        state.phase = "ready";
        state.activity = "";
        emit();

        return;
    }

    turnPipId = sent.id;
    state.pipId = sent.id;
    syncFromPipView(store.state, myTurn);
}

function startSpeech(plainText, myTurn) {
    const provider = speechProvider();

    if (!provider) {
        state.phase = "done";
        emit();

        return;
    }

    if (typeof provider.prepare === "function") {
        try {
            provider.prepare(plainText);
        } catch (error) {
            console.error("Speech prepare failed", error);
        }
    }

    abortSpeech();
    const controller = new AbortController();

    speechController = controller;
    state.phase = "speaking";
    emit();

    Promise.resolve()
        .then(() => provider.speak(plainText, { signal: controller.signal }))
        .then(
            () => {
                if (speechController === controller) {
                    speechController = null;

                    if (state.phase === "speaking" && turnSeq === myTurn) {
                        state.phase = "done";
                        emit();
                    }
                }
            },
            (error) => {
                const wasAborted = controller.signal.aborted || error?.name === "AbortError";

                if (speechController === controller) {
                    speechController = null;

                    if (state.phase === "speaking" && turnSeq === myTurn) {
                        state.phase = "done";
                        emit();
                    }
                }

                if (!wasAborted) {
                    notify("error", `Spoken reply failed: ${error?.message ?? error}`);
                }
            },
        );
}

function syncFromPipView(appState, expectedTurn = turnSeq) {
    if (
        turnPipId === null ||
        expectedTurn !== turnSeq ||
        (state.phase !== "thinking" && state.phase !== "speaking" && state.phase !== "done")
    ) {
        return;
    }

    const view = appState.pipView;

    if (view.conversation?.id !== turnPipId) {
        return;
    }

    const rowsAfter = view.order
        .filter((entryId) => entryId > turnAnchorId)
        .map((entryId) => view.entries.get(entryId))
        .filter((entry) => entry && isRow(entry));
    const userIndex = rowsAfter.findIndex(isPersonMessage);
    const live = view.live ?? { busy: false };
    const busy = live.busy === true;
    const approvals = view.approvals ?? [];
    const stillQueued = (view.inbox ?? []).some(
        (item) =>
            item.by === appState.me?.id && (item.mode === "steer" || item.mode === "followUp"),
    );

    state.approvals = approvals;
    state.pipId = turnPipId;

    if (userIndex === -1) {
        state.activity = approvals.length > 0 ? "Needs approval" : "Thinking";
        state.streaming = false;
        emit();

        return;
    }

    const turnRows = rowsAfter.slice(userIndex + 1);
    const liveBlocks = live.generation?.message?.blocks ?? [];
    const items = itemsOf(
        turnRows,
        liveBlocks.length > 0 ? { kind: "assistant", blocks: liveBlocks } : null,
    );
    const replies = items.filter((item) => item.type === "reply");
    const answerText = replies
        .map((item) => item.blocks.map((each) => each.block.text).join("\n\n"))
        .filter((part) => part.trim() !== "")
        .join("\n\n");
    const speakingNow = liveBlocks.some(says);
    const lastReply = replies.at(-1);
    const errorText =
        lastReply?.entry?.stopReason === "error"
            ? (lastReply.entry.error ?? "The model request failed.")
            : null;
    const abortedReply = lastReply?.entry?.stopReason === "aborted";
    const lastItem = items.at(-1);
    let activity = "";

    if (approvals.length > 0) {
        activity = `Waiting for approval: ${approvals[0].tool}`;
    } else if (busy) {
        if (lastItem?.type === "activity") {
            const thinking =
                lastItem.steps.at(-1)?.streaming && lastItem.steps.at(-1).block.type === "thinking";

            activity = summarize(lastItem.steps, thinking);
        } else if (!speakingNow) {
            activity = "Thinking";
        }
    }

    state.answer = answerText;
    state.streaming =
        busy && (speakingNow || replies.some((item) => item.blocks.some((b) => b.growing)));
    state.activity = activity;
    state.error = errorText;
    state.aborted = abortedReply;

    const hasAssistant = turnRows.some((entry) => entry.kind === "assistant");
    const completed = hasAssistant && !busy && !stillQueued;

    if (completed && !turnComplete) {
        turnComplete = true;
        markPipSeen();

        if (
            prefs().assistantSpeak === true &&
            speechAvailable() &&
            errorText === null &&
            !abortedReply
        ) {
            const plain = markdownToSpeechText(answerText, 2000);

            if (plain !== "") {
                startSpeech(plain, expectedTurn);

                return;
            }
        }

        if (state.phase === "thinking") {
            state.phase = "done";
        }
    }

    emit();
}

store.subscribe((appState) => {
    if (state.phase === "closed") {
        return;
    }

    if (appState.server && !pipAvailable()) {
        closeAssistant();

        return;
    }

    if (state.phase === "no-hush" && moduleDictationAvailable()) {
        ensureWatchingPip();
        state.phase = "ready";
        emit();

        return;
    }

    if (state.phase === "ready" && !moduleDictationAvailable()) {
        state.phase = "no-hush";
        emit();

        return;
    }

    syncFromPipView(appState);
});

// ─── Global keyboard hooks (called by app.js) ────────────────────────────────

/** Handle Alt+Space or Alt+Shift+Space keydown. Returns true if Assistant mode consumed the key. */
export function handleAssistantKeyDown(event) {
    if (event.code !== "Space" || !event.altKey || event.ctrlKey || event.metaKey) {
        return false;
    }

    if (!assistantEnabled()) {
        return false;
    }

    if (!isAssistantOpen() && (store.state.sheet || store.state.launcher)) {
        return false;
    }

    event.preventDefault();

    if (!event.repeat) {
        startHold("key");
    }

    return true;
}

/** Handle Space or Alt release to finish a keyboard-initiated hold. */
export function handleAssistantKeyUp(event) {
    if (state.holdSource === "key" && (event.code === "Space" || event.key === "Alt")) {
        releaseHold("key");
    }
}

/** Release a keyboard hold if the browser window loses focus while held. */
export function handleAssistantBlur() {
    if (state.holdSource === "key") {
        releaseHold("key");
    }
}

// ─── Visual components ───────────────────────────────────────────────────────

const PHASE_LABELS = {
    "no-hush": "Local dictation needed",
    ready: "Assistant",
    listening: "Listening",
    transcribing: "Transcribing…",
    thinking: "Thinking",
    speaking: "Speaking",
    done: "PiP",
};

/** Smooth voice level with RAF interpolation while listening (honours reduced motion). */
function useVoiceOrb(phase) {
    const orbRef = useRef(null);

    useEffect(() => {
        const element = orbRef.current;

        if (!element) {
            return undefined;
        }

        if (phase !== "listening") {
            element.style.setProperty("--level", "0");

            return undefined;
        }

        if (motionLevel() === "reduced") {
            const apply = (value) => element.style.setProperty("--level", value.toFixed(3));

            apply(state.level);
            levelListeners.add(apply);

            return () => levelListeners.delete(apply);
        }

        let target = state.level;
        let current = 0;
        let frame = 0;

        const onLevel = (value) => {
            target = value;
        };

        levelListeners.add(onLevel);

        const step = () => {
            // Fast attack, smooth calm release.
            const rate = target > current ? 0.35 : 0.14;

            current += (target - current) * rate;
            target *= 0.96;
            element.style.setProperty("--level", current.toFixed(3));
            frame = requestAnimationFrame(step);
        };

        frame = requestAnimationFrame(step);

        return () => {
            cancelAnimationFrame(frame);
            levelListeners.delete(onLevel);
        };
    }, [phase]);

    return orbRef;
}

function VoiceOrb({ phase }) {
    const ref = useVoiceOrb(phase);

    return html`<div class=${`assistant-orb-wrap state-${phase}`} aria-hidden="true">
        <div class="assistant-orb" ref=${ref}>
            <span class="assistant-ring assistant-ring-outer"></span>
            <span class="assistant-ring assistant-ring-inner"></span>
            <span class="assistant-core">
                <span class="assistant-bars">
                    <span class="assistant-bar"></span>
                    <span class="assistant-bar"></span>
                    <span class="assistant-bar"></span>
                    <span class="assistant-bar"></span>
                    <span class="assistant-bar"></span>
                </span>
            </span>
        </div>
    </div>`;
}

const NO_HUSH_MESSAGE =
    "Assistant mode listens with Hush, the local dictation. Turn it on in Menu → Extensions.";

function AssistantOverlay({ snap, leaving }) {
    const stageRef = useRef(null);
    const answerRef = useRef(null);
    const holdRef = useRef(null);
    const extRef = useRef(null);
    const pinned = useRef(true);
    const {
        phase,
        settled,
        interim,
        prompt,
        answer,
        streaming,
        activity,
        error,
        aborted,
        approvals,
        pipId,
    } = snap;

    // Move focus into the overlay on open, and restore it cleanly on close.
    useLayoutEffect(() => {
        const target =
            phase === "no-hush"
                ? (extRef.current ?? stageRef.current)
                : phase === "ready"
                  ? (holdRef.current ?? stageRef.current)
                  : stageRef.current;

        target?.focus({ preventScroll: true });

        const returnTo = snap.returnTo;
        const stage = stageRef.current;

        return () => {
            const active = document.activeElement;

            if (
                returnTo instanceof HTMLElement &&
                returnTo.isConnected &&
                (active === null || active === document.body || stage?.contains(active)) &&
                !(touch && returnTo.matches("input, textarea, [contenteditable]"))
            ) {
                returnTo.focus({ preventScroll: true });
            }
        };
    }, [snap.openSeq]);

    // Auto-scroll answer as it streams unless the user scrolled up.
    useLayoutEffect(() => {
        const box = answerRef.current;

        if (box && pinned.current) {
            box.scrollTop = box.scrollHeight;
        }
    }, [answer, activity, error]);

    const onStageKeyDown = (event) => {
        if (event.key !== "Tab") {
            return;
        }

        const stage = stageRef.current;

        if (!stage) {
            return;
        }

        const focusable = [
            ...stage.querySelectorAll(
                'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
            ),
        ];

        if (focusable.length === 0) {
            return;
        }

        const first = focusable[0];
        const last = focusable.at(-1);

        if (
            event.shiftKey &&
            (document.activeElement === first || document.activeElement === stage)
        ) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };

    const openAnswerLink = (event) => {
        const anchor = event.target.closest?.("a[href]");
        const session = anchor ? pipSessionOf(anchor) : null;

        if (session === null) {
            return;
        }

        event.preventDefault();
        closeAssistant();
        navigate(session);
    };

    const onHoldPointerDown = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        startHold("pointer");
    };

    const onHoldPointerEnd = () => {
        releaseHold("pointer");
    };

    const onHoldKeyDown = (event) => {
        if ((event.key === " " || event.key === "Enter") && !event.altKey) {
            event.preventDefault();

            if (!event.repeat) {
                startHold("pointer");
            }
        }
    };

    const onHoldKeyUp = (event) => {
        if ((event.key === " " || event.key === "Enter") && !event.altKey) {
            event.preventDefault();
            releaseHold("pointer");
        }
    };

    const showAnswerCard = phase === "thinking" || phase === "speaking" || phase === "done";
    const statusLabel =
        phase === "thinking" && activity ? activity : (PHASE_LABELS[phase] ?? "Assistant");
    const listening = phase === "listening";
    const holding = listening && snap.holdSource === "pointer";

    return html`<div
        class=${`assistant-overlay ${leaving ? "leaving" : ""}`}
        data-part="assistant-overlay"
        data-state=${phase}
        onClick=${(event) => {
            if (event.target === event.currentTarget) {
                closeAssistant();
            }
        }}
    >
        <section
            class="assistant-stage"
            ref=${stageRef}
            tabIndex="-1"
            role="dialog"
            aria-modal="true"
            aria-label="Assistant mode"
            onKeyDown=${onStageKeyDown}
        >
            <header class="assistant-head">
                <span class="assistant-eyebrow" role="status" aria-live="polite">
                    ${phase === "thinking" && html`<${Spinner} hidden=${true} />`}
                    <span>${statusLabel}</span>
                </span>
                <button
                    type="button"
                    class="icon-button assistant-close"
                    aria-label="Close Assistant mode"
                    title="Close (Esc)"
                    onClick=${closeAssistant}
                >
                    <${Icon} name="close" size=${18} />
                </button>
            </header>

            <${VoiceOrb} phase=${phase} />

            ${
                phase === "no-hush"
                    ? html`<div class="assistant-card assistant-notice-card" role="status" aria-live="polite">
                          <p class="assistant-notice-text">${NO_HUSH_MESSAGE}</p>
                          <div class="assistant-notice-actions">
                              <button
                                  type="button"
                                  ref=${extRef}
                                  class="button primary"
                                  onClick=${() => {
                                      closeAssistant();
                                      openSheet({ type: "extensions" });
                                  }}
                              >
                                  Open Extensions
                              </button>
                          </div>
                      </div>`
                    : html`${
                          (phase === "listening" ||
                              phase === "transcribing" ||
                              phase === "ready") &&
                          html`<div class="assistant-transcript" aria-live="polite">
                              ${
                                  settled || interim
                                      ? html`<p class="assistant-words">
                                            ${settled && html`<span class="assistant-settled">${settled}</span>`}${settled && interim ? " " : ""}${
                                                interim &&
                                                html`<span class="assistant-interim">${interim}</span>`
                                            }
                                        </p>`
                                      : html`<p class="assistant-placeholder">
                                            ${
                                                phase === "listening"
                                                    ? "Speak now…"
                                                    : phase === "transcribing"
                                                      ? "Finishing…"
                                                      : "Press and hold below to talk to PiP"
                                            }
                                        </p>`
                              }
                          </div>`
                      }
                      ${
                          showAnswerCard &&
                          html`${prompt && html`<p class="assistant-prompt">${prompt}</p>`}
                          <div
                              class="assistant-card assistant-answer"
                              ref=${answerRef}
                              aria-live="polite"
                              onClick=${openAnswerLink}
                              onScroll=${(event) => {
                                  const box = event.currentTarget;

                                  pinned.current =
                                      box.scrollHeight - box.scrollTop - box.clientHeight < 48;
                              }}
                          >
                              ${
                                  answer.trim() !== ""
                                      ? html`<${Markdown}
                                            text=${linkPipSessions(answer)}
                                            cache=${!streaming}
                                            conversationId=${pipId}
                                        />`
                                      : error === null &&
                                        !aborted &&
                                        html`<div class="assistant-working">
                                            <${Spinner} hidden=${true} />
                                            <span>${activity || "Thinking"}</span>
                                        </div>`
                              }
                              ${aborted && html`<div class="assistant-meta muted">Stopped</div>`}
                              ${error !== null && html`<div class="assistant-error">${error}</div>`}
                              ${
                                  approvals.length > 0 &&
                                  html`<div class="assistant-approval" role="status">
                                      <${Icon} name="shield" size=${14} />
                                      <span>PiP waits for your approval: ${approvals[0].tool}</span>
                                  </div>`
                              }
                          </div>`
                      }
                      <div class="assistant-controls">
                          ${
                              phase === "speaking" &&
                              html`<button
                                  type="button"
                                  class="button assistant-stop"
                                  aria-label="Stop speaking"
                                  onClick=${stopSpeaking}
                              >
                                  <${Icon} name="stop" size=${15} />
                                  <span>Stop</span>
                              </button>`
                          }
                          <button
                              type="button"
                              ref=${holdRef}
                              class=${`assistant-hold ${listening ? "active" : ""} ${holding ? "pressed" : ""}`}
                              aria-pressed=${listening ? "true" : "false"}
                              disabled=${phase === "transcribing"}
                              onPointerDown=${onHoldPointerDown}
                              onPointerUp=${onHoldPointerEnd}
                              onPointerCancel=${onHoldPointerEnd}
                              onLostPointerCapture=${onHoldPointerEnd}
                              onKeyDown=${onHoldKeyDown}
                              onKeyUp=${onHoldKeyUp}
                              onContextMenu=${(event) => event.preventDefault()}
                          >
                              <${Icon} name="mic" size=${18} />
                              <span>
                                  ${
                                      listening
                                          ? "Release to send"
                                          : showAnswerCard
                                            ? "Hold to ask more"
                                            : "Hold to talk"
                                  }
                              </span>
                          </button>
                          ${
                              showAnswerCard &&
                              html`<button
                                  type="button"
                                  class="button ghost small assistant-open-pip"
                                  onClick=${() => {
                                      closeAssistant();
                                      openPip();
                                  }}
                              >
                                  Open in PiP
                              </button>`
                          }
                      </div>
                      ${
                          !touch &&
                          html`<p class="assistant-hint">
                              Hold <kbd>Alt</kbd>+<kbd>Space</kbd> or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> · <kbd>Esc</kbd> to close
                          </p>`
                      }`
            }
        </section>
    </div>`;
}

/** Mounted once in App: draws Assistant mode over everything when open, kept briefly to fade out. */
export function AssistantHost() {
    const [snap, setSnap] = useState(() => ({ ...state }));

    useEffect(() => {
        listeners.add(setSnap);

        return () => listeners.delete(setSnap);
    }, []);

    const open = snap.phase !== "closed";
    const [kept, leaving] = usePresence(open ? snap : null, 180);

    useBack(open, closeAssistant);

    if (!kept) {
        return null;
    }

    return html`<${AssistantOverlay} snap=${open ? snap : kept} leaving=${leaving} />`;
}
