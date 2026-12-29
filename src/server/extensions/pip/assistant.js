// Assistant mode's screen: the live question, the voice line, and PiP's answer.
import { createLine } from "./line.js";

const LABELS = {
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

const words = (text) => text.split(/\s+/).filter(Boolean);
const markAbove = (box) => box?.classList.toggle("has-above", box.scrollTop > 4);

export function createAssistant(pocket) {
    const { html, Markdown, useLayoutEffect, useRef } = pocket;
    const VoiceLine = createLine(pocket);

    /** The live question, word by word: a word keeps its place, so a correction replaces it there. */
    function Question({ model }) {
        const { phase, question, turn } = model;

        if (phase === "no-hush") {
            return html`<h2 class="assistant-question">Local dictation needed</h2>`;
        }

        if (phase === "ready") {
            return html`<h2 class="assistant-question is-placeholder">
                Tap or hold to talk to PiP
            </h2>`;
        }

        const heard = [
            ...words(question.settled).map((text) => ({ text, partial: false })),
            ...words(question.interim).map((text) => ({ text, partial: true })),
        ];

        return html`<h2 class="assistant-question assistant-words" key=${turn}>
            ${heard.map(
                ({ text, partial }, index) =>
                    html`${index > 0 ? " " : ""}<span
                            key=${index}
                            class=${`assistant-word ${partial ? "partial" : ""}`}
                            >${text}</span
                        >`,
            )}
        </h2>`;
    }

    const Keys = ({ keys }) =>
        keys.map((key, index) => html`${index > 0 ? " " : ""}<kbd>${key}</kbd>`);

    /** What the hands can do now: with a keyboard at hand, and on a phone. */
    function Hint({ state, listening, keys }) {
        const both = (desk, phone) =>
            html`<span class="assistant-desk">${desk}</span
                ><span class="assistant-phone">${phone}</span>`;
        const again = html`Hold <${Keys} keys=${keys} /> or tap the mic · <kbd>Esc</kbd> closes`;

        switch (state) {
            case "listening":
                return listening === "tap" ? "Tap to send" : "Release to send";
            case "transcribing":
                return "Sending to PiP";
            case "thinking":
            case "answering":
                return both(html`<kbd>Esc</kbd> closes`, "Tap × to close");
            case "speaking":
                return "Tap or hold to interrupt";
            case "ready":
                return both(
                    html`Tap or hold the mic · hold <${Keys} keys=${keys} />`,
                    "Tap or hold to talk",
                );
            case "error":
                return both(again, "Tap or hold to try again");
            case "done":
                return both(again, "Tap or hold to follow up");
            default:
                return null;
        }
    }

    function Top({ model, actions, parts }) {
        const { state, phase, can } = model;

        return html`<header class="assistant-top">
            <div class="assistant-who">
                <b>PiP</b>
                <span class="assistant-state-label">${LABELS[state] ?? LABELS[phase]}</span>
            </div>
            <div class="assistant-top-actions">
                ${
                    can.replay &&
                    html`<button
                        type="button"
                        class="assistant-top-action assistant-replay"
                        onClick=${() => actions.replay()}
                    >
                        Play reply
                    </button>`
                }
                ${
                    can.openPip &&
                    phase !== "error" &&
                    html`<button
                        type="button"
                        class="assistant-top-action assistant-open-pip"
                        onClick=${() => actions.openPip()}
                    >
                        Open in PiP
                    </button>`
                }
                <${parts.Close} />
            </div>
        </header>`;
    }

    /** What PiP does, and what it said. */
    function Answer({ model }) {
        const { state, answer, streaming, turn, approval } = model;
        const live = state === "thinking" && approval === null;
        const activity =
            approval !== null
                ? ""
                : state === "thinking"
                  ? model.activity || "Thinking"
                  : model.reading
                    ? model.did
                    : "";

        return html`<p
                class=${`assistant-activity ${activity === "" ? "off" : ""} ${live ? "" : "done"}`}
            >
                <span class=${live ? "shimmer" : ""}>${activity}</span>
            </p>
            <article class=${`assistant-answer ${streaming ? "is-streaming" : ""}`}>
                ${
                    answer.trim() !== "" &&
                    html`<div class="assistant-answer-enter" key=${`answer-${turn}`}>
                        <${Markdown}
                            text=${answer}
                            cache=${!streaming}
                            conversationId=${model.conversationId}
                        />
                    </div>`
                }
                ${model.stopped && html`<p class="assistant-meta">Stopped</p>`}
                ${model.error !== null && html`<p class="assistant-error">${model.error}</p>`}
            </article>`;
    }

    return function Assistant({ model, actions, parts }) {
        const reading = useRef(null);
        const controls = useRef(null);
        const pinned = useRef(true);
        const { phase, state, turn } = model;

        // A new question starts at the top. Its answer is followed until the person scrolls up.
        useLayoutEffect(() => {
            pinned.current = true;
            reading.current.scrollTop = 0;
        }, [turn]);
        useLayoutEffect(() => {
            const box = reading.current;

            if (pinned.current && model.answer.trim() !== "") {
                box.scrollTop = box.scrollHeight;
            }

            markAbove(box);
        }, [model.answer, model.activity, model.error]);

        return html`<${Top} model=${model} actions=${actions} parts=${parts} />
            <div class="assistant-spacer" aria-hidden="true"></div>
            <div class="assistant-col"><${Question} model=${model} /></div>
            <${VoiceLine} state=${state} levels=${model.levels} controls=${controls} />
            <div
                class="assistant-reading"
                ref=${reading}
                onScroll=${(event) => {
                    const box = event.currentTarget;

                    pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
                    markAbove(box);
                }}
            >
                <div class="assistant-col">
                    ${
                        phase === "no-hush" &&
                        html`<div class="assistant-notice">
                            <p class="assistant-notice-text">${model.notice}</p>
                        </div>`
                    }
                    ${
                        phase === "error" &&
                        html`<div class="assistant-notice">
                            <p class="assistant-activity is-error">
                                <span class="assistant-error">${model.error}</span>
                            </p>
                        </div>`
                    }
                    ${
                        ["thinking", "speaking", "done"].includes(phase) &&
                        html`<${Answer} model=${model} />`
                    }
                    <div class="assistant-notice-actions">
                        <${parts.Setup} />
                        <${parts.Retry} />
                        ${
                            phase === "error" &&
                            html`<button
                                type="button"
                                class="button ghost assistant-open-pip"
                                onClick=${() => actions.openPip()}
                            >
                                Open in PiP
                            </button>`
                        }
                    </div>
                    <${parts.Approval} />
                </div>
            </div>
            <footer class="assistant-foot">
                <p class="assistant-hint">
                    <${Hint} state=${state} listening=${model.listening} keys=${model.keys} />
                </p>
                <div class="assistant-foot-controls" ref=${controls}>
                    <${parts.Mic} />
                    <${parts.Stop} />
                </div>
            </footer>`;
    };
}
