// The strip over PiP's message box: how many lessons wait for the owner, across every project. With none, nothing.
export function createQueue({ html, use }) {
    return function Queue({ id, before }) {
        const memory = use("core:memory");
        const queue = memory.queue(id);

        if (queue === null || (queue.count === 0 && !queue.restart)) {
            return null;
        }

        return html`<div class="pip-memory">
            <button
                type="button"
                class="button small ghost"
                aria-label="Pending memories"
                aria-describedby="pip-memory-count"
                onClick=${() => {
                    before();
                    memory.review(id);
                }}
            >
                <span>Pending memories</span>
                <span
                    id="pip-memory-count"
                    class=${`pip-memory-count ${queue.count > 0 ? "waiting" : ""}`}
                    aria-live="polite"
                    aria-atomic="true"
                >
                    ${queue.restart ? "Restart required" : `${queue.count} pending`}
                </span>
            </button>
        </div>`;
    };
}
