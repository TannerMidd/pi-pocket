// The session bar's boundary. Back, Menu, PiP's exit and recovery must work without a browser module.
// The selected provider gets display facts and scoped mounts, never a session record, path or jump ref.
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { folderColor } from "./avatar.js";
import { canGoBack, goBack } from "./back.js";
import { inPane } from "./pane-context.js";
import { PeopleButton } from "./chat.js";
import { subagentsAvailable } from "./delegation.js";
import { openFind } from "./find-open.js";
import { openMedia } from "./media.js";
import { keyHint } from "./keys.js";
import { LinkedSessions } from "./linked-sessions.js";
import { closePip, pipAvailable, pipBoard } from "./pip.js";
import { EssentialNav, sessionMark } from "./sessions.js";
import { headLabel } from "./sheets/branch.js";
import { nameOf } from "./sheets/paths.js";
import { DEFAULTS } from "./shipped-points.js";
import { defineItem, layoutItems } from "./slots.js";
import {
    canSteer,
    navigateUp,
    openSheet,
    store,
    toggleNavigation,
    toSessions,
    worktreeReleasedOf,
} from "./store.js";
import { openSubagents } from "./subagents.js";
import { html, Icon, modelLabel, shortModelName, shortPath, useEdge } from "./ui.js";
import { hasView, renderView, useInside, viewKey } from "./views.js";
import { TOUCH, WIDE } from "./wide.js";

// The app's own buttons, with their saved ids: a module names them in `before` and `after`. The buttons of a feature come
// from its module (`pocket.topbar`).
defineItem("topbar", {
    id: "core:find",
    label: "Find",
    order: 150,
    // The session's own: the bar's button point draws it.
    render: () => null,
});
defineItem("topbar", {
    id: "core:people",
    label: "People",
    order: 700,
    render: () => html`<${PeopleButton} />`,
});
defineItem("topbar", {
    id: "core:menu",
    label: "Menu",
    order: 1000,
    fixed: true,
    render: () =>
        html`<button
            class="icon-button navigation-trigger"
            aria-label="Menu"
            title="Menu"
            aria-expanded=${store.state.sheet?.type === "menu" && !store.state.sheet.section}
            disabled=${!store.state.me}
            onClick=${() => toggleNavigation({ type: "menu" })}
        >
            <${Icon} name="more" size=${18} />
        </button>`,
});
// PiP opened as a board: its × closes it, back to what was in the session's place.
defineItem("topbar", {
    id: "core:pip-close",
    label: "Close PiP",
    available: pipAvailable,
    order: 1100,
    fixed: true,
    render: () =>
        pipBoard() &&
        html`<button
            class="icon-button pip-close"
            aria-label="Close PiP"
            title="Close PiP"
            onClick=${closePip}
        >
            <${Icon} name="close" />
        </button>`,
});

/** Only live extension controls, in their saved order. No module can add a menu action here. */
function overflow(ids) {
    const left = layoutItems("topbar")
        .filter(
            ({ hidden, item }) => !hidden && item.id.startsWith("ext:") && ids.includes(item.id),
        )
        .map(({ item }) => item.id);

    if (left.join() !== store.state.barLeft.join()) {
        store.set({ barLeft: left });
    }
}

const BAR = DEFAULTS.topbar?.split(":")[1];
/** The buttons that go through the bar's button point, whichever module gives them. */
const SESSION_BUTTONS = new Set(["core:find", "core:subagents", "core:artifacts"]);

/** The legacy parts resolve the installed provider's public child points, not a second drawing. */
function child(point, original, describe) {
    const known = store.state.server?.ui?.some(
        (entry) => entry.module === BAR && entry.shipped === true,
    );

    return known ? renderView(`${BAR}.${point}`, original, describe) : original();
}

/** Keep the protected attention count and its audience out of the public model. */
function useBackStatus(sessions, conversationId, me) {
    return useMemo(() => {
        const others = sessions.filter(
            (session) => session.waiting && !session.archived && session.id !== conversationId,
        );

        return {
            listed: sessions.find((session) => session.id === conversationId),
            waiting: others.length,
            forYou:
                me &&
                canSteer() &&
                others.every(
                    ({ approval }) =>
                        approval?.requestedBy !== undefined &&
                        (approval.form ? approval.requestedBy === me.id : me.role === "owner"),
                ),
        };
    }, [sessions, conversationId, me]);
}

function visibleTo(me, id) {
    return me && (!me.sessions || me.sessions.some((session) => String(session) === String(id)));
}

