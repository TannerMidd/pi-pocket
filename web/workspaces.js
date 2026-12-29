// Workspaces in the app: which one the sidebar shows, and the ways to change them. What one is: `workspaces-model.js`.
// The names are the person's own, kept on the server for all their devices; the one that shows is this browser's.
import { FOLDER_COLORS, folderColor } from "./avatar.js";
import { attempt, notify } from "./notices.js";
import { openSheet } from "./panel-state.js";
import { personStorage } from "./person-storage.js";
import { nameOf } from "./sheets/paths.js";
import { inWorkspace, openId, uid, store } from "./store-state.js";
import { api, navigate, scoped } from "./store.js";
import { prefs } from "./theme.js";
import { html, Icon } from "./ui.js";
import { colorsFor, letterOf, workspacesOf } from "./workspaces-model.js";

const CURRENT = "workspace";
const NONE = { items: [], order: [] };

/** Whether this person groups sessions by workspace. People invited to one session have nothing to group. */
export const workspacesOn = () => prefs().sessionsBy === "workspace" && !scoped();

let last = {};

function all() {
    const { sessions, server } = store.state;
    const workspaces = store.state.workspaces ?? NONE;

    if (
        last.sessions !== sessions ||
        last.workspaces !== workspaces ||
        last.home !== server?.home
    ) {
        // The server lists sessions newest first.
        const { list, of, homes } = workspacesOf(sessions, workspaces, server?.home);

        last = {
            sessions,
            workspaces,
            home: server?.home,
            list,
            of,
            homes,
            colors: colorsFor(list, FOLDER_COLORS, folderColor),
        };
    }

    return last;
}

export const listWorkspaces = () => all().list;
export const workspaceOf = (session) => all().of.get(session.id);
/** The folder a session is under in its workspace: its lead's, or the one its worktree was made from. */
export const folderOf = (session) => all().homes.get(session.id);

export const countOf = (count) =>
    count === 0 ? "No sessions" : count === 1 ? "1 session" : `${count} sessions`;

/** What the browser had saved when this tab first read it, and for whom: another tab's later choice is its own. */
let first = {};

/** The workspace this tab shows, null for all sessions. */
function chosen() {
    const { workspace, me } = store.state;

    if (workspace !== undefined || !me) {
        return workspace ?? null;
    }

    if (first.person !== me.id) {
        first = { person: me.id, id: personStorage.get(CURRENT) ?? null };
    }

    return first.id;
}

/** The workspace the sidebar shows, or null for all of them. */
export function currentWorkspace() {
    if (!workspacesOn()) {
        return null;
    }

    const id = chosen();

    return id === null ? null : (all().list.find((item) => item.id === id) ?? null);
}

inWorkspace.test = (session) => {
    const at = currentWorkspace();

    return !at || workspaceOf(session)?.id === at.id;
};

/** Show one workspace, or all of them (null). */
export function showWorkspace(id) {
    personStorage.set(CURRENT, id);
    store.set({ workspace: id });
}

/** The server's word on a change comes as an event, usually before its answer: wait for it, so that nothing blinks. */
const heard = (test) =>
    new Promise((resolve) => {
        const look = () => test(store.state.workspaces ?? NONE);

        if (look()) {
            resolve();

            return;
        }

        const stop = store.subscribe(() => {
            if (look()) {
                finish();
            }
        });
        const timer = setTimeout(finish, 2000);

        function finish() {
            clearTimeout(timer);
            stop();
            resolve();
        }
    });

const has = (id) => (saved) => saved.items.some((item) => item.id === id);
const list = (names) =>
    names.length < 3
        ? names.join(" and ")
        : names.length === 3
          ? `${names[0]}, ${names[1]} and ${names[2]}`
          : `${names[0]}, ${names[1]} and ${names.length - 2} more`;

/** The names of the workspaces that have these folders, by the server's answer: its event can come later. */
const namesFor = (folders, saved) => {
    const { sessions, server } = store.state;
    const found = workspacesOf(sessions, saved, server?.home).list.filter((item) =>
        item.folders.some((each) => folders.includes(each)),
    );

    return [...new Set(found.map((item) => item.name))];
};

/** An id for a workspace that is not made yet. */
export const newId = () => `ws:${uid()}`;

/**
 * Save a workspace: `item`, as it was when the person began; a folder's own gets a name, and none makes a new one, `id`.
 * Only what the person changed goes to the server (a new `name`, folders to `add` and to `remove`), so another device's
 * change stays. `order`: every id, when its place changed (`""` is this one).
 */
