// Appearance → Layout: the parts of the app, each with who draws it (the app, or a view of an extension: `views.js`) and
// the order of what it holds (`slots.js`). All of it is this person's, in this browser.
import { useEffect, useRef, useState } from "preact/hooks";
import { canCustomize, startCustomizing } from "../customize.js";
import { layoutItems, move, resetSlot, setShown, slotChanged, SLOTS } from "../slots.js";
import { attempt, store } from "../store.js";
import { prefs, setPrefs } from "../theme.js";
import { html, Icon, Switch } from "../ui.js";
import { setViewChoice, setViewChoices, viewChoice, viewChoices } from "../view-choices.js";
import { VIEW_SLOTS, viewOptions } from "../views.js";
import { ExtensionPreferences } from "./extension-inspector.js";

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
    ...Object.entries(VIEW_SLOTS).map(([id, label]) => ({
        id,
        label,
        view: true,
        slot: ITEMS[id],
    })),
    ...Object.entries(SLOTS)
        .filter(([slot]) => !Object.values(ITEMS).includes(slot))
        .map(([slot, { label }]) => ({ id: slot, label, view: false, slot })),
];

const slots = Object.keys(SLOTS);
const listed = (area) => (area.slot === undefined ? [] : layoutItems(area.slot));
const areaOf = (id) => AREAS.find((each) => each.id === id || each.slot === id)?.id;

// ─── Undo ────────────────────────────────────────────────────────────────────

/** This person's layout before the last change to all of it at once: `{ person, views, layout, railPins }`, or null. */
let before = null;

function changeAll(change) {
    const { layout, railPins } = prefs();

    before = { person: store.state.me?.id, views: viewChoices(), layout, railPins };
    change();
}

/** A whole layout changes only its own parts, not the viewers chosen for file types. */
function setLayoutViews(views) {
    const choices = viewChoices();

    for (const slot of Object.keys(VIEW_SLOTS)) {
        if (views[slot]) {
            choices[slot] = views[slot];
        } else {
            delete choices[slot];
        }
    }

    setViewChoices(choices);
}

function undo() {
    const { views, layout, railPins } = before;

    before = null;
    setPrefs({ layout, railPins });
    setLayoutViews(views);
}

/** Every part and item as the app has them. */
const resetAll = () =>
    changeAll(() => {
        slots.filter(slotChanged).forEach(resetSlot);
        setLayoutViews({});
    });

// ─── Whole layouts ───────────────────────────────────────────────────────────

/** The extensions that draw more than one part, which one tap can use together: `{ title, views, parts }`. */
function wholeLayouts() {
    const modules = new Map();

    for (const { id, label, view } of AREAS) {
        for (const option of view ? viewOptions(id) : []) {
            const whole = modules.get(option.module) ?? {
                title: option.moduleTitle,
                views: {},
                parts: [],
            };

            // An extension with two views of one part offers the first; the part itself has both.
            if (whole.views[id] === undefined) {
                whole.views[id] = option.id;
                whole.parts.push(label);
            }

            modules.set(option.module, whole);
        }
    }

    return [...modules.values()].filter(({ parts }) => parts.length > 1);
}

/** One choice of several, with the ring and the arrow keys of the browser's own. */
function Choice({ name, label, detail, on, onChoose }) {
    return html`<label class="setting-row layout-choice">
        <input type="radio" name=${name} checked=${on} onChange=${onChoose} />
        <div class="setting-text">
            <span>${label}</span>
            ${detail && html`<span>${detail}</span>`}
        </div>
    </label>`;
}

function WholeLayouts() {
    const wholes = wholeLayouts();

    if (wholes.length === 0) {
        return null;
    }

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
                on=${uses(views)}
                onChoose=${() => changeAll(() => setLayoutViews(views))}
            />`,
        )}
    </div>`;
}

// ─── One part ────────────────────────────────────────────────────────────────

/** Move an item, and keep the keyboard on it: its row moves in the page, and its button can come to an end. */
function moveItem(slot, id, by, event) {
    const button = event.currentTarget;

    move(slot, id, by);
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
                        onChange=${() => setShown(slot, item.id, hidden)}
                    />`
                }
            <//>`;
        })}
    </div>`;
}

/** Who draws a part: the app, or one of the views that extensions offer. */
function Views({ slot, options }) {
    const chosen = viewChoice(slot);
    const gone = chosen !== null && !options.some(({ id }) => id === chosen);

    return html`<div role="radiogroup" aria-label=${`${VIEW_SLOTS[slot]}: drawn by`}>
        <${Choice}
            name=${`view-${slot}`}
            label="Built-in"
            on=${chosen === null}
            onChoose=${() => setViewChoice(slot, null)}
        />
        ${options.map(
            ({ id, title, moduleTitle, failed }) => html`<${Choice}
                key=${id}
                name=${`view-${slot}`}
                label=${title}
                detail=${[
                    title !== moduleTitle && `From ${moduleTitle}`,
                    failed && "Failed: the built-in one shows",
                ]
                    .filter(Boolean)
                    .join(" · ")}
                on=${chosen === id}
                onChoose=${() => setViewChoice(slot, id)}
            />`,
        )}
        ${
            gone &&
            html`<${Choice}
                name=${`view-${slot}`}
                label=${chosen.split(":")[1]}
                detail="Off or not loaded: the built-in one shows until it is back"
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
            : option.failed
              ? `${option.title} failed`
              : option.title;
    }

    return slot !== undefined && slotChanged(slot) ? "Changed" : "";
}

function Area({ area, options, items, open, onToggle }) {
    const { id, label, slot } = area;
    const state = stateOf(area, options);
    const body = `layout-${id}`;

    const reset = () => {
        if (area.view) {
            setViewChoice(id, null);
        }

        if (slot !== undefined) {
            resetSlot(slot);
        }
    };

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
                    html`<${Views} slot=${id} options=${options} />`
                }
                ${items.length > 0 && html`<${Items} slot=${slot} />`}
                <div class="layout-actions">
                    ${
                        area.view &&
                        canCustomize() &&
                        html`<button
                            class="button small"
                            onClick=${() => attempt(() => startCustomizing(id))}
                        >
                            <${Icon} name="sparkle" size=${14} /> Change with Pi
                        </button>`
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
    const undoable = before !== null && before.person === store.state.me?.id;
    const areas = AREAS.map((each) => ({
        area: each,
        options: each.view ? viewOptions(each.id) : [],
        items: listed(each),
    })).filter(
        ({ area: { id, view }, options, items }) =>
            options.length > 0 ||
            items.length > 0 ||
            (view && (canCustomize() || viewChoice(id) !== null)),
    );
    const changed = areas.some((each) => stateOf(each.area, each.options) !== "");

    useEffect(() => {
        parts.current?.querySelector(".layout-area.open")?.scrollIntoView({ block: "start" });
    }, []);

    return html`<div class="label layout-label">
            <span>Layout</span>
            ${undoable && html`<button class="button ghost small" onClick=${undo}>Undo</button>`}
            ${
                changed &&
                html`<button class="button ghost small" onClick=${resetAll}>Reset all</button>`
            }
        </div>
        <${WholeLayouts} />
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
