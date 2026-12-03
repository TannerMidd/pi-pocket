// Assistant mode state machine: local-only dictation (Hush), PiP turn matching, optional spoken replies, and global
// shortcut / hold-release safeguards. Leaf module (no Preact or view dependency; never creates import cycles).
import { registerAssistantHold } from "./assistant-hold.js";
import {
    clearSavedPipDraft,
    markPipSeen,
    pipAvailable,
    savePipDraft,
    sendToPip,
    waitForPipView,
    watchPip,
} from "./pip.js";
import { markdownToSpeechText, speechAvailable, speechProvider, unlockSpeech } from "./speech.js";
import { api, closeSheet, isRow, notify, store } from "./store.js";
import { prefs } from "./theme.js";
import { itemsOf, says, summarize } from "./turns.js";
import { dictationErrorText, moduleDictationAvailable, startModuleDictation } from "./voice.js";

/** Maximum continuous hold-to-talk duration before auto-releasing and sending. */
const MAX_HOLD_MS = 60_000;
/** How long `sendTurn` waits for PiP's live view before giving up on anchoring (never anchors at 0). */
const VIEW_WAIT_MS = 2500;
const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

const listeners = new Set();
const levelListeners = new Set();
const outputLevelListeners = new Set();

const state = {
    /** "closed" | "no-hush" | "ready" | "listening" | "transcribing" | "thinking" | "speaking" | "done" | "error" */
    phase: "closed",
    /** Incremented each time the overlay opens from closed, for fresh focus management. */
    openSeq: 0,
    /** Incremented when a new voice turn begins, so word entrance animations reset cleanly between turns. */
    turnId: 0,
    /** Element that held focus before Assistant mode opened. */
    returnTo: null,
    /** Live settled transcript words while listening/transcribing. */
    settled: "",
    /** Live interim transcript words while listening. */
    interim: "",
    /** Last sent (or failed-to-send) user prompt. */
    prompt: "",
    /** PiP's answer markdown (streaming or complete). */
    answer: "",
    /** Whether PiP is still streaming the answer. */
    streaming: false,
    /** Compact status while PiP runs tools or thinks. */
    activity: "",
    /** Quiet summary of what PiP did once the answer arrives (e.g. "Read git log · 2.4 s"). */
    activityDone: "",
    /** Error message if sending or PiP's reply failed. */
    error: null,
    /** True if PiP's reply was aborted. */
    aborted: false,
    /** True when the prompt was sent to PiP but its live view never arrived in time to anchor. */
    viewUnavailable: false,
    /** True while a prompt is in flight between dictation end and `sendToPip` finishing. */
    sending: false,
    /** Pending approvals in PiP's view. */
    approvals: [],
    /** PiP's conversation id for Markdown links and images. */
    pipId: null,
    /** Whether the current hold came from the keyboard or pointer/button. */
    holdSource: null,
    /** Screen-reader announcement for discrete state changes (never interim words or streaming chunks). */
    stateAnnouncement: "",
    /** Screen-reader announcement for the finished answer, populated once on completion. */
    answerAnnouncement: "",
    /** True when the spoken reply was blocked (a phone needs a tap for sound): the view offers "Play reply". */
    canReplay: false,
};

let lastSnapshot = { ...state };
let voiceLevel = 0;
let outputLevel = 0;
let outputLevelActive = false;
let activeDictation = null;
let dictationSeq = 0;
let dictationHadError = false;
let holdTimer = null;
let speechController = null;
let unwatchPip = null;
let lastPipView = store.state.pipView;
let turnSeq = 0;
/** Entry id in `pipView.order` captured right before sending; `null` when unanchored (never falls back to 0). */
let turnAnchorId = null;
/** The server's id of this request's message: its inbox item carries it while it waits. */
let turnSubmission = null;
/** The entry this request's message became, from the server (`placedEntry`): the reply is the rows after it. */
let turnEntryId = null;
/** Whether a lookup of `turnEntryId` is on its way, and the timer of the next one. */
let turnLookupBusy = false;
let turnLookupTimer = null;
let turnPipId = null;
let turnPrepared = false;
let turnAckSpoken = false;
let turnAckReplyCount = 0;
let turnSpeechStopped = false;
let pendingFinalSpeech = null;
let turnComplete = false;
let turnStartedAt = 0;
let turnActivities = [];
let turnDoneCaptured = false;
let turnPrevEndedAt = undefined;
/** Debounced `pip` event wait: mark a just-finished Assistant turn seen once `#scheduleSessions` delivers `endedAt`. */
let pendingPipSeen = null;
let sending = false;
/** True when the current hold opened Assistant mode directly from closed, so cancelling closes it again. */
let openedByHold = false;

