// Appearance → Layout: the parts of the app, each with who draws it (the app, or a view of an extension: `views.js`) and
// the order of what it holds (`slots.js`). Browser-only until this person saves a private layout.
import { useEffect, useRef, useState } from "preact/hooks";
import { canCustomize, startCustomizing } from "../customize.js";
import {
    appLooks,
    changeLayout as change,
    moduleLayouts,
    resetAppLook,
    moreViews,
    setLayoutViews,
    undoable,
    undoLayout as undo,
} from "../layout-choices.js";
import { CORE_POINTS } from "../points.js";
import { REVIEW, keepSignIn } from "../protected-layout.js";
import { reviewStyle } from "../review.js";
import { behaviorSlot, layerOf } from "../screens.js";
import { layoutItems, move, resetSlot, setShown, slotChanged, SLOTS } from "../slots.js";
import { attempt, notify } from "../store.js";
import { prefs, setPrefs } from "../theme.js";
import { html, Icon, Switch } from "../ui.js";
import { chooseAppLook, setViewChoice, viewChoice, viewChoices } from "../view-choices.js";
import { approveViews } from "../view-access.js";
import { LAYOUT_VIEWS, VIEW_SLOTS, viewOptions } from "../views.js";
import { ExtensionPreferences } from "./extension-inspector.js";
import { SavedLayouts } from "./saved-layouts.js";

export function SettingRow({ title, detail, children }) {
    return html`<div class="setting-row">
        <div class="setting-text">
            <span>${title}</span>
            ${detail && html`<span>${detail}</span>`}
        </div>
        ${children}
    </div>`;
}

/** The slot of items that a part of the app holds, by the part's view slot. */
const ITEMS = { navigation: "rail", topbar: "topbar", turn: "reply", composer: "composer" };

/** The parts of the app as Layout lists them: each view slot, then the slots of items that no view draws. */
const AREAS = [
    ...Object.entries(LAYOUT_VIEWS).map(([id, label]) => ({
        id,
        label,
        view: true,
        slot: ITEMS[id],
    })),
    ...Object.entries(SLOTS)
        .filter(([slot]) => !Object.values(ITEMS).includes(slot))
        .map(([slot, { label }]) => ({ id: slot, label, view: false, slot })),
];

// Change with Pi starts a draft for a shell view. A point appears only with a choice to show or reset.
const canAsk = (id) => Object.hasOwn(VIEW_SLOTS, id) && canCustomize();
const slots = Object.keys(SLOTS);
const listed = (area) => (area.slot === undefined ? [] : layoutItems(area.slot));
/** The part that `area` names, by its own id or its slot's: none when Appearance opens at no part. */
const areaOf = (id) =>
    id === undefined
        ? undefined
        : Object.hasOwn(moreViews(), id)
          ? id
          : AREAS.find((each) => each.id === id || each.slot === id)?.id;

/** Every part and item as the app has them. */
export const resetAll = () =>
    change(() => {
        slots.filter(slotChanged).forEach(resetSlot);
        setLayoutViews({}, true);
        setPrefs({ split: null });
    });

// ─── Whole layouts ───────────────────────────────────────────────────────────

/** One choice of several, with the ring and the arrow keys of the browser's own. */
function Choice({ name, label, detail, on, onChoose, reviews = [] }) {
    const select = (event) => {
        if (!approveViews(event, reviews)) {
            event.preventDefault();

            return;
        }

        onChoose();
    };

    return html`<label class="setting-row layout-choice">
        <input
            type="radio"
            name=${name}
            checked=${on && reviews.every((review) => review.granted)}
            onClick=${reviews.length ? select : undefined}
            onChange=${reviews.length ? undefined : onChoose}
        />
        <div class="setting-text">
            <span>${label}</span>
            ${detail && html`<span>${detail}</span>`}
            ${reviews.map(({ text }) => html`<span>${text}</span>`)}
        </div>
    </label>`;
}

function WholeLayouts({ wholes }) {
    const chosen = viewChoices();
    const uses = (views) =>
        AREAS.every(({ id, view }) => !view || (chosen[id] ?? null) === (views[id] ?? null));

    return html`<div class="sheet-list" role="radiogroup" aria-label="Whole layout">
        ${[{ title: "Built-in", views: {}, parts: [] }, ...wholes].map(
            ({ title, views, parts }, index) => html`<${Choice}
                key=${index === 0 ? "" : Object.values(views)[0]}
                name="whole-layout"
                label=${title}
                detail=${parts.join(", ")}
                reviews=${Object.entries(views).flatMap(
                    ([slot, id]) =>
                        viewOptions(slot).find((option) => option.id === id)?.review ?? [],
                )}
                on=${uses(views)}
                onChoose=${() => change(() => setLayoutViews(views))}
            />`,
        )}
    </div>`;
}

// ─── App looks ───────────────────────────────────────────────────────────────

/**
 * Each app's look, as 1 choice (beta 5 design §2.4 rule 5): on another device, or for another person, the same views
 * that the card's Turn on chooses, with the same disclosures. Reset puts back the choices from before it.
 */
