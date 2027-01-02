// A session's lead, and the sessions it leads: two buttons over the transcript.
export function createLinks({ html, Icon }) {
    return function Links({ model, actions }) {
        const { lead, linked, waiting, failed } = model;

        return html`
            ${
                lead &&
                html`<button
                    class="lead-route"
                    data-family-open="lead"
                    aria-label=${`Lead: ${lead.title}${lead.unread ? ", unread" : ""}`}
                    onClick=${actions.lead}
                >
                    <${Icon} name="fork" size=${14} />
                    <span>Lead</span>
                    <strong>${lead.title}</strong>
                    ${lead.unread && html`<span class="lead-unread">Unread</span>`}
                    <${Icon} name="chevron" size=${13} />
                </button>`
            }
            ${
                linked !== null &&
                html`<button
                    data-family-open="header-family"
                    aria-label=${
                        linked === 0
                            ? "Browse archived links"
                            : "Browse " +
                              linked +
                              " linked sessions" +
                              (waiting ? ", " + waiting + " waiting" : "") +
                              (failed ? ", " + failed + " failed" : "")
                    }
                    onClick=${actions.browse}
                >
                    <${Icon} name="fork" size=${14} />
                    <strong>
                        ${linked === 0 ? "Archived" : linked.toLocaleString()}<span
                            class="linked-word"
                            >${linked === 0 ? " links" : " linked"}</span
                        >
                    </strong>
                    ${waiting > 0 && html`<span class="family-attn">${waiting} waiting</span>`}
                    ${failed > 0 && html`<span class="family-attn">${failed} failed</span>`}
                    <${Icon} name="chevron" size=${13} />
                </button>`
            }
        `;
    };
}
