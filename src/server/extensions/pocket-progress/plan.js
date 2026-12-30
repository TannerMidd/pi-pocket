// Plan mode: the bar over the message box, and the sheet that reviews a plan. `parts.Approve` is the app's own button.

function stateOf({ subagent, blocked, proposed }) {
    if (subagent) {
        return "Read-only — follows parent session.";
    }

    if (blocked) {
        return "Read-only until a plan is approved.";
    }

    return proposed
        ? "Read-only until you approve a plan."
        : "Read-only. Ask Pi for a plan: you approve it here.";
}

export function createPlan({ html, Icon }) {
    return function PlanBar({ model, actions, parts }) {
        const review =
            model.draft !== null &&
            html`<button
                class="button small plan-review"
                aria-haspopup="dialog"
                onClick=${actions.review}
            >
                <${Icon} name="plan" size=${16} /> Plan · v${model.draft}
            </button>`;

        // Plan mode is off, and its last plan is still there to read.
        if (!model.on) {
            return review;
        }

        return html`<div class="plan-bar">
            <span class="grow"><strong>Plan mode.</strong> ${stateOf(model)}</span>
            ${
                model.canTurnOff &&
                html`<button class="link small" onClick=${actions.off}>Turn off</button>`
            }
            ${review} ${parts.Approve && html`<${parts.Approve} />`}
        </div>`;
    };
}

export function createDraft({ html }) {
    return function PlanDraft({ model, actions, parts }) {
        if (model.message !== null) {
            return html`<p role="status">${model.message}</p>`;
        }

        return html`
            ${parts.Copy && html`<${parts.Copy} />`}
            <${parts.Text} />
            ${
                model.canEdit &&
                html`<div class="sheet-actions plan-actions">
                    <button class="button" disabled=${model.saving} onClick=${actions.request}>
                        Request changes
                    </button>
                    ${parts.Approve && html`<${parts.Approve} />`}
                </div>`
            }
        `;
    };
}
