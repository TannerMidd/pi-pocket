// Assistant mode state machine: local-only dictation (Hush), the turn the server owns (`assistant-turn.js`), optional
// spoken replies, and global shortcut / hold-release safeguards. Leaf module (no Preact or view dependency; never
// creates import cycles).
import { registerAssistantHold } from "./assistant-hold.js";
import {
    assistantShortcut,
    matchesShortcut,
    modifiersHeld,
    onApple,
    releasesShortcut,
    shortcutText,
} from "./assistant-shortcut.js";
import { askTurn, followTurn, newRequestId, TERMINAL } from "./assistant-turn.js";
import { clearSavedPipDraft, markPipSeen, pipAvailable, savePipDraft } from "./pip.js";
import { plainText, speechAvailable, speechProvider, speechText, unlockSpeech } from "./speech.js";
import { closeSheet, notify, store } from "./store.js";
import { prefs } from "./theme.js";
import { itemsOf, says, summarize } from "./turns.js";
import { dictationErrorText, moduleDictationAvailable, startModuleDictation } from "./voice.js";

/** Maximum continuous hold-to-talk duration before auto-releasing and sending. */
const MAX_HOLD_MS = 60_000;
/** The most characters of PiP's answer said aloud. */
const SPEECH_CHARS = 2000;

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
    /** True if PiP's reply was stopped. */
    aborted: false,
    /** True while a prompt is on its way to the server, between dictation end and its first snapshot. */
    sending: false,
    /** Approvals this turn's run waits for. */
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
/** Bumped by each new turn, close, and hold: work of an older one finds it changed and stops. */
let turnSeq = 0;
/** True when the current hold opened Assistant mode directly from closed, so cancelling closes it again. */
let openedByHold = false;
/** Words kept for Retry, with their request id: a Retry of a request whose answer was lost finds the same turn. */
let pending = null;
/**
 * The turn shown: its last snapshot from the server, the poll that follows it, and its speech queue. Everything the view
 * shows of PiP's answer comes from `snapshot`.
 */
