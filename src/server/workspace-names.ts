/**
 * Workspaces: names a person gives to one or more folders, to group the session list by. Private to each person, saved
 * in SQLite, and sent to all their connected devices. A folder without a name is not stored: the browser shows it as a
 * workspace of its own (`web/workspaces-model.js`).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { type PersonWorkspaces, WorkspaceNamesDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";

const MAX_WORKSPACES = 200;
const MAX_FOLDERS = 200;
const MAX_ORDER = 1000;
const MAX_NAME = 60;
/** All of one person's names, folders, and order together, as saved: thousands of folders with paths of usual length. */
const MAX_BYTES = 256 * 1024;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A workspace that was deleted, with the order it was in. */
type Deleted = PersonWorkspaces["items"][number] & { order: string[] };

const none = (): PersonWorkspaces => ({ items: [], order: [] });

/** A plain copy: what a transaction gives is a proxy of the stored value. */
const copyOf = (value: PersonWorkspaces | undefined): PersonWorkspaces =>
    value === undefined
        ? none()
        : {
              items: value.items.map(({ id, name, folders }) => ({
                  id,
                  name,
                  folders: [...folders],
              })),
              order: [...value.order],
          };

/** A folder as sessions name it: a whole path, of this machine or of a workspace provider (`ssh://host/path`). */
function folderOf(value: unknown): string {
    if (
        typeof value !== "string" ||
        value.length > 4096 ||
        CONTROL.test(value) ||
        !/^(\/|\\\\|[a-z]:[\\/]|[a-z][a-z\d+.-]+:\/\/)/i.test(value)
    ) {
        throw new HttpError(400, "A workspace needs whole folder paths.");
    }

    // A drive's root keeps its separator: `C:` alone is no whole path.
    return value.replace(/^([a-z]:[\\/])[\\/]*$|([^\\/])[\\/]+$/i, "$1$2");
}

function foldersOf(value: unknown): string[] {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value) || value.length > MAX_FOLDERS) {
        throw new HttpError(400, `A workspace can have up to ${MAX_FOLDERS} folders.`);
    }

    return [...new Set(value.map(folderOf))];
}

/** `ws:` and what the browser made up, so that a request sent twice makes one workspace. */
function idOf(value: unknown): string {
    if (typeof value !== "string" || !/^ws:[\w-]{8,64}$/.test(value)) {
        throw new HttpError(400, "A workspace needs an id.");
    }

    return value;
}

/** Ids of workspaces, and of folders without a name (`dir:<path>`), which only the browser knows. */
function orderOf(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > MAX_ORDER) {
        throw new HttpError(400, `An order is a list of up to ${MAX_ORDER} workspace ids.`);
    }

    return [
        ...new Set(
            value.map((each) =>
                typeof each === "string" && each.startsWith("dir:")
                    ? `dir:${folderOf(each.slice(4))}`
                    : idOf(each),
            ),
        ),
    ];
}

function nameOf(value: unknown): string {
    const name = typeof value === "string" ? value.trim() : "";

    if (name === "" || name.length > MAX_NAME || CONTROL.test(name)) {
        throw new HttpError(400, `A workspace needs a name of up to ${MAX_NAME} characters.`);
    }

    return name;
}

const sizeOf = (value: PersonWorkspaces) => Buffer.byteLength(JSON.stringify(value));

export class WorkspaceNames {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Someone invited to one session has no list to group, and hears of none. */
    async list(user: User): Promise<PersonWorkspaces> {
        if (user.sessions !== undefined) {
            return none();
        }

        const doc = await this.#app.harness.snapshot(WorkspaceNamesDoc, BACKGROUND_CONTEXT);

        return copyOf(doc?.users[user.id]);
    }

