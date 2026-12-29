// A run of Pi's words: each block as plain prose, and under the last of them what a person can do with the answer.
export function createAnswer({ html, Markdown }) {
    /** Under Pi's answers: the reactions people gave, then the actions in the person's order. */
    function Actions({ model, actions, parts }) {
        const { items, reactions } = model;

        return html`<div
            class=${`answer-actions ${model.latest ? "latest" : ""} ${model.picking ? "picking" : ""}`}
            role="group"
            aria-label="Answer actions"
            data-part="reply-actions"
        >
            ${
                reactions.length > 0 &&
                html`<div class="answer-reactions">
                    ${reactions.map(
                        ({ emoji, count, label, mine }) =>
                            html`<button
                                key=${emoji}
                                class=${`reaction ${mine ? "mine" : ""}`}
                                title=${label}
                                aria-label=${label}
                                aria-pressed=${mine}
                                onClick=${() => actions.react(emoji)}
                            >
                                ${emoji} <span>${count}</span>
                            </button>`,
                    )}
                </div>`
            }
            ${items.map((id) => html`<${parts[id]} key=${id} />`)}
        </div>`;
    }

    return function Answer({ model, actions, parts }) {
        const { part } = model;

        return html`
            ${
                part !== "Actions" &&
                model.blocks.map(
                    // The block still growing changes on every update: keeping each version would only push out
                    // finished ones.
                    ({ key, text, growing }) =>
                        html`<${Markdown}
                            key=${key}
                            text=${text}
                            class=${growing ? "streaming" : ""}
                            cache=${!growing}
                        />`,
                )
            }
            ${
                part !== "Text" &&
                model.items.length > 0 &&
                html`<${Actions} model=${model} actions=${actions} parts=${parts} />`
            }
        `;
    };
}