function AppLooks({ looks }) {
    const use = (look, event) => {
        if (!approveViews(event, look.reviews)) {
            return;
        }

        const undoLook = chooseAppLook(look.modules, { browser: true });

        if (undoLook) {
            notify("info", `${look.title} look in use.`, () => undoLook(), "Undo");
        }
    };

    return html`<div class="sheet-list" aria-label="App looks">
        ${looks.map(
            (look) => html`<div class="setting-row" key=${look.key}>
                <div class="setting-text">
                    <span>Use the ${look.title} look</span>
                    <span>${look.parts.join(", ")}</span>
                    ${look.reviews.map(({ text }) => html`<span>${text}</span>`)}
                </div>
                ${
                    look.chosen || look.modules.length === 0
                        ? html`<button
                              class="button small"
                              onClick=${() => resetAppLook(look.key)}
                          >
                              Reset
                          </button>`
                        : html`<button
                              class="button small"
                              aria-label=${`Use the ${look.title} look`}
                              onClick=${(event) => use(look, event)}
                          >
                              Use
                          </button>`
                }
            </div>`,
        )}
    </div>`;
}

// ─── One part ────────────────────────────────────────────────────────────────

/** Move an item, and keep the keyboard on it: its row moves in the page, and its button can come to an end. */
function moveItem(slot, id, by, event) {
    const button = event.currentTarget;

    change(() => move(slot, id, by));
    requestAnimationFrame(() => {
        const other = button.parentElement?.querySelector("button:not(:disabled)");

        (button.disabled ? other : button)?.focus({ preventScroll: true });
        button.closest(".setting-row")?.scrollIntoView({ block: "nearest" });
    });
}

