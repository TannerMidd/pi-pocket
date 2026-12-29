/** Workspace readers use the tab's connection, never a second visit to the session. */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { Client, Room } from "./room.ts";

interface Reader {
    client: Client;
    room?: Room;
    role: User["role"];
}

interface Tab {
    seq: number;
    readers: Map<ConversationId, Reader>;
}

export class PaneWatch {
    readonly #app: PocketApp;
    readonly #tabs = new WeakMap<Client, Tab>();

    readonly #limit: number;

    constructor(app: PocketApp, limit: number) {
        this.#app = app;
        this.#limit = limit;
    }

    /** Only listed sessions, on a session route, for a person who can use a workspace drop-in. Not PiP or a subagent. */
    #allowed(tab: Client, id: ConversationId, role: User["role"]): boolean {
        const user = this.#app.config.userById(tab.user.id);
        const active = tab.conversationId;

        const listed = (session: ConversationId) => {
            const meta = this.#app.sessionMeta(session);

            return (
                user !== undefined &&
                meta !== undefined &&
                meta.pip === undefined &&
                this.#app.canSee(user, session)
            );
        };

        return (
            this.#app.clients.has(tab) &&
            user !== undefined &&
            user.role === role &&
            user.sessions === undefined &&
            active !== undefined &&
            active !== id &&
            listed(active) &&
            listed(id)
        );
    }

    #tab(user: User, connection: string): Client | undefined {
        for (const tab of this.#app.clients) {
            if (tab.connection === connection && tab.user.id === user.id) {
                return tab;
            }
        }

        return undefined;
    }

    /** A switch retires all requests from the old visit, including a delayed one after a switch away and back. */
    set(
        user: User,
        connection: string,
        visit: number,
        seq: number,
        ids: readonly ConversationId[],
    ): void {
        const tab = this.#tab(user, connection);

        if (!tab || (tab.switchSeq ?? 0) !== visit) {
            return;
        }

        const state = this.#tabs.get(tab) ?? {
            seq: -1,
            readers: new Map<ConversationId, Reader>(),
        };

        if (seq <= state.seq) {
            return;
        }

        this.#tabs.set(tab, state);
        state.seq = seq;
        const wanted = new Set(ids.slice(0, this.#limit));

        for (const id of state.readers.keys()) {
            if (!wanted.has(id)) {
                this.#end(tab, id);
            }
        }

        // Each accepted list starts with a full snapshot. A reader cannot be sure it got the previous list's deltas.
        for (const id of wanted) {
            this.#end(tab, id);

            if (!this.#allowed(tab, id, user.role)) {
                tab.send("pane", { seq, id, missing: true });
                continue;
            }

            const reader: Reader = {
                role: user.role,
                client: {
                    id: tab.id,
                    user: tab.user,
                    conversationId: id,
                    connection,
                    protocol: 6,
                    sentEntries: new Set(),
                    orderKey: "",
                    send: (_, view) => tab.send("pane", { seq, id, view }),
                },
            };

            state.readers.set(id, reader);
            void this.#open(tab, id, reader);
        }
    }

    async #open(tab: Client, id: ConversationId, reader: Reader): Promise<void> {
        let room: Room;

        try {
            room = await this.#app.room(id);
        } catch {
            if (this.#tabs.get(tab)?.readers.get(id) === reader) {
                this.#end(tab, id, true);
            }

            return;
        }

        if (this.#tabs.get(tab)?.readers.get(id) !== reader) {
            this.#app.releaseRoom(room);

            return;
        }

        reader.room = room;
        room.keepOpen();
        room.panes.set(reader.client, () => this.#check(tab, id, reader));
        room.push(reader.client, true);
    }

    #check(tab: Client, id: ConversationId, reader: Reader): boolean {
        if (this.#tabs.get(tab)?.readers.get(id) !== reader) {
            return false;
        }

        if (!this.#allowed(tab, id, reader.role)) {
            this.#end(tab, id, true);

            return false;
        }

        return true;
    }

    earlier(user: User, connection: string, seq: number, id: ConversationId, before: number) {
        const tab = this.#tab(user, connection);
        const state = tab && this.#tabs.get(tab);
        const reader = state?.seq === seq && state.readers.get(id);

        return tab && reader && this.#check(tab, id, reader)
            ? reader.room?.paneBefore(before)
            : undefined;
    }

    revalidate(tab: Client): void {
        for (const [id, reader] of this.#tabs.get(tab)?.readers ?? []) {
            this.#check(tab, id, reader);
        }
    }

    drop(tab: Client): void {
        for (const id of this.#tabs.get(tab)?.readers.keys() ?? []) {
            this.#end(tab, id);
        }

        this.#tabs.delete(tab);
    }

    #end(tab: Client, id: ConversationId, missing = false): void {
        const state = this.#tabs.get(tab);
        const reader = state?.readers.get(id);

        if (!state || !reader) {
            return;
        }

        state.readers.delete(id);

        if (reader.room) {
            reader.room.panes.delete(reader.client);
            this.#app.releaseRoom(reader.room);
        }

        if (missing) {
            tab.send("pane", { seq: state.seq, id, missing: true });
        }
    }
}