export async function saveWorkspace(item, { id: made, name, add, remove, order }) {
    const named = item?.named === true;
    const id = named ? item.id : made;
    const saved = store.state.workspaces ?? NONE;

    if (named && !has(id)(saved)) {
        throw new Error("This workspace was deleted on another device.");
    }

    let now = saved;

    if (name !== undefined || add.length > 0 || remove.length > 0 || order) {
        ({ workspaces: now } = await api("workspaces", {
            id,
            create: !named,
            name,
            add,
            remove,
            ...(item && !named ? { replaces: item.id } : {}),
            ...(order ? { order: order.map((each) => each || id), orderWas: saved.order } : {}),
        }));
        await heard(({ items, order: places }) => {
            const at = items.find((each) => each.id === id);

            return (
                at !== undefined &&
                (name === undefined || at.name === name) &&
                add.every((each) => at.folders.includes(each)) &&
                !remove.some((each) => at.folders.includes(each)) &&
                (!order || String(places) === String(now.order))
            );
        });
    }

    showWorkspace(id);

    const at = now.items.find((each) => each.id === id);
    const places = namesFor(remove, now);

    if (places.length > 0) {
        notify("info", `Moved out of ${at.name}. Now in ${list(places)}.`);
    } else if (add.length > 0 && at.folders.length > 1) {
        // The folders were workspaces of their own, and are gone from the list.
        const home = store.state.server?.home;

        notify(
            "info",
            `${list(add.map((folder) => nameOf(folder, home)))} ${add.length === 1 ? "is" : "are"} now in ${at.name}.`,
        );
    }
}

/** Delete a name. The notice says where its sessions are now, and can put it back. */
export async function deleteWorkspace(item) {
    const { deleted, workspaces } = await api("workspaces/delete", { id: item.id });

    await heard((saved) => !has(item.id)(saved));
    showWorkspace(null);

    const now = namesFor((deleted ?? item).folders, workspaces);

    notify(
        "info",
        `Deleted ${item.name}.${now.length > 0 ? ` Its sessions are now in ${list(now)}.` : ""}`,
        // One that another device deleted first is that device's to put back.
        deleted
            ? () =>
                  attempt(async () => {
                      await api("workspaces/restore", deleted);
                      await heard(has(item.id));
                      showWorkspace(item.id);
                  })
            : undefined,
        deleted ? "Undo" : undefined,
    );
}

/**
 * New, in a workspace: a menu that says which one, and its folders. `from`: the button it opens at. `fromList`: that is
 * the session list's own New, which its filters hear of.
 */
export const startInWorkspace = (item, from, fromList = false) =>
    openSheet({ type: "workspace-start", id: item.id, from, fromList });

/** What stands for a workspace: its color, and the letter of a name that the person gave. */
export const workspaceColor = (item) => all().colors.get(item.id) ?? "var(--muted)";
export const workspaceLetter = (item) => (item.named ? letterOf(item.name) : null);

/** A workspace's mark, in its color: its letter, or a folder for one that is only a folder. */
export const WorkspaceMark = ({ item }) =>
    html`<span
        class="workspace-mark"
        style=${`--folder:${workspaceColor(item)}`}
        aria-hidden="true"
    >${workspaceLetter(item) ?? html`<${Icon} name="folder" size=${11} />`}</span>`;

/** The sidebar's title: what it shows, and the way to another workspace. `children`: that the connection is lost. */
export function WorkspaceTitle({ children }) {
    const item = currentWorkspace();
    const name = item?.name ?? "All sessions";

    return html`<button
        class="workspace-title"
        data-part="workspace-title"
        aria-haspopup="dialog"
        aria-label=${`${name}. Change workspace`}
        title=${`${name} · Change workspace`}
        onClick=${() => openSheet({ type: "workspaces" })}
    >
        ${item && html`<${WorkspaceMark} item=${item} />`}
        <span class="workspace-title-name">${name}</span>
        <${Icon} name="down" size=${14} />
        ${children}
    </button>`;
}

/** What a workspace hides must still show: a line for the sessions elsewhere that need the person. `needs`: whether one does. */
export function NeedsElsewhere({ needs }) {
    const at = currentWorkspace();

    if (!at) {
        return null;
    }

    const waiting = store.state.sessions.filter(
        (session) => !session.archived && workspaceOf(session)?.id !== at.id && needs(session),
    );

    if (waiting.length === 0) {
        return null;
    }

    const places = [...new Set(waiting.map(workspaceOf))];
    const place = places.length === 1 ? places[0].name : "other workspaces";

    const go = () =>
        waiting.length === 1
            ? navigate(waiting[0].id)
            : places.length === 1
              ? showWorkspace(places[0].id)
              : openSheet({ type: "workspaces" });

    return html`<button class="workspace-elsewhere" data-part="workspace-elsewhere" onClick=${go}>
        <span class="workspace-elsewhere-dot" aria-hidden="true"></span>
        <span>
            ${waiting.length === 1 ? "1 session needs you" : `${waiting.length} sessions need you`}${` in ${place}`}
        </span>
        <${Icon} name="chevron" size=${13} />
    </button>`;
}

// The list follows the open session: one from a notification or the launcher shows in its own workspace.
// `undefined`: none yet, so that a page that a notification opened does it too.
let followed;

store.subscribe((state) => {
    const id = openId(state);

    if (id === followed || !state.workspaces) {
        return;
    }

    const session = state.sessions.find((each) => each.id === id);

    // A session just made is not in the list yet.
    if (id !== null && !session) {
        return;
    }

    followed = id;
    const at = currentWorkspace();

    if (session && at && workspaceOf(session)?.id !== at.id) {
        showWorkspace(workspaceOf(session).id);
    }
});
