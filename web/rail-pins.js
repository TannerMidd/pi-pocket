// User-pinned shortcuts in the navigation rail (and the mobile session drawer).
import { startTouchHold } from "./assistant-hold.js";
import { keyHint } from "./keys.js";
import { pipAvailable, pipShown, pipUnread, togglePip } from "./pip.js";
import { closeSheet, openSheet, store } from "./store.js";
import { itemOrder } from "./shipped-points.js";
import { defineItem, SLOTS, slotItems } from "./slots.js";
import { html, Icon, railState } from "./ui.js";
import { saidOf, Short } from "./widget-said.js";

function scrollFocusedIntoView(event) {
    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

// The rail's pins are items of its slot (`slots.js`), which says which are pinned and in what order. Each gives what it
// is to the place that draws it (`pin`): the rail, or the strip in the drawer and on a phone's home screen. Those of the
// app's own modules come with `pocket.rail` (`extension-ui.js`). Extensions is the app's: the way to turn a module on.
const pinned = (id, label, more) =>
    defineItem("rail", {
        id: `core:${id}`,
        label,
        order: itemOrder(`core:${id}`, "rail"),
        pin: true,
        ...more,
    });

pinned("pip", "PiP", {
    available: pipAvailable,
    render({ pin }) {
        const busy = Boolean(store.state.pip?.busy);

        return pin?.({
            id: "core:pip",
            label: "PiP",
            title: `PiP, your assistant${keyHint("core:pip")}`,
            icon: "pip",
            badge: "",
            lit: busy,
            news: Boolean(busy || pipUnread()),
            open: pipShown(),
            toggles: true,
            onClick: () => {
                closeSheet();
                togglePip();
            },
        });
    },
});
pinned("extensions", "Extensions", {
    order: SLOTS.rail.extensions,
    render: ({ pin }) =>
        pin?.({
            id: "core:extensions",
            label: "Extensions",
            title: "Extensions",
            icon: "grid",
            badge: "",
            open: store.state.sheet?.type === "extensions",
            toggles: false,
            onClick: () => openSheet({ type: "extensions" }),
        }),
});

/** Whether an entry of the rail's slot is one of the pins, which scroll in a group of their own. */
export const isPin = ({ pin }) => pin;

/** The pins that show, as plain records, in the rail's order. */
export function resolvedRailPins() {
    const pins = [];

    slotItems("rail", { pin: (item) => pins.push(item) });

    return pins;
}

/**
 * One pin's button, in the rail or (`compact`) in the strip of the drawer and a phone's home screen. With `place`, a
 * button that is no pin: it has a place of its own in the rail and in a phone's bar.
 */
export function drawPin(item, { compact = false, place = false, onPick = null } = {}) {
    const icon =
        item.widget !== undefined && saidOf(item.widget).short
            ? html`<span class="widget-mark"><${Short} id=${item.widget} /></span>`
            : item.iconPath !== undefined
              ? html`<${Icon} path=${item.iconPath} size=${compact ? 16 : 18} />`
              : html`<${Icon} name=${item.icon} size=${compact ? 16 : 18} />`;
    const named = item.id.startsWith("core:") ? `rail-${item.id.slice(5)}` : "rail-ext";
    const ariaLabel = [
        item.title,
        item.badge,
        item.lit && "working",
        item.news && !item.lit && "something new",
        item.alert && "needs attention",
    ]
        .filter(Boolean)
        .join(", ");

    return html`<button
        key=${item.id}
        type="button"
        class=${
            compact
                ? `drawer-pin ${item.open ? "on" : ""} ${item.lit ? "lit" : ""}`
                : `rail-button rail-place ${place ? named : "rail-pinned"} ${item.open ? "on" : ""} ${item.lit ? "lit" : ""}`
        }
        data-part="rail-button"
        data-pin=${place ? undefined : item.id}
        data-nav=${place ? item.id.replace(/^core:/, "") : undefined}
        data-state=${railState(item.open, Boolean(item.badge || item.news || item.alert))}
        title=${item.title}
        aria-label=${ariaLabel}
        aria-pressed=${item.toggles ? item.open : undefined}
        onFocus=${scrollFocusedIntoView}
        onPointerDown=${(event) => {
            item.onPointerDown?.(event);

            if (item.id === "core:pip") {
                startTouchHold(event, {
                    onBeforeStart: () => {
                        onPick?.();
                        closeSheet();
                    },
                });
            }
        }}
        onClick=${() => {
            onPick?.();
            item.onClick();
        }}
    >
        ${icon}
        <span class=${compact ? "drawer-pin-label" : "rail-label"}>${item.label}</span>
        ${item.badge !== "" && html`<span class="rail-count">${item.badge}</span>`}
        ${item.alert && html`<span class="rail-trouble" aria-hidden="true"></span>`}
        ${item.news && html`<span class="rail-news" aria-hidden="true"></span>`}
    </button>`;
}

/** The pins as a strip, in the drawer and on a phone's home screen. */
export function PinStrip({ onPick = null }) {
    const items = slotItems("rail", { pin: (item) => drawPin(item, { compact: true, onPick }) });
    const pins = items.filter(isPin);

    return (
        pins.length > 0 &&
        html`<div class="drawer-pins" role="group" aria-label="Pinned shortcuts">
            ${pins.map(({ node }) => node)}
        </div>`
    );
}
