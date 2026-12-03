// Assistant mode view: dimmed blurred voice overlay over Pi Pocket, rendered from `assistant-state.js`.
// Leaf module: other modules call into it; it never creates import cycles.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
    assistantEnabled,
    closeAssistant,
    getAssistantState,
    getVoiceLevel,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    openAssistant,
    releaseHold,
    retrySend,
    startHold,
    stopSpeaking,
    subscribeAssistant,
    subscribeVoiceLevel,
} from "./assistant-state.js";
import { useBack } from "./back.js";
import { linkPipSessions, openPip, pipSessionOf } from "./pip.js";
import { navigate, openSheet } from "./store.js";
import { motionLevel } from "./theme.js";
import { html, Icon, Markdown, Spinner, usePresence } from "./ui.js";

export {
    assistantEnabled,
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

const PHASE_LABELS = {
    "no-hush": "Local dictation needed",
    ready: "Assistant",
    listening: "Listening",
    transcribing: "Transcribing…",
    thinking: "Thinking",
    speaking: "Speaking",
    done: "PiP",
    error: "Could not send",
};

const NO_HUSH_MESSAGE =
    "Assistant mode listens with Hush, the local dictation. Turn it on in Menu → Extensions.";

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

            apply(getVoiceLevel());

            return subscribeVoiceLevel(apply);
        }

        let target = getVoiceLevel();
        let current = 0;
        let frame = 0;

        const unsubscribe = subscribeVoiceLevel((value) => {
            target = value;
        });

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
            unsubscribe();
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

function AssistantOverlay({ snap, leaving }) {
    const stageRef = useRef(null);
    const answerRef = useRef(null);
    const holdRef = useRef(null);
    const extRef = useRef(null);
    const retryRef = useRef(null);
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
        viewUnavailable,
        sending,
        approvals,
        pipId,
        stateAnnouncement,
        answerAnnouncement,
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

    // When a send fails, move focus onto Retry so keyboard users can act without leaving the dialog.
    useLayoutEffect(() => {
        if (phase === "error") {
            const active = document.activeElement;

            if (active === null || active === document.body || stageRef.current?.contains(active)) {
                retryRef.current?.focus({ preventScroll: true });
            }
        }
    }, [phase]);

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

    const holdDisabled = phase === "transcribing" || sending;

    const onHoldPointerDown = (event) => {
        if (event.button !== 0 || holdDisabled) {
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
            <div class="assistant-sr" role="status" aria-live="polite" aria-atomic="true">
                ${stateAnnouncement}
            </div>
            <div class="assistant-sr" aria-live="polite" aria-atomic="true">
                ${answerAnnouncement}
            </div>

            <header class="assistant-head">
                <span class="assistant-eyebrow">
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
                    ? html`<div class="assistant-card assistant-notice-card">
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
                    : html`${
                          (phase === "listening" ||
                              phase === "transcribing" ||
                              phase === "ready") &&
                          html`<div class="assistant-transcript">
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
                          phase === "error" &&
                          html`<div class="assistant-card assistant-notice-card">
                              ${prompt && html`<p class="assistant-words">${prompt}</p>`}
                              <p class="assistant-error">${error}</p>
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
                                      onClick=${() => {
                                          closeAssistant();
                                          openPip();
                                      }}
                                  >
                                      Open in PiP
                                  </button>
                              </div>
                          </div>`
                      }
                      ${
                          showAnswerCard &&
                          html`${prompt && html`<p class="assistant-prompt">${prompt}</p>`}
                          <div
                              class="assistant-card assistant-answer"
                              ref=${answerRef}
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
                                      : viewUnavailable
                                        ? html`<p class="assistant-placeholder">
                                              Sent to PiP. Live view isn’t ready yet — open PiP to follow the reply.
                                          </p>`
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
                              aria-disabled=${holdDisabled ? "true" : undefined}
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
                                          : showAnswerCard || phase === "error"
                                            ? "Hold to ask more"
                                            : "Hold to talk"
                                  }
                              </span>
                          </button>
                          ${
                              showAnswerCard &&
                              html`<button
                                  type="button"
                                  class=${`button ${viewUnavailable ? "primary" : "ghost small"} assistant-open-pip`}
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
    const [snap, setSnap] = useState(getAssistantState);

    useEffect(() => subscribeAssistant(setSnap), []);

    const open = snap.phase !== "closed";
    const [kept, leaving] = usePresence(open ? snap : null, 180);
    const active = open ? snap : kept;

    useBack(open, closeAssistant);

    return useMemo(
        () => (active ? html`<${AssistantOverlay} snap=${active} leaving=${leaving} />` : null),
        [active, leaving],
    );
}