/**
 * Format the quiet summary line shown above a streaming or completed answer.
 * With tool activity, keeps the "Read git log · checked CI · 2.4 s" form; with no tool activity, shows
 * "Thought for 1.5 s" (or empty under 0.2 s) rather than a bare duration.
 */
export function formatActivityDone(activities, elapsedSeconds) {
    const clean = (activities ?? [])
        .map((item) => String(item ?? "").trim())
        .filter((item) => item !== "" && item !== "Thinking" && item !== "Thought");

    if (clean.length === 0) {
        return elapsedSeconds >= 0.2 ? `Thought for ${elapsedSeconds.toFixed(1)} s` : "";
    }

    const parts = [...clean];

    if (elapsedSeconds >= 0.2) {
        parts.push(`${elapsedSeconds.toFixed(1)} s`);
    }

    return parts.join(" · ");
}

function sameApprovals(a, b) {
    if (a === b) {
        return true;
    }

    if (a.length !== b.length) {
        return false;
    }

    for (let index = 0; index < a.length; index++) {
        if (
            a[index] !== b[index] &&
            (a[index]?.id !== b[index]?.id || a[index]?.tool !== b[index]?.tool)
        ) {
            return false;
        }
    }

    return true;
}

function sameSnapshot(a, b) {
    return (
        a.phase === b.phase &&
        a.openSeq === b.openSeq &&
        a.turnId === b.turnId &&
        a.returnTo === b.returnTo &&
        a.settled === b.settled &&
        a.interim === b.interim &&
        a.prompt === b.prompt &&
        a.answer === b.answer &&
        a.streaming === b.streaming &&
        a.activity === b.activity &&
        a.activityDone === b.activityDone &&
        a.error === b.error &&
        a.aborted === b.aborted &&
        a.viewUnavailable === b.viewUnavailable &&
        a.sending === b.sending &&
        a.pipId === b.pipId &&
        a.holdSource === b.holdSource &&
        a.stateAnnouncement === b.stateAnnouncement &&
        a.answerAnnouncement === b.answerAnnouncement &&
        a.canReplay === b.canReplay &&
        sameApprovals(a.approvals, b.approvals)
    );
}

/** Phases in which the screen must stay on: a phone that sleeps freezes the page, and the reply is never heard. */
const AWAKE_PHASES = new Set(["listening", "transcribing", "thinking", "speaking"]);
let wakeLock = null;
let wakeLockPending = false;

/** Hold a screen wake lock while assistant mode works, where the browser has the Screen Wake Lock API. */
function syncWakeLock() {
    const want =
        AWAKE_PHASES.has(state.phase) && typeof document !== "undefined" && !document.hidden;

    if (want && wakeLock === null && !wakeLockPending && navigator.wakeLock?.request) {
        wakeLockPending = true;
        navigator.wakeLock
            .request("screen")
            .then((lock) => {
                wakeLockPending = false;

                if (!AWAKE_PHASES.has(state.phase)) {
                    lock.release().catch(() => {});

                    return;
                }

                wakeLock = lock;
                lock.addEventListener("release", () => {
                    if (wakeLock === lock) {
                        wakeLock = null;
                    }
                });
            })
            .catch(() => {
                wakeLockPending = false;
            });
    } else if (!AWAKE_PHASES.has(state.phase) && wakeLock !== null) {
        const lock = wakeLock;

        wakeLock = null;
        lock.release().catch(() => {});
    }
}

/** The last reply that could not be spoken because the browser blocked sound. */
let replayText = null;

/** Speak the blocked reply again, from the person's tap: the tap is what unlocks sound on a phone. */
export function replaySpokenReply() {
    if (replayText === null || state.phase !== "done") {
        return;
    }

    const text = replayText;

    replayText = null;
    state.canReplay = false;
    unlockSpeech();
    startSpeech(text, turnSeq, "final");
}

function emit() {
    syncWakeLock();

    if (sameSnapshot(lastSnapshot, state)) {
        return;
    }

    lastSnapshot = { ...state };

    for (const listener of listeners) {
        listener(lastSnapshot);
    }
}

function setLevel(next) {
    voiceLevel = next;

    for (const listener of levelListeners) {
        listener(next);
    }
}

function setOutputLevel(next, active) {
    outputLevel = next;
    outputLevelActive = active;

    for (const listener of outputLevelListeners) {
        listener(next, active);
    }
}

/** Current immutable state snapshot for the view. */
export const getAssistantState = () => lastSnapshot;

/** Current normalized voice level (0..1) while listening. */
export const getVoiceLevel = () => voiceLevel;

