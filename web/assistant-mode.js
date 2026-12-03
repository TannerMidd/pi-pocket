// Assistant mode view: full-screen "Line" voice surface over a receded Pi Pocket workspace, rendered from
// `assistant-state.js` with the Canvas 2D waveform in `assistant-line.js`.
// Leaf module: other modules call into it; it never creates import cycles.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { CANCEL_DRAG_PX } from "./assistant-hold.js";
import { VoiceLine } from "./assistant-line.js";
import {
    assistantEnabled,
    cancelHold,
    closeAssistant,
    getAssistantState,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    openAssistant,
    releaseHold,
    replaySpokenReply,
    retrySend,
    startHold,
    stopSpeaking,
    subscribeAssistant,
} from "./assistant-state.js";
import { useBack } from "./back.js";
import { linkPipSessions, openPip, pipSessionOf } from "./pip.js";
import { unlockSpeech } from "./speech.js";
import { navigate, openSheet } from "./store.js";
import { motionLevel } from "./theme.js";
import { APPLE, html, Icon, Markdown, usePresence } from "./ui.js";

export {
    assistantEnabled,
    cancelHold,
    closeAssistant,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    openAssistant,
    releaseHold,
    retrySend,
    startHold,
    stopSpeaking,
};

const touch = matchMedia("(pointer: coarse)").matches;
const ALT_LABEL = APPLE ? "Option" : "Alt";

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

const NO_HUSH_MESSAGE =
    "Assistant mode listens with Hush, the local dictation. Turn it on in Menu → Extensions.";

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
                >Hold <kbd>${ALT_LABEL}</kbd> <kbd>Space</kbd> or the mic to talk</span
            ><span class="assistant-phone">Hold to talk</span>`;
    }

    if (visualState === "error") {
        return html`<span class="assistant-desk"
                >Hold <kbd>${ALT_LABEL}</kbd> <kbd>Space</kbd> to try again · <kbd>Esc</kbd>
                closes</span
            ><span class="assistant-phone">Hold to try again</span>`;
    }

    if (visualState === "done") {
        return html`<span class="assistant-desk"
                >Hold <kbd>${ALT_LABEL}</kbd> <kbd>Space</kbd> to follow up · <kbd>Esc</kbd>
                closes</span
            ><span class="assistant-phone">Hold to follow up</span>`;
    }

    return null;
}

function AssistantOverlay({ snap, leaving }) {
    const stageRef = useRef(null);
    const readingRef = useRef(null);
    const holdRef = useRef(null);
    const holdGestureRef = useRef(null);
    const extRef = useRef(null);
    const retryRef = useRef(null);
    const pinned = useRef(true);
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
        viewUnavailable,
        sending,
        approvals,
        pipId,
        stateAnnouncement,
        answerAnnouncement,
    } = snap;

    // Trigger CSS entry transitions on the next animation frame so the stage fades in cleanly behind the receding app.
    useEffect(() => {
        if (entered) {
            return undefined;
        }

        const frame = requestAnimationFrame(() => setEntered(true));

        return () => cancelAnimationFrame(frame);
    }, [entered]);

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

    // Move focus appropriately on phase transitions: Retry on send error, or back to the stage when a keyboard
    // shortcut starts listening (so the mic button does not keep a stale focus ring from the ready state).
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

    const openInPip = () => {
        const appRoot = document.querySelector('.layout[data-part="app"]');

        if (appRoot) {
            appRoot.inert = false;
        }

        closeAssistant();
        openPip();
    };

    const holdDisabled = phase === "transcribing" || sending;

    const onHoldPointerDown = (event) => {
        if (event.button !== 0 || holdDisabled) {
            return;
        }

        event.preventDefault();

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
                // Ignore if capture was already released.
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

    const onHoldKeyDown = (event) => {
        if (
            (event.key === " " || event.key === "Enter") &&
            !event.altKey &&
            !event.getModifierState?.("AltGraph")
        ) {
            event.preventDefault();

            if (!holdDisabled && !event.repeat) {
                startHold("pointer");
            }
        }
    };

    const onHoldKeyUp = (event) => {
        if (
            (event.key === " " || event.key === "Enter") &&
            !event.altKey &&
            !event.getModifierState?.("AltGraph")
        ) {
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
        (phase === "done" && (hasAnswer || viewUnavailable || aborted || error !== null));
    const isListening = phase === "listening";
    const isHolding = isListening && snap.holdSource === "pointer";
    const isOpen = entered && !leaving;
    const statusLabel = VISUAL_LABELS[visualState] ?? "Assistant";

    const activeApprovalText =
        approvals.length > 0 ? `Waiting for approval: ${approvals[0].tool}` : "";
    const activityText =
        visualState === "thinking"
            ? activity || "Thinking"
            : activeApprovalText || (isReading ? activityDone : "");
    const activityIsLive = visualState === "thinking" || activeApprovalText !== "";
    const holdLabel = isListening
        ? "Release to send"
        : phase === "speaking"
          ? "Hold to interrupt"
          : showAnswerArea
            ? "Hold to follow up"
            : "Hold to talk";

    return html`<div
        class=${`assistant-overlay ${isOpen ? "is-open" : ""} ${leaving ? "leaving" : ""} ${isReading ? "is-reading" : ""} ${isListening ? "is-listening" : ""}`}
        data-part="assistant-overlay"
        data-state=${phase}
        data-visual-state=${visualState}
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
                        !viewUnavailable &&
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
                }}
            >
                <div class="assistant-col">
                    ${
                        phase === "no-hush"
                            ? html`<div class="assistant-notice">
                                  <p class="assistant-notice-text">${NO_HUSH_MESSAGE}</p>
                                  <div class="assistant-notice-actions">
                                      <button
                                          type="button"
                                          ref=${extRef}
                                          class="button primary"
                                          onClick=${() => {
                                              closeAssistant();
                                              openSheet({
                                                  type: "extension-detail",
                                                  file: "hush.ts",
                                                  tab: "installed",
                                                  origin: "extensions",
                                              });
                                          }}
                                      >
                                          Open Extensions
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
                                                ? html`<${Markdown}
                                                      text=${linkPipSessions(answer)}
                                                      cache=${!streaming}
                                                      conversationId=${pipId}
                                                  />`
                                                : viewUnavailable
                                                  ? html`<div class="assistant-notice">
                                                        <p class="assistant-notice-text">
                                                            Sent to PiP. Live view isn’t ready yet —
                                                            open PiP to follow the reply.
                                                        </p>
                                                        <div class="assistant-notice-actions">
                                                            <button
                                                                type="button"
                                                                class="button primary assistant-open-pip"
                                                                onClick=${openInPip}
                                                            >
                                                                Open in PiP
                                                            </button>
                                                        </div>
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
                                                <span
                                                    >PiP waits for your approval:
                                                    ${approvals[0].tool}</span
                                                >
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
                            phase === "speaking" &&
                            html`<button
                                type="button"
                                class="assistant-stop"
                                aria-label="Stop speaking"
                                onClick=${stopSpeaking}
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
    const leaveMs = motionLevel() === "reduced" ? 180 : 420;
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
                root.dataset.assistant = "closing";
                const restoreMs = motionLevel() === "reduced" ? 200 : 480;

                restoreTimer = setTimeout(() => {
                    if (root.dataset.assistant === "closing") {
                        delete root.dataset.assistant;
                    }
                }, restoreMs);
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
