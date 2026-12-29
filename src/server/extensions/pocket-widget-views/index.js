// Saved widgets are independent of the tool that creates them. Only the app mounts their frames.
import { createLibrary } from "./library.js";
import { createPanel } from "./panel.js";

export default function setup(pocket) {
    const { html, Icon } = pocket;

    function Card({ model, actions, parts }) {
        const preview = parts.Preview && html`<${parts.Preview} />`;

        if (!actions.open) {
            return html`<div class="widget-card">
                ${preview}
                <span class="widget-card-line muted">
                    <span class="widget-name">${model.name}</span>
                    ${model.making ? "making…" : "changing…"}
                </span>
            </div>`;
        }

        return html`<button class="widget-card widget-open" onClick=${actions.open}>
            ${preview}
            <span class="widget-card-line">
                <${Icon} name="widget" size=${14} />
                <span class="widget-name">${model.name}</span>
                ${model.changed && html`<span class="muted">changed</span>`}
            </span>
        </button>`;
    }

    pocket.launcher({
        id: "widgets",
        label: "Widgets",
        keys: "Alt+W",
        keyLabel: "Go to the next widget",
        runKey: () => pocket.use("core:media")?.nextWidget(),
        detail: "all saved widgets across sessions",
        keywords: ["library", "html", "shared", "things"],
        icon: "widget",
        available: () => pocket.use("core:media")?.available("widgets"),
        run: () => pocket.use("core:media")?.open("widgets"),
    });
    pocket.contribute("core:widgets", {
        id: "library",
        title: "Widget library",
        component: createLibrary(pocket),
    });
    pocket.contribute("core:widget-card", { id: "card", title: "Widget cards", component: Card });
    pocket.contribute("core:widget-panel", {
        id: "panel",
        title: "Widget controls",
        component: createPanel(pocket),
    });
}
