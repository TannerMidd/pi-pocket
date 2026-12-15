// Assistant mode view: full-screen "Line" voice surface over a receded Pi Pocket workspace, rendered from
// `assistant-state.js` with the Canvas 2D waveform in `assistant-line.js`.
// Leaf module: other modules call into it; it never creates import cycles.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { CANCEL_DRAG_PX } from "./assistant-hold.js";
import { VoiceLine } from "./assistant-line.js";
import { shortcutKeys } from "./assistant-shortcut.js";
import {
    assistantEnabled,
    cancelHold,
    closeAssistant,
    getAssistantState,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    isAssistantShortcut,
    openAssistant,
    releaseHold,
    replaySpokenReply,
    retrySend,
    startHold,
    stopSpeaking,
    subscribeAssistant,
} from "./assistant-state.js";
import { useBack } from "./back.js";
import { linkPipSessions, openPip, openPipFullView, pipSessionOf } from "./pip.js";
import { unlockSpeech } from "./speech.js";
import { navigate, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { html, Icon, Markdown, usePresence } from "./ui.js";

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

/** The person's shortcut as key chips, read at each draw so a new choice shows at once. */
const ShortcutKeys = () =>
    shortcutKeys().map((key, index) => html`${index > 0 ? " " : ""}<kbd>${key}</kbd>`);

const VISUAL_LABELS = {
    "no-hush": "Local dictation needed",
    ready: "Ready",
    listening: "Listening",
    transcribing: "Transcribing",
    thinking: "Thinking",
    answering: "Answering",
    speaking: "Speaking",
    done: "Done",
    error: "Could not send",
};

/** What the overlay says without Hush: the owner sets it up in Pocket Models; anyone else asks the owner to. */
const noHushMessage = () =>
    store.state.me?.role === "owner"
        ? "Set up local dictation in Pocket Models to use Assistant mode."
        : "Ask the owner to set up local dictation in Pocket Models.";

function splitWords(text) {
    const trimmed = String(text ?? "").trim();

    return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Word-by-word live question above the line; keeps word indices stable so Hush corrections replace in place. */
function LiveWords({ settled, interim, turnId }) {
    const tokens = [
        ...splitWords(settled).map((text) => ({ text, partial: false })),
        ...splitWords(interim).map((text) => ({ text, partial: true })),
    ];

    return html`<h2 class="assistant-question assistant-words" key=${turnId}>
        ${tokens.map(
            (token, index) =>
                html`${index > 0 ? " " : ""}<span
                        key=${index}
                        class=${`assistant-word ${token.partial ? "partial" : ""}`}
                        >${token.text}</span
                    >`,
        )}
    </h2>`;
}

/** Space or Enter with no modifier, which presses the focused mic button. */
const pressesMic = (event) =>
    (event.key === " " || event.key === "Enter") &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.getModifierState?.("AltGraph");

function HintContent({ visualState }) {
    if (visualState === "listening") {
        return "Release to send";
    }

    if (visualState === "transcribing") {
        return "Sending to PiP";
    }

    if (visualState === "thinking" || visualState === "answering") {
        return html`<span class="assistant-desk"><kbd>Esc</kbd> closes</span
            ><span class="assistant-phone">Tap × to close</span>`;
    }

    if (visualState === "speaking") {
        return "Hold to interrupt";
    }

    if (visualState === "ready") {
        return html`<span class="assistant-desk"
                >Hold <${ShortcutKeys} /> or the mic to talk</span
            ><span class="assistant-phone">Hold to talk</span>`;
    }

    if (visualState === "error") {
        return html`<span class="assistant-desk"
                >Hold <${ShortcutKeys} /> to try again · <kbd>Esc</kbd> closes</span
            ><span class="assistant-phone">Hold to try again</span>`;
    }

    if (visualState === "done") {
        return html`<span class="assistant-desk"
                >Hold <${ShortcutKeys} /> to follow up · <kbd>Esc</kbd> closes</span
            ><span class="assistant-phone">Hold to follow up</span>`;
    }

    return null;
}

const markAbove = (box) => box?.classList.toggle("has-above", box.scrollTop > 4);

function AssistantOverlay({ snap, leaving }) {
    const stageRef = useRef(null);
    const readingRef = useRef(null);
    const holdRef = useRef(null);
    const holdGestureRef = useRef(null);
    const extRef = useRef(null);
    const retryRef = useRef(null);
    const pipHandoff = useRef(null);
    const pinned = useRef(true);
    const owner = store.state.me?.role === "owner";
    const [entered, setEntered] = useState(() => motionLevel() === "reduced");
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

    // The entry transitions start on the next frame, so the stage fades in behind the receding app.
    useEffect(() => {
        if (entered) {
            return undefined;
        }

        const frame = requestAnimationFrame(() => setEntered(true));

        return () => cancelAnimationFrame(frame);
    }, [entered]);

    // Focus the stage on touch screens so the mic has no keyboard ring before the first Tab.
    useLayoutEffect(() => {
        const target =
            phase === "no-hush"
                ? (extRef.current ?? stageRef.current)
                : phase === "ready" && !isTouch()
                  ? (holdRef.current ?? stageRef.current)
                  : stageRef.current;

        target?.focus({ preventScroll: true });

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

    // Focus follows the phase: Retry on a send error, and back to the stage when a keyboard shortcut starts
    // listening (so the mic button does not keep a stale focus ring from the ready state).
    useLayoutEffect(() => {
        if (phase === "error") {
            const active = document.activeElement;

            if (active === null || active === document.body || stageRef.current?.contains(active)) {
                retryRef.current?.focus({ preventScroll: true });
            }
        } else if (
            phase === "listening" &&
            snap.holdSource === "key" &&
            document.activeElement === holdRef.current
        ) {
            stageRef.current?.focus({ preventScroll: true });
        }
    }, [phase, snap.holdSource]);

    // Reset auto-scroll pin on a fresh turn, and follow streaming output unless the user scrolled up.
    useLayoutEffect(() => {
        pinned.current = true;

        if (readingRef.current) {
            readingRef.current.scrollTop = 0;
        }
    }, [turnId]);

    useLayoutEffect(() => {
        const box = readingRef.current;

        if (box && pinned.current && answer.trim() !== "") {
            box.scrollTop = box.scrollHeight;
        }

        markAbove(box);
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

        try {
            event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
            // Pointer may already be inactive (or synthetic in tests).
        }

        holdGestureRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
        };
        startHold("pointer");
    };

    const onHoldPointerMove = (event) => {
        const gesture = holdGestureRef.current;

        if (gesture === null || gesture.pointerId !== event.pointerId) {
            return;
        }

        const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);

        if (distance > CANCEL_DRAG_PX) {
            holdGestureRef.current = null;

            try {
                event.currentTarget.releasePointerCapture?.(event.pointerId);
            } catch {
                // Already released.
            }

            cancelHold("pointer");
        }
    };

    const onHoldPointerUp = (event) => {
        if (holdGestureRef.current?.pointerId === event.pointerId) {
            holdGestureRef.current = null;
        }

        releaseHold("pointer");
    };

    const onHoldPointerCancel = (event) => {
        if (holdGestureRef.current?.pointerId === event.pointerId) {
            holdGestureRef.current = null;
        }

        cancelHold("pointer");
    };

    const onHoldLostCapture = () => {
        if (holdGestureRef.current !== null) {
            holdGestureRef.current = null;
            releaseHold("pointer");
        }
    };

    // Space or Enter alone presses the mic: with a modifier, the keys are a shortcut's, such as Ctrl+Shift+Space.
    const onHoldKeyDown = (event) => {
        if (pressesMic(event)) {
            event.preventDefault();

            if (!holdDisabled && !event.repeat) {
                startHold("pointer");
            }
        }
    };

    // Any Space or Enter keyup ends the mic's own hold; `releaseHold` leaves a hold of the shortcut alone.
    const onHoldKeyUp = (event) => {
        if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            releaseHold("pointer");
        }
    };

    const hasAnswer = answer.trim() !== "";
    const showAnswerArea = phase === "thinking" || phase === "speaking" || phase === "done";
    const visualState = phase === "thinking" && hasAnswer && streaming ? "answering" : phase;
    const canvasState = leaving ? "exit" : visualState;
    const isReading =
        visualState === "answering" ||
        phase === "speaking" ||
        (phase === "thinking" && hasAnswer) ||
        (phase === "done" && (hasAnswer || aborted || error !== null));
    const isListening = phase === "listening";
    const isHolding = isListening && snap.holdSource === "pointer";
    const isOpen = entered && !leaving;
    const statusLabel = VISUAL_LABELS[visualState] ?? "Assistant";

    const activeApprovalText =
        approvals.length > 0 ? `Waiting for approval: ${approvals[0].tool}` : "";
    const activityText =
        activeApprovalText !== ""
            ? ""
            : visualState === "thinking"
              ? activity || "Thinking"
              : isReading
                ? activityDone
                : "";
    const activityIsLive = visualState === "thinking" && activeApprovalText === "";
    const holdLabel = isListening
        ? "Release to send"
        : phase === "speaking"
          ? "Hold to interrupt"
          : showAnswerArea
            ? "Hold to follow up"
            : "Hold to talk";

    const [showStop, stopLeaving] = usePresence(phase === "speaking" || null, 150);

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
        >
            <div class="assistant-sr" role="status" aria-live="polite" aria-atomic="true">
                ${stateAnnouncement}
            </div>
            <div class="assistant-sr" aria-live="polite" aria-atomic="true">
                ${answerAnnouncement}
            </div>

            <header class="assistant-top">
                <div class="assistant-who">
                    <b>PiP</b>
                    <span class="assistant-state-label">${statusLabel}</span>
                </div>
                <div class="assistant-top-actions">
                    ${
                        phase === "done" &&
                        snap.canReplay &&
                        html`<button
                            type="button"
                            class="assistant-top-action assistant-replay"
                            onClick=${replaySpokenReply}
                        >
                            Play reply
                        </button>`
                    }
                    ${
                        showAnswerArea &&
                        html`<button
                            type="button"
                            class="assistant-top-action assistant-open-pip"
                            onClick=${openInPip}
                        >
                            Open in PiP
                        </button>`
                    }
                    <button
                        type="button"
                        class="assistant-close"
                        aria-label="Close Assistant mode"
                        title="Close (Esc)"
                        onClick=${closeAssistant}
                    >
                        <kbd class="assistant-desk">Esc</kbd>
                        <${Icon} name="close" size=${16} />
                    </button>
                </div>
            </header>

            <div class="assistant-spacer" aria-hidden="true"></div>

            <div class="assistant-col">
                ${
                    phase === "no-hush"
                        ? html`<h2 class="assistant-question">Local dictation needed</h2>`
                        : phase === "ready"
                          ? html`<h2 class="assistant-question is-placeholder">
                                Hold to talk to PiP
                            </h2>`
                          : phase === "listening" || phase === "transcribing"
                            ? html`<${LiveWords}
                                  settled=${settled}
                                  interim=${interim}
                                  turnId=${turnId}
                              />`
                            : html`<${LiveWords} settled=${prompt} interim="" turnId=${turnId} />`
                }
            </div>

            <${VoiceLine} visualState=${canvasState} holdRef=${holdRef} />

            <div
                class="assistant-reading"
                ref=${readingRef}
                onScroll=${(event) => {
                    const box = event.currentTarget;

                    pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
                    markAbove(box);
                }}
            >
                <div class="assistant-col">
                    ${
                        phase === "no-hush"
                            ? html`<div class="assistant-notice">
                                  <p class="assistant-notice-text">${noHushMessage()}</p>
                                  <div class="assistant-notice-actions">
                                      <button
                                          type="button"
                                          ref=${extRef}
                                          class=${owner ? "button primary" : "button"}
                                          onClick=${() => {
                                              closeAssistant();
                                              openSheet({ type: "models", focus: "assistant" });
                                          }}
                                      >
                                          ${owner ? "Set up dictation" : "See what is set up"}
                                      </button>
                                  </div>
                              </div>`
                            : phase === "error"
                              ? html`<div class="assistant-notice">
                                    <p class="assistant-activity is-error">
                                        <span class="assistant-error">${error}</span>
                                    </p>
                                    <div class="assistant-notice-actions">
                                        <button
                                            type="button"
                                            ref=${retryRef}
                                            class="button primary assistant-retry"
                                            onClick=${retrySend}
                                        >
                                            Retry
                                        </button>
                                        <button
                                            type="button"
                                            class="button ghost assistant-open-pip"
                                            onClick=${openInPip}
                                        >
                                            Open in PiP
                                        </button>
                                    </div>
                                </div>`
                              : showAnswerArea &&
                                html`<p
                                        class=${`assistant-activity ${activityText === "" ? "off" : ""} ${activityIsLive ? "" : "done"}`}
                                    >
                                        <span class=${activityIsLive ? "shimmer" : ""}
                                            >${activityText}</span
                                        >
                                    </p>
                                    <article
                                        class=${`assistant-answer ${streaming ? "is-streaming" : ""}`}
                                        onClick=${openAnswerLink}
                                    >
                                        ${
                                            hasAnswer
                                                ? html`<div
                                                      class="assistant-answer-enter"
                                                      key=${`ans-${turnId}`}
                                                  >
                                                      <${Markdown}
                                                          text=${linkPipSessions(answer)}
                                                          cache=${!streaming}
                                                          conversationId=${pipId}
                                                      />
                                                  </div>`
                                                : null
                                        }
                                        ${aborted && html`<p class="assistant-meta">Stopped</p>`}
                                        ${
                                            error !== null &&
                                            html`<p class="assistant-error">${error}</p>`
                                        }
                                        ${
                                            approvals.length > 0 &&
                                            html`<div class="assistant-approval" role="status">
                                                <${Icon} name="shield" size=${14} />
                                                <span>
                                                    PiP waits for your approval: ${approvals[0].tool}
                                                </span>
                                                <button
                                                    type="button"
                                                    class="button small"
                                                    onClick=${reviewInPip}
                                                >
                                                    Review in PiP
                                                </button>
                                            </div>`
                                        }
                                    </article>`
                    }
                </div>
            </div>

            ${
                phase !== "no-hush" &&
                html`<footer class="assistant-foot">
                    <p class="assistant-hint">
                        <${HintContent} visualState=${visualState} />
                    </p>
                    <div class="assistant-foot-controls">
                        <button
                            type="button"
                            ref=${holdRef}
                            class=${`assistant-hold ${isListening ? "active" : ""} ${isHolding ? "pressed" : ""}`}
                            aria-label=${holdLabel}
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
                            onContextMenu=${(event) => event.preventDefault()}
                        >
                            <${Icon} name="mic" size=${22} />
                        </button>
                        ${
                            showStop &&
                            html`<button
                                type="button"
                                class=${`assistant-stop ${stopLeaving ? "leaving" : ""}`}
                                aria-label="Stop speaking"
                                disabled=${stopLeaving}
                                inert=${stopLeaving || undefined}
                                onClick=${() => {
                                    stopSpeaking();
                                    // The button goes away with the speech.
                                    (isTouch() ? stageRef.current : holdRef.current)?.focus({
                                        preventScroll: true,
                                    });
                                }}
                            >
                                <${Icon} name="stop" size=${14} />
                                <span>Stop</span>
                            </button>`
                        }
                    </div>
                </footer>`
            }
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
        [active, leaving],
    );
}