/** Current normalized spoken output level (0..1) while speaking. */
export const getOutputLevel = () => outputLevel;

/** Whether the active speech provider has reported real output levels via `onlevel`. */
export const hasOutputLevel = () => outputLevelActive;

/** Subscribe to Assistant mode state snapshots (emits only when rendered state actually changes). */
export function subscribeAssistant(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

/** Subscribe to high-frequency voice level updates without re-rendering the overlay. */
export function subscribeVoiceLevel(listener) {
    levelListeners.add(listener);

    return () => levelListeners.delete(listener);
}

/** Subscribe to high-frequency spoken output level updates without re-rendering the overlay. */
export function subscribeOutputLevel(listener) {
    outputLevelListeners.add(listener);

    return () => outputLevelListeners.delete(listener);
}

function clearHoldTimer() {
    if (holdTimer !== null) {
        clearTimeout(holdTimer);
        holdTimer = null;
    }
}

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
    pendingFinalSpeech = null;

    if (speechController !== null) {
        const controller = speechController;

        speechController = null;
        controller.abort();
    }

    setOutputLevel(0, false);
}

function abortDictation() {
    clearHoldTimer();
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
    state.activityDone = "";
    state.error = null;
    state.aborted = false;
    state.viewUnavailable = false;
    state.sending = false;
    state.approvals = [];
    state.answerAnnouncement = "";
    state.canReplay = false;
    replayText = null;
    sending = false;
    turnAnchorId = null;
    clearTurnMessage();
    turnPipId = null;
    turnPrepared = false;
    turnAckSpoken = false;
    turnAckReplyCount = 0;
    turnSpeechStopped = false;
    pendingFinalSpeech = null;
    turnComplete = false;
    turnStartedAt = 0;
    turnActivities = [];
    turnDoneCaptured = false;
    turnPrevEndedAt = undefined;
}