    /**
     * Make a workspace (`create`), or change what the person changed in one: its name, folders to add, folders to take
     * out. Never the whole of it, so that two devices at once keep each other's changes. One deleted on another device
     * meanwhile stays deleted. `replaces` is the folder's own workspace (`dir:<path>`) that this one takes the place of.
     * `order` is the whole new order, made from `orderWas`: it is refused when another device changed the order since.
     * Answers all of the person's workspaces as they are now.
     */
    async save(
        user: User,
        request: {
            id?: unknown;
            create?: unknown;
            name?: unknown;
            add?: unknown;
            remove?: unknown;
            replaces?: unknown;
            order?: unknown;
            orderWas?: unknown;
        },
    ): Promise<PersonWorkspaces> {
        const id = idOf(request.id);
        const add = foldersOf(request.add);
        const remove = foldersOf(request.remove);
        const name = request.name === undefined ? undefined : nameOf(request.name);
        const order = request.order === undefined ? undefined : orderOf(request.order);
        const { replaces } = request;

        return await this.#change(user, (mine) => {
            if (order && JSON.stringify(mine.order) !== JSON.stringify(request.orderWas)) {
                throw new HttpError(409, "The order changed on another device. Try again.");
            }

            let item = mine.items.find((each) => each.id === id);

            if (item === undefined) {
                if (request.create !== true) {
                    throw new HttpError(409, "This workspace was deleted on another device.");
                }

                if (name === undefined || add.length === 0) {
                    throw new HttpError(400, "A new workspace needs a name and a folder.");
                }

                const named = mine.items.find((each) =>
                    each.folders.some((folder) => `dir:${folder}` === replaces),
                );

                if (named) {
                    throw new HttpError(
                        409,
                        `This folder was put in ${named.name} on another device.`,
                    );
                }

                item = this.#add(mine, id, name);
            }

            if (name !== undefined) {
                item.name = name;
            }

            const kept = item.folders.filter((each) => !remove.includes(each));
            const folders = [...new Set([...kept, ...add])];

            if (folders.length > MAX_FOLDERS) {
                throw new HttpError(400, `A workspace can have up to ${MAX_FOLDERS} folders.`);
            }

            item.folders = folders;

            // A folder is in one workspace. One that loses its last folder stays, empty: only Delete takes one away.
            for (const other of mine.items) {
                if (other !== item) {
                    other.folders = other.folders.filter((each) => !add.includes(each));
                }
            }

            const at = typeof replaces === "string" ? mine.order.indexOf(replaces) : -1;

            if (order) {
                const ids = new Set(mine.items.map((each) => each.id));

                mine.order = order.filter((each) => each.startsWith("dir:") || ids.has(each));
            } else if (at !== -1 && !mine.order.includes(id)) {
                mine.order[at] = id;
            }

            return copyOf(mine);
        });
    }

    /**
     * Take a name away. Its folders and sessions stay as they are. Answers what `restore` needs to put it back, null when
     * another device deleted it first; and all of the person's workspaces as they are now.
     */
    async remove(
        user: User,
        value: unknown,
    ): Promise<{ deleted: Deleted | null; workspaces: PersonWorkspaces }> {
        const id = idOf(value);

        return await this.#change(user, (mine) => {
            const item = mine.items.find((each) => each.id === id);
            const { order } = mine;

            mine.items = mine.items.filter((each) => each.id !== id);
            mine.order = order.filter((each) => each !== id);

            return { deleted: item ? { ...item, order } : null, workspaces: copyOf(mine) };
        });
    }

    /**
     * Undo of a delete. What changed since stays: a folder that is in another workspace now is not taken from it, and in
     * the order only this one gets its place back, after the one it came after.
     */
    async restore(
        user: User,
        request: { id?: unknown; name?: unknown; folders?: unknown; order?: unknown },
    ): Promise<void> {
        const id = idOf(request.id);
        const name = nameOf(request.name);
        const folders = foldersOf(request.folders);
        const order = orderOf(request.order);

        await this.#change(user, (mine) => {
            if (mine.items.some((each) => each.id === id)) {
                return;
            }

            const taken = new Set(mine.items.flatMap((each) => each.folders));

            this.#add(mine, id, name).folders = folders.filter((each) => !taken.has(each));

            const at = order.indexOf(id);

            if (at !== -1) {
                const before = order.slice(0, at).findLast((each) => mine.order.includes(each));

                mine.order.splice(before === undefined ? 0 : mine.order.indexOf(before) + 1, 0, id);
            }
        });
    }

    /** Someone was removed: nothing of theirs stays. */
    async forget(userId: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WorkspaceNamesDoc);

            if (doc.users[userId] !== undefined) {
                delete doc.users[userId];
            }
        }, BACKGROUND_CONTEXT);
    }

    #add(mine: PersonWorkspaces, id: string, name: string): PersonWorkspaces["items"][number] {
        if (mine.items.length >= MAX_WORKSPACES) {
            throw new HttpError(409, `You can have up to ${MAX_WORKSPACES} workspaces.`);
        }

        const item = { id, name, folders: [] };

        mine.items.push(item);

        return item;
    }

    async #change<T>(user: User, change: (mine: PersonWorkspaces) => T): Promise<T> {
        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and have no workspaces.");
        }

        return await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WorkspaceNamesDoc);
            const mine = copyOf(doc.users[user.id]);
            const before = sizeOf(mine);
            const result = change(mine);
            const after = sizeOf(mine);

            // Taking something out always works.
            if (after > MAX_BYTES && after > before) {
                throw new HttpError(
                    409,
                    "Your workspaces have too many long folder paths. Take some folders out first.",
                );
            }

            doc.users[user.id] = mine;

            return result;
        }, BACKGROUND_CONTEXT);
    }

    /** Only committed workspaces reach browsers, and only the signed-in person's own. */
    committed(value: { users: Record<string, PersonWorkspaces> } | null): void {
        for (const client of this.#app.clients) {
            if (client.user.sessions === undefined) {
                client.send("workspaces", value?.users[client.user.id] ?? none());
            }
        }
    }
}
