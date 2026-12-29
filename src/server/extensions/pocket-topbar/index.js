// The session's heading and its ordered tools. The surrounding bar keeps Back and the fixed controls.
import { useBarFit } from "./fit.js";

export default function setup(pocket) {
    const { html, Icon } = pocket;

    /** A subagent's second line links to the session it works for and to its model. */
    function Subagent({ model, actions }) {
        const of = `subagent of ${model.parentTitle ?? "?"}`;

        return html`${
                model.subagentOf
                    ? html`<button
                          class="title-parent"
                          title=${`Back to ${model.parentTitle ?? "parent session"}`}
                          onClick=${actions.parent}
                      >
                          ${of}
                      </button>`
                    : html`<span class="title-parent">${of}</span>`
            }
            <button
                class="title-model"
                aria-label=${`Model: ${model.model}: change it`}
                title=${`Model: ${model.model}`}
                onClick=${actions.model}
            >
                ${model.shortModel}
            </button>`;
    }

    function Title({ model, actions, parts }) {
        const ref = useBarFit(pocket, model.conversationId, actions.overflow);
        // What is open is read. Show the mark only when it has something else to say.
        const mark = !["idle", "done"].includes(model.state);
        const shape = model.state === "failed" && model.seen ? "failed seen" : model.state;

        return html`<div class="title" ref=${ref}>
            <${parts.Open} />
            ${
                mark &&
                html`<span
                    class=${`state-mark ${shape}`}
                    style=${`--folder:${model.color}`}
                    role="img"
                    aria-label=${model.stateLabel}
                ></span>`
            }
            <span class="title-main" data-part="topbar-title" aria-hidden="true">
                ${model.heading}
            </span>
            <span class="title-sub" data-part="topbar-sub">
                ${
                    model.subagent
                        ? html`<${Subagent} model=${model} actions=${actions} />`
                        : model.worktree
                          ? html`<${parts.Worktree} />`
                          : model.folder &&
                            html`<span class="title-folder" aria-hidden="true"
                                >${model.folder}</span
                            >`
                }
            </span>
        </div>`;
    }

    function Items({ model, actions, parts }) {
        const { waiting, busy, artifacts } = model;

        return model.items.map((id) => {
            if (id === "core:find") {
                return html`<button
                    key=${id}
                    class="icon-button top-toggle find-toggle"
                    aria-label="Find in this session"
                    aria-expanded=${model.findOpen}
                    title=${`Find in this session${model.findHint}`}
                    disabled=${!model.ready}
                    onClick=${actions.find}
                >
                    <${Icon} name="search" size=${17} />
                </button>`;
            }

            if (id === "core:subagents") {
                return (
                    busy > 0 &&
                    html`<button
                        key=${id}
                        class=${`icon-button badge-host ${waiting > 0 ? "subagents-waiting" : ""}`}
                        aria-label=${
                            waiting > 0
                                ? `Subagents: ${waiting} needs approval, ${busy} active`
                                : `Subagents: ${busy} working`
                        }
                        title=${waiting > 0 ? "Subagents waiting for approval" : "Subagents working"}
                        onClick=${actions.subagents}
                    >
                        <span class=${`pulse ${waiting > 0 ? "warn" : ""}`}></span>
                        <span class="count">${busy}</span>
                        ${waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
                    </button>`
                );
            }

            if (id === "core:artifacts") {
                return html`<button
                    key=${id}
                    class=${`icon-button badge-host ${artifacts > 0 ? "top-toggle" : "quiet"}`}
                    aria-label="Artifacts"
                    title="Artifacts"
                    onClick=${actions.artifacts}
                >
                    <${Icon} name="artifact" />
                    ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
                </button>`;
            }

            // The contributor owns how its control works, including a dock's active and toggle state.
            return html`<${parts[id]} key=${id} />`;
        });
    }

    function Bar({ model, actions, parts }) {
        const Heading = pocket.usePoint(`${pocket.module}.title`);
        const Buttons = pocket.usePoint(`${pocket.module}.items`);

        return html`
            <${Heading}
                model=${model}
                actions=${actions}
                parts=${parts}
                fallback=${html`<${parts.Label} />`}
            />
            ${model.touch && html`<${parts.Linked} />`}
            <${parts.Jump} />
            <${Buttons} model=${model} actions=${actions} parts=${parts} />
        `;
    }

    pocket.definePoint("title", { mode: "slot", title: "Session title", default: Title });
    pocket.definePoint("items", { mode: "slot", title: "Session buttons", default: Items });
    pocket.view({ slot: "topbar", id: "bar", title: "Top bar", component: Bar });
}
