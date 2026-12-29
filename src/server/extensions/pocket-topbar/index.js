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
        const shape = model.state === "failed" && model.failureSeen ? "failed seen" : model.state;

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

    /** Find is the bar's own. The others come from the modules of their features. */
    function Button({ model, actions, parts }) {
        if (model.button === "core:find") {
            return html`<button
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

        const Own = parts?.[model.button];

        return Own ? html`<${Own} />` : null;
    }

    function Bar({ model, actions, parts }) {
        const Heading = pocket.usePoint(`${pocket.module}.title`);
        const SessionButton = pocket.usePoint(`${pocket.module}.button`);

        return html`
            <${Heading}
                model=${model}
                actions=${actions}
                parts=${Object.freeze({ Open: parts.Open, Worktree: parts.Worktree, Label: parts.Label })}
                fallback=${html`<${parts.Label} />`}
            />
            ${model.touch && html`<${parts.Linked} />`}
            <${parts.Jump} />
            ${model.items.map((id) =>
                ["core:find", "core:subagents", "core:artifacts"].includes(id)
                    ? html`<${SessionButton}
                          key=${id}
                          model=${Object.freeze({ ...model, button: id })}
                          actions=${actions}
                          parts=${Object.freeze({ [id]: parts[id] })}
                      />`
                    : html`<${parts[id]} key=${id} />`,
            )}
        `;
    }

    pocket.definePoint("title", { mode: "slot", title: "Session title", default: Title });
    pocket.definePoint("button", { mode: "slot", title: "Session button", default: Button });
    pocket.view({ slot: "topbar", id: "bar", title: "Top bar", component: Bar });
}
