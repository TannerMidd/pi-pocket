// The boundary of the editable message box. The controller supplies real controls, never text,
// paths, picker refs or send callbacks. A public view can arrange them, not duplicate them.
import { useLayoutEffect, useRef } from "preact/hooks";
import { chatUnread } from "./chat.js";
import { listRow, screenRows, sheetBody } from "./screen-view.js";
import { layoutItems, slotMore } from "./slots.js";
import { closeSheet, collab, openSheet, store } from "./store.js";
import { html, Icon, modelLabel, Sheet, shortModelName } from "./ui.js";
import { hasView, renderDefault, renderView, viewData, viewKey } from "./views.js";
import { voiceAvailable } from "./voice.js";

const delivery = ["Send", "Stop", "Mode", "Mic"];
const singles = ["Model", "Places", "Plan", "Attach"];

/** Keep the rows inside the private mount for the suggestion list's inert closing animation. */
function Rows({ active, children }) {
    const last = useRef(null);

    if (active) {
        last.current = children;
    }

    return last.current;
}

/** What the sheet can run, resolved again for this session at the tap. No callbacks go into the public model. */
function foldable({ picker, dictation }) {
    const entries = slotMore("composer", { picker, view: store.state.view });

    if (voiceAvailable() && !dictation.listening) {
        entries.push({
            id: "core:dictate",
            name: "Dictate",
            icon: "mic",
            run: () => dictation.toggle(),
        });
    }

    return entries;
}

/** A sheet does not keep a picker's previous controller after an edit, session change or loss of the turn. */
function useOverflow(context, writable) {
    const owner = useRef(null);
    const revision = viewKey("composer");

    useLayoutEffect(() => {
        owner.current = () =>
            writable() && revision === viewKey("composer") ? foldable(context) : [];
    });
    useLayoutEffect(
        () => () => {
            owner.current = null;

            if (store.state.sheet?.owner === owner) {
                closeSheet();
            }
        },
        [revision],
    );

    const update = (ids, open) => {
        const sheet = store.state.sheet;
        const ours = sheet?.type === "composer-more" && sheet.owner === owner;

        if ((!open && !ours) || !Array.isArray(ids) || !writable()) {
            return;
        }

        const next = foldable(context)
            .filter(({ id }) => ids.includes(id))
            .map(({ id }) => id);

        if (next.length === 0) {
            if (ours) {
                closeSheet();
            }
        } else if (open) {
            openSheet({ type: "composer-more", owner, ids: next });
        } else if (sheet.ids.join() !== next.join()) {
            store.set({ sheet: { ...sheet, ids: next } });
        }
    };

    return { more: (ids) => update(ids, true), overflow: (ids) => update(ids, false) };
}

/** A usable editor before the first import, in safe mode, and if the installed provider is gone. */
function recovery(model, controls, actions, body) {
    const { options, busy, filled, sending, quoting, quoteStyle, resting } = model;

    return html`<div class="composer-edit">
        ${
            options &&
            html`<div
                class=${`commands ${options.kind}-options`}
                id="composer-options"
                role="listbox"
                aria-label="Suggestions"
                onCancel=${actions.dismiss}
            >
                ${controls.Options()}
            </div>`
        }
        ${controls.Hints()}
        <div
            class=${`composer ${busy ? "busy" : ""} ${filled ? "filled" : ""} ${sending ? "sending" : ""} ${quoting ? "quoting" : ""} ${resting ? "resting" : ""}`}
            data-quote-style=${quoteStyle ?? undefined}
            data-part="message-box"
            aria-busy=${sending ? "true" : undefined}
        >
            ${body()}
        </div>
    </div>`;
}

