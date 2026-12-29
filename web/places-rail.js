// The existing sheet host keeps the trail, focus restore, Back and keyboard navigation. Give a menu only its
// available destinations and live controls. Never give it the session view, a sheet payload, or a sign-out action.
import { extensionMenuItems, extensionRailItems, railOrder } from "./extension-ui.js";
import { openWalkthrough } from "./onboarding.js";
import { pipAvailable } from "./pip.js";
import { PipRailButton } from "./pip-view.js";
import { prefetchRunning } from "./running-fetch.js";
import { subagentTotals, toggleBoard, workCounts } from "./sessions.js";
import { menuGroup, menuRow, MenuFrame } from "./sheets/menu.js";
import { layoutItems, slotItems } from "./slots.js";
import { closeSheet, collab, openSheet, signOut, store } from "./store.js";
import { isRailPinned, toggleRailPin } from "./theme.js";
import { html } from "./ui.js";
import { hasView, renderView, viewKey } from "./views.js";

const titles = { activity: "Activity", tools: "Tools", account: "Account" };

// Boards and extension pages replace the conversation but leave its view in the store.
const sessionShown = () => {
    const { board, page, conversationId, view, missing } = store.state;

    return (
        !board &&
        !page &&
        !missing &&
        conversationId != null &&
        view.conversation?.id === conversationId
    );
};

/** Parts of an older menu with a name of their own. */
const PARTS = { Pip: "core:pip", Peeks: "core:peeks" };

/** The buttons and rows of modules in Activity or Tools, in their order (`pocket.rail`, `pocket.menu`). */
function controls(type) {
    if (type === "account") {
        return [];
    }

    const rail = extensionRailItems(type).map((item) => ({ ...item, run: item.onClick }));

    if (type === "tools" && pipAvailable() && !rail.some(({ id }) => id === "core:pip")) {
        rail.push({ id: "core:pip", title: "PiP", node: html`<${PipRailButton} />` });
        rail.sort((a, b) => railOrder(a.id) - railOrder(b.id));
    }

    const here = type === "activity" && sessionShown() ? extensionMenuItems("activity") : [];

    return [
        ...rail,
        ...here.map((item) => ({
            ...item,
            title: item.label,
            here: true,
            node: menuRow(item.label, item.run, {
                icon: "grid",
                iconPath: item.iconPath,
                hint: item.hint,
                next: true,
            }),
        })),
    ];
}

/** A closed set of routes, checked both while drawing and when used. */
function routes(type) {
    const result = new Map();
    const sheet = (id) => result.set(id, () => openSheet({ type: id }));
    const section = (id) => result.set(id, () => openSheet({ type: "menu", section: id }));

    if (type === "account") {
        sheet("name");
        sheet("tools");
        sheet("activity");
        sheet("appearance");
        section("settings");

        if (collab()) {
            sheet("people");
            sheet("notifications");
        } else {
            sheet("invite");
        }
    } else if (type === "tools") {
        sheet("extensions");
        result.set("launcher", () => {
            closeSheet();
            store.set({ launcher: true });
        });

        if (sessionShown()) {
            section("all");
        }

        if (store.state.me?.role === "owner") {
            result.set("setup", openWalkthrough);
        }
    }

    // A menu that draws its own rows knows these by their old names: `core:widgets` is the route `widgets`.
    for (const { id, run } of controls(type)) {
        if (id.startsWith("core:") && !Object.values(PARTS).includes(id)) {
            result.set(id.slice(5), run);
        }
    }

    return result;
}

const signOutRow = () => menuRow("Sign out", signOut, { icon: "logout" });

function describe(type) {
    const { me, conversationId, sheet } = store.state;
    const current = () =>
        me &&
        me.id === store.state.me?.id &&
        me.role === store.state.me.role &&
        conversationId === store.state.conversationId &&
        sheet === store.state.sheet &&
        sheet?.type === type;
    const toolbar = type === "tools";
    const places = toolbar && sessionShown() ? slotItems("places") : [];
    const rows = controls(type);
    const own = rows.filter(({ id }) => !id.startsWith("core:"));
    const layout = layoutItems("rail");
    const parts = {};

    if (type === "account") {
        parts.SignOut = signOutRow;
    }

    for (const { id, node } of places) {
        parts[`place:${id}`] = () => node;
    }

    for (const { id, node } of rows) {
        parts[id] = () => node;
    }

    for (const [name, id] of Object.entries(PARTS)) {
        if (Object.hasOwn(parts, id)) {
            parts[name] = parts[id];
        }
    }

    return {
        model: {
            type,
            conversationId,
            routes: Object.freeze([...routes(type).keys()]),
            custom: hasView("navigation") || hasView("workspace"),
            hidden: Object.freeze(layout.filter(({ hidden }) => hidden).map(({ item }) => item.id)),
            pinned: Object.freeze(
                layout
                    .filter(({ item }) => item.pin && isRailPinned(item.id))
                    .map(({ item }) => item.id),
            ),
            /** Every row that modules give this menu, in its order. `here`: the open session's. */
            rows: Object.freeze(
                rows.map(({ id, title, panelPlace = null, here = false }) =>
                    Object.freeze({ id, title, panelPlace, here }),
                ),
            ),
            /** Those of installed modules in Tools. The app's own are also in `routes` and `parts`. */
            buttons: Object.freeze(
                (toolbar ? own : []).map(({ id, title, panelPlace }) =>
                    Object.freeze({ id, title, panelPlace }),
                ),
            ),
            places: Object.freeze(places.map(({ id }) => id)),
            ...(type === "activity" && {
                ...workCounts(),
                agents: Object.freeze(subagentTotals()),
            }),
        },
        actions: {
            open: (id) => current() && routes(type).get(id)?.(),
            pin(id) {
                if (
                    current() &&
                    type !== "account" &&
                    layoutItems("rail").some(({ item }) => item.id === id && item.pin)
                ) {
                    toggleRailPin(id);
                }
            },
            prefetch: () =>
                current() &&
                type === "activity" &&
                store.state.board !== "running" &&
                prefetchRunning().catch(() => undefined),
        },
        parts,
    };
}

// Even a broken, absent or overridden menu cannot remove the way to Appearance and Extensions.
function rescue(type) {
    const row = (id, label, icon) =>
        menuRow(label, () => openSheet({ type: id }), { icon, next: true });

    return menuGroup(
        null,
        type === "activity"
            ? [
                  menuRow(
                      "Running now",
                      () => {
                          closeSheet();
                          toggleBoard("running");
                      },
                      { icon: "pulse", next: true },
                  ),
              ]
            : [
                  type === "account" && row("appearance", "Appearance", "palette"),
                  row("extensions", "Extensions", "grid"),
                  type === "account" && signOutRow(),
              ],
    );
}

export function RailPage({ type }) {
    // A changed provider gets the usual MenuFrame bookmark and focus restore for this same sheet.
    return html`<${MenuFrame} key=${viewKey("core:navigation-menu")} title=${titles[type]}>
        ${renderView(
            "core:navigation-menu",
            () => rescue(type),
            () => describe(type),
            (node) => html`${node}${type === "account" && rescue(type)}`,
        )}
    <//>`;
}
