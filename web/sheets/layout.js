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
/** The part that `area` names, by its own id or its slot's: none when Appearance opens at no part. */
const areaOf = (id) =>
    id === undefined ? undefined : AREAS.find((each) => each.id === id || each.slot === id)?.id;

// ─── Undo ────────────────────────────────────────────────────────────────────

/** This person's layout as it stands: who draws each part, what the parts hold, and the rail's pins. */
function arrangement() {
    const { layout, railPins } = prefs();
    const views = Object.fromEntries(Object.keys(VIEW_SLOTS).map((id) => [id, viewChoice(id)]));

    return { person: store.state.me?.id, views, layout, railPins };
}

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);

/** The last change made here, as the arrangements `before` and `after` it, or null. */
let last = null;

/** Undo holds only while the layout is as that change left it: it never takes back what came later, from elsewhere. */
const undoable = () => last !== null && same(last.after, arrangement());

/** Read what another tab saved since, so a change and its Undo start from there. */
const refresh = () => setPrefs({});

/** Every change here goes through this, one item's or the whole layout's, so that Undo takes back the last one. */
function change(run) {
    refresh();
    const before = arrangement();

    run();
    const after = arrangement();

    if (!same(before, after)) {
        last = { before, after };
    }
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
    refresh();

    if (undoable()) {
        const { views, layout, railPins } = last.before;

        setPrefs({ layout, railPins });
        setLayoutViews(views);
    }

    last = null;
}

/** Every part and item as the app has them. */
const resetAll = () =>
    change(() => {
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
                on=${uses(views)}
                onChoose=${() => change(() => setLayoutViews(views))}
            />`,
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
function Views({ slot, options }) {
    const chosen = viewChoice(slot);
    const gone = chosen !== null && !options.some(({ id }) => id === chosen);

    return html`<div role="radiogroup" aria-label=${`${VIEW_SLOTS[slot]}: drawn by`}>
        <${Choice}
            name=${`view-${slot}`}
            label="Built-in"
            on=${chosen === null}
            onChoose=${() => change(() => setViewChoice(slot, null))}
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
                onChoose=${() => change(() => setViewChoice(slot, id))}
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
                    html`<${Views} slot=${id} options=${options} />`
                }
                ${items.length > 0 && html`<${Items} slot=${slot} />`}
                <div class="layout-actions">
                    ${area.view && canCustomize() && html`<${ChangeWithPi} part=${id} />`}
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
    const wholes = wholeLayouts();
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
            <span>${wholes.length > 0 ? "Whole layout" : "Layout"}</span>
            ${undoable() && html`<button class="button ghost small" onClick=${undo}>Undo</button>`}
            ${
                changed &&
                html`<button class="button ghost small" onClick=${resetAll}>Reset all</button>`
            }
        </div>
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