export function ComposerLayout({ context, state, actions, controls, writable, dismiss }) {
    const { agent, level, view, dictation, conversationId } = context;
    const local = view.conversation == null;
    const { busy, filled, sending, width, options } = state;
    const legacy = hasView("composer") && viewData("composer")?.frame !== true;
    const model = {
        conversationId,
        busy,
        filled,
        sending,
        narrow: width > 0 && width <= 480,
        model: modelLabel(agent),
        thinking: level,
    };
    const buttons = local
        ? []
        : layoutItems("composer")
              .filter(({ hidden }) => !hidden)
              .map(({ item }) => item)
              .filter((item) => item.shown?.(view) ?? true);
    const items = Object.freeze(buttons.map(({ id }) => id));
    const places = local
        ? []
        : layoutItems("places").filter(({ item, hidden }) => !hidden && item.module);
    const entries = local ? [] : foldable(context);
    const details = {
        ...model,
        ...state,
        items,
        shortModel: shortModelName(model.model),
        unavailable: agent?.available === false,
        listening: dictation.listening,
        canDictate: entries.some(({ id }) => id === "core:dictate"),
        foldable: Object.freeze(
            entries
                .filter(({ fold }) => fold)
                .map(({ id, name, fold, on, badge }) =>
                    Object.freeze({ id, name, fold, on: Boolean(on), badge: badge || "" }),
                ),
        ),
        places: Object.freeze(places.slice(0, 3).map(({ item }) => item.label)),
        news: (collab() && chatUnread() > 0) || places.some(({ item }) => item.news?.()),
    };
    const intents = {
        ...actions,
        ...useOverflow(context, writable),
        dismiss: () => writable() && dismiss(),
        places: () => writable() && items.includes("core:places") && openSheet({ type: "places" }),
    };
    const button = (id) => buttons.find((item) => item.id === id)?.render?.(context);
    const rescueModel = () =>
        items.includes("core:model") &&
        html`<button
        class="model-chip"
        data-part="model-chip"
        onClick=${actions.chooseModel}
    >
        <span class="model-name">${details.shortModel}</span>
    </button>`;
    const basic = () => [button("core:attach"), rescueModel()];
    const row = (full) => html`<div class="composer-row" data-part="composer-tools">
        ${full && basic()}
        <span class="grow"></span>
        ${busy && controls.Mode()}
        ${controls.Mic()} ${controls.Send()} ${busy && controls.Stop()}
    </div>`;
    const minimal = () => [controls.Editor(), row(true)];

    const rescue = (part) => {
        switch (part) {
            case "Delivery":
            case "Footer":
                return row(part === "Footer");
            case "Items":
                return basic();
            case "Model":
                return rescueModel();
            default:
                return null;
        }
    };

    // Resolve named composites through the verified default. A nested request gets only its own controls:
    // it cannot also mount an Editor, or ask for a second Footer from inside Items.
    const standard = (part) =>
        renderDefault(
            "composer",
            () => rescue(part),
            () => describe(part),
        );
    const names = Object.fromEntries(
        singles.map((name) => {
            const id = `core:${name.toLowerCase()}`;

            return [
                name,
                () =>
                    items.includes(id) &&
                    (name === "Model" || name === "Places" ? standard(name) : button(id)),
            ];
        }),
    );
    const individual = Object.fromEntries(
        items.map((id) => {
            const name = singles.find((key) => id === `core:${key.toLowerCase()}`);

            return [id, name ? names[name] : () => button(id)];
        }),
    );
    const composites = Object.fromEntries(
        ["Footer", "Delivery", "Items", "More"].map((part) => [part, () => standard(part)]),
    );
    const exclusive = [
        ["Footer", "Items"],
        ["Footer", "More"],
        ...[...singles, ...items].flatMap((id) => [
            ["Footer", id],
            ["Items", id],
        ]),
        ...singles.map((name) => [name, `core:${name.toLowerCase()}`]),
        ...delivery.map((name) => ["Footer", "Delivery", name]),
    ];
    const inside = () =>
        renderView("composer", minimal, () => ({
            model,
            actions,
            parts: { Editor: controls.Editor, ...composites, ...names },
            required: ["Editor", ["Footer", "Delivery"]],
            exclusive,
        }));

    function describe(part = null) {
        const parts = {};
        const required = [];

        if (!part || part === "Frame") {
            parts.Hints = local ? () => null : controls.Hints;
            parts.Options = () =>
                html`<${Rows} active=${Boolean(options)}>${controls.Options()}<//>`;
            required.push("Hints", ...(options ? ["Options"] : []));

            if (part === "Frame") {
                parts.Body = inside;
                required.push("Body");
            } else {
                Object.assign(parts, { Editor: controls.Editor }, composites, names);
                required.push("Editor");
            }
        }

        if (!part || part === "Footer" || part === "Items") {
            Object.assign(parts, individual);
        }

        if (!part || part === "Footer" || part === "Delivery") {
            for (const name of delivery) {
                parts[name] = controls[name];

                if (busy || name === "Send" || name === "Mic") {
                    required.push(part ? name : ["Footer", "Delivery", name]);
                }
            }
        }

        return { model: { ...details, part }, actions: intents, parts, required, exclusive };
    }

    if (legacy) {
        return renderDefault(
            "composer",
            () => recovery(details, controls, intents, inside),
            () => describe("Frame"),
        );
    }

    return renderView("composer", () => recovery(details, controls, intents, minimal), describe);
}

