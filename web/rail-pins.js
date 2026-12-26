// User-pinned shortcuts in the navigation rail (and the mobile session drawer).
import { widgetOf } from "./widget-target.js";
import { startTouchHold } from "./assistant-hold.js";
import { extensionRailItems } from "./extension-ui.js";
import { allArtifactsAvailable, subagentsAvailable, widgetsAvailable } from "./features.js";
import { peeksOn, togglePeeks } from "./peeks.js";
import { pipAvailable, pipShown, pipUnread, togglePip } from "./pip.js";
import { prefetchRunning } from "./running-fetch.js";
import { closeSheet, openSheet, store } from "./store.js";
import { isRailPinned, railPins, toggleRailPin } from "./theme.js";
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

/** Resolve all currently available pinned shortcuts in the user's pin order. */
export function resolvedRailPins() {
    const ids = railPins();
    const starred = widgetsAvailable() ? favorites().slice(0, 6) : [];
    // On a large touch screen the rail has every open widget too, where a computer has pills over the message box.
    const opened = widgetsAvailable() ? railWidgets() : [];
    const others = opened.filter((each) => !starred.some(({ id }) => id === each.id));

    if (ids.length === 0 && starred.length === 0 && others.length === 0) {
        return [];
    }

    const { sessions, board, pip, server, sheet } = store.state;
    const extById = new Map(extensionRailItems().map((item) => [item.id, item]));
    const busy = sessions.filter((session) => session.busy || session.background > 0).length;
    const agents = countSubagents(sessions);
    const live = agents.working + agents.waiting;
    const failing = agents.failed - agents.dealt > 0;
    const items = [];

    for (const id of ids) {
        const ext = extById.get(id);

        if (ext) {
            items.push({
                id,
                label: ext.title,
                title: ext.title,
                iconPath: ext.iconPath,
                badge: ext.badge,
                open: ext.open,
                toggles: ext.toggles,
                onClick: ext.onClick,
            });
            continue;
        }

        switch (id) {
            case "core:running":
                items.push({
                    id,
                    label: "Running",
                    title: "Running now",
                    icon: "pulse",
                    badge: busy > 0 ? String(busy) : "",
                    open: board === "running",
                    toggles: true,
                    onPointerDown: () =>
                        board !== "running" && prefetchRunning().catch(() => undefined),
                    onClick: () => {
                        closeSheet();
                        toggleBoard("running");
                    },
                });
                break;

            case "core:subagents":
                if (!subagentsAvailable()) {
                    break;
                }

                items.push({
                    id,
                    label: "Subagents",
                    title: "Subagents",
                    icon: "fork",
                    badge: live > 0 ? String(live) : "",
                    alert: failing || agents.waiting > 0,
                    open: board === "subagents",
                    toggles: true,
                    onClick: () => {
                        closeSheet();
                        toggleBoard("subagents");
                    },
                });
                break;

            case "core:pip":
                if (pipAvailable()) {
                    const open = pipShown();
                    const unread = pipUnread();

                    items.push({
                        id,
                        label: "PiP",
                        title: "PiP, your assistant (Alt+A)",
                        icon: "pip",
                        badge: "",
                        lit: Boolean(pip?.busy),
                        news: Boolean(pip?.busy || unread),
                        open,
                        toggles: true,
                        onClick: () => {
                            closeSheet();
                            togglePip();
                        },
                    });
                }

                break;

            case "core:peeks":
                if (server?.peeks === true) {
                    const open = peeksOn();

                    items.push({
                        id,
                        label: "Peeks",
                        title: open ? "Hide peek tiles (Alt+P)" : "Peek at other sessions (Alt+P)",
                        icon: "tiles",
                        badge: "",
                        open,
                        toggles: true,
                        onClick: () => {
                            closeSheet();
                            togglePeeks();
                        },
                    });
                }

                break;

            case "core:extensions":
                items.push({
                    id,
                    label: "Extensions",
                    title: "Extensions",
                    icon: "grid",
                    badge: "",
                    open: sheet?.type === "extensions",
                    toggles: false,
                    onClick: () => openSheet({ type: "extensions" }),
                });
                break;

            case "core:widgets":
                if (!widgetsAvailable()) {
                    break;
                }

                items.push({
                    id,
                    label: "Widgets",
                    title: "Widgets",
                    icon: "widget",
                    badge: "",
                    open: sheet?.type === "widgets",
                    toggles: false,
                    onClick: () => openSheet({ type: "widgets" }),
                });
                break;

            case "core:all-artifacts":
                if (!allArtifactsAvailable()) {
                    break;
                }

                items.push({
                    id,
                    label: "Artifacts",
                    title: "All artifacts",
                    icon: "artifact",
                    badge: "",
                    open: sheet?.type === "all-artifacts",
                    toggles: false,
                    onClick: () => openSheet({ type: "all-artifacts" }),
                });
                break;
        }
    }

    // Favorite widgets: one tap from anywhere. One that runs shows its short value, as its pill does.
    for (const widget of [...starred, ...others]) {
        const now = opened.find((each) => each.id === widget.id);

        items.push({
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
    }

    return items;
}

/** Pinned shortcuts rendered inside the desktop rail or as a compact strip in the mobile drawer. */
export function PinnedRailShortcuts({ compact = false, onPick = null }) {
    const items = resolvedRailPins();
    const more = useScrollMore();

    if (items.length === 0) {
        return null;
    }

    const renderButton = (item) => {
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
    };

    return html`<div
        class=${compact ? "drawer-pins" : "rail-pins"}
        ref=${compact ? null : more}
        role="group"
        aria-label="Pinned shortcuts"
    >
        ${items.map(renderButton)}
    </div>`;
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
