// The summary that stands for earlier messages: folded, or open with its words and the messages that it names.
export function createSummary({ html }) {
    return function Summary({ model, actions, parts }) {
        const { open, sources } = model;

        return html`
            <button class="link" aria-expanded=${open} onClick=${actions.toggle}>
                Context compacted ${open ? "▾" : "▸"}
            </button>
            ${
                open &&
                html`<div class="divider-body">
                    <${parts.Text} />
                    ${
                        sources.length > 0 &&
                        html`<div class="evidence-footer">
                            <div class="evidence-hint">
                                Cited sources (${sources.length}) — tap any e#id to jump to the
                                original turn
                            </div>
                            <div class="recall-sources">
                                ${sources.map(
                                    ({ id, clipped }) =>
                                        html`<button
                                            key=${id}
                                            type="button"
                                            class="evidence-chip"
                                            onClick=${() => actions.jump(id)}
                                        >
                                            <span class="mono">e#${id}</span>
                                            ${clipped && html`<span class="evidence-badge">clipped</span>`}
                                        </button>`,
                                )}
                            </div>
                        </div>`
                    }
                </div>`
            }
        `;
    };
}
