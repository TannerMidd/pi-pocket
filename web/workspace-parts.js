// Checked workspace mounts and the parts a layout left out. No store or product code here.
import { useLayoutEffect, useRef } from "preact/hooks";
import { html } from "./ui.js";
import { sessionVisit } from "./store-state.js";
import { hasView, renderDefault, renderView } from "./views.js";

const counts = { navigation: 0, sessions: 0, dock: 0, people: 0, peeks: 0, widgets: 0 };
const listeners = new Set();

/** Whether the workspace draws a part now. Both the strip and the column count as `peeks`. */
export const drawn = (name) => counts[name] > 0;

/** Hear when a part comes or goes. */
export function onDrawn(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

function count(name, by) {
    counts[name] += by;

    for (const listener of listeners) {
        listener();
    }
}

/** Beside a part, and draws nothing: the part is there for as long as this is. */
export function Drawn({ name }) {
    useLayoutEffect(() => {
        count(name, 1);

        return () => count(name, -1);
    }, []);

    return null;
}

// A whole window reserves its pieces before it draws. A request for one window gives the default only the mounts of
// that window, not a fresh set of editors, lists or windows. The phone's Sidebar is empty: Navigation is the bar.
const list = ["List", "Menu", "Resize"];
const regions = {
    Sidebar: [...list, "Navigation"],
    Sessions: list,
    Main: [
        "LeftWidgets",
        "Running",
        "Subagents",
        "Page",
        "Index",
        "NotFound",
        "Home",
        "Tabs",
        "Topbar",
        "Notices",
        "Worktrees",
        "Links",
        "PeekStrip",
        "Transcript",
        "Composer",
    ],
    Panel: ["PeekColumn", "People", "Dock", "RightWidgets"],
};
const conflicts = [
    ["Sidebar", "Sessions"],
    ["PeekColumn", "PeekStrip"],
    ...Object.entries(regions).flatMap(([region, names]) =>
        names.filter((name) => name !== "Navigation").map((name) => [region, name]),
    ),
];
const wideConflicts = [...conflicts, ["Sidebar", "Navigation"]];

/** Legacy pieces and the complete workspace both use the same guarded provider, or the small recovery layout. */
export function workspaceView(model, actions, mounts, pages, recoverPanel) {
    const { wide, sidebar, menu, route, ready } = model;
    // One available page, or the protected session controls. An arrangement can pick a page without getting the
    // underlying session, and cannot omit the editor or draw it again through another window. The transcript is
    // optional: the host's Decisions surface (`decisions.js`) shows what waits, and Stop, where no transcript does.
    const essentials = pages.length
        ? ["Worktrees", pages, "Notices"]
        : ["Topbar", "Notices", "Worktrees", ...(ready ? ["Composer"] : [])];
    // What the recovery screen draws: the essentials, and the transcript on a session.
    const recovered = pages.length
        ? essentials
        : ["Topbar", "Notices", "Worktrees", "Transcript", ...(ready ? ["Composer"] : [])];

    // This is also the recovery screen. No second implementation of tabs, links, widgets, peeks layout or resize.
    function recover(part) {
        const side = !part || part === "Sidebar" || part === "Sessions";
        const placed = route !== "session" && route !== "home";

        return html`
            ${
                wide &&
                side &&
                html`<aside
                    class=${part === "Sessions" ? "sidebar window list-only" : "sidebar window"}
                    data-part="sidebar"
                >
                    <div class="sidebar-clip">
                        ${part !== "Sessions" && mounts.Navigation()}
                        ${sidebar === "open" && menu ? mounts.Menu() : mounts.List()}
                    </div>
                </aside>`
            }
            ${
                (!part || part === "Main") &&
                html`<div class=${`pane window ${placed ? "boarded" : ""}`} data-part="pane">
                    ${recovered.map((item) => mounts[Array.isArray(item) ? item[0] : item]())}
                </div>`
            }
            ${(!part || part === "Panel") && recoverPanel?.()}
            ${!part && !wide && mounts.Navigation()}
        `;
    }

    function describe(part = null) {
        const parts = {};

        if (part) {
            for (const name of regions[part]) {
                parts[name] = mounts[name];
            }
        } else {
            Object.assign(parts, mounts);

            for (const name of Object.keys(regions)) {
                parts[name] = () =>
                    renderDefault(
                        "workspace",
                        () => recover(name),
                        () => describe(name),
                    );
            }
        }

        const required =
            part === "Main"
                ? essentials
                : part
                  ? []
                  : essentials.map((item) => ["Main", ...[item].flat()]);

        const exclusive = wide ? wideConflicts : conflicts;
        // A tile can include an approval. Reserve it across a whole window and an individual mount, too.
        const peeks = model.panel === "peeks" ? ["Panel", "PeekStrip"] : ["Main", "PeekColumn"];

        return {
            model: { ...model, part },
            instance: sessionVisit(),
            actions,
            parts,
            required,
            exclusive: model.tiles && !part ? [...exclusive, peeks] : exclusive,
        };
    }

    return renderView(
        "workspace",
        recover,
        describe,
        (node) => html`<i class="workspace-view" hidden></i>${node}`,
    );
}

// A layout can give the editor a new parent. Address the single protected field, not the shipped pane.
const editor = ".composer-wrap .composer :is(textarea, [data-composer-input])";
const indexSearch = ".family-explorer .search input";
const fields = [
    editor,
    ".pip-board-box .pip-composer textarea",
    ".sidebar .search input",
    ".home-list .search input",
];

/**
 * A provider can arrive while a person types in recovery, or change while its list or editor has focus. Keep the
 * selection in this commit alone. The fields own their words. A new session, person or modal gets no focus from here.
 */
export function useWorkspaceFocus({ me, conversationId, extensionsRev, family }, provider) {
    const before = useRef(null);
    const prior = before.current;
    const change =
        prior &&
        prior.person === me?.id &&
        prior.id === conversationId &&
        (prior.provider !== provider || prior.revision !== extensionsRev);
    const active = change && document.activeElement;
    // The shipped workspace can replace recovery after the index already took a search.
    // Two visits to the same index can have the same (null) conversation id.
    const index =
        active &&
        family &&
        prior.family === family &&
        !prior.provider &&
        provider &&
        !hasView("workspace") &&
        active.matches(indexSearch);
    const selector = index ? indexSearch : active && fields.find((name) => active.matches(name));
    const selection = selector && [
        active.selectionStart,
        active.selectionEnd,
        active.selectionDirection,
    ];

    useLayoutEffect(() => {
        before.current = {
            person: me?.id,
            id: conversationId,
            revision: extensionsRev,
            provider,
            family,
        };

        if (!selection || active.isConnected) {
            return;
        }

        const next = document.querySelector(selector);

        // The newly mounted index focuses its heading. Leave any other destination alone.
        const heading =
            index && next?.closest(".family-explorer")?.querySelector(".family-heading");
        const focus = document.activeElement;

        if (next && (focus === document.body || focus === next || focus === heading)) {
            next.focus({ preventScroll: true });

            if (typeof selection[0] === "number") {
                next.setSelectionRange?.(...selection);
            }
        }
    }, [me?.id, conversationId, extensionsRev, provider, family]);

    return change && prior.provider !== provider && document.querySelector(editor) !== null;
}
