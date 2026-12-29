// The complete editable frame. The editor, file picker, suggestion buttons and delivery controls are
// real mounts. The module never holds a draft, a result from a search, or a way to send a message.
import { makeOptions } from "./options.js";
import { makeToolbar } from "./toolbar.js";

export default function setup(pocket) {
    const { html, useLayoutEffect, useRef } = pocket;
    const Options = makeOptions(pocket);
    const Toolbar = makeToolbar(pocket);

    function Composer({ model, actions, parts }) {
        // An older view gets the automatic frame. It can request the whole inside with BuiltIn,
        // the complete footer or just the pieces of the toolbar that it wants.
        if (parts.Editor && !parts.Hints) {
            return html`<${parts.Editor} /><${parts.Footer} />`;
        }

        if (model.part && model.part !== "Frame") {
            return html`<${Toolbar} model=${model} actions=${actions} parts=${parts} />`;
        }

        return html`<${Frame} model=${model} actions=${actions} parts=${parts} />`;
    }

    function Frame({ model, actions, parts }) {
        const { busy, filled, sending, quoting, resting, released, reserve, quoteStyle } = model;
        const frame = useRef(null);

        useLayoutEffect(() => {
            const edit = frame.current;
            const pane = edit?.closest(".pane");

            if (!pane || !matchMedia("(pointer: coarse)").matches) {
                return;
            }

            // A landscape keyboard can leave about 100px above it. Measure the pane after the rail
            // and the editor after the safe insets. Leave 286px for text, a 6px gap and 112px for options.
            let height = pane.clientHeight;
            let width = edit.clientWidth;
            const room = new ResizeObserver((entries) => {
                for (const { target, contentRect } of entries) {
                    if (target === pane) {
                        height = contentRect.height;
                    } else {
                        width = contentRect.width;
                    }
                }

                edit.toggleAttribute("data-side-options", height < 146 && width >= 404);
                edit.toggleAttribute("data-tight", height < 380);
                edit.toggleAttribute("data-side-extras", height < 380 && width >= 460);
            });

            room.observe(pane);
            room.observe(edit);

            return () => room.disconnect();
        }, []);

        return html`<div
            ref=${frame}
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
