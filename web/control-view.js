import { h } from "preact";
import { controlSlot, readTree } from "./control-tree.js";
import { takePress } from "./press.js";
import { chooseViews, viewChoice } from "./view-choices.js";
import { store } from "./store-state.js";
import { readControl, viewKey } from "./views.js";

const names = (fields) =>
    Object.keys(fields).filter((id) => fields[id] != null && fields[id] !== false);

// A rejected tree or an explicit null uses the ordinary rendering. Keep the synthetic-press
// check on its host decisions until the person clears that choice, also on an adjacent answer.
export function decisionProps(custom, ...flows) {
    if (custom) {
        return custom.props;
    }

    if (!flows.some((flow) => viewChoice(controlSlot(flow)))) {
        return;
    }

    const guard = (event) => {
        if (!event.currentTarget.isConnected || !takePress(event)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    };

    return { onClickCapture: guard, onChangeCapture: guard, onInputCapture: guard };
}

/** This is a renderer, not a component slot. No arguments from the privileged tree cross into
 * the provider. Only a validated copy of the region structure crosses back. The caller places
 * props on the live host surface, outside the provider's control, and keeps the stock fallback. */
export function control(
    flow,
    fields,
    { optional = {}, active = false, busy = false, compact = false, mode = null } = {},
) {
    const slot = controlSlot(flow);

    return readControl(slot, (run, key) => {
        const required = Object.freeze(names(fields));
        const extras = Object.freeze(names(optional));
        const model = Object.freeze({
            flow,
            required,
            optional: extras,
            active: Boolean(active),
            busy: Boolean(busy),
            compact: Boolean(compact),
            mode,
        });
        const answer = run(model);

        if (answer === null) {
            return null;
        }

        if (typeof answer?.then === "function") {
            Promise.resolve(answer).catch(() => {});

            throw new Error("A control tree must be synchronous");
        }

        const tree = readTree(answer, required, extras);
        const { me, conversationId } = store.state;
        const draw = (part) =>
            typeof part === "string"
                ? h("span", { key: part, "data-fact": part }, fields[part] ?? optional[part])
                : h(
                      "span",
                      { "data-region": part.layout, "data-tone": part.tone },
                      part.children.map(draw),
                  );

        const guard = (event) => {
            const now = store.state;

            if (
                !event.currentTarget.isConnected ||
                now.me?.id !== me?.id ||
                now.me?.role !== me?.role ||
                now.conversationId !== conversationId ||
                viewKey(slot) !== key ||
                !takePress(event)
            ) {
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        };

        return {
            body: draw(tree),
            reset: h(
                "button",
                {
                    type: "button",
                    class: "button small sheet-reset",
                    "aria-label": "Reset control layout",
                    onClick: () => chooseViews({ [slot]: null }),
                },
                "Reset",
            ),
            props: {
                "data-control": flow,
                onClickCapture: guard,
                onChangeCapture: guard,
                onInputCapture: guard,
            },
        };
    });
}