/** Check the target also at dispatch, before a pending redraw can retire its old mount. */
function forSession(me, id) {
    return (run) =>
        (...args) => {
            const state = store.state;

            if (
                me &&
                state.me?.id === me.id &&
                state.me.role === me.role &&
                visibleTo(state.me, id) &&
                state.conversationId === id &&
                state.view.conversation?.id === id &&
                !state.missing &&
                !state.board &&
                !state.page &&
                !state.family
            ) {
                run(...args);
            }
        };
}

/** Before the module loads or when it fails: a label and the real, path-bearing menu target. */
function Recovery({ heading, open, ids }) {
    useLayoutEffect(() => {
        if (ids) {
            overflow(ids);
        }
    }, [ids]);

    return html`<div class="title">
        ${open()}
        <span class="title-main" data-part="topbar-title" aria-hidden="true">${heading}</span>
    </div>`;
}

/** A hot swap must not strand keyboard focus on the body, or take it back from a sheet or the editor. */
function useBarFocus(conversationId) {
    const focused = useRef(null);

    useLayoutEffect(() => {
        const last = focused.current;

        if (!last || document.activeElement === last.target) {
            return;
        }

        focused.current = null;

        if (
            last.id !== conversationId ||
            last.target.isConnected ||
            document.activeElement !== document.body ||
            store.state.sheet ||
            store.state.launcher
        ) {
            return;
        }

        const button = [...last.bar.querySelectorAll("button:enabled")].find(
            (each) =>
                each.checkVisibility() &&
                (last.target.dataset.item
                    ? each.dataset.item === last.target.dataset.item
                    : each.ariaLabel && each.ariaLabel === last.target.ariaLabel),
        );

        (button ?? last.bar.querySelector(".navigation-trigger"))?.focus({ preventScroll: true });
    });

    return (event) => {
        focused.current = { target: event.target, bar: event.currentTarget, id: conversationId };
    };
}