/** What a slot holds, in its order: a switch to show or hide each, and arrows for the ones that show and can move. */
function Items({ slot }) {
    const list = layoutItems(slot);
    const shown = list.filter(({ hidden }) => !hidden);
    const movable = shown.filter(({ item }) => !item.fixed).map(({ item }) => item.id);

    return html`<div class="slot-layout" data-slot=${slot}>
        ${[...shown, ...list.filter(({ hidden }) => hidden)].map(({ item, hidden, hiddenBy }) => {
            const at = movable.indexOf(item.id);
            const detail = [
                item.module && `From ${item.module}`,
                item.note,
                hiddenBy && `Hidden by ${hiddenBy}`,
                (item.fixed || item.required) && "Always shown",
            ]
                .filter(Boolean)
                .join(" · ");

            return html`<${SettingRow} key=${item.id} title=${item.label} detail=${detail}>
                ${
                    at !== -1 &&
                    html`<div class="slot-moves">
                        <button
                            class="icon-button"
                            aria-label=${`Move ${item.label} earlier`}
                            disabled=${at === 0}
                            onClick=${(event) => moveItem(slot, item.id, -1, event)}
                        >
                            <${Icon} name="chevron" size=${16} class="slot-earlier" />
                        </button>
                        <button
                            class="icon-button"
                            aria-label=${`Move ${item.label} later`}
                            disabled=${at === movable.length - 1}
                            onClick=${(event) => moveItem(slot, item.id, 1, event)}
                        >
                            <${Icon} name="chevron" size=${16} class="slot-later" />
                        </button>
                    </div>`
                }
                ${
                    !item.fixed &&
                    !item.required &&
                    html`<${Switch}
                        on=${!hidden}
                        label=${`Show ${item.label}`}
                        onChange=${() => change(() => setShown(slot, item.id, hidden))}
                    />`
                }
            <//>`;
        })}
    </div>`;
}

/** Who draws a part: the app, or one of the views that extensions offer. */
function Views({ slot, label, options }) {
    const chosen = viewChoice(slot);
    const gone = chosen !== null && !options.some(({ id }) => id === chosen);
    // A layer takes nobody's place: without it there is just less.
    const layer = layerOf(slot) !== null;
    const verb = layer
        ? "with"
        : CORE_POINTS[slot]?.runs || slot.startsWith("behavior:")
          ? "handled by"
          : "drawn by";

    return html`<div role="radiogroup" aria-label=${`${label}: ${verb}`}>
        <${Choice}
            name=${`view-${slot}`}
            label=${layer ? "Off" : "Built-in"}
            on=${chosen === null}
            onChoose=${() => change(() => setViewChoice(slot, null))}
        />
        ${options.map(
            ({ id, title, moduleTitle, failed, review }) => html`<${Choice}
                reviews=${review ? [review] : []}
                key=${id}
                name=${`view-${slot}`}
                label=${title}
                detail=${[
                    title !== moduleTitle && `From ${moduleTitle}`,
                    failed && (layer ? "Failed: not shown" : "Failed: the built-in one shows"),
                ]
                    .filter(Boolean)
                    .join(" · ")}
                on=${chosen === id}
                onChoose=${() => change(() => setViewChoice(slot, id))}
            />`,
        )}
        ${
            gone &&
            html`<${Choice}
                name=${`view-${slot}`}
                label=${chosen.split(":")[1]}
                detail=${
                    layer
                        ? "Not loaded here, or not for this screen now"
                        : "Off or not loaded: the built-in one shows until it is back"
                }
                on=${true}
            />`
        }
    </div>`;
}

/** What a part's row says at rest: only what this person changed, or what went wrong. */
function stateOf({ id, view, slot }, options) {
    const chosen = view ? viewChoice(id) : null;

    if (chosen !== null) {
        const option = options.find((each) => each.id === chosen);

        return option === undefined
            ? "Not available"
            : option.review && !option.review.granted
              ? "Choose here to allow access"
              : option.failed
                ? `${option.title} failed`
                : layerOf(id)
                  ? "On"
                  : option.title;
    }

    return (id === "workspace" && prefs().split) || (slot !== undefined && slotChanged(slot))
        ? "Changed"
        : "";
}

/** The owner's: a session with a message begun, not sent, about one part of the app, or without `part`, any of it. */
function ChangeWithPi({ part }) {
    return html`<button
        class="button small"
        onClick=${() => attempt(() => startCustomizing(part))}
    >
        <${Icon} name="sparkle" size=${14} /> Change with Pi
    </button>`;
}

function Area({ area, options, items, open, onToggle }) {
    const { id, label, slot } = area;
    const state = stateOf(area, options);
    const body = `layout-${id}`;

    const reset = () =>
        change(() => {
            if (area.view) {
                setViewChoice(id, null);
            }

            if (slot !== undefined) {
                resetSlot(slot);
            }

            if (id === "workspace") {
                setPrefs({ split: null });
            }
        });

    return html`<div class=${`layout-area ${open ? "open" : ""}`} data-area=${id}>
        <button
            class="layout-area-head"
            aria-expanded=${open ? "true" : "false"}
            aria-controls=${body}
            onClick=${onToggle}
        >
            <span>${label}</span>
            <span class="layout-state">${state}</span>
            <${Icon} name="chevron" size=${14} />
        </button>
        ${
            open &&
            html`<div class="layout-area-body" id=${body}>
                ${
                    (options.length > 0 || (area.view && viewChoice(id) !== null)) &&
                    html`<${Views} slot=${id} label=${label} options=${options} />`
                }
                ${items.length > 0 && html`<${Items} slot=${slot} />`}
                <div class="layout-actions">
                    ${canAsk(id) && html`<${ChangeWithPi} part=${id} />`}
                    ${
                        id === behaviorSlot(REVIEW) &&
                        reviewStyle("signin") &&
                        html`<button
                            class="button ghost small"
                            onClick=${(event) => {
                                if (event.isTrusted) {
                                    if (keepSignIn(reviewStyle("signin"))) {
                                        notify(
                                            "info",
                                            "Copied the appearance to this tab’s sign-in page.",
                                        );
                                    } else {
                                        notify("error", "This tab cannot save the appearance.");
                                    }
                                }
                            }}
                        >Use on this tab’s sign-in page</button>`
                    }
                    ${
                        state !== "" &&
                        html`<button class="button ghost small" onClick=${reset}>Reset</button>`
                    }
                </div>
            </div>`
        }
    </div>`;
}

/** Whole layouts, the parts of the app, and what extensions let this person set. It opens at `area`, a part. */
export function LayoutParts({ area }) {
    const [open, setOpen] = useState(() => areaOf(area));
    const parts = useRef(null);
    const wholes = [...moduleLayouts().values()].filter(({ parts }) => parts.length > 1);
    const looks = appLooks();
    const more = Object.entries(moreViews()).map(([id, label]) => ({
        id,
        label,
        view: true,
    }));
    const areas = [...AREAS, ...more]
        .map((each) => ({
            area: each,
            options: each.view ? viewOptions(each.id) : [],
            items: listed(each),
        }))
        .filter(
            ({ area: { id, view }, options, items }) =>
                options.length > 0 ||
                items.length > 0 ||
                (view && (canAsk(id) || viewChoice(id) !== null)),
        );
    const changed = areas.some((each) => stateOf(each.area, each.options) !== "");

    useEffect(() => {
        parts.current?.querySelector(".layout-area.open")?.scrollIntoView({ block: "start" });
    }, []);

    return html`<div class="label layout-label">
            <span>${wholes.length > 0 ? "Whole layout" : "Layout"}</span>
            ${undoable() && html`<button class="button ghost small" onClick=${undo}>Undo</button>`}
            ${
                changed &&
                html`<button class="button ghost small" onClick=${resetAll}>Reset all</button>`
            }
        </div>
        <${SavedLayouts} />
        ${looks.length > 0 && html`<${AppLooks} looks=${looks} />`}
        ${wholes.length > 0 && html`<${WholeLayouts} wholes=${wholes} />`}
        ${canCustomize() && html`<div class="layout-whole-actions"><${ChangeWithPi} /></div>`}
        ${wholes.length > 0 && html`<div class="label">Parts</div>`}
        <div class="sheet-list layout-areas" ref=${parts}>
            ${areas.map(
                (each) => html`<${Area}
                    key=${each.area.id}
                    ...${each}
                    open=${open === each.area.id}
                    onToggle=${() => setOpen(open === each.area.id ? undefined : each.area.id)}
                />`,
            )}
        </div>
        <${ExtensionPreferences} />`;
}
