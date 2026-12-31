// The navigation view's inputs, the frame used by custom views, and a route out when no view loads.
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { startTouchHold } from "./assistant-hold.js";
import { control } from "./control-view.js";
import { Avatar } from "./avatar.js";
import { keyHint } from "./keys.js";
import { serviceOf } from "./points.js";
import { drawPin, resolvedRailPins } from "./rail-pins.js";
import { EssentialNav, toggleSessions } from "./sessions.js";
import { defineItem, layoutItems } from "./slots.js";
import {
    canSteer,
    closeSheet,
    collab,
    isUnread,
    navigate,
    openId,
    openSheet,
    scoped,
    sessionUnread,
    store,
    toggleNavigation,
    toSessions,
    workspaceOrder,
} from "./store.js";
import { motionLevel, prefs, toggleList } from "./theme.js";
import { html, Icon, useScrollMore } from "./ui.js";
import { hasView, renderDefault, renderView, viewKey } from "./views.js";
import { LIST_OVER, TOUCH_WIDE } from "./wide.js";
import { Drawn, drawn } from "./workspace-parts.js";

// Existing slot identities survive a missing or replaced provider, including hidden and ordered items in Layout.
for (const [id, label, order, more] of [
    ["sessions", "Sessions", 100, { required: true }],
    ["new", "New session", 150, { note: "When the sidebar is folded" }],
    ["tiles", "Numbered sessions", 160, { note: "When the sidebar is folded" }],
    ["activity", "Activity", 200],
    ["tools", "Tools", 400],
    ["account", "Account", 1000, { fixed: true }],
]) {
    defineItem("rail", { id: `core:${id}`, label, order, ...more, render: () => null });
}

const single = ["Sessions", "Activity", "Assistant", "Tools", "Tiles", "Pins"];
const exclusive = single.map((part) => ["Items", part]);
const destinations = ["activity", "tools", "account"];

// The drawer may be the only list, even on desktop. Check which parts are actually mounted at the tap.
function showSessions(mobile, folded) {
    const { sheet, board, page, family, conversationId, drawer } = store.state;
    const home = conversationId === null;
    const atHome = home && !board && !page && !family;

    if (sheet) {
        closeSheet();
    }

    if (!sheet && !drawn("sessions") && (!mobile || atHome)) {
        toggleSessions();
    } else if (mobile || (family && !sheet && !board && !page)) {
        toSessions();
    } else if (sheet || board || page) {
        store.set({ board: false, boardAgents: null, page: null });

        if (LIST_OVER.matches ? !drawer && !home : folded) {
            toggleList();
        }
    } else if (!LIST_OVER.matches || !home) {
        toggleList();
    }
}

function shortcuts() {
    const shared = collab();

    return Object.freeze(
        workspaceOrder().map((session) =>
            Object.freeze({
                id: session.id,
                title: session.title ?? "New session",
                busy: Boolean(session.busy),
                waiting: Boolean(session.waiting),
                failed: Boolean(session.failed),
                background: session.background > 0,
                unread: (shared && sessionUnread(session)) || isUnread(session.id),
            }),
        ),
    );
}

/** Where a module's own place would show: `pocket.rail` with `group: "navigation"` decides by it (`shows`). */
const whereOf = (mobile) => ({
    location: mobile ? "bar" : "rail",
    touchWide: TOUCH_WIDE.matches,
});

// As in the drawer, ask the slot for each visible pin. Keep a widget's live mark and third-party controls opaque.
function ordered(mobile, parts) {
    const entries = [];

    for (const { item, hidden } of layoutItems("rail")) {
        if (hidden) {
            continue;
        }

        if (item.place) {
            const button = item.place(whereOf(mobile));

            if (button) {
                const { id, title: label, badge, open: active } = button;

                entries.push(Object.freeze({ id, label, pin: false, badge, active }));
                parts[id] = () => drawPin(button, { place: true });
            }
        } else if (!item.pin && !item.pins) {
            entries.push(Object.freeze({ id: item.id, label: item.label, pin: false }));
        } else if (!mobile) {
            item.render({
                pin: (pin) => {
                    const { id, title, badge, open } = pin;

                    entries.push(
                        Object.freeze({ id, label: title, pin: true, badge, active: open }),
                    );
                    parts[id] = () => drawPin(pin);
                },
            });
        }
    }

    return Object.freeze(entries);
}

