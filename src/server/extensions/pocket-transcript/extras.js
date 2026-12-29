// The extra actions shown even on a closed call. Ask for one only where the app has that display part.
export function addExtras(pocket) {
    const { html } = pocket;

    pocket.definePoint("step-extra", {
        mode: "list",
        title: "On a tool step",
        validate: ({ draws }) => draws || "a step extra needs a component",
    });

    function extra(id, key, component) {
        pocket.contribute(`${pocket.module}.step-extra`, {
            id,
            key,
            title: id,
            data: { needs: id },
            component,
        });
    }

    extra("Agent", "subagent", ({ parts }) => html`<${parts.Agent} />`);
    extra("Images", "*", ({ parts }) => html`<${parts.Images} />`);
    extra(
        "Artifact",
        ["artifact", "artifact_inline"],
        ({ parts, actions }) => html`
            ${parts.Preview && html`<${parts.Preview} />`}
            <button class="artifact-link" onClick=${actions.open}>
                Open <${parts.Artifact} /> →
            </button>
        `,
    );
    extra(
        "Run",
        "antigravity",
        ({ model, parts, actions }) => html`
            <button class="artifact-link" data-part="watch-agy-run" onClick=${actions.open}>
                ${model.start ? "Watch run" : "Open run"} <${parts.Run} /> →
            </button>
        `,
    );
}
