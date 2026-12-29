// What Pi did between two of its words: a line that says it and how long it took, and, opened, the steps on a timeline.
// What a step says and lets a person do is the app's own mount, as are the line's words: they can quote a path.
const STEPS = "m3 7 9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4";
const CLOCKS = 500;

export function createActivity({ html, Icon, formatDuration, useEffect, useState }) {
    /** Where a group's clock stood when it last ticked: the end of a group whose stored times do not say. */
    const ticked = new Map();

    /** How long it took, ticking while it is live, without drawing the group again. */
    function Time({ id, start, end, live }) {
        const [, tick] = useState(0);

        useEffect(() => {
            if (!live) {
                return;
            }

            const timer = setInterval(() => tick((n) => n + 1), 1000);

            return () => clearInterval(timer);
        }, [live]);

        if (start === null) {
            return null;
        }

        const until = live ? Date.now() : (end ?? ticked.get(id));

        if (live) {
            ticked.delete(id);
            ticked.set(id, until);

            if (ticked.size > CLOCKS) {
                ticked.delete(ticked.keys().next().value);
            }
        }

        // With no time stored for its end (a thought, then words) and no clock seen here, it says nothing.
        if (until === undefined || until < start) {
            return null;
        }

        return html`<span class=${`activity-time ${live ? "live" : ""}`}>
            ${formatDuration(until - start)}
        </span>`;
    }

    function Header({ model, actions, parts }) {
        const { changes, failed, symbol } = model;

        return html`<button
            class="activity-head"
            data-part="activity-head"
            aria-expanded=${model.open}
            onClick=${actions.toggle}
        >
            <${Icon} name="chevron" size=${14} class="chev" part="activity-chevron" />
            ${
                symbol === "edit"
                    ? html`<${Icon} name="diff" size=${19} class="activity-symbol edit-icon" />`
                    : symbol === "steps" &&
                      html`<${Icon} path=${STEPS} size=${19} class="activity-symbol" />`
            }
            <${parts.Summary} />
            ${
                changes &&
                html`<span class="step-meta">
                    <span class="ok">+${changes.added}</span>${" "}<span class="err"
                        >−${changes.removed}</span
                    >
                </span>`
            }
            ${failed > 0 && html`<span class="activity-failed">${failed} failed</span>`}
            <${parts.Badge} />
            <${Time}
                id=${`${model.conversationId}:${model.key}`}
                start=${model.start}
                end=${model.end}
                live=${model.live}
            />
        </button>`;
    }

    function Timeline({ model, actions, parts }) {
        const { count, hidden, items } = model;
        const unrolling = model.opening ? "unrolling" : "";
        const steps = items.map((name) => html`<${parts[name]} key=${name} />`);

        // A thought alone is the group's own line, not a step under a line that says the same: it opens to its words.
        if (count === 1 && model.steps[0]?.kind === "thinking") {
            return html`<div key="thought" class=${`activity-thought ${unrolling}`}>${steps}</div>`;
        }

        return html`<div key="timeline" class=${`timeline ${unrolling}`} data-part="timeline">
            ${
                hidden > 0 &&
                html`<button
                    class="link timeline-earlier"
                    data-part="timeline-earlier"
                    onClick=${actions.earlier}
                >
                    Show ${hidden} earlier ${hidden === 1 ? "step" : "steps"}
                </button>`
            }
            ${steps}
        </div>`;
    }

    return function Activity({ model, actions, parts }) {
        const { open, part } = model;
        const given = { model, actions, parts };

        return html`
            ${part !== "Timeline" && html`<${Header} ...${given} />`}
            ${part === null && [html`<${parts.Skills} />`, html`<${parts.Lessons} />`]}
            ${part !== "Header" && open && html`<${Timeline} ...${given} />`}
        `;
    };
}
