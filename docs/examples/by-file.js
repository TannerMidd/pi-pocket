// A file shelf for each run of steps. The keys are local to the visible group. No paths or text to parse.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;

    function ByFile({ model, actions, parts, BuiltIn }) {
        if (!model.open || !model.steps.some((step) => step.file)) {
            return html`<${BuiltIn} />`;
        }

        const groups = new Map();

        for (const [index, item] of model.items.entries()) {
            const file = model.steps[index].file;
            const key = file?.key ?? "other";

            if (!groups.has(key)) {
                groups.set(key, { label: file?.label, items: [] });
            }

            groups.get(key).items.push(item);
        }

        return html`
            <${parts.Header} />
            <${parts.Skills} />
            <${parts.Lessons} />
            ${
                model.hidden > 0 &&
                html`<button class="link" onClick=${actions.earlier}>
                    Show ${model.hidden} earlier
                </button>`
            }
            ${Array.from(
                groups,
                ([key, { label, items }]) =>
                    html`<section
                        key=${key}
                        class="file-shelf"
                        style=${{ padding: "6px 0", overflowWrap: "anywhere" }}
                    >
                        <strong>${label ? html`<${parts[label]} />` : "Other steps"}</strong>
                        <div class="timeline">
                            ${items.map((item) => html`<${parts[item]} key=${item} />`)}
                        </div>
                    </section>`,
            )}
        `;
    }

    function FileCard({ model, actions, parts }) {
        return html`<div class="file-card">
            ${
                !model.compact &&
                html`<button
                    class="step-head"
                    aria-expanded=${model.open}
                    onClick=${actions.toggle}
                >
                    <span aria-hidden="true">${model.open ? "−" : "+"}</span>
                    <strong><${parts.Label} /></strong>
                    <span class="step-subject"><${parts.Subject} /></span>
                    ${parts.Outcome && html`<${parts.Outcome} />`}
                </button>`
            }
            ${parts.Extras && html`<${parts.Extras} />`} ${parts.Body && html`<${parts.Body} />`}
        </div>`;
    }

    function Thought({ parts, actions, model }) {
        if (model.part !== "Step") {
            return html`<aside class="file-thought"><${parts.Words} /></aside>`;
        }

        return html`<aside class="file-thought">
            <button class="link" aria-expanded=${model.open} onClick=${actions.toggle}>
                <${parts.Label} /> ${model.open ? "↑" : "↓"}
            </button>
            ${parts.Words && html`<div class="thought-body"><${parts.Words} /></div>`}
        </aside>`;
    }

    pocket.contribute("activity", { id: "files", title: "Activity by file", component: ByFile });
    pocket.contribute("pocket-transcript.tool", {
        id: "file-card",
        title: "File detail",
        key: ["read", "edit", "write"],
        component: FileCard,
    });
    pocket.contribute("pocket-transcript.thought", {
        id: "thought",
        title: "A short aside",
        component: Thought,
    });
}