function openOverlayBase() {
    if (state.phase === "closed") {
        const active = document.activeElement;

        state.returnTo =
            active instanceof HTMLElement &&
            !active.closest(".assistant-overlay, .launcher-overlay")
                ? active
                : null;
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
    openedByHold = false;
    abortDictation();
    abortSpeech();
    stopWatchingPip();
    state.phase = "closed";
    state.settled = "";
    state.interim = "";
    state.stateAnnouncement = "";
    state.canReplay = false;
    replayText = null;
    resetTurnDisplay();
    emit();
}

/** Stop spoken reply playback while keeping the overlay and answer visible. Stops both acknowledgement and final reply. */
export function stopSpeaking() {
    turnSpeechStopped = true;
    abortSpeech();

    if (state.phase === "speaking") {
        if (turnComplete) {
            state.phase = "done";
            state.stateAnnouncement = "";
            setFinishedAnswerAnnouncement();
        } else {
            state.phase = "thinking";
            state.stateAnnouncement = state.activity || "Thinking";
        }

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
    openedByHold = false;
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
        state.stateAnnouncement =
            "Local dictation needed. Assistant mode listens with Hush. Turn it on in Menu, Extensions.";
        emit();

        return;
    }

    ensureWatchingPip();
    state.phase = "ready";
    state.stateAnnouncement = "Assistant mode ready.";
    emit();
}

/** Begin a hold-to-talk dictation (from keyboard shortcut or press-and-hold button). */
export function startHold(source) {
    if (!pipAvailable()) {
        return false;
    }

    unlockSpeech();
    warmSpeech();

    // Never abort a dictation that is still listening, settling ("transcribing"), or being sent to PiP.
    if (state.phase === "listening" || state.phase === "transcribing" || sending) {
        return true;
    }

    const wasClosed = state.phase === "closed";

    openOverlayBase();

    if (!moduleDictationAvailable()) {
        openedByHold = false;
        abortDictation();
        abortSpeech();
        stopWatchingPip();
        state.phase = "no-hush";
        state.holdSource = null;
        state.stateAnnouncement =
            "Local dictation needed. Assistant mode listens with Hush. Turn it on in Menu, Extensions.";
        emit();

        return true;
    }

    openedByHold = wasClosed;
    ensureWatchingPip();
    abortSpeech();
    abortDictation();
    turnSeq++;
    state.turnId++;
    resetTurnDisplay();
    state.canReplay = false;
    replayText = null;

    const myDictation = ++dictationSeq;

    dictationHadError = false;
    state.settled = "";
    state.interim = "";
    state.phase = "listening";
    state.holdSource = source;
    state.stateAnnouncement = "Listening";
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

            if (event?.error === "aborted" || event?.error === "no-speech") {
                return;
            }

            dictationHadError = true;
            notify("error", dictationErrorText(event));
        },
        onEnd({ text, aborted }) {
            if (myDictation !== dictationSeq || aborted || state.phase === "closed") {
                return;
            }

            clearHoldTimer();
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

            if (dictationHadError) {
                // The words may be cut off: keep them for review, and let Retry send them.
                savePipDraft(finalText);
                state.prompt = finalText;
                state.settled = "";
                state.interim = "";
                state.phase = "error";
                state.activity = "";
                state.error = "Dictation failed. Your words are saved in PiP's box.";
                state.stateAnnouncement = state.error;
                emit();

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
    holdTimer = setTimeout(() => {
        holdTimer = null;

        if (myDictation === dictationSeq && state.phase === "listening") {
            notify("info", "Reached the 60-second limit; sending.");
            releaseHold();
        }
    }, MAX_HOLD_MS);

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

    clearHoldTimer();
    state.holdSource = null;
    state.phase = "transcribing";
    state.stateAnnouncement = "Transcribing";
    setLevel(0);
    emit();
    activeDictation?.stop(false);
}

/** Cancel an active hold-to-talk session without sending. Closes the overlay if the hold opened it directly. */
export function cancelHold(source) {
    if (state.phase !== "listening") {
        return;
    }

    if (source && state.holdSource !== source) {
        return;
    }

    if (openedByHold) {
        closeAssistant();

        return;
    }

    abortDictation();
    state.settled = "";
    state.interim = "";
    state.phase = "ready";
    state.stateAnnouncement = "Cancelled";
    emit();
}

/** Retry sending the preserved prompt after a failed send. */
export function retrySend() {
    if (sending || state.phase !== "error") {
        return;
    }

    const text = state.prompt.trim();

    if (text === "") {
        return;
    }

    void sendTurn(text, { retrying: true });
}

function setFinishedAnswerAnnouncement() {
    if (state.answerAnnouncement !== "") {
        return;
    }

    if (state.error !== null) {
        state.answerAnnouncement = state.error;
    } else if (state.aborted) {
        state.answerAnnouncement = "Stopped";
    } else if (state.viewUnavailable) {
        state.answerAnnouncement = "Sent to PiP. Open PiP to follow the reply.";
    } else {
        const plain = markdownToSpeechText(state.answer, 2000);

        if (plain !== "") {
            state.answerAnnouncement = plain;
        }
    }
}

/** What assistant mode says at once, before PiP has written a word: a model can take many seconds to start. */
const INSTANT_ACKNOWLEDGEMENTS = [
    "One moment.",
    "Right away.",
    "Let me see.",
    "On it.",
    "Just a moment.",
];
let lastInstantAcknowledgement = -1;

/** Speak a short acknowledgement the moment a request is sent, when spoken replies are on. */
function speakInstantAcknowledgement(myTurn) {
    if (prefs().assistantSpeak !== true || !speechAvailable()) {
        return;
    }

    let index = Math.floor(Math.random() * INSTANT_ACKNOWLEDGEMENTS.length);

    if (index === lastInstantAcknowledgement) {
        index = (index + 1) % INSTANT_ACKNOWLEDGEMENTS.length;
    }

    lastInstantAcknowledgement = index;
    startSpeech(INSTANT_ACKNOWLEDGEMENTS[index], myTurn, "ack");
}

/** Load the voice while the person still speaks, so the acknowledgement plays as soon as they let go. */
function warmSpeech() {
    if (prefs().assistantSpeak !== true || !speechAvailable()) {
        return;
    }

    try {
        speechProvider()?.prepare?.("");
    } catch (error) {
        console.error("Speech warm-up failed", error);
    }
}

async function sendTurn(text, { retrying = false } = {}) {
    const myTurn = ++turnSeq;

    openedByHold = false;
    sending = true;
    state.sending = true;
    state.phase = "thinking";
    state.prompt = text;
    state.settled = "";
    state.interim = "";
    state.answer = "";
    state.streaming = false;
    state.activity = "Thinking";
    state.activityDone = "";
    state.error = null;
    state.aborted = false;
    state.viewUnavailable = false;
    state.approvals = [];
    state.stateAnnouncement = "Thinking";
    state.answerAnnouncement = "";
    state.canReplay = false;
    replayText = null;
    turnAnchorId = null;
    clearTurnMessage();
    turnPipId = null;
    turnPrepared = false;
    turnAckSpoken = false;
    turnAckReplyCount = 0;
    turnSpeechStopped = false;
    pendingFinalSpeech = null;
    turnComplete = false;
    turnStartedAt = Date.now();
    turnActivities = [];
    turnDoneCaptured = false;
    turnPrevEndedAt = undefined;
    pendingPipSeen = null;
    emit();
    speakInstantAcknowledgement(myTurn);

    const ready = await waitForPipView(VIEW_WAIT_MS);

    if (state.phase === "closed" || turnSeq !== myTurn) {
        if (turnSeq === myTurn) {
            sending = false;
            state.sending = false;
        }

        return;
    }

    // Never anchor at 0 when the view is not ready: only capture an anchor from a genuinely loaded view.
    if (ready) {
        turnAnchorId = store.state.pipView.order.at(-1) ?? 0;
    }

    turnPrevEndedAt = store.state.pip?.endedAt;
    const sent = await sendToPip(text, { retry: retrying });

    if (state.phase === "closed" || turnSeq !== myTurn) {
        if (turnSeq === myTurn) {
            sending = false;
            state.sending = false;
        }

        return;
    }

    sending = false;
    state.sending = false;

    if (!sent.ok) {
        // Keep the spoken words in the overlay and in PiP's box so nothing is lost.
        savePipDraft(text);
        state.phase = "error";
        state.activity = "";
        state.error = "Could not send to PiP. Your words are saved in PiP's box.";
        state.stateAnnouncement = state.error;
        emit();

        return;
    }

    if (retrying) {
        clearSavedPipDraft(text);
    }

    turnPipId = sent.id;
    turnSubmission = sent.submission ?? null;
    state.pipId = sent.id;

    if (!ready) {
        // Sent to PiP without a live view anchor: never scan history or speak old replies.
        state.viewUnavailable = true;
        state.activity = "";
        state.phase = "done";
        state.stateAnnouncement = "";
        setFinishedAnswerAnnouncement();
        emit();

        return;
    }

    lastPipView = store.state.pipView;
    syncFromPipView(store.state, myTurn);
}

function startSpeech(plainText, myTurn, kind = "final") {
    const provider = speechProvider();

    if (!provider) {
        if (turnComplete) {
            state.phase = "done";
            state.stateAnnouncement = "";
            setFinishedAnswerAnnouncement();
            emit();
        }

        return;
    }

    abortSpeech();
    const controller = new AbortController();

    speechController = controller;
    setOutputLevel(0, false);
    state.phase = "speaking";
    state.stateAnnouncement = "Speaking";
    emit();

    const onlevel = (raw) => {
        if (speechController !== controller || state.phase !== "speaking") {
            return;
        }

        const value = Number(raw);

        if (!Number.isFinite(value)) {
            return;
        }

        setOutputLevel(Math.max(0, Math.min(1, value)), true);
    };

    Promise.resolve()
        .then(() => provider.speak(plainText, { signal: controller.signal, onlevel }))
        .then(
            () => {
                if (speechController === controller) {
                    speechController = null;
                    setOutputLevel(0, false);

                    if (state.phase === "speaking" && turnSeq === myTurn) {
                        if (kind === "ack" && !turnSpeechStopped) {
                            const next = pendingFinalSpeech;

                            pendingFinalSpeech = null;

                            if (next) {
                                startSpeech(next, myTurn, "final");

                                return;
                            }

                            if (!turnComplete) {
                                state.phase = "thinking";
                                state.stateAnnouncement = state.activity || "Thinking";
                                emit();

                                return;
                            }
                        }

                        state.phase = "done";
                        state.stateAnnouncement = "";
                        setFinishedAnswerAnnouncement();
                        emit();
                    }
                }
            },
            (error) => {
                const wasAborted = controller.signal.aborted || error?.name === "AbortError";
                const blocked = !wasAborted && /allow sound/i.test(error?.message ?? "");
                // A phone blocked the sound: keep the reply to play from a tap, rather than lose it.
                const replay = !blocked ? null : kind === "final" ? plainText : pendingFinalSpeech;

                if (speechController === controller) {
                    speechController = null;
                    pendingFinalSpeech = null;
                    setOutputLevel(0, false);

                    if (state.phase === "speaking" && turnSeq === myTurn) {
                        if (kind === "ack" && !turnComplete) {
                            state.phase = "thinking";
                            state.stateAnnouncement = state.activity || "Thinking";
                            emit();
                        } else {
                            state.phase = "done";
                            state.stateAnnouncement = "";
                            setFinishedAnswerAnnouncement();
                            emit();
                        }
                    }
                }

                if (replay && turnSeq === myTurn) {
                    replayText = replay;
                    state.canReplay = true;
                    emit();
                } else if (!wasAborted && !blocked && kind !== "ack") {
                    notify("error", `Spoken reply failed: ${error?.message ?? error}`);
                }
            },
        );
}

function clearTurnMessage() {
    turnSubmission = null;
    turnEntryId = null;
    turnLookupBusy = false;
    clearTimeout(turnLookupTimer);
    turnLookupTimer = null;
}

/** How long to wait before asking again where this request's message went, while it is not in PiP's queue. */
const LOOKUP_RETRY_MS = 400;

/**
 * Ask the server which entry this request's message became. The stored words can differ from those sent (a hidden
 * value, a slash command), so the message is found by its id, never by its text.
 */
function lookUpTurnEntry(myTurn) {
    if (turnLookupBusy || turnLookupTimer !== null || turnSubmission === null) {
        return;
    }

    const pipId = turnPipId;
    const submission = turnSubmission;

    turnLookupBusy = true;
    api(`c/${pipId}/submission/${submission}`)
        .then(
            (found) => found?.entry,
            // A 404: the message is gone, or this server cannot say. Nothing to look for again.
            (error) => (error?.status === 404 ? null : undefined),
        )
        .then((entry) => {
            if (turnSeq !== myTurn || turnSubmission !== submission) {
                return;
            }

            turnLookupBusy = false;

            if (entry === null) {
                turnSubmission = null;

                return;
            }

            if (typeof entry === "number") {
                turnEntryId = entry;
                syncFromPipView(store.state, myTurn);

                return;
            }

            // Not placed yet: look again soon, as PiP takes it in.
            turnLookupTimer = setTimeout(() => {
                turnLookupTimer = null;

                if (turnSeq === myTurn && turnEntryId === null) {
                    syncFromPipView(store.state, myTurn);
                }
            }, LOOKUP_RETRY_MS);
        });
}

function syncFromPipView(appState, expectedTurn = turnSeq) {
    if (
        turnPipId === null ||
        turnAnchorId === null ||
        expectedTurn !== turnSeq ||
        turnComplete ||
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
    const live = view.live ?? { busy: false };
    const busy = live.busy === true;
    const approvals = view.approvals ?? [];
    // While this request's message waits in PiP's queue, it has no entry yet.
    const queued = (view.inbox ?? []).some((item) => item.id === turnSubmission);
    const userIndex =
        turnEntryId === null ? -1 : rowsAfter.findIndex((entry) => entry.id === turnEntryId);

    if (userIndex === -1 && !queued && turnEntryId === null) {
        lookUpTurnEntry(expectedTurn);
    }

    state.approvals = approvals;
    state.pipId = turnPipId;

    if (userIndex === -1) {
        state.answer = "";
        state.streaming = false;
        state.activity = approvals.length > 0 ? "Needs approval" : "Thinking";
        emit();

        return;
    }

    // Only include rows after this request's user entry and before the next user entry of any kind: a report, a
    // scheduled message, or a webhook starts a turn of its own, and PiP's reply to it is not this answer.
    const afterUser = rowsAfter.slice(userIndex + 1);
    const nextPersonOffset = afterUser.findIndex((entry) => entry.kind === "user");
    const hasNextPerson = nextPersonOffset !== -1;
    const turnRows = hasNextPerson ? afterUser.slice(0, nextPersonOffset) : afterUser;
    const liveBlocks = hasNextPerson ? [] : (live.generation?.message?.blocks ?? []);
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

    if (approvals.length > 0 && !hasNextPerson) {
        activity = `Waiting for approval: ${approvals[0].tool}`;
    } else if (busy && !hasNextPerson) {
        if (lastItem?.type === "activity") {
            const thinking =
                lastItem.steps.at(-1)?.streaming && lastItem.steps.at(-1).block.type === "thinking";

            activity = summarize(lastItem.steps, thinking);
        } else if (!speakingNow) {
            activity = "Thinking";
        }
    }

    if (
        activity &&
        activity !== "Thinking" &&
        activity !== "Thought" &&
        !activity.startsWith("Waiting for approval") &&
        !turnActivities.includes(activity) &&
        turnActivities.length < 3
    ) {
        turnActivities.push(activity);
    }

    const hasAssistant = turnRows.some((entry) => entry.kind === "assistant");
    const completed = hasAssistant && (hasNextPerson || (!busy && !queued));

    if (!turnDoneCaptured && (answerText.trim() !== "" || completed)) {
        turnDoneCaptured = true;
        const elapsed = turnStartedAt > 0 ? (Date.now() - turnStartedAt) / 1000 : 0;

        if (turnActivities.length === 0) {
            const toolSteps = items
                .filter((item) => item.type === "activity")
                .flatMap((item) => item.steps)
                .filter((step) => step.block.type !== "thinking");

            if (toolSteps.length > 0) {
                turnActivities.push(summarize(toolSteps, false));
            }
        }

        state.activityDone = formatActivityDone(turnActivities, elapsed);
    }

    state.answer = answerText;
    state.streaming =
        !hasNextPerson &&
        busy &&
        (speakingNow || replies.some((item) => item.blocks.some((b) => b.growing)));
    state.activity = activity;
    state.error = errorText;
    state.aborted = abortedReply;

    // When PiP opens a tool-using turn with a short acknowledgement sentence and moves on to tools, speak that first
    // reply block at once so the user hears feedback while PiP works.
    const firstReplyIndex = items.findIndex((item) => item.type === "reply");
    const firstReply = firstReplyIndex >= 0 ? items[firstReplyIndex] : null;
    const firstReplyComplete =
        firstReply !== null &&
        firstReply.blocks.length > 0 &&
        firstReply.blocks.every((block) => !block.growing);
    const movedToTools =
        firstReplyIndex >= 0 &&
        (firstReply?.entry?.stopReason === "toolUse" ||
            items
                .slice(firstReplyIndex + 1)
                .some(
                    (item) =>
                        item.type === "inline" ||
                        (item.type === "activity" &&
                            item.steps.some((step) => step.block.type === "toolCall")),
                ));

    if (
        !turnAckSpoken &&
        !turnSpeechStopped &&
        !turnComplete &&
        !completed &&
        firstReplyComplete &&
        movedToTools &&
        prefs().assistantSpeak === true &&
        speechAvailable() &&
        errorText === null &&
        !abortedReply
    ) {
        const ackRaw = firstReply.blocks.map((each) => each.block.text).join("\n\n");
        const ackPlain = markdownToSpeechText(ackRaw, 2000);

        if (ackPlain !== "") {
            turnAckSpoken = true;
            turnAckReplyCount = 1;
            turnPrepared = true;
            startSpeech(ackPlain, expectedTurn, "ack");

            return;
        }
    }

    // Warm up a server-backed speech provider once when PiP's answer first starts streaming.
    if (
        !turnPrepared &&
        !turnComplete &&
        !completed &&
        prefs().assistantSpeak === true &&
        speechAvailable() &&
        errorText === null &&
        !abortedReply &&
        answerText.trim() !== ""
    ) {
        const preview = markdownToSpeechText(answerText, 2000);

        if (preview !== "") {
            turnPrepared = true;
            const provider = speechProvider();

            if (typeof provider?.prepare === "function") {
                try {
                    provider.prepare(preview);
                } catch (error) {
                    console.error("Speech prepare failed", error);
                }
            }
        }
    }

    if (completed && !turnComplete) {
        turnComplete = true;

        if (!hasNextPerson) {
            const pip = appState.pip;
            const endedNow =
                pip?.id === turnPipId &&
                !pip.busy &&
                pip.endedAt !== undefined &&
                pip.endedAt !== turnPrevEndedAt;

            markPipSeen();

            if (!endedNow) {
                pendingPipSeen = {
                    pipId: turnPipId,
                    prevEndedAt: turnPrevEndedAt,
                    completedAt: Date.now(),
                };
            }
        }

        if (
            !turnSpeechStopped &&
            prefs().assistantSpeak === true &&
            speechAvailable() &&
            errorText === null &&
            !abortedReply
        ) {
            const unspokenReplies = turnAckSpoken ? replies.slice(turnAckReplyCount) : replies;
            const unspokenText = unspokenReplies
                .map((item) => item.blocks.map((each) => each.block.text).join("\n\n"))
                .filter((part) => part.trim() !== "")
                .join("\n\n");
            const plain = markdownToSpeechText(unspokenText, 2000);

            if (plain !== "") {
                if (speechController !== null) {
                    pendingFinalSpeech = plain;
                    const provider = speechProvider();

                    if (typeof provider?.prepare === "function") {
                        try {
                            provider.prepare(plain, { prefetch: true });
                        } catch (error) {
                            console.error("Speech prefetch failed", error);
                        }
                    }

                    emit();

                    return;
                }

                startSpeech(plain, expectedTurn, "final");

                return;
            }

            // Nothing new after the acknowledgement: let an in-flight acknowledgement finish and transition to done.
            if (speechController !== null) {
                emit();

                return;
            }
        }

        if (state.phase === "thinking") {
            state.phase = "done";
            state.stateAnnouncement = "";
        }

        setFinishedAnswerAnnouncement();
    }

    emit();
}

store.subscribe((appState) => {
    if (pendingPipSeen !== null) {
        if (Date.now() - pendingPipSeen.completedAt > 5000) {
            pendingPipSeen = null;
        } else if (
            appState.pip?.id === pendingPipSeen.pipId &&
            !appState.pip.busy &&
            appState.pip.endedAt !== undefined &&
            appState.pip.endedAt !== pendingPipSeen.prevEndedAt
        ) {
            pendingPipSeen = null;
            markPipSeen();
        }
    }

    if (state.phase === "closed") {
        lastPipView = appState.pipView;

        return;
    }

    if (appState.server && !pipAvailable()) {
        lastPipView = appState.pipView;
        closeAssistant();

        return;
    }

    if (state.phase === "no-hush" && moduleDictationAvailable()) {
        ensureWatchingPip();
        state.phase = "ready";
        state.stateAnnouncement = "Assistant mode ready.";
        emit();
    } else if (state.phase === "ready" && !moduleDictationAvailable()) {
        state.phase = "no-hush";
        state.stateAnnouncement =
            "Local dictation needed. Assistant mode listens with Hush. Turn it on in Menu, Extensions.";
        emit();
    }

    if (appState.pipView === lastPipView) {
        return;
    }

    lastPipView = appState.pipView;
    syncFromPipView(appState);
});

if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
        if (document.hidden && state.phase === "listening") {
            releaseHold();
        }

        // The browser drops the wake lock when the page hides: take it again on return.
        syncWakeLock();
    });
}