/** What an item says of itself, on the right of its row. */
function State({ entry }) {
    const on = html`<span class="more-state on">
        <${Icon} name="check" size=${13} stroke=${2.4} />
        On
    </span>`;

    if (entry.toggle) {
        return entry.on ? on : html`<span class="more-state">Off</span>`;
    }

    return html`${entry.on && on}${
        entry.badge &&
        html`<span class="more-state">
            <span class="more-count" aria-hidden="true">${entry.badge}</span>
        </span>`
    }`;
}

/** The sheet ⋯ opens: each folded item by its icon and name, in the row's order, with its state. */
export function ComposerMoreSheet() {
    const { sheet } = store.state;
    const live = () =>
        sheet?.type === "composer-more" && sheet === store.state.sheet
            ? (sheet.owner.current?.() ?? []).filter((entry) => sheet.ids.includes(entry.id))
            : [];
    const entries = live();

    const close = () => {
        closeSheet();
        // The ⋯ takes focus again, not the text box behind it (Escape, the close button, a tap outside).
        document.querySelector('[data-part~="composer-more"]')?.focus({ preventScroll: true });
    };

    if (entries.length === 0) {
        return null;
    }

    const run = (id) => {
        const action = live().find((entry) => entry.id === id);

        if (action) {
            closeSheet();
            action.run();
        }
    };

    const row = (entry) =>
        listRow(
            entry.id,
            html`<button
                key=${entry.id}
                type="button"
                class="list-item more-item"
                data-item=${entry.id}
                aria-label=${
                    !entry.toggle && entry.badge
                        ? `${entry.name}, ${entry.badge}`
                        : !entry.toggle && entry.on
                          ? `${entry.name}, on`
                          : entry.name
                }
                aria-pressed=${entry.toggle ? (entry.on ? "true" : "false") : undefined}
                onClick=${() => run(entry.id)}
            >
                <span>
                    <${Icon} name=${entry.icon} path=${entry.iconPath} size=${18} />
                    ${entry.name}
                </span>
                <${State} entry=${entry} />
            </button>`,
        );

    const describe = () => {
        const { list, parts, required, name } = screenRows(
            "item",
            entries,
            (entry) => ({ id: entry.id, label: entry.name, on: Boolean(entry.on) }),
            row,
            (entry) => [entry.name],
        );

        return { model: { items: list }, actions: { run }, parts, required, name };
    };

    return html`<${Sheet} title="More actions" onClose=${close} className="more-sheet">
        <div class="more-list" data-part="composer-more-sheet">
            ${sheetBody(sheet, "More actions", close, entries.map(row), describe)}
        </div>
    <//>`;
}