/** The original flat summaries, including the active section and counts, for existing navigation views. */
function summaries({ root, board, sheetPin, page, panel, entries, needsYou, working, waiting }) {
    const marked = entries.filter((entry) => entry.pin && entry.active);
    const pinned = (id) => marked.some((entry) => entry.id === id);
    const active = pinned(sheetPin)
        ? null
        : root
          ? `core:${root}`
          : board
            ? pinned(`core:${board}`)
                ? null
                : "core:activity"
            : page || panel
              ? marked.some(({ id }) => id.startsWith("ext:"))
                  ? null
                  : "core:tools"
              : "core:sessions";
    const counts = {
        "core:sessions": needsYou,
        "core:activity": working + waiting,
        "core:tools": 0,
    };
    const items = [];

    for (const { id, label, pin, badge, active: open } of entries) {
        if (pin) {
            items.push(Object.freeze({ id, label, badge, active: open }));
        } else if (Object.hasOwn(counts, id) || open !== undefined) {
            items.push(
                Object.freeze({
                    id,
                    label,
                    badge: badge ?? String(counts[id] || ""),
                    active: open ?? active === id,
                }),
            );
        }
    }

    return { active, items: Object.freeze(items) };
}

function AvatarPart() {
    const { me, users } = store.state;

    return me
        ? html`<${Avatar} person=${users.find((each) => each.id === me.id) ?? me} size=${20} />`
        : html`<${Icon} name="users" size=${19} />`;
}

/** The legacy wrapper, never around the standard view. Account and attention remain independent. */
function Frame({ mobile, across, setAcross, children }) {
    const more = useScrollMore();
    const ref = useRef(null);
    const track = useMemo(
        () => (element) => {
            ref.current = element;
            more(element);
        },
        [more],
    );

    useLayoutEffect(() => {
        const element = ref.current;

        setAcross(
            !mobile &&
                !element.closest(".sidebar") &&
                getComputedStyle(element.parentElement).flexDirection.startsWith("column"),
        );
    });

    return html`<nav
        class=${`rail places-rail ${mobile ? "mobile-rail" : "desktop-rail"} ${across ? "across" : ""}`}
        data-part="rail"
        aria-label="Main navigation"
        ref=${track}
    >
        <div class="navigation-view" data-part="navigation-view">${children}</div>
        <${EssentialNav} />
    </nav>`;
}

/** Only the exits. The normal rail, menus, pins and gestures need no second implementation here. */
function Recovery({ mobile, folded, part }) {
    const button = (id, title, icon, run) => html`<button
        type="button"
        class=${`rail-button rail-place rail-${id}`}
        data-nav=${id}
        title=${title}
        aria-label=${title}
        onClick=${run}
    >
        <${Icon} name=${icon} size=${19} />
        <span class="rail-label">${title}</span>
    </button>`;

    const controls = {
        Sessions: button("sessions", "Sessions", "chat", () => showSessions(mobile, folded)),
        Activity: button("activity", "Activity", "pulse", () =>
            toggleNavigation({ type: "activity" }),
        ),
        Tools: button("tools", "Tools", "grid", () => toggleNavigation({ type: "tools" })),
    };

    // A wrapper keeps its frame and its own independent Account even as its BuiltIn is unloaded.
    if (part) {
        return part === "Items" ? Object.values(controls) : (controls[part] ?? null);
    }

    return html`<nav
        class=${`rail places-rail ${mobile ? "mobile-rail" : "desktop-rail"}`}
        data-part="rail"
        data-recovery="navigation"
        aria-label="Main navigation"
    >
        ${Object.values(controls)}
        <${EssentialNav} />
    </nav>`;
}

