// A card has no access to the transcript. Its small pieces draw only the words, output and actions of this step.
// In particular, the view never holds a path, a command, a clipboard value, or the text of a thought.
export function addSteps(pocket) {
    const { html, Spinner } = pocket;

    function Mark({ state, agent }) {
        if (agent && state !== "error") {
            return html`<span class="step-mark agent" data-part="step-mark" aria-hidden="true"
                >⑂</span
            >`;
        }

        if (state === "running") {
            return html`<span class="step-mark spinning" data-part="step-mark">
                <span role="img" aria-label="Working">●</span>
            </span>`;
        }

        return html`<span class=${`step-mark ${state}`} data-part="step-mark" aria-hidden="true">
            ${state === "error" ? "×" : "✓"}
        </span>`;
    }

    function Header({ model, actions, parts }) {
        const { state, changes } = model;

        return html`<div class="step-line">
            <button
                class="step-head"
                data-part="step-head"
                aria-expanded=${model.open}
                onClick=${actions.toggle}
            >
                <${Mark} state=${state} agent=${model.tool === "subagent"} />
                <span class="step-label" data-part="step-label"><${parts.Label} /></span>
                <span class="step-subject"><${parts.Subject} /></span>
                ${
                    parts.Outcome &&
                    html`<span key=${state} class=${`step-meta ${model.tone}`}>
                        ${
                            changes
                                ? html`<span class="ok">+${changes.added}</span>${" "}<span
                                          class="err"
                                          >−${changes.removed}</span
                                      >`
                                : html`<${parts.Outcome} />`
                        }
                    </span>`
                }
            </button>
            ${parts.Beside && html`<${parts.Beside} />`}
        </div>`;
    }

    function Toolbar({ parts }) {
        const { OpenFile, CopyInput, CopyOutput } = parts;

        return (
            (OpenFile || CopyInput || CopyOutput) &&
            html`<div class="step-toolbar">
                ${OpenFile && html`<${OpenFile} />`} ${CopyInput && html`<${CopyInput} />`}
                ${CopyOutput && html`<${CopyOutput} />`}
            </div>`
        );
    }

    // Only an open call gets these mounts. Keep the scrolling output in place as it grows.
    const read = ({ Images }) => Images && html`<${Images} />`;
    const write = ({ Content }) => Content && html`<${Content} />`;
    const edit = ({ Diff, Edits }) =>
        Diff ? html`<${Diff} />` : Edits && html`<pre class="output"><${Edits} /></pre>`;
    const bash = ({ Command }) => html`<pre class="cmd">$ <${Command} /></pre>`;
    const other = ({ Command, Arguments, Note, Calls, Sources }) => html`
        ${Command && html`<pre class="cmd"><${Command} /></pre>`}
        ${Arguments && html`<pre class="output"><${Arguments} /></pre>`}
        ${Note && html`<div class="tool-note"><${Note} /></div>`} ${Calls && html`<${Calls} />`}
        ${Sources && html`<${Sources} />`}
    `;

    function card(input) {
        return function Tool({ model, actions, parts }) {
            return html`
                ${
                    model.part !== "Body" &&
                    !model.compact &&
                    html`<${Header} model=${model} actions=${actions} parts=${parts} />`
                }
                ${model.part === null && parts.Extras && html`<${parts.Extras} />`}
                ${
                    model.part !== "Header" &&
                    model.open &&
                    html`<div
                        class=${`step-body ${model.opening ? "unrolling" : ""}`}
                        data-part="step-detail"
                    >
                        ${
                            parts.Result
                                ? html`<${parts.Result} />`
                                : html`
                                      <${Toolbar} parts=${parts} />
                                      ${input(parts)} ${parts.Output && html`<${parts.Output} />`}
                                      ${parts.Load && html`<${parts.Load} />`}
                                  `
                        }
                    </div>`
                }
            `;
        };
    }

    function Thought({ model, actions, parts }) {
        if (model.part === "Live") {
            return html`<div class="live-thought-label">${model.label}</div>
                <${parts.Words} />`;
        }

        const words = parts.Words && html`<div class="thought-body"><${parts.Words} /></div>`;

        if (model.part === "Lone") {
            return words;
        }

        return html`
            <div class="step-line">
                <button
                    class="step-head"
                    data-part="step-head"
                    aria-expanded=${model.open}
                    onClick=${actions.toggle}
                >
                    <span class="step-mark thought" data-part="step-mark" aria-hidden="true"
                        >✦</span
                    >
                    <span class="step-label" data-part="step-label"><${parts.Label} /></span>
                    <span class="step-subject"></span>
                    ${model.streaming && html`<${Spinner} label="Thinking" />`}
                </button>
            </div>
            ${
                model.open &&
                html`<div
                    class=${`step-body ${model.opening ? "unrolling" : ""}`}
                    data-part="step-detail"
                >
                    ${words}
                </div>`
            }
        `;
    }

    pocket.definePoint("thought", {
        mode: "slot",
        title: "A thought",
        default: `ext:${pocket.module}:thought`,
    });
    pocket.contribute("pocket-transcript.thought", {
        id: "thought",
        title: "Thought on the timeline",
        component: Thought,
    });
    pocket.definePoint("tool", { mode: "keyed", title: "Tool cards" });

    for (const [id, key, input] of [
        ["read", "read", read],
        ["write", "write", write],
        ["edit", "edit", edit],
        ["bash", "bash", bash],
        ["card", "*", other],
    ]) {
        pocket.contribute("pocket-transcript.tool", {
            id,
            key,
            title: key === "*" ? "Tool card" : `Tool card: ${key}`,
            component: card(input),
        });
    }
}