// ─── Global keyboard hooks (called by app.js) ────────────────────────────────

/**
 * Whether the Alt/Option modifier for Assistant mode is active on `event`.
 * On Apple platforms, Chromium and Safari map Option to `altKey: true` with `AltGraph: false`, while Firefox
 * (`widget/cocoa/nsCocoaUtils.mm`) sets both `altKey: true` and `AltGraph: true` for Option; accept either on Apple
 * while continuing to exclude `AltGraph` (AltGr) on Windows/Linux layouts.
 */
function assistantAltActive(event, apple = APPLE) {
    const altGraph = Boolean(event.getModifierState?.("AltGraph"));

    if (apple) {
        return Boolean(event.altKey || altGraph);
    }

    return Boolean(event.altKey) && !altGraph;
}

/**
 * True when a keydown event matches Assistant mode's hold-to-talk shortcut:
 * Alt+Space / Alt+Shift+Space on Windows & Linux (excluding AltGr), or Option+Space / Option+Shift+Space on macOS
 * (including Firefox's `AltGraph` flag and NBSP `key` value).
 */
export function isAssistantShortcut(event, apple = APPLE) {
    return (
        event.code === "Space" &&
        !event.ctrlKey &&
        !event.metaKey &&
        assistantAltActive(event, apple)
    );
}

