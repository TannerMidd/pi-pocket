// User-pinned shortcuts in the navigation rail (and the mobile session drawer).
import { widgetOf } from "./widget-target.js";
import { startTouchHold } from "./assistant-hold.js";
import { allArtifactsAvailable, subagentsAvailable, widgetsAvailable } from "./features.js";
import { keyHint } from "./keys.js";
import { peeksOn, togglePeeks } from "./peeks.js";
import { pipAvailable, pipShown, pipUnread, togglePip } from "./pip.js";
import { prefetchRunning } from "./running-fetch.js";
import { closeSheet, openSheet, store } from "./store.js";
import { defineItem, slotItems } from "./slots.js";
import { isRailPinned, toggleRailPin } from "./theme.js";
import { html, Icon, railState, useScrollMore } from "./ui.js";
import { favorites, openThisWidget } from "./widget-open.js";
import { saidOf, Short, symbolOf, wants } from "./widget-said.js";
import { railWidgets } from "./widget-layer.js";
import { TOUCH_WIDE } from "./wide.js";

function countSubagents(sessions) {
    const totals = { working: 0, waiting: 0, failed: 0, dealt: 0 };

    for (const session of sessions) {
        const counts = session.subagents;

        if (!counts || (session.archived && !counts.working && !counts.waiting)) {
            continue;
        }

        totals.working += counts.working ?? 0;
        totals.waiting += counts.waiting ?? 0;
        totals.failed += counts.failed ?? 0;
        totals.dealt += counts.dealt ?? 0;
    }

    return totals;
}

function toggleBoard(which) {
    store.set((state) =>
        state.board === which
            ? { board: false, boardAgents: null }
            : { board: which, boardAgents: null, drawer: false, page: null, sheet: null },
    );
}

