// Assistant mode's screen: a full-screen dialog over a receded Pi Pocket workspace, and what stays the app's in it. The
// `pip` module draws the rest, or this person's own view does (`renderView`, the view `assistant`). The app keeps the
// dialog with its focus and Back; the mic, with its gestures and the permission behind it; Stop; the way out; and the
// approval that waits. The state is `assistant-state.js`'s. When no module draws, a plain screen stands in.
// Leaf module: other modules call into it; it never creates import cycles.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { createMicGesture } from "./assistant-mic-gesture.js";
import { shortcutKeys } from "./assistant-shortcut.js";
import {
    assistantEnabled,
    cancelHold,
    closeAssistant,
    getAssistantState,
    getOutputLevel,
    getVoiceLevel,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    hasOutputLevel,
    isAssistantOpen,
    isAssistantShortcut,
    latchHold,
    openAssistant,
    releaseHold,
    replaySpokenReply,
    retrySend,
    startHold,
    stopSpeaking,
    subscribeAssistant,
    subscribeOutputLevel,
    subscribeVoiceLevel,
} from "./assistant-state.js";
import { useBack } from "./back.js";
import { linkPipSessions, openPip, openPipFullView, pipSessionOf } from "./pip.js";
import { unlockSpeech } from "./speech.js";
import { navigate, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { focusLost, html, Icon, usePresence } from "./ui.js";
import { renderView, viewKey } from "./views.js";

export {
    assistantEnabled,
    closeAssistant,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    isAssistantShortcut,
    openAssistant,
};

const isTouch = () => matchMedia("(pointer: coarse)").matches;

/** What the screen says without Hush: the owner sets it up in Pocket Models; anyone else asks the owner to. */
const noHushMessage = () =>
    store.state.me?.role === "owner"
        ? "Set up local dictation in Pocket Models to use Assistant mode."
        : "Ask the owner to set up local dictation in Pocket Models.";

/** Space or Enter with no modifier, which presses the focused mic button. */
const pressesMic = (event) =>
    (event.key === " " || event.key === "Enter") &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.getModifierState?.("AltGraph");

/** Any Space or Enter let go completes a press of the mic. */
const pressEnds = (event) => event.key === " " || event.key === "Enter";

const noop = () => {};

/** How loud the voice and the reply are now, as numbers from 0 to 1: for a drawing. No sound, and none after `end`. */
function createLevels() {
    const stops = new Set();
    let live = true;

    return {
        end() {
            live = false;

            for (const stop of [...stops]) {
                stop();
            }
        },
        /** For a view: it cannot end them, and hears nothing after the screen goes. */
        view: Object.freeze({
            read: () =>
                Object.freeze({
                    voice: live ? getVoiceLevel() : 0,
                    /** Null when what speaks does not say how loud it is. */
                    speech: live && hasOutputLevel() ? getOutputLevel() : null,
                }),
            subscribe(listener) {
                if (!live || typeof listener !== "function") {
                    return noop;
                }

                const run = () => {
                    try {
                        listener();
                    } catch (error) {
                        stop();
                        console.error("Assistant mode: a level listener failed", error);
                    }
                };

                const off = [subscribeVoiceLevel(run), subscribeOutputLevel(run)];

                const stop = () => {
                    stops.delete(stop);
                    off.forEach((each) => each());
                };

                stops.add(stop);

                return stop;
            },
        }),
    };
}

/** Send the same words again. It takes the focus as it comes, unless something else in the app has it. */
function RetryButton({ stage }) {
    const ref = useRef(null);

    useLayoutEffect(() => {
        if (focusLost() || stage.current?.contains(document.activeElement)) {
            ref.current.focus({ preventScroll: true });
        }
    }, []);

    return html`<button
        type="button"
        ref=${ref}
        class="button primary assistant-retry"
        onClick=${retrySend}
    >
        Retry
    </button>`;
}

function StopButton({ speaking, onStopped }) {
    const [shown, leaving] = usePresence(speaking || null, 150);

    return (
        shown &&
        html`<button
            type="button"
            class=${`assistant-stop ${leaving ? "leaving" : ""}`}
            aria-label="Stop speaking"
            disabled=${leaving}
            inert=${leaving || undefined}
            onClick=${() => {
                stopSpeaking();
                onStopped();
            }}
        >
            <${Icon} name="stop" size=${14} />
            <span>Stop</span>
        </button>`
    );
}

/** What a view must place. Each one draws only when there is something to do with it. */
const PARTS = ["Close", "Setup", "Retry", "Approval", "Mic", "Stop"];

/** The screen with no module to draw it: the words as plain text, and every control that is the app's. */
const plainScreen =
    ({ model, parts }) =>
    () =>
        html`<div class="assistant-plain">
            <header>
                <b>PiP</b>
                ${parts.Close()}
            </header>
            <div class="assistant-plain-body">
                <h2>${[model.question.settled, model.question.interim].filter(Boolean).join(" ")}</h2>
                <p>${model.notice ?? model.activity}</p>
                <div>${model.answer}</div>
                ${parts.Setup()}${parts.Retry()}${parts.Approval()}
            </div>
            <footer>${parts.Mic()}${parts.Stop()}</footer>
        </div>`;

function AssistantOverlay({ snap, leaving }) {
    const stageRef = useRef(null);
    const holdRef = useRef(null);
    const setupRef = useRef(null);
    const micGestureRef = useRef(null);

    if (micGestureRef.current === null) {
        micGestureRef.current = createMicGesture({
            isListening: () => getAssistantState().phase === "listening",
            isDisabled: () => {
                const current = getAssistantState();

                return current.phase === "transcribing" || current.sending;
            },
            start: () => startHold("pointer") && getAssistantState().phase === "listening",
            latch: () => latchHold("pointer"),
            stopAndSend: (source) => releaseHold(source),
            cancel: () => cancelHold("pointer"),
        });
    }

    const micGesture = micGestureRef.current;
    const pipHandoff = useRef(null);
    const owner = store.state.me?.role === "owner";
    const [entered, setEntered] = useState(() => motionLevel() === "reduced");
    const levels = useMemo(createLevels, []);
    const {
        phase,
        turnId,
        settled,
        interim,
        prompt,
        answer,
        streaming,
        activity,
        activityDone,
        error,
        aborted,
        sending,
        approvals,
        pipId,
        stateAnnouncement,
        answerAnnouncement,
    } = snap;

    useEffect(() => levels.end, []);

    // The entry transitions start on the next frame, so the stage fades in behind the receding app.
    useEffect(() => {
        if (entered) {
            return undefined;
        }

        const frame = requestAnimationFrame(() => setEntered(true));

        return () => cancelAnimationFrame(frame);
    }, [entered]);

    // Focus the stage on touch screens so the mic has no keyboard ring before the first Tab.
    const focusNow = () => {
        const target =
            phase === "no-hush"
                ? setupRef.current
                : phase === "ready" && !isTouch()
                  ? holdRef.current
                  : null;

        (target ?? stageRef.current)?.focus({ preventScroll: true });
    };

    useLayoutEffect(() => {
        focusNow();

        const returnTo = snap.returnTo;
        const stage = stageRef.current;

        // On instant dismissal the host clears inert later in this commit.
        return () =>
            queueMicrotask(() => {
                const active = document.activeElement;

                if (
                    getAssistantState().openSeq === snap.openSeq &&
                    pipHandoff.current !== snap.openSeq &&
                    returnTo instanceof HTMLElement &&
                    returnTo.isConnected &&
                    (active === null || active === document.body || stage?.contains(active)) &&
                    !(isTouch() && returnTo.matches("input, textarea, [contenteditable]"))
                ) {
                    returnTo.focus({ preventScroll: true });
                }
            });
    }, [snap.openSeq]);

    // Back to the stage when a keyboard shortcut starts listening, so the mic button does not keep a stale focus ring
    // from the ready state.
    useLayoutEffect(() => {
        if (
            phase === "listening" &&
            snap.holdSource === "key" &&
            document.activeElement === holdRef.current
        ) {
            stageRef.current?.focus({ preventScroll: true });
        }
    }, [phase, snap.holdSource]);

    // Clear any in-flight mic button press if the overlay reopens anew or unmounts.
    useLayoutEffect(() => () => micGesture.reset(), [snap.openSeq]);

    // Another view took over: a press on the old mic goes on, as the window hears how it ends. Focus stays inside.
    const drawnBy = viewKey("assistant");
    const drawn = useRef(drawnBy);

    useLayoutEffect(() => {
        const changed = drawn.current !== drawnBy;

        drawn.current = drawnBy;

        if (changed && !leaving && focusLost()) {
            focusNow();
        }
    }, [drawnBy]);
    useEffect(() => {
        // The button hears each of these first while it is there, and a press ends once.
        const heard = {
            pointermove: (event) =>
                micGesture.pointerMove({
                    pointerId: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                }),
            pointerup: (event) => micGesture.pointerUp({ pointerId: event.pointerId }),
            pointercancel: (event) => micGesture.pointerCancel({ pointerId: event.pointerId }),
            keyup: (event) => pressEnds(event) && micGesture.keyUp({ key: event.key }),
        };

        for (const [name, run] of Object.entries(heard)) {
            window.addEventListener(name, run);
        }

        return () => {
            for (const [name, run] of Object.entries(heard)) {
                window.removeEventListener(name, run);
            }
        };
    }, []);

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

    const leaveFor = (open) => {
        const appRoot = document.querySelector('.layout[data-part="app"]');

        pipHandoff.current = snap.openSeq;

        if (appRoot) {
            appRoot.inert = false;
        }

        closeAssistant();
        open();
    };

    const openInPip = () => leaveFor(openPip);

    const reviewInPip = () => {
        const id = pipId ?? store.state.pip?.id;

        leaveFor(id === undefined || id === null ? openPip : () => openPipFullView(id));
    };

    const holdDisabled = phase === "transcribing" || sending;

    const onHoldPointerDown = (event) => {
        if (event.button !== 0 || holdDisabled) {
            return;
        }

        event.preventDefault();

        // Moving pointer focus off the mic button clears any programmatic ready-state focus ring.
        if (document.activeElement === holdRef.current) {
            stageRef.current?.focus({ preventScroll: true });
        }

        const { captured } = micGesture.pointerDown({
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            button: event.button,
        });

        if (captured) {
            try {
                event.currentTarget.setPointerCapture?.(event.pointerId);
            } catch {
                // Pointer may already be inactive (or synthetic in tests).
            }
        }
    };

    const onHoldPointerMove = (event) => {
        const { cancelled } = micGesture.pointerMove({
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
        });

        if (cancelled) {
            try {
                event.currentTarget.releasePointerCapture?.(event.pointerId);
            } catch {
                // Already released.
            }
        }
    };

    const onHoldPointerUp = (event) => {
        micGesture.pointerUp({ pointerId: event.pointerId });
    };

    const onHoldPointerCancel = (event) => {
        micGesture.pointerCancel({ pointerId: event.pointerId });
    };

    const onHoldLostCapture = () => {
        micGesture.lostPointerCapture();
    };

    // Space or Enter alone presses the mic: with a modifier, the keys are a shortcut's, such as Ctrl+Shift+Space.
    // A quick press (< 250 ms) toggles listening like a tap; a longer hold sends on keyup.
    const onHoldKeyDown = (event) => {
        if (pressesMic(event)) {
            event.preventDefault();
            micGesture.keyDown({ key: event.key, repeat: event.repeat });
        }
    };

    // Any Space or Enter keyup completes the mic's own press; `micGesture` leaves a shortcut hold alone.
    const onHoldKeyUp = (event) => {
        if (pressEnds(event)) {
            event.preventDefault();
            micGesture.keyUp({ key: event.key });
        }
    };

    const onHoldBlur = () => {
        // A button that leaves with its view ends no press.
        if (drawn.current === viewKey("assistant")) {
            micGesture.keyBlur();
        }
    };

    const hasAnswer = answer.trim() !== "";
    const answering = phase === "thinking" || phase === "speaking" || phase === "done";
    const visualState = phase === "thinking" && hasAnswer && streaming ? "answering" : phase;
    const isReading =
        visualState === "answering" ||
        phase === "speaking" ||
        (phase === "thinking" && hasAnswer) ||
        (phase === "done" && (hasAnswer || aborted || error !== null));
    const isListening = phase === "listening";
    const isHolding = isListening && snap.holdSource === "pointer";
    const tapListening = isListening && snap.holdSource === "tap";
    const isOpen = entered && !leaving;
    const asking = answering && approvals.length > 0 ? approvals[0].tool : null;
    const holdLabel = tapListening
        ? "Tap to send"
        : isListening
          ? "Release to send"
          : phase === "speaking"
            ? "Tap or hold to interrupt"
            : answering
              ? "Tap or hold to follow up"
              : "Tap or hold to talk";

    const describe = () => ({
        model: {
            phase,
            state: leaving ? "exit" : visualState,
            leaving,
            reading: isReading,
            listening: isListening ? (tapListening ? "tap" : "hold") : null,
            turn: turnId,
            question: Object.freeze(
                isListening || phase === "transcribing"
                    ? { settled, interim }
                    : { settled: prompt, interim: "" },
            ),
            answer: linkPipSessions(answer),
            streaming,
            activity: activity ?? "",
            did: activityDone ?? "",
            stopped: aborted,
            notice: phase === "no-hush" ? noHushMessage() : null,
            error,
            approval: asking,
            conversationId: pipId ?? null,
            keys: Object.freeze([...shortcutKeys()]),
            levels: levels.view,
            can: Object.freeze({
                replay: phase === "done" && snap.canReplay,
                openPip: answering || phase === "error",
            }),
        },
        actions: {
            close: closeAssistant,
            openPip: () => !leaving && openInPip(),
            replay: () => phase === "done" && snap.canReplay && replaySpokenReply(),
        },
        parts: {
            Close: () => html`<button
                type="button"
                class="assistant-close"
                aria-label="Close Assistant mode"
                title="Close (Esc)"
                onClick=${closeAssistant}
            >
                <kbd class="assistant-desk">Esc</kbd>
                <${Icon} name="close" size=${16} />
            </button>`,
            Setup: () =>
                phase === "no-hush" &&
                html`<button
                    type="button"
                    ref=${setupRef}
                    class=${owner ? "button primary" : "button"}
                    onClick=${() => {
                        closeAssistant();
                        openSheet({ type: "models", focus: "assistant" });
                    }}
                >
                    ${owner ? "Set up dictation" : "See what is set up"}
                </button>`,
            Retry: () => phase === "error" && html`<${RetryButton} stage=${stageRef} />`,
            Approval: () =>
                asking !== null &&
                html`<div class="assistant-approval" role="status">
                    <${Icon} name="shield" size=${14} />
                    <span>PiP waits for your approval: ${asking}</span>
                    <button type="button" class="button small" onClick=${reviewInPip}>
                        Review in PiP
                    </button>
                </div>`,
            Mic: () =>
                phase !== "no-hush" &&
                html`<button
                    type="button"
                    ref=${holdRef}
                    class=${`assistant-hold ${isListening ? "active" : ""} ${isHolding ? "pressed" : ""}`}
                    data-listen-mode=${tapListening ? "tap" : isListening ? "hold" : undefined}
                    aria-label=${holdLabel}
                    title=${holdLabel}
                    aria-pressed=${isListening ? "true" : "false"}
                    aria-disabled=${holdDisabled ? "true" : undefined}
                    onTouchStart=${unlockSpeech}
                    onPointerDown=${onHoldPointerDown}
                    onPointerMove=${onHoldPointerMove}
                    onPointerUp=${onHoldPointerUp}
                    onPointerCancel=${onHoldPointerCancel}
                    onLostPointerCapture=${onHoldLostCapture}
                    onKeyDown=${onHoldKeyDown}
                    onKeyUp=${onHoldKeyUp}
                    onBlur=${onHoldBlur}
                    onContextMenu=${(event) => event.preventDefault()}
                >
                    <${Icon} name="mic" size=${22} />
                </button>`,
            Stop: () => html`<${StopButton}
                speaking=${phase === "speaking"}
                onStopped=${() =>
                    // The button goes away with the speech.
                    (isTouch() ? stageRef.current : holdRef.current)?.focus({
                        preventScroll: true,
                    })}
            />`,
        },
        required: PARTS,
    });

    return html`<div
        class=${`assistant-overlay ${isOpen ? "is-open" : ""} ${leaving ? "leaving" : ""} ${isReading ? "is-reading" : ""} ${isListening ? "is-listening" : ""}`}
        data-part="assistant-overlay"
        data-state=${phase}
        data-visual-state=${visualState}
        inert=${leaving || undefined}
    >
        <section
            class="assistant-stage"
            ref=${stageRef}
            tabIndex="-1"
            role="dialog"
            aria-modal="true"
            aria-label="Assistant mode"
            onKeyDown=${onStageKeyDown}
            onClick=${openAnswerLink}
        >
            <div class="assistant-sr" role="status" aria-live="polite" aria-atomic="true">
                ${stateAnnouncement}
            </div>
            <div class="assistant-sr" aria-live="polite" aria-atomic="true">
                ${answerAnnouncement}
            </div>
            ${renderView("assistant", () => plainScreen(describe())(), describe)}
        </section>
    </div>`;
}

/** Mounted once in App: recedes the app workspace and draws the full-screen Line surface while open. */
export function AssistantHost() {
    const [snap, setSnap] = useState(getAssistantState);

    useEffect(() => subscribeAssistant(setSnap), []);

    const open = snap.phase !== "closed";
    const leaveMs = motionLevel() === "reduced" ? 0 : 240;
    const [kept, leaving] = usePresence(open ? snap : null, leaveMs);
    const active = open ? snap : kept;

    // Recede the app workspace via `<html data-assistant="open" | "closing">` (safe from Preact class diffs on
    // `.layout`), and mark `.layout` inert while Assistant mode shows so screen readers and focus cannot reach behind.
    useLayoutEffect(() => {
        const root = document.documentElement;
        const appRoot = document.querySelector('.layout[data-part="app"]');
        let restoreTimer = null;

        if (open) {
            root.dataset.assistant = "open";

            if (appRoot) {
                appRoot.inert = true;
            }
        } else {
            if (appRoot) {
                appRoot.inert = false;
            }

            if (root.dataset.assistant === "open") {
                if (motionLevel() === "reduced") {
                    delete root.dataset.assistant;
                } else {
                    root.dataset.assistant = "closing";
                    restoreTimer = setTimeout(() => {
                        if (root.dataset.assistant === "closing") {
                            delete root.dataset.assistant;
                        }
                    }, 460);
                }
            }
        }

        return () => {
            if (restoreTimer !== null) {
                clearTimeout(restoreTimer);
            }
        };
    }, [open]);

    useEffect(
        () => () => {
            const appRoot = document.querySelector('.layout[data-part="app"]');

            if (appRoot) {
                appRoot.inert = false;
            }

            delete document.documentElement.dataset.assistant;
        },
        [],
    );

    useBack(open, closeAssistant);

    return useMemo(
        () => (active ? html`<${AssistantOverlay} snap=${active} leaving=${leaving} />` : null),
        // Another view takes over at once, also while nothing is said.
        [active, leaving, viewKey("assistant")],
    );
}
