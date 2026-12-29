// Destinations of the labeled rail. The place slot supplies the same actions as All places.
import { schedulesAvailable } from "./commands.js";
import { useChanges } from "./diff.js";
import { extensionRailItems } from "./extension-ui.js";
import {
    allArtifactsAvailable,
    backgroundAvailable,
    subagentsAvailable,
    widgetsAvailable,
} from "./features.js";
import { filesAvailable } from "./files-panel.js";
import { openWalkthrough } from "./onboarding.js";
import { PeeksRailButton } from "./peeks.js";
import { pipAvailable, PipRailButton } from "./pip.js";
import { PinButton } from "./rail-pins.js";
import { prefetchRunning } from "./running-fetch.js";
import { subagentTotals, toggleBoard, workCounts, workWords } from "./sessions.js";
import { menuGroup, menuRow, MenuFrame } from "./sheets/menu.js";
import { layoutItems, slotItems } from "./slots.js";
import { closeSheet, collab, openSheet, signOut, store } from "./store.js";
import { html } from "./ui.js";
import { hasView } from "./views.js";

// Boards and extension pages replace the conversation but leave its view in the store.
const sessionShown = () => {
    const { board, page, view, missing } = store.state;

    return !board && !page && !missing && Boolean(view.conversation);
};

const sheetRow = (label, icon, type, hint) =>
    menuRow(label, () => openSheet({ type }), { icon, hint, next: true });

const menuSection = (label, icon, section) =>
    menuRow(label, () => openSheet({ type: "menu", section }), { icon, next: true });

const PIN_ROW = "pinnable-row";

const pinnable = (id, label, row, onPointerDown = undefined) => html`<div
    key=${id}
    class=${PIN_ROW}
    onPointerDown=${onPointerDown}
>
    ${row}
    <${PinButton} id=${id} label=${label} />
</div>`;

function group(title, rows) {
    return menuGroup(
        title,
        [rows]
            .flat(Infinity)
            .filter(Boolean)
            .map((row) =>
                row.props?.class === PIN_ROW
                    ? row
                    : html`<div key=${row.key} class=${PIN_ROW}>
                          ${row}
                          <span class="rail-pin-spacer" aria-hidden="true"></span>
                      </div>`,
            ),
    );
}

function Activity() {
    const { sessions, board } = store.state;
    const work = workWords(workCounts(sessions));
    const agents = subagentTotals(sessions);
    const failed = agents.failed - agents.dealt;
    const summary = [
        agents.working && `${agents.working} working`,
        agents.waiting && `${agents.waiting} waiting for approval`,
        failed > 0 && `${failed} failed`,
    ]
        .filter(Boolean)
        .join(" · ");

    const select = (which) => {
        closeSheet();
        toggleBoard(which);
    };

    return [
        group("Across sessions", [
            pinnable(
                "core:running",
                "Running now",
                menuRow("Running now", () => select("running"), {
                    icon: "pulse",
                    hint: work || null,
                    next: true,
                }),
                () => board !== "running" && prefetchRunning().catch(() => undefined),
            ),
            subagentsAvailable() &&
                pinnable(
                    "core:subagents",
                    "Subagents",
                    menuRow("Subagents", () => select("subagents"), {
                        icon: "fork",
                        hint: summary,
                        next: true,
                    }),
                ),
        ]),
        sessionShown() &&
            group("This session", [
                backgroundAvailable() && sheetRow("Background", "terminal", "background"),
                schedulesAvailable() && sheetRow("Scheduled messages", "clock", "schedules"),
            ]),
    ];
}

const quick = new Set(["core:files", "core:browser", "core:artifacts"]);

function ToolGroups({ changes = null }) {
    const conversation = sessionShown();
    const places = conversation ? slotItems("places", { changes }) : [];
    const rail = extensionRailItems();
    const visible = new Set(places.map(({ id }) => id));
    const rows = (show) =>
        places
            .filter(({ id }) => show(id))
            .map(({ id, node }) => {
                const buttons = rail.filter(({ panelPlace }) => panelPlace === id);

                return buttons.length
                    ? buttons.map((button) => pinnable(button.id, button.title, button.node))
                    : html`<div key=${id} class="tool-place-row">${node}</div>`;
            });

    const touch = matchMedia("(pointer: coarse)").matches;
    const showPip = pipAvailable();
    const showPeeks = store.state.server?.peeks === true;

    return [
        conversation && group("Session results", [rows((id) => id === "core:changes")]),
        conversation &&
            group("Session panels", [
                rows((id) => quick.has(id) || id.startsWith("ext:")),
                menuSection("All places", "grid", "all"),
            ]),
        group("Application", [
            touch &&
                menuRow(
                    "Launcher",
                    () => {
                        closeSheet();
                        store.set({ launcher: true });
                    },
                    { icon: "command" },
                ),
            pinnable("core:extensions", "Extensions", sheetRow("Extensions", "grid", "extensions")),
            store.state.me?.role === "owner" &&
                menuRow("Set up features", openWalkthrough, { icon: "sparkle" }),
        ]),
        group("Across sessions", [
            widgetsAvailable() &&
                pinnable("core:widgets", "Widgets", sheetRow("Widgets", "widget", "widgets")),
            allArtifactsAvailable() &&
                pinnable(
                    "core:all-artifacts",
                    "All artifacts",
                    sheetRow("All artifacts", "artifact", "all-artifacts"),
                ),
            showPip && pinnable("core:pip", "PiP", html`<${PipRailButton} />`),
            showPeeks && pinnable("core:peeks", "Peek tiles", html`<${PeeksRailButton} />`),
            rail
                .filter(({ panelPlace }) => !visible.has(panelPlace))
                .map((button) => pinnable(button.id, button.title, button.node)),
        ]),
    ];
}

// No changes request goes out for a viewer or a remote workspace.
function ToolsWithChanges() {
    const { changes } = useChanges();

    return html`<${ToolGroups} changes=${changes} />`;
}

function Tools() {
    return sessionShown() && filesAvailable()
        ? html`<${ToolsWithChanges} />`
        : html`<${ToolGroups} />`;
}

/** Whether a person hid one of the rail's destinations, or draws the navigation themselves: Account leads there then. */
const offRail = (id) =>
    hasView("navigation") ||
    hasView("workspace") ||
    layoutItems("rail").some(({ item, hidden }) => item.id === id && hidden);

function Account() {
    const { me } = store.state;
    const elsewhere = [
        offRail("core:activity") && sheetRow("Activity", "pulse", "activity"),
        offRail("core:tools") && sheetRow("Tools", "grid", "tools"),
    ].filter(Boolean);

    return [
        elsewhere.length > 0 && menuGroup("Go to", elsewhere),
        menuGroup("Your account", [
            sheetRow("Your name", "users", "name", me?.name),
            collab()
                ? sheetRow("People", "users", "people")
                : sheetRow("Sign in another device", "phone", "invite"),
            collab() && sheetRow("Notifications", "unread", "notifications"),
            menuRow("Sign out", signOut, { icon: "logout" }),
        ]),
        menuGroup("Preferences", [
            sheetRow("Appearance", "palette", "appearance"),
            menuSection("App settings", "sliders", "settings"),
        ]),
    ];
}

const sections = {
    activity: ["Activity", Activity],
    tools: ["Tools", Tools],
    account: ["Account", Account],
};

export function RailPage({ type }) {
    const [title, Body] = sections[type];

    return html`<${MenuFrame} title=${title}><${Body} /><//>`;
}
