// What a workspace is, apart from the app: a name for one or more folders. Each folder that has sessions and no name is
// one by itself, so nobody has to set anything up; `saved` (the server's `workspace-names.ts`) holds only what a person
// named. A session is always in exactly one: the one with its folder, or, for a linked session, the one of its lead.
//
//   saved = { items: [{ id, name, folders }], order: [id] }
import { familyIndex, folderRoots } from "./session-tree.js";
import { nameOf } from "./sheets/paths.js";

/** A folder's path with no separator at its end, but for a root's own (`/`, `C:\`): as the server stores it. */
const clean = (path) =>
    String(path ?? "").replace(
        /^([a-z]:[\\/])[\\/]*$|([^\\/])[\\/]+$/i,
        (_, root, last) => root ?? last,
    );

/** The folder a session's work belongs to: its own, or, in a worktree, the one the worktree was made from. */
export function sourceOf(session, worktrees = new Map()) {
    let path = clean(session.worktree?.source ?? session.worktreeReleased?.source ?? session.cwd);

    // A worktree can be made from a session that is in one itself.
    for (let step = 0; step < 8 && worktrees.has(path); step++) {
        path = worktrees.get(path);
    }

    return path;
}

/** Where each worktree in the list was made from, by its folder. */
export const worktreeSources = (sessions) =>
    new Map(
        sessions
            .filter((session) => session.worktree?.path)
            .map((session) => [clean(session.worktree.path), clean(session.worktree.source)]),
    );

/**
 * The folder that says which workspace each session is in, by its id: the one rule for it. A linked session goes with the
 * lead at the top of its family, wherever it works itself, so a team stays together. One whose lead is not in the list
 * (deleted, or not this person's to see) goes by its own folder.
 */
export function homeFolders(sessions) {
    const worktrees = worktreeSources(sessions);
    const homes = new Map();

    // Leads come before the sessions they started.
    for (const { session, parent } of familyIndex(sessions).order) {
        homes.set(session.id, parent ? homes.get(parent.session.id) : sourceOf(session, worktrees));
    }

    return homes;
}

/** Folder names, each with its parent's where two are the same. */
function labels(paths, home) {
    const names = paths.map((path) => nameOf(path, home));
    const count = new Map();

    names.forEach((name) => count.set(name, (count.get(name) ?? 0) + 1));

    return names.map((name, at) =>
        name === "~"
            ? "Home"
            : count.get(name) > 1
              ? paths[at].split(/[\\/]/).slice(-2).join("/")
              : name,
    );
}

/** A workspace's letter: the first letter or number of its name. */
export const letterOf = (name) =>
    [...String(name)].find((each) => /[\p{L}\p{N}]/u.test(each))?.toLocaleUpperCase() ?? "•";

/**
 * A color for each workspace in `list`, from `colors`: its first folder's own (`own(folder)`), so it stays as others come
 * and go. Only one that would stand next to its like gives way.
 */
export function colorsFor(list, colors, own) {
    const given = list.map((item) => own(item.folders[0] ?? item.name));

    given.forEach((color, at) => {
        if (at > 0 && color === given[at - 1]) {
            const start = Math.max(0, colors.indexOf(color));
            const turns = colors.map((_, step) => colors[(start + step) % colors.length]);

            given[at] = turns.find((each) => each !== color && each !== given[at + 1]) ?? color;
        }
    });

    return new Map(list.map((item, at) => [item.id, given[at]]));
}

/**
 * Every workspace in the person's order, the one of each session (`of`), and its folder there (`homes`). `sessions` come
 * newest first, and give the order until the person moves one; from then on a workspace not in that order yet comes first.
 */
export function workspacesOf(sessions, saved, home) {
    const homes = homeFolders(sessions);
    const byId = new Map(
        saved.items.map((item) => [item.id, { ...item, named: true, sessions: [] }]),
    );
    const owners = new Map(
        [...byId.values()].flatMap((item) => item.folders.map((folder) => [clean(folder), item])),
    );
    const of = new Map();

    for (const session of sessions) {
        const folder = homes.get(session.id);
        let item = owners.get(folder);

        if (item === undefined) {
            item = { id: `dir:${folder}`, folders: [folder], named: false, sessions: [] };
            owners.set(folder, item);
            // One with only archived sessions is not listed, but its sessions still have it.
            byId.set(item.id, item);
        }

        of.set(session.id, item);

        if (!session.archived) {
            item.sessions.push(session);
        }
    }

    const automatic = [...byId.values()].filter((item) => !item.named && item.sessions.length > 0);
    const names = labels(
        automatic.map((item) => item.folders[0]),
        home,
    );

    automatic.forEach((item, at) => (item.name = names[at]));

    const newest = (item) => item.sessions[0]?.updatedAt ?? Infinity;
    const place = new Map(saved.order.map((id, at) => [id, at]));
    const at = (item) => place.get(item.id) ?? -1;
    const list = [...byId.values()]
        .filter((item) => item.named || item.sessions.length > 0)
        .sort((a, b) => at(a) - at(b) || newest(b) - newest(a) || 0);

    return { list, of, homes };
}

/** Every folder in use, the newest first: also those where only linked sessions of a lead elsewhere work. */
export function usedFolders(sessions) {
    const worktrees = worktreeSources(sessions);

    return [
        ...new Set(
            sessions
                .filter((session) => !session.archived)
                .map((session) => sourceOf(session, worktrees)),
        ),
    ];
}

/**
 * How many rows the sessions of `folders` take together in a list: a linked session folds under the one that started
 * it, so it does not count.
 */
export function rowCount(sessions, folders) {
    const homes = homeFolders(sessions);
    const wanted = new Set(folders.map(clean));
    const within = (session) => wanted.has(homes.get(session.id));
    const shown = sessions.filter((session) => !session.archived && within(session));

    return folderRoots(shown, familyIndex(sessions), [], within).length;
}

/** `ids` with the one at `from` moved to `to`. */
export function movedTo(ids, from, to) {
    const next = [...ids];

    next.splice(to, 0, ...next.splice(from, 1));

    return next;
}
