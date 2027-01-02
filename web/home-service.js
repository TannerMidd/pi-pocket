// `core:home`: what a home screen shows of the app, and where it leads (`pocket.use("core:home")`). Only what this
// person can see here already. Each way in checks who asks when it is used. How it looks is the module's: Pi Pocket's own
// is `pocket-home` in `src/server/extensions/`.
import { folderColor } from "./avatar.js";
import { guardShown } from "./features.js";
import { provideCore } from "./points.js";
import { finishedUnseen } from "./seen.js";
import { DraftLabel } from "./session-draft.js";
import { atWork } from "./session-tree.js";
import { sessionAge, sessionMark, sessionStatus, workState } from "./sessions.js";
import { nameOf } from "./sheets/paths.js";
import {
    canSteer,
    collab,
    isUnread,
    openFamily,
    openSheet,
    scoped,
    sessionUnread,
    store,
    toggleNavigation,
    workspaceOrder,
} from "./store.js";
import { lookLabel, prefs } from "./theme.js";
import { html, shortPath } from "./ui.js";
import { LIST_OVER, WIDE } from "./wide.js";
import {
    currentWorkspace,
    startInWorkspace,
    workspaceColor,
    workspaceLetter,
    workspacesOn,
} from "./workspaces.js";

const canStart = () => Boolean(store.state.me) && canSteer() && !scoped();
const isOwner = () => store.state.me?.role === "owner";

/** Whether the session list stands beside Home. Where it lies over the page or is not there, Home holds the list. */
export const listBesideHome = () => WIDE.matches && !LIST_OVER.matches;

/** Start a session: in the workspace that shows, or in a folder that the person picks. `from`: the button's selector. */
export function startSession(from) {
    const workspace = currentWorkspace();

    if (workspace) {
        startInWorkspace(workspace, from);
    } else {
        openSheet({ type: "cwd", mode: "new" });
    }
}

function guardState() {
    const { guard } = store.state;

    if (!guardShown()) {
        return null;
    }

    return guard?.enabled ? (guard.available === false ? "failed" : "on") : "off";
}

function read() {
    const { server, models, sheet } = store.state;
    const { tiling, sidebar } = prefs();
    const workspace = currentWorkspace();
    const start = shortPath(workspace?.folders[0] ?? server?.defaultCwd, server?.home) || "~";

    return {
        beside: listBesideHome(),
        canStart: canStart(),
        start: canStart() ? Object.freeze({ path: start, name: nameOf(start) }) : null,
        grouped: workspacesOn(),
        workspace:
            workspace &&
            Object.freeze({
                name: workspace.name,
                letter: workspaceLetter(workspace),
                color: workspaceColor(workspace),
                folders: workspace.folders.length,
            }),
        models: models.length,
        guard: guardState(),
        look: lookLabel(),
        tiled: Boolean(tiling),
        folded: sidebar === "rail",
        menuOpen: sheet?.type === "menu" && !sheet.section,
    };
}

let last = { key: "", facts: null };

/** The same frozen object until a fact changes, so that effects can depend on it. */
function get() {
    const next = read();
    const key = JSON.stringify(next);

    if (key !== last.key) {
        last = { key, facts: Object.freeze(next) };
    }

    return last.facts;
}

let listed = { sessions: null, byId: new Map() };

/** One of the sessions in this person's list, by id. */
function sessionOf(id) {
    const { sessions } = store.state;

    if (listed.sessions !== sessions) {
        listed = { sessions, byId: new Map(sessions.map((session) => [session.id, session])) };
    }

    return listed.byId.get(id);
}

/** How the app's own rows show a session. */
function row(id) {
    const session = sessionOf(id);

    if (!session) {
        return null;
    }

    const home = store.state.server?.home;
    const mark = sessionMark(session);
    const unseen = finishedUnseen(session);
    const status = sessionStatus(session, {
        mark,
        unseen,
        marked: isUnread(id),
        unread: collab() && sessionUnread(session),
    });
    const path = shortPath(session.cwd, home);
    const source = isOwner() && session.worktree?.source;

    return Object.freeze({
        mark: mark.shape,
        color: folderColor(session.cwd),
        status: status && Object.freeze({ text: status.text, alert: status.alert === true }),
        age: sessionAge(session, unseen),
        folder: path.startsWith("sandbox:") ? path : nameOf(session.cwd, home),
        source: source ? nameOf(source, home) : null,
        path: isOwner() ? path : null,
    });
}

/** What goes on in a session, its commands in the background too. */
function work(id) {
    const session = sessionOf(id);

    return session
        ? Object.freeze({ state: workState(session), active: Boolean(atWork(session)) })
        : null;
}

let ordered = { sessions: null, ids: Object.freeze([]) };

/** The sessions that Alt+1 to Alt+9 open, and the rest after them. */
function order() {
    const sessions = workspaceOrder();

    if (ordered.sessions !== sessions) {
        ordered = { sessions, ids: Object.freeze(sessions.map(({ id }) => id)) };
    }

    return ordered.ids;
}

/** Says that a session has a draft here, and what kind. A module gets a place for it, not the words. */
function Draft({ id, labelId }) {
    const session = sessionOf(id);

    return session && html`<${DraftLabel} session=${session} labelId=${labelId} />`;
}

const SCOPES = ["all", "work", "attention"];
/** The menu of a workspace's folders opens at Home's own button. */
const START = '[data-start="home"]';

provideCore(
    "home",
    Object.freeze({
        get,
        /** Calls `run` when a fact changes. Returns how to stop. */
        subscribe(run) {
            let seen = get();

            return store.subscribe(() => {
                const now = get();

                if (now !== seen) {
                    seen = now;
                    run();
                }
            });
        },
        order,
        work,
        row,
        Draft,
        keysFree: () => !store.state.sheet && !store.state.launcher,
        start() {
            if (canStart()) {
                startSession(START);
            }
        },
        menu: () => toggleNavigation({ type: "menu" }),
        appearance: () => openSheet({ type: "appearance" }),
        providers() {
            if (isOwner()) {
                openSheet({ type: "providers" });
            }
        },
        index(scope, from) {
            if (SCOPES.includes(scope)) {
                openFamily(scope, "", from instanceof Element ? from : undefined);
            }
        },
    }),
);