let current = null;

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
        if (a[index]?.id !== b[index]?.id || a[index]?.tool !== b[index]?.tool) {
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

/** Stop following the turn shown and stop its speech. PiP's work on the server goes on. */
function endTurn() {
    turnSeq++;

    if (current !== null) {
        const ended = current;

        current = null;
        ended.follow?.close();
        ended.speech.stop();
    }

    setOutputLevel(0, false);
}

function resetTurnDisplay() {
    endTurn();
    pending = null;
    state.prompt = "";
    state.answer = "";
    state.streaming = false;
    state.activity = "";
    state.activityDone = "";
    state.error = null;
    state.aborted = false;
    state.sending = false;
    state.approvals = [];
    state.answerAnnouncement = "";
    state.canReplay = false;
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

const NO_HUSH =
    "Local dictation needed. Assistant mode listens with Hush, set up in Pocket Models.";

/** Close Assistant mode cleanly at any step. Cancels listening without sending; stops speech; PiP keeps working. */
export function closeAssistant() {
    if (state.phase === "closed") {
        return;
    }

    openedByHold = false;
    abortDictation();
    resetTurnDisplay();
    state.phase = "closed";
    state.settled = "";
    state.interim = "";
    state.stateAnnouncement = "";
    emit();
}

/** Stop spoken reply playback while keeping the overlay and answer visible. Stops both acknowledgement and answer. */
export function stopSpeaking() {
    current?.speech.stop();
    turnChanged();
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
    resetTurnDisplay();
    state.settled = "";
    state.interim = "";

    if (!moduleDictationAvailable()) {
        state.phase = "no-hush";
        state.stateAnnouncement = NO_HUSH;
        emit();

        return;
    }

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
    if (state.phase === "listening" || state.phase === "transcribing" || state.sending) {
        return true;
    }

    const wasClosed = state.phase === "closed";

    openOverlayBase();

    if (!moduleDictationAvailable()) {
        openedByHold = false;
        abortDictation();
        resetTurnDisplay();
        state.phase = "no-hush";
        state.holdSource = null;
        state.stateAnnouncement = NO_HUSH;
        emit();

        return true;
    }

    openedByHold = wasClosed;
    abortDictation();
    resetTurnDisplay();
    state.turnId++;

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

            // The words to send, with their request id: a Retry sends them again under the same id.
            pending = { text: finalText, requestId: newRequestId() };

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

            void sendTurn(pending);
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

/** Send the kept words again, under their request id, after a failed send or a dictation error. */
export function retrySend() {
    if (state.sending || state.phase !== "error" || pending === null) {
        return;
    }

    void sendTurn(pending, { retrying: true });
}

// ─── Speech ──────────────────────────────────────────────────────────────────

/** What assistant mode says at once, before PiP has written a word: a model can take many seconds to start. */
const INSTANT_ACKNOWLEDGEMENTS = [
    "One moment.",
    "Right away.",
    "Let me see.",
    "On it.",
    "Just a moment.",
];
let lastInstantAcknowledgement = -1;

const speaks = () => prefs().assistantSpeak === true && speechAvailable();

/** Load the voice while the person still speaks, so the acknowledgement plays as soon as they let go. */
function warmSpeech() {
    if (!speaks()) {
        return;
    }

    try {
        speechProvider()?.prepare?.("");
    } catch (error) {
        console.error("Speech warm-up failed", error);
    }
}

/** A provider's call that must not break the turn when it throws. */
function prepareSpeech(text, options) {
    try {
        speechProvider()?.prepare?.(text, options);
    } catch (error) {
        console.error("Speech prepare failed", error);
    }
}

/**
 * One turn's utterances, in order: the instant acknowledgement (`instant`), then PiP's words (`pip`). PiP's words cut
 * the instant one short. A phone that blocks sound sets `soundBlocked`: nothing more is tried, and PiP's words wait in
 * `replay` for a tap on Play reply. `onChange` runs when what plays changes.
 */
function speechQueue(onChange) {
    const queue = {
        items: [],
        /** The utterance playing, and how to stop it. */
        playing: null,
        stopped: false,
        soundBlocked: false,
        replay: [],
        say(text, kind) {
            if (queue.stopped || text === "") {
                return;
            }

            if (queue.soundBlocked) {
                if (kind === "pip") {
                    queue.replay.push(text);
                }

                return;
            }

            queue.items.push({ text, kind });

            if (queue.playing === null) {
                next();
            } else if (kind === "pip" && queue.playing.kind === "instant") {
                // Cut short: the next starts once its `speak` settled, never during it.
                queue.playing.controller.abort();
            } else if (kind === "pip") {
                prepareSpeech(text, { prefetch: true });
            }
        },
        /** Stop for good: what plays ends, and nothing more is said in this turn. */
        stop() {
            queue.stopped = true;
            queue.items = [];
            queue.playing?.controller.abort();
        },
    };

    const next = () => {
        const item = queue.items.shift();
        const provider = speechProvider();

        if (item === undefined || provider === undefined || queue.stopped) {
            queue.items = [];
            queue.playing = null;
            setOutputLevel(0, false);
            onChange();

            return;
        }

        const controller = new AbortController();
        const playing = { ...item, controller };

        queue.playing = playing;
        setOutputLevel(0, false);
        onChange();

        const onlevel = (raw) => {
            const value = Number(raw);

            if (queue.playing === playing && Number.isFinite(value)) {
                setOutputLevel(Math.max(0, Math.min(1, value)), true);
            }
        };

        Promise.resolve()
            .then(() => provider.speak(item.text, { signal: controller.signal, onlevel }))
            .then(
                () => {
                    if (queue.playing === playing) {
                        next();
                    }
                },
                (error) => {
                    if (queue.playing !== playing) {
                        return;
                    }

                    const aborted = controller.signal.aborted || error?.name === "AbortError";

                    const blocked =
                        error?.name === "NotAllowedError" ||
                        /allow sound/i.test(error?.message ?? "");

                    if (!aborted && blocked) {
                        // A phone blocked the sound: keep PiP's words for a tap, and try nothing more.
                        queue.soundBlocked = true;
                        queue.replay = [
                            ...(item.kind === "pip" ? [item.text] : []),
                            ...queue.items
                                .filter((each) => each.kind === "pip")
                                .map((each) => each.text),
                        ];
                        queue.items = [];
                    } else if (!aborted && item.kind === "pip") {
                        notify("error", `Spoken reply failed: ${error?.message ?? error}`);
                    }

                    next();
                },
            );
    };

    return queue;
}

/** Speak the words a blocked phone kept, from the person's tap: the tap is what unlocks sound. */
export function replaySpokenReply() {
    if (current === null || !state.canReplay) {
        return;
    }

    const { speech } = current;
    const text = speech.replay.join("\n\n");

    speech.replay = [];
    speech.soundBlocked = false;
    unlockSpeech();
    speech.say(text, "pip");
    turnChanged();
}

// ─── The turn ────────────────────────────────────────────────────────────────

async function sendTurn(request, { retrying = false } = {}) {
    endTurn();

    const myTurn = turnSeq;

    openedByHold = false;
    pending = request;
    state.sending = true;
    state.phase = "thinking";
    state.prompt = request.text;
    state.settled = "";
    state.interim = "";
    state.answer = "";
    state.streaming = false;
    state.activity = "Thinking";
    state.activityDone = "";
    state.error = null;
    state.aborted = false;
    state.approvals = [];
    state.stateAnnouncement = "Thinking";
    state.answerAnnouncement = "";
    state.canReplay = false;
    emit();

    let first;

    try {
        first = await askTurn(request.text, request.requestId);
    } catch (error) {
        if (turnSeq !== myTurn || state.phase === "closed") {
            return;
        }

        // Keep the spoken words in the overlay and in PiP's box so nothing is lost; Retry keeps the request id.
        savePipDraft(request.text);
        state.sending = false;
        state.phase = "error";
        state.activity = "";

        if (error?.status !== undefined && error.status !== 0) {
            notify("error", error.message);
        }

        state.error = "Could not send to PiP. Your words are saved in PiP's box.";
        state.stateAnnouncement = state.error;
        emit();

        return;
    }

    if (turnSeq !== myTurn || state.phase === "closed") {
        return;
    }

    if (retrying) {
        clearSavedPipDraft(request.text);
    }

    pending = null;
    state.sending = false;
    current = {
        snapshot: first,
        follow: null,
        speech: speechQueue(turnChanged),
        startedAt: Date.now(),
        activities: [],
        doneCaptured: false,
        prepared: false,
        ackHandled: false,
        endHandled: false,
    };

    // The server took the request: say so at once, unless PiP has already said something (a Retry that found it).
    if (speaks() && !TERMINAL.has(first.state) && first.speech.ack === undefined) {
        let index = Math.floor(Math.random() * INSTANT_ACKNOWLEDGEMENTS.length);

        if (index === lastInstantAcknowledgement) {
            index = (index + 1) % INSTANT_ACKNOWLEDGEMENTS.length;
        }

        lastInstantAcknowledgement = index;
        current.speech.say(INSTANT_ACKNOWLEDGEMENTS[index], "instant");
    }

    const shown = current;

    applySnapshot(first);

    if (current === shown && !TERMINAL.has(first.state)) {
        shown.follow = followTurn(
            first,
            (snapshot) => {
                if (current === shown) {
                    applySnapshot(snapshot);
                }
            },
            {
                onStop: (error) => {
                    if (current === shown) {
                        applySnapshot({
                            ...shown.snapshot,
                            state: "failed",
                            partial: undefined,
                            approvals: [],
                            error: error?.message ?? "PiP no longer has this request.",
                        });
                    }
                },
            },
        );
    }
}

/** Show a snapshot of the turn, and say what it adds. */
function applySnapshot(snapshot) {
    const turn = current;

    turn.snapshot = snapshot;

    const partial = snapshot.partial ?? [];
    const items = itemsOf(
        snapshot.rows,
        partial.length > 0 ? { kind: "assistant", blocks: partial } : null,
    );
    const replies = items.filter((item) => item.type === "reply");
    const answer = replies
        .map((item) => item.blocks.map((each) => each.block.text).join("\n\n"))
        .filter((part) => part.trim() !== "")
        .join("\n\n");
    const working = snapshot.state === "working";
    const terminal = TERMINAL.has(snapshot.state);
    const speakingNow = partial.some(says);
    const lastItem = items.at(-1);
    let activity = "";

    if (snapshot.approvals.length > 0) {
        activity = `Waiting for approval: ${snapshot.approvals[0].tool}`;
    } else if (snapshot.state === "queued") {
        activity = "Waiting for PiP";
    } else if (working && lastItem?.type === "activity") {
        const step = lastItem.steps.at(-1);

        activity = summarize(lastItem.steps, step?.streaming && step.block.type === "thinking");
    } else if (working && !speakingNow) {
        activity = "Thinking";
    }

    if (
        activity !== "" &&
        activity !== "Thinking" &&
        activity !== "Thought" &&
        activity !== "Waiting for PiP" &&
        !activity.startsWith("Waiting for approval") &&
        !turn.activities.includes(activity) &&
        turn.activities.length < 3
    ) {
        turn.activities.push(activity);
    }

    if (!turn.doneCaptured && (answer.trim() !== "" || terminal)) {
        turn.doneCaptured = true;

        if (turn.activities.length === 0) {
            const steps = items
                .filter((item) => item.type === "activity")
                .flatMap((item) => item.steps)
                .filter((step) => step.block.type !== "thinking");

            if (steps.length > 0) {
                turn.activities.push(summarize(steps, false));
            }
        }

        state.activityDone = formatActivityDone(
            turn.activities,
            (Date.now() - turn.startedAt) / 1000,
        );
    }

    state.pipId = snapshot.pip;
    state.answer = answer;
    state.streaming =
        working && (speakingNow || replies.some((item) => item.blocks.some((b) => b.growing)));
    state.activity = activity;
    state.approvals = snapshot.approvals;
    state.error = snapshot.error ?? null;
    state.aborted = snapshot.state === "stopped";

    if (speaks()) {
        const { speech } = snapshot;

        // Warm a server-backed voice once, as PiP's words begin.
        if (!turn.prepared && !terminal && answer.trim() !== "") {
            turn.prepared = true;
            prepareSpeech(speechText(answer, SPEECH_CHARS));
        }

        if (!turn.ackHandled && !terminal && speech.ack !== undefined) {
            turn.ackHandled = true;
            turn.speech.say(speechText(speech.ack, SPEECH_CHARS), "pip");
        }

        if (!turn.endHandled && snapshot.state === "done") {
            turn.endHandled = true;

            const words = turn.ackHandled
                ? (speech.rest ?? "")
                : [speech.ack, speech.rest].filter((part) => part).join("\n\n");

            turn.speech.say(speechText(words, SPEECH_CHARS), "pip");
        }
    }

    if (terminal && snapshot.seenAt !== undefined) {
        markPipSeen(snapshot.seenAt);
    }

    turnChanged();
}

/** The phase follows the turn and its speech: speaking while an utterance plays, else thinking until the turn ends. */
function turnChanged() {
    const turn = current;

    if (turn === null || !["thinking", "speaking", "done"].includes(state.phase)) {
        return;
    }

    const terminal = TERMINAL.has(turn.snapshot.state);
    const phase = turn.speech.playing !== null ? "speaking" : terminal ? "done" : "thinking";

    state.phase = phase;
    state.canReplay = phase === "done" && turn.speech.replay.length > 0;

    if (phase === "speaking") {
        state.stateAnnouncement = "Speaking";
    } else if (phase === "thinking") {
        state.stateAnnouncement = state.activity || "Thinking";
    } else {
        state.stateAnnouncement = "";
        setFinishedAnswerAnnouncement();
    }

    emit();
}

function setFinishedAnswerAnnouncement() {
    if (state.answerAnnouncement !== "") {
        return;
    }

    if (state.error !== null) {
        state.answerAnnouncement = state.error;
    } else if (state.aborted) {
        state.answerAnnouncement = "Stopped";
    } else {
        // A screen reader says paths and code its own way, and a braille display shows them: keep them as written.
        state.answerAnnouncement = plainText(state.answer, SPEECH_CHARS);
    }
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
        state.phase = "ready";
        state.stateAnnouncement = "Assistant mode ready.";
        emit();
    } else if (state.phase === "ready" && !moduleDictationAvailable()) {
        state.phase = "no-hush";
        state.stateAnnouncement = NO_HUSH;
        emit();
    }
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

/** The `event.code` of the shortcut's main key while it is down after a press the shortcut took, else null. */
let pressedCode = null;

/**
 * True when a keydown event presses Assistant mode's hold-to-talk shortcut (`assistant-shortcut.js`): the person's
 * own, or the platform's default. On Apple, Option counts as Alt also when Firefox reports it as `AltGraph`; elsewhere
 * AltGr never does.
 */
export function isAssistantShortcut(event, apple = onApple(), shortcut = assistantShortcut()) {
    return matchesShortcut(event, shortcut, apple);
}

/**
 * Handle the shortcut's keydown everywhere (including text fields, sheets, launcher, and macOS Option+Space). Also
 * treats any later key event without the shortcut's modifiers as release if a keyboard keyup was lost.
 */
export function handleAssistantKeyDown(event) {
    const shortcut = assistantShortcut();
    const apple = onApple();

    if (state.holdSource === "key" && !modifiersHeld(event, shortcut, apple)) {
        releaseHold("key");
    }

    // The shortcut's key, still down: its repeats stay the shortcut's, also after a modifier came up first or another key
    // went down, so they never reach what has focus (the overlay's buttons, a field). It stays recorded until its own
    // keyup or a blur; a new press of it (no repeat) means that keyup got lost.
    if (event.code === pressedCode) {
        if (event.repeat) {
            event.preventDefault();

            return true;
        }

        pressedCode = null;
    }

    if (!isAssistantShortcut(event, apple, shortcut)) {
        if (
            event.code === shortcut.code &&
            (event.altKey || event.ctrlKey || event.metaKey || event.getModifierState?.("AltGraph"))
        ) {
            console.debug(
                "Assistant shortcut ignored: other modifiers than",
                shortcutText(shortcut),
                {
                    key: event.key,
                    code: event.code,
                    altKey: event.altKey,
                    shiftKey: event.shiftKey,
                    ctrlKey: event.ctrlKey,
                    metaKey: event.metaKey,
                    altGraph: Boolean(event.getModifierState?.("AltGraph")),
                },
            );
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
    pressedCode = event.code;

    if (!event.repeat) {
        startHold("key");
    }

    return true;
}

/**
 * Finish a keyboard hold when the shortcut's main key or one of its modifiers comes up. True when the keyup is the
 * shortcut's own key, which then must not reach what has focus.
 */
export function handleAssistantKeyUp(event) {
    if (state.holdSource === "key" && releasesShortcut(event, assistantShortcut(), onApple())) {
        releaseHold("key");
    }

    if (pressedCode !== null && event.code === pressedCode) {
        pressedCode = null;
        event.preventDefault();

        return true;
    }

    return false;
}

/** Release any active hold if the browser window loses focus while held. */
export function handleAssistantBlur() {
    pressedCode = null;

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