function scrollFocusedIntoView(event) {
    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

const pinned = (id, label, more) =>
    defineItem("rail", { id: `core:${id}`, label, order: 500, pin: true, ...more });

/** A pin that opens one of the app's sheets. */
const sheetPin = (id, label, title, icon, available = () => true) =>
    pinned(id, title, {
        available,
        render: ({ pin }) =>
            pin?.({
                id: `core:${id}`,
                label,
                title,
                icon,
                badge: "",
                open: store.state.sheet?.type === id,
                toggles: false,
                onClick: () => openSheet({ type: id }),
            }),
    });

// The rail's pins are items of its slot (`slots.js`), which says which are pinned and in what order. Each gives what it
// is to the place that draws it (`pin`): the rail, or the strip in the drawer and on a phone's home screen.
pinned("running", "Running now", {
    render({ pin }) {
        const { sessions, board } = store.state;
        const busy = sessions.filter((session) => session.busy || session.background > 0).length;

        return pin?.({
            id: "core:running",
            label: "Running",
            title: "Running now",
            icon: "pulse",
            badge: busy > 0 ? String(busy) : "",
            open: board === "running",
            toggles: true,
            onPointerDown: () => board !== "running" && prefetchRunning().catch(() => undefined),
            onClick: () => {
                closeSheet();
                toggleBoard("running");
            },
        });
    },
});
pinned("subagents", "Subagents", {
    available: subagentsAvailable,
    render({ pin }) {
        const agents = countSubagents(store.state.sessions);
        const live = agents.working + agents.waiting;

        return pin?.({
            id: "core:subagents",
            label: "Subagents",
            title: "Subagents",
            icon: "fork",
            badge: live > 0 ? String(live) : "",
            alert: agents.failed - agents.dealt > 0 || agents.waiting > 0,
            open: store.state.board === "subagents",
            toggles: true,
            onClick: () => {
                closeSheet();
                toggleBoard("subagents");
            },
        });
    },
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
pinned("peeks", "Peek tiles", {
    available: () => store.state.server?.peeks === true,
    render({ pin }) {
        const open = peeksOn();

        return pin?.({
            id: "core:peeks",
            label: "Peeks",
            title: `${open ? "Hide peek tiles" : "Peek at other sessions"}${keyHint("core:peeks")}`,
            icon: "tiles",
            badge: "",
            open,
            toggles: true,
            onClick: () => {
                closeSheet();
                togglePeeks();
            },
        });
    },
});
sheetPin("extensions", "Extensions", "Extensions", "grid");
sheetPin("widgets", "Widgets", "Widgets", "widget", widgetsAvailable);
sheetPin("all-artifacts", "Artifacts", "All artifacts", "artifact", allArtifactsAvailable);

// Favorite widgets: one tap from anywhere. One that runs shows its short value, as its pill does. On a large touch
// screen the rail has every open widget too, where a computer has pills over the message box.
defineItem("rail", {
    id: "core:open-widgets",
    label: "Open and favorite widgets",
    order: 600,
    available: widgetsAvailable,
    render({ pin, mobile }) {
        if (!pin || mobile) {
            return null;
        }

        const starred = favorites().slice(0, 6);
        const opened = railWidgets();
        const others = opened.filter((each) => !starred.some(({ id }) => id === each.id));
        const pins = [...starred, ...others].map((widget) => {
            const now = opened.find((each) => each.id === widget.id);

            return pin({
                id: `widget:${widget.id}`,
                // The rail's 64px hold one word.
                label: TOUCH_WIDE.matches ? widget.name.split(" ")[0] : widget.name,
                title: widget.name,
                widget: widget.id,
                icon: symbolOf(widget.name),
                badge: "",
                alert: wants(widget.id),
                open: now ? now.shown : widgetOf(widget.id) !== undefined,
                toggles: now !== undefined,
                onClick: () => {
                    closeSheet();

                    if (now) {
                        now.open();
                    } else {
                        openThisWidget(widget.id);
                    }
                },
            });
        });

        return pins.length > 0 ? pins : null;
    },
});

/** Whether an entry of the rail's slot is one of the pins, which scroll in a group of their own. */
export const isPin = ({ id, pin }) => pin || id === "core:open-widgets";

/** The pins that show, as plain records, in the rail's order. */
export function resolvedRailPins() {
    const pins = [];

    slotItems("rail", { pin: (item) => pins.push(item) });

    return pins;
}

/** One pin's button, in the rail or (`compact`) in the strip of the drawer and a phone's home screen. */
export function drawPin(item, { compact = false, onPick = null } = {}) {
    const icon =
        item.widget !== undefined && saidOf(item.widget).short
            ? html`<span class="widget-mark"><${Short} id=${item.widget} /></span>`
            : item.iconPath !== undefined
              ? html`<${Icon} path=${item.iconPath} size=${compact ? 16 : 18} />`
              : html`<${Icon} name=${item.icon} size=${compact ? 16 : 18} />`;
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
                : `rail-button rail-place rail-pinned ${item.open ? "on" : ""} ${item.lit ? "lit" : ""}`
        }
        data-part="rail-button"
        data-pin=${item.id}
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

/** Pins that stand together in the rail: they scroll on their own, so its destinations stay in reach. */
export function PinGroup({ children }) {
    const more = useScrollMore();

    return html`<div class="rail-pins" ref=${more} role="group" aria-label="Pinned shortcuts">
        ${children}
    </div>`;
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

/** Pin/unpin toggle shown beside pinnable rows in Tools and Activity. */
export function PinButton({ id, label }) {
    const pinned = isRailPinned(id);

    return html`<button
        type="button"
        class=${`icon-button rail-pin-toggle ${pinned ? "pinned" : ""}`}
        title=${pinned ? "Unpin from rail" : "Pin to rail"}
        aria-label=${pinned ? `Unpin ${label} from rail` : `Pin ${label} to rail`}
        aria-pressed=${pinned}
        onClick=${() => toggleRailPin(id)}
    >
        <${Icon} name="pin" size=${14} />
    </button>`;
}