export function Topbar({ jumpSlot, essential = false }) {
    const [jump, setJump] = useState(null);

    useImperativeHandle(jumpSlot, () => setJump, []);

    const { view, server, me, sessions, conversationId, fromIndex } = store.state;
    const { listed, waiting, forYou } = useBackStatus(sessions, conversationId, me);
    const prior = inPane && canGoBack();
    const back = waiting
        ? `Back to sessions, ${waiting} waiting${forYou ? " for you" : ""}`
        : "Back to sessions";
    const conversation = view.conversation;
    const cwd = view.agent?.cwd ?? conversation?.cwd;
    const sandbox = String(cwd ?? "").match(/^gondolin:\/\/([^/]+)(?:\/(.*))?$/);
    const folder = sandbox ? `sandbox · ${sandbox[1]}` : cwd && nameOf(cwd, server?.home);
    const worktree = worktreeReleasedOf(listed ?? conversationId) ? null : conversation?.worktree;
    const source = me?.role === "owner" && worktree?.source;
    const branch = headLabel(view.branch) || worktree?.branch;
    const title =
        conversation?.title ?? listed?.title ?? (store.state.missing ? "Not found" : "Loading…");
    const heading = listed?.strictDelegation ? `Strict lead · ${title}` : title;
    const ready = Boolean(me && conversation?.id === conversationId && !store.state.missing);
    const subagent = conversation?.kind === "subagent";
    const parent = subagent && visibleTo(me, conversation.parent?.id) ? conversation.parent : null;
    const here = forSession(me, conversationId);
    const actions = {
        menu: here(() => toggleNavigation({ type: "menu" })),
        find: here(() => openFind()),
        model: here(() => openSheet({ type: "model" })),
        parent: here(() => {
            const current = store.state.view.conversation;

            if (
                parent?.id &&
                visibleTo(store.state.me, parent.id) &&
                current.kind === "subagent" &&
                current.parent?.id === parent.id
            ) {
                navigateUp(parent.id);
            }
        }),
        worktree: here(() => {
            if (store.state.view.conversation.worktree && !worktreeReleasedOf(conversationId)) {
                openSheet({ type: "worktree" });
            }
        }),
        artifacts: here(() => openMedia("artifacts")),
        subagents: here(
            () =>
                (subagentsAvailable() || store.state.view.subagents?.length > 0) && openSubagents(),
        ),
        overflow: here((ids) => {
            if (Array.isArray(ids)) {
                overflow(ids);
            }
        }),
    };

    // These two tooltips include paths. Keep them on the actual controls, not in any public props.
    const place = folder ? `, in ${folder}${branch ? ` on ${branch}` : ""}` : "";
    const path = [cwd && shortPath(cwd, server?.home), branch && `Branch ${branch}`];
    const open = () => html`<button
        class="title-open"
        aria-label=${`${heading}${place}: session menu`}
        title=${[...(cwd ? [heading, ...path] : []), "Session menu"].filter(Boolean).join("\n")}
        disabled=${!ready}
        onClick=${actions.menu}
    ></button>`;
    const inspect = () =>
        worktree &&
        html`<button
            class="title-worktree"
            aria-label=${`Worktree${branch ? ` on ${branch}` : ""}: inspect or remove it`}
            title=${`Git worktree${source ? ` of ${shortPath(source, server?.home)}` : ""}${branch ? `\nBranch ${branch}` : ""}\nInspect or remove it`}
            onClick=${actions.worktree}
        >
            <${Icon} name="fork" size=${11} />${branch || "worktree"}
        </button>`;
    const linked = () => TOUCH.matches && html`<${LinkedSessions} />`;
    // A custom frame gets all movable controls. The installed bar also fits those after Menu.
    // Without any bar to fit them, give all of them to the recovery menu instead.
    const key = viewKey("topbar");
    const custom = hasView("topbar");
    const all = layoutItems("topbar")
        .filter(({ hidden }) => !hidden)
        .map(({ item }) => item);
    const first = all.findIndex((item) => item.fixed);
    const inside = all.filter((item, index) =>
        custom || !key ? !item.fixed : first < 0 || index < first,
    );
    const following = all.filter((item) => !inside.includes(item));
    const ids = Object.freeze(inside.map(({ id }) => id));
    const label = () => html`<${Recovery} heading=${heading} open=${open} />`;

    const snapshot = () => {
        const mark = listed && sessionMark(listed);
        const shape = mark?.shape.split(" ")[0];
        const agents = view.subagents ?? [];
        const name = modelLabel(view.agent);

        return {
            conversationId,
            title,
            heading,
            ready,
            folder: folder || null,
            branch: branch || null,
            worktree: Boolean(worktree),
            color: folderColor(cwd),
            state: !shape || shape === "seen" ? "idle" : shape === "fresh" ? "done" : shape,
            stateLabel: mark?.label ?? "",
            failureSeen: mark?.shape === "failed seen",
            subagent,
            subagentOf: parent?.id ?? null,
            parentTitle: parent?.title ?? null,
            model: name,
            shortModel: shortModelName(name),
            wide: WIDE.matches,
            touch: TOUCH.matches,
            items: ids,
            busy: agents.filter((agent) => agent.busy || agent.waiting).length,
            waiting: agents.filter((agent) => agent.waiting).length,
            artifacts: view.artifacts?.length ?? 0,
            findOpen: store.state.sheet?.type === "find",
            findHint: keyHint("core:find"),
        };
    };

    const button = (id, original) =>
        child("button", original, () => ({
            model: { ...snapshot(), button: id },
            actions,
            parts: { [id]: original },
        }));
    const control = (item) =>
        html`<${TopbarControl} key=${item.id} item=${item} button=${button} />`;

    const describe = () => {
        const model = snapshot();
        const titleParts = { Open: open, Worktree: inspect, Label: label };
        const controls = Object.fromEntries(inside.map((item) => [item.id, () => control(item)]));

        return {
            model,
            actions,
            parts: {
                ...titleParts,
                Title: () => child("title", label, () => ({ model, actions, parts: titleParts })),
                Items: () => inside.map(control),
                ...controls,
                Linked: () => !custom && linked(),
                Jump: () => !custom && jump,
            },
            exclusive: [
                ...ids.map((id) => ["Items", id]),
                ...Object.keys(titleParts).map((key) => ["Title", key]),
                ["Label", "Open"],
            ],
        };
    };

    const edge = useEdge("--topbar-h", (rect) => rect.bottom);
    const focus = useBarFocus(conversationId);

    useLayoutEffect(() => () => overflow([]), [conversationId, key]);

    return html`<header class="topbar" data-part="topbar" ref=${edge} onFocusIn=${focus}>
        <button
            class=${`icon-button badge-host topbar-back ${fromIndex || inPane ? "index-back" : ""}`}
            aria-label=${fromIndex ? "Back to results" : prior ? "Back in pane" : back}
            title=${fromIndex ? "Back to results" : prior ? "Back in pane" : "Sessions"}
            onClick=${fromIndex || prior ? goBack : toSessions}
        >
            <${Icon} name="back" size=${22} />
            ${!fromIndex && waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
        </button>
        ${renderView(
            "topbar",
            () => html`<${Recovery} heading=${heading} open=${open} ids=${ids} />`,
            describe,
            (node) => html`<div class="topbar-view" data-part="topbar-view">${node}</div>`,
        )}
        ${(custom || !key) && html`${linked()}${jump}`}
        ${essential && html`<${EssentialNav} />`}
        ${following.map(control)}
    </header>`;
}

function TopbarControl({ item, button }) {
    const inside = useInside(`${BAR}.button`);
    const original = () => item.render();

    return SESSION_BUTTONS.has(item.id) && !inside ? button(item.id, original) : original();
}