export function Navigation({ mobile, folded, needs, work, agents }) {
    const { me, conversationId, board, page, extPanel, drawer, sheet } = store.state;
    const root = useRef(null);
    const hold = useRef(null);
    const [across, setAcross] = useState(false);
    const valid = () =>
        me &&
        store.state.me?.id === me.id &&
        store.state.me?.role === me.role &&
        conversationId === store.state.conversationId;
    const canStart = () => valid() && canSteer() && !scoped();

    useLayoutEffect(
        () => () => hold.current?.abortPending(),
        [me, conversationId, viewKey("navigation")],
    );

    if (
        !sheet ||
        sheet.navigationRoot ||
        (!sheet.section && [...destinations, "menu", "places"].includes(sheet.type))
    ) {
        root.current = destinations.includes(sheet?.type) ? sheet.type : null;
    }

    // The same frozen facts for all the parts drawn together, rather than one workspace walk per part.
    let snapshot;
    const recovery = (part) => html`<${Recovery} mobile=${mobile} folded=${folded} part=${part} />`;

    function describe(part = hasView("navigation") ? "Items" : null) {
        snapshot ??= inputs();

        return { ...snapshot, model: { ...snapshot.model, part } };
    }

    function inputs() {
        const parts = { Avatar: AvatarPart };
        const entries = ordered(mobile, parts);
        const companion = serviceOf("core:pip")?.get();
        const model = {
            location: mobile ? "bar" : "rail",
            across: mobile || across,
            folded,
            conversationId,
            activeId: openId(),
            shortcuts: shortcuts(),
            entries,
            needsYou: needs,
            ...work,
            agents: Object.freeze({ ...agents }),
            steer: canSteer(),
            root: root.current,
            board: board || null,
            page: Boolean(page),
            panel: Boolean(extPanel),
            sheetPin:
                entries.find(({ pin, id }) => pin && id === `core:${sheet?.type}`)?.id ?? null,
            drawer,
            listOver: LIST_OVER.matches,
            touchWide: TOUCH_WIDE.matches,
            // Older views still get these facts, not the service or its controls.
            assistant: Boolean(parts["core:assistant"]),
            pipBusy: Boolean(companion?.busy),
            pipUnread: Boolean(companion?.news),
            newHint: keyHint("core:new-session"),
            sidebarHint: keyHint("core:sidebar"),
            reducedMotion: motionLevel() === "reduced",
            density: prefs().density,
        };
        const actions = {
            home: () => valid() && toSessions(),
            open(id) {
                if (!valid() || typeof id !== "string") {
                    return;
                }

                if (id === "core:sessions") {
                    showSessions(mobile, folded);
                } else if (destinations.some((name) => id === `core:${name}`)) {
                    toggleNavigation({ type: id.slice(5) });
                } else {
                    const own = layoutItems("rail").find(
                        ({ item }) => item.id === id && item.place,
                    );

                    if (own) {
                        own.item.place(whereOf(mobile))?.onClick();
                    } else if (!mobile) {
                        resolvedRailPins()
                            .find((item) => item.id === id)
                            ?.onClick();
                    }
                }
            },
            session(id) {
                if (valid() && workspaceOrder().some((session) => session.id === id)) {
                    navigate(id);
                }
            },
            hold(event) {
                if (
                    valid() &&
                    model.assistant &&
                    serviceOf("core:pip")?.get().assistant &&
                    event instanceof window.PointerEvent &&
                    event.type === "pointerdown" &&
                    event.currentTarget?.isConnected
                ) {
                    hold.current = startTouchHold(event, {
                        onBeforeStart: closeSheet,
                        current: () =>
                            valid() &&
                            layoutItems("rail").some(
                                ({ item, hidden }) =>
                                    !hidden &&
                                    item.id === "core:assistant" &&
                                    item.place?.(whereOf(mobile)),
                            ),
                    });
                }
            },
            ...(canStart()
                ? { newSession: () => canStart() && openSheet({ type: "cwd", mode: "new" }) }
                : {}),
        };

        const account = control(
            "account",
            { Mark: html`<${AvatarPart} />`, Label: "Account" },
            {
                compact: mobile,
                active: model.root === "account",
                optional: { Hint: me?.name },
            },
        );

        if (account) {
            parts.Account = () => html`<button
                type="button"
                class="rail-button rail-place rail-account"
                data-nav="account"
                data-part="rail-button"
                aria-label="Account"
                title=${`${me?.name ?? "Account"} · ${me?.role ?? "guest"}`}
                aria-expanded=${model.root === "account"}
                ...${account.props}
                onClick=${() => actions.open("core:account")}
            >${account.body}</button>`;
        }

        for (const name of ["Items", ...single]) {
            parts[name] = () =>
                renderDefault(
                    "navigation",
                    () => recovery(name),
                    () => describe(name),
                );
        }

        return { model: { ...model, ...summaries(model) }, actions, parts, exclusive };
    }

    return html`<${Drawn} name="navigation" />${renderView(
        "navigation",
        () => recovery(hasView("navigation") ? "Items" : null),
        describe,
        (node) =>
            html`<${Frame} mobile=${mobile} across=${across} setAcross=${setAcross}>${node}<//>`,
    )}`;
}
