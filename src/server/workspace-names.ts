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
const CONTROL = /[\u0000-\u001f\u007f]/;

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

    return value.replace(/(.)[\\/]+$/, "$1");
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
     * Make a workspace, or change what the person changed in one: its name, folders to add, folders to take out. Never the
     * whole of it, so that two devices at once keep each other's changes. One deleted on another device meanwhile comes
     * back. `replaces` is the entry in the order that this one takes the place of: its folder's own, before it had a name.
     */
    async save(
        user: User,
        request: {
            id?: unknown;
            name?: unknown;
            add?: unknown;
            remove?: unknown;
            replaces?: unknown;
        },
    ): Promise<void> {
        const id = idOf(request.id);
        const add = foldersOf(request.add);
        const remove = foldersOf(request.remove);
        const { name, replaces } = request;

        if (
            name !== undefined &&
            (typeof name !== "string" ||
                name.trim() === "" ||
                name.trim().length > MAX_NAME ||
                CONTROL.test(name))
        ) {
            throw new HttpError(400, `A workspace needs a name of up to ${MAX_NAME} characters.`);
        }

        await this.#change(user, (mine) => {
            let item = mine.items.find((each) => each.id === id);

            if (item === undefined) {
                if (name === undefined || add.length === 0) {
                    throw new HttpError(409, "This workspace was deleted on another device.");
                }

                if (mine.items.length >= MAX_WORKSPACES) {
                    throw new HttpError(409, `You can have up to ${MAX_WORKSPACES} workspaces.`);
                }

                item = { id, name, folders: [] };
                mine.items.push(item);
            }

            if (name !== undefined) {
                item.name = name.trim();
            }

            const folders = [
                ...item.folders.filter((each) => !remove.includes(each) && !add.includes(each)),
                ...add,
            ];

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

            if (at !== -1 && !mine.order.includes(id)) {
                mine.order[at] = id;
            }
        });
    }

    /** Take a name away. Its folders and sessions stay as they are. */
    async remove(user: User, value: unknown): Promise<void> {
        const id = idOf(value);

        await this.#change(user, (mine) => {
            mine.items = mine.items.filter((each) => each.id !== id);
            mine.order = mine.order.filter((each) => each !== id);
        });
    }

    /** The person's own order. It holds ids of folders without a name too (`dir:<path>`), which only the browser knows. */
    async reorder(user: User, value: unknown): Promise<void> {
        if (
            !Array.isArray(value) ||
            value.length > MAX_ORDER ||
            value.some((each) => typeof each !== "string" || each.length > 4200)
        ) {
            throw new HttpError(400, "An order is a list of workspace ids.");
        }

        await this.#change(user, (mine) => {
            mine.order = [...new Set(value as string[])];
        });
    }

    async #change(user: User, change: (mine: PersonWorkspaces) => void): Promise<void> {
        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and have no workspaces.");
        }

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WorkspaceNamesDoc);
            const mine = copyOf(doc.users[user.id]);

            change(mine);
            doc.users[user.id] = mine;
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
