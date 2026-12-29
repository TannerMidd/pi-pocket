const INTRO = "Ask about your sessions, start work, schedule check-ins, or watch repositories.";

export function createPanel(pocket) {
    const { html, Icon, Markdown, Spinner, useLayoutEffect, useRef, useState } = pocket;

    function Context({ context }) {
        const { percent, estimated, level, title } = context;
        const about = estimated ? "~" : "";

        return html`<span
            class="pip-context"
            role="img"
            aria-label=${`Context ${about}${percent}% full`}
            title=${title}
        >
            <span class=${`meter ${level}`}><span style=${`width:${percent}%`}></span></span>
            ${about}${percent}%
        </span>`;
    }

    function Head({ model, actions }) {
        const { state, status, busy, compacting, thinking, can } = model;
        const tone = state === "waiting" ? "warn" : busy || compacting ? "busy" : undefined;

        return html`<header class="pip-head">
            <div class="grip"></div>
            <span class=${`pip-mark ${busy ? "working" : ""}`} aria-hidden="true">
                <${Icon} name="pip" size=${18} />
            </span>
            <div class="pip-heading">
                <div class="pip-title-line">
                    <h2>PiP</h2>
                    <span class="pip-status" data-tone=${tone} aria-live="polite">${status}</span>
                </div>
                <button
                    type="button"
                    class="model-chip pip-model"
                    disabled=${!can.chooseModel}
                    aria-label=${`PiP model: ${model.model}${thinking ? ` · ${thinking}` : ""}`}
                    title="Change PiP's model and thinking level"
                    onClick=${() => actions.chooseModel()}
                >
                    <span class="model-name">
                        ${model.model.replace(/^(?:anthropic:\s*)?claude\s+/i, "")}
                    </span>
                    ${thinking && html`<span class="model-level">${thinking}</span>`}
                    <${Icon} name="down" size=${12} />
                </button>
            </div>
            ${model.context && html`<${Context} context=${model.context} />`}
            <button
                type="button"
                class="icon-button"
                aria-label="Compact"
                title="Compact older messages"
                disabled=${!can.compact}
                onClick=${() => actions.compact()}
            >
                <${Icon} name="compact" size=${18} />
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label="Start fresh"
                title="Start fresh: PiP forgets this conversation"
                disabled=${!can.fresh}
                aria-expanded=${model.asking}
                onClick=${() => actions.fresh()}
            >
                <${Icon} name="reload" size=${18} />
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label="Open full view"
                title="Open full view"
                disabled=${!can.expand}
                onClick=${() => actions.expand()}
            >
                <${Icon} name="fit" size=${18} />
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label="Close PiP"
                title="Close (Esc)"
                onClick=${() => actions.close()}
            >
                <${Icon} name="close" size=${18} />
            </button>
        </header>`;
    }

    /** A report from a session PiP follows, or a post from outside with what came as `data`: folded until opened. */
    function Report({ row, conversationId }) {
        const [open, setOpen] = useState(false);
        const { label, text, data, outcome } = row;

        return html`<div class=${`pip-report ${open ? "open" : ""}`}>
            <button
                type="button"
                class="pip-report-head"
                aria-expanded=${open}
                onClick=${() => setOpen(!open)}
            >
                <${Icon} name="pulse" size=${13} />
                <span>${label}</span>
                <${Icon} name="down" size=${13} class="pip-report-fold" />
            </button>
            <${Markdown} text=${text} class="pip-report-text" conversationId=${conversationId} />
            ${open && data !== null && html`<pre class="pip-report-data">${data}</pre>`}
            ${
                open &&
                outcome &&
                html`<div class="pip-report-outcome">
                    <b data-outcome=${outcome.id}>Outcome: ${outcome.label}</b>
                    ${outcome.note}
                </div>`
            }
        </div>`;
    }

    function Row({ row, conversationId, actions, parts }) {
        const { kind, text } = row;
        const Files = row.files && parts[row.files];

        switch (kind) {
            case "report":
                return html`<${Report} row=${row} conversationId=${conversationId} />`;
            case "event":
                return html`<div class="pip-event">
                    ${row.scheduled && html`<${Icon} name="pulse" size=${13} />`}<span
                        >${text}</span
                    >
                </div>`;
            case "work":
                return html`<div class=${`pip-steps ${row.live ? "working" : ""}`}>
                    ${
                        row.live
                            ? html`<${Spinner} hidden=${true} />`
                            : html`<span class="pip-tick"
                                  ><${Icon} name="check" size=${10}
                              /></span>`
                    }
                    <span>${text}</span>
                </div>`;
            case "answer":
                return html`<div class="pip-reply">
                    ${
                        text.trim() !== "" &&
                        html`<${Markdown}
                            text=${text}
                            cache=${!row.growing}
                            conversationId=${conversationId}
                        />`
                    }
                    ${row.stopped && html`<div class="pip-event"><span>Stopped</span></div>`}
                    ${row.error !== null && html`<div class="pip-error">${row.error}</div>`}
                </div>`;
            case "waiting":
                return html`<div class="pip-you pending">
                    <div>${text}</div>
                    <div class="pip-pending-line">
                        <span>${row.note}</span>
                        <button
                            type="button"
                            class="pip-pending-withdraw"
                            onClick=${() => actions.withdraw(row.key)}
                        >
                            Withdraw
                        </button>
                    </div>
                </div>`;
            default:
                return html`<div class="pip-you">
                    ${
                        row.quote &&
                        html`<blockquote class="reply-quote" data-part="reply-quote">
                            ${row.quote}
                        </blockquote>`
                    }
                    ${text && html`<div>${text}</div>`} ${Files && html`<${Files} />`}
                </div>`;
        }
    }

    function Welcome({ model, actions }) {
        const first = model.user.split(/\s+/)[0];

        return html`<div class="pip-welcome">
            <p class="pip-hello">Hi${first ? ` ${first}` : ""}. I’m PiP.</p>
            <p class="pip-intro">${INTRO}</p>
            ${
                !model.hasModel &&
                html`<p class="pip-intro">
                    <button
                        type="button"
                        class="button small"
                        onClick=${() => actions.chooseModel()}
                    >
                        Choose a model to use these suggestions
                    </button>
                </p>`
            }
            <div class="pip-chips">
                ${model.suggestions.map(
                    ({ id, text, available }) =>
                        html`<button
                            type="button"
                            class="pip-chip"
                            key=${id}
                            disabled=${!available}
                            onClick=${() => actions.suggest(id)}
                        >
                            ${text}
                        </button>`,
                )}
            </div>
        </div>`;
    }

    function Panel({ model, actions, parts }) {
        const body = useRef(null);
        const pinned = useRef(true);
        const { ready, empty, rows } = model;
        const follows = useRef(false);

        // The welcome stays at its greeting, also where a short screen cannot show it whole.
        follows.current = rows.length > 0;

        const follow = () => {
            const box = body.current;

            if (box && pinned.current && follows.current) {
                box.scrollTop = box.scrollHeight;
            }
        };

        useLayoutEffect(follow);
        useLayoutEffect(() => {
            const observer = new ResizeObserver(follow);

            observer.observe(body.current);

            return () => observer.disconnect();
        }, []);

        return html`<${Head} model=${model} actions=${actions} />
            <${parts.Question} />
            <div
                class="pip-body"
                ref=${body}
                onScroll=${(event) => {
                    const box = event.currentTarget;

                    pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
                }}
            >
                ${!ready && html`<div class="pip-loading"><${Spinner} label="Waking PiP" /></div>`}
                ${ready && empty && html`<${Welcome} model=${model} actions=${actions} />`}
                ${rows.map(
                    (row) =>
                        html`<${Row}
                            key=${row.key}
                            row=${row}
                            actions=${actions}
                            parts=${parts}
                        />`,
                )}
            </div>
            <${parts.Box} />`;
    }

    /** The message box's layout, in the panel and in the session's place (`board`), which has the model too. */
    function Box({ model, parts }) {
        const board = model.place === "board";

        return html`<${parts.Strips} />
            <div class="pip-composer" data-part=${board ? "message-box" : undefined}>
                <${parts.Attach} />
                <${parts.Editor} />
                <${parts.Mic} />
                <${parts.Send} />
            </div>
            ${parts.Model && html`<div class="pip-board-tools"><${parts.Model} /></div>`}`;
    }

    /** The mark in the corner: a hold on it talks to PiP, which the app sees to. */
    function Mark({ model, actions }) {
        const { state, leaving, label, hint } = model;

        return html`<button
            type="button"
            class=${`pip-bubble ${state} ${leaving ? "leaving" : ""}`}
            aria-label=${label}
            title=${`PiP${hint}`}
            onClick=${() => actions.open()}
        >
            <${Icon} name="pip" size=${22} />
            ${state === "news" && html`<span class="pip-dot" aria-hidden="true"></span>`}
        </button>`;
    }

    return { Box, Mark, Panel };
}
