// Done when: the check that Pi works toward, how many checks it took, and a way to drop it.
export function createGoal({ html }) {
    return function GoalBar({ model, actions }) {
        const { status, tries, max, paused } = model;
        const command = html`<span class="mono">${model.command}</span>`;
        const failed = tries > 0 ? ` · check ${tries} of ${max} failed` : "";
        let text = html`<strong>Until</strong> ${command} passes${failed}.`;

        if (status === "met") {
            text = html`<strong>Done:</strong> ${command} passes (check ${tries} of ${max}).`;
        } else if (status === "gave-up") {
            text = html`<strong>Stopped:</strong> ${command} still fails after ${max} checks.`;
        } else if (paused) {
            text = html`<strong>Paused:</strong> ${command} waits while Freehand (experimental) is
                on.`;
        }

        return html`<div class=${`goal-bar ${status}`}>
            <span class="grow">${text}</span>
            ${
                model.canClear &&
                html`<button class="link small" onClick=${actions.clear}>
                    ${status === "working" ? "Drop" : "Dismiss"}
                </button>`
            }
        </div>`;
    };
}