/**
 * Handle Alt+Space or Alt+Shift+Space keydown everywhere (including text fields, sheets, launcher, and macOS
 * Option+Space). Also treats any later key event without Alt/Option as release if a keyboard keyup was lost.
 */
export function handleAssistantKeyDown(event) {
    if (state.holdSource === "key" && !assistantAltActive(event)) {
        releaseHold("key");

        return false;
    }

    if (!isAssistantShortcut(event)) {
        if (event.code === "Space" && (event.altKey || event.getModifierState?.("AltGraph"))) {
            const reason = event.ctrlKey
                ? "ctrlKey held"
                : event.metaKey
                  ? "metaKey held"
                  : "AltGraph on non-Apple platform";

            console.debug("Assistant shortcut ignored:", reason, {
                key: event.key,
                code: event.code,
                altKey: event.altKey,
                shiftKey: event.shiftKey,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                altGraph: Boolean(event.getModifierState?.("AltGraph")),
            });
        }

        return false;
    }

    if (!pipAvailable()) {
        console.debug("Assistant shortcut ignored: PiP is unavailable.");

        return false;
    }

    if (prefs().assistantMode === false) {
        console.debug("Assistant shortcut ignored: disabled in App settings.");

        return false;
    }

    event.preventDefault();

    if (!event.repeat) {
        startHold("key");
    }

    return true;
}

/** Handle Space, Alt/Option, or any non-Alt keyup to finish a keyboard-initiated hold. */
export function handleAssistantKeyUp(event) {
    if (
        state.holdSource === "key" &&
        (event.code === "Space" ||
            event.key === "Alt" ||
            event.key === "AltGraph" ||
            !assistantAltActive(event))
    ) {
        releaseHold("key");
    }
}

/** Release any active hold if the browser window loses focus while held. */
export function handleAssistantBlur() {
    if (state.phase === "listening") {
        releaseHold();
    }
}

registerAssistantHold({
    enabled: assistantEnabled,
    unlock: unlockSpeech,
    start: startHold,
    release: releaseHold,
    cancel: cancelHold,
    isListening: () => state.phase === "listening",
});
