// The complete editable frame. The editor, file picker, suggestion buttons and delivery controls are
// real mounts. The module never holds a draft, a result from a search, or a way to send a message.
import { makeOptions } from "./options.js";
import { makeToolbar } from "./toolbar.js";

export default function setup(pocket) {
    const { html } = pocket;
    const Options = makeOptions(pocket);
    const Toolbar = makeToolbar(pocket);

    function Composer({ model, actions, parts }) {
        // An older view gets the automatic frame. It can request the whole inside with BuiltIn,
        // the complete footer or just the pieces of the toolbar that it wants.
        if (model.part === "Body") {
            return html`<${parts.Editor} /><${parts.Footer} />`;
        }

        if (model.part && model.part !== "Frame") {
            return html`<${Toolbar} model=${model} actions=${actions} parts=${parts} />`;
        }

        const { busy, filled, sending, quoting, resting, released, reserve, quoteStyle } = model;

        return html`<div
            class=${`composer-edit ${released ? "released" : ""}`}
            style=${reserve ? { height: `${reserve}px` } : undefined}
        >
            <${Options} options=${model.options} cancel=${actions.dismiss}>
                <${parts.Options} />
            <//>
            <${parts.Hints} />
            <div
                class=${`composer ${busy ? "busy" : ""} ${filled ? "filled" : ""} ${sending ? "sending" : ""} ${quoting ? "quoting" : ""} ${resting ? "resting" : ""}`}
                data-quote-style=${quoteStyle ?? undefined}
                data-part="message-box"
                aria-busy=${sending ? "true" : undefined}
            >
                ${
                    model.part === "Frame"
                        ? html`<${parts.Body} />`
                        : html`<${parts.Editor} />
                              <${Toolbar} model=${model} actions=${actions} parts=${parts} />`
                }
            </div>
        </div>`;
    }

    pocket.contribute("composer", {
        id: "box",
        title: "Message box",
        data: { frame: true },
        component: Composer,
    });
}
