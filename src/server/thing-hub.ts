/**
 * Live presence and state streams for Saved Widget Things: one in-memory hub per server process. Browser tabs open an
 * SSE stream per Thing (`/api/things/:id/stream`); the hub broadcasts state, versions, errors, metadata changes, and
 * per-person ephemeral presence. Nothing here is durable: a restart starts empty, while Things and their state live in
 * Pi Durable documents (`things.ts`). The same hub serves knots whose type asks for it (`liveHub`, `knot-live.ts`):
 * one more hub, with the knots' access check and its own name for the metadata event.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { ThingRecord, ThingRole } from "./docs.ts";
import { HttpError } from "./errors.ts";

/** The longest a presence value may be, as JSON text. */
export const PRESENCE_MAX = 4096;
/** How often a person may set presence for one Thing: 10 updates a second. */
export const PRESENCE_RATE = 10;
const PRESENCE_WINDOW_MS = 1000;
/** A stream with more than this much unsent output is cut off: a tab that cannot keep up reconnects for a full view. */
const MAX_BACKLOG_BYTES = 8 * 1024 * 1024;

export type PresencePerson = {
    personId: string;
    name: string;
    since: number;
    updatedAt: number;
    value: JsonValue | null;
};

export type HubConnection = {
    readonly id: string;
    readonly thingId: string;
    readonly userId: string;
    readonly role: ThingRole;
    /** Writes one SSE frame; false when the response is gone or too far behind. */
    send(event: string, data: unknown): boolean;
    close(): void;
};

type PresenceRow = {
    personId: string;
    name: string;
    since: number;
    updatedAt: number;
    value: JsonValue | null;
    connections: Set<string>;
    recent: number[];
};

type ThingHubState = {
    connections: Map<string, HubConnection>;
    presence: Map<string, PresenceRow>;
};

export type ThingAccessFor = (
    user: User | undefined,
) => { role: ThingRole; thing: unknown; access: unknown } | undefined;

/**
 * The hub of one server process. `Things` calls its publish methods after commits; HTTP routes add and remove
 * connections. Each connection sends its own frames, so a slow tab never blocks the others.
 */
export type HubOptions = {
    /** Whether a person may still read the item. Default: the widget's own access (`things.ts`). */
    readonly liveAccess?: (id: string, userId: string) => boolean;
    /** The event that `revalidate` sends with fresh metadata, and its field for the item. Default `thing` for both. */
    readonly metaEvent?: string;
};

export class ThingHub {
    readonly #app: PocketApp;
    readonly #things = new Map<string, ThingHubState>();
    readonly #liveAccess: (id: string, userId: string) => boolean;
    readonly #metaEvent: string;
    #seq = 0;

    constructor(app: PocketApp, options: HubOptions = {}) {
        this.#app = app;
        this.#liveAccess =
            options.liveAccess ?? ((id, userId) => !!app.things.liveAccess(id, userId));
        this.#metaEvent = options.metaEvent ?? "thing";
    }

    #state(thingId: string): ThingHubState {
        let state = this.#things.get(thingId);

        if (state === undefined) {
            state = { connections: new Map(), presence: new Map() };
            this.#things.set(thingId, state);
        }

        return state;
    }

    add(
        thingId: string,
        user: User,
        role: ThingRole,
        connection: Omit<HubConnection, "id">,
    ): HubConnection {
        const state = this.#state(thingId);
        const id = `${thingId}:${++this.#seq}`;
        const added: HubConnection = { ...connection, id };

        state.connections.set(id, added);
        const now = this.#app.now();
        const existing = state.presence.get(user.id);

        if (existing === undefined) {
            state.presence.set(user.id, {
                personId: user.id,
                name: user.name,
                since: now,
                updatedAt: now,
                value: null,
                connections: new Set([id]),
                recent: [],
            });
        } else {
            existing.name = user.name;
            existing.connections.add(id);
        }

        this.#broadcastPresence(thingId);

        return added;
    }

    /** Removes one stream. When a person's last stream for the Thing closes, their presence ends. */
    remove(connection: HubConnection): void {
        const state = this.#things.get(connection.thingId);

        if (state === undefined) {
            return;
        }

        state.connections.delete(connection.id);
        const row = state.presence.get(connection.userId);

        if (row !== undefined) {
            row.connections.delete(connection.id);

            if (row.connections.size === 0) {
                state.presence.delete(connection.userId);
                this.#broadcastPresence(connection.thingId);
            }
        }

        if (state.connections.size === 0 && state.presence.size === 0) {
            this.#things.delete(connection.thingId);
        }
    }

    /** Who has `thingId` open now, one row per person, oldest first. */
    people(thingId: string): PresencePerson[] {
        const state = this.#things.get(thingId);

        if (state === undefined) {
            return [];
        }

        return [...state.presence.values()]
            .sort((a, b) => a.since - b.since || a.personId.localeCompare(b.personId))
            .map(({ personId, name, since, updatedAt, value }) => ({
                personId,
                name,
                since,
                updatedAt,
                value,
            }));
    }

    /** Updates one person's live value (null clears it); requires an open stream for them on this Thing. */
    setPresence(thingId: string, user: User, value: JsonValue | null): void {
        const state = this.#things.get(thingId);
        const row = state?.presence.get(user.id);

        if (state === undefined || row === undefined || row.connections.size === 0) {
            throw new HttpError(409, "Open the widget before setting presence");
        }

        const now = this.#app.now();
        const recent = row.recent.filter((at) => at > now - PRESENCE_WINDOW_MS);

        if (recent.length >= PRESENCE_RATE) {
            throw new HttpError(429, "Presence changes too fast: wait a moment");
        }

        recent.push(now);
        row.recent = recent;
        row.name = user.name;
        row.value = value;
        row.updatedAt = now;
        this.#broadcastPresence(thingId);
    }

    #broadcastPresence(thingId: string): void {
        const people = this.people(thingId);

        this.broadcast(thingId, "presence", { people });
    }

    /** Sends one event to every open stream of `thingId`; cuts off streams that cannot take it. */
    broadcast(thingId: string, event: string, data: unknown): void {
        const state = this.#things.get(thingId);

        if (state === undefined) {
            return;
        }

        for (const connection of [...state.connections.values()]) {
            this.#send(connection, event, data);
        }
    }

    #send(connection: HubConnection, event: string, data: unknown): boolean {
        if (this.#things.get(connection.thingId)?.connections.has(connection.id) !== true) {
            return false;
        }

        if (event !== "deleted" && !this.#liveAccess(connection.thingId, connection.userId)) {
            this.closeConnection(connection, "closed", { reason: "forbidden" });

            return false;
        }

        try {
            const kept = connection.send(event, data);

            if (!kept) {
                this.#end(connection);
            }

            return kept;
        } catch {
            this.#end(connection);

            return false;
        }
    }

    #end(connection: HubConnection): void {
        try {
            connection.close();
        } catch {
            // Already gone.
        }

        this.remove(connection);
    }

    /** Broadcasts a committed state change with its full value and the ops that made it. */
    publishState(
        thingId: string,
        data: {
            revision: number;
            value: JsonValue;
            ops: unknown[];
            by: { id: string; name: string };
            requestId?: string;
        },
    ): void {
        this.broadcast(thingId, "state", data);
    }

    publishVersion(
        thingId: string,
        data: { version: unknown; newestVersion: number; updatedAt: number; thingRevision: number },
    ): void {
        this.broadcast(thingId, "version", data);
    }

    publishErrors(thingId: string, errors: ThingRecord["errors"] | null): void {
        this.broadcast(thingId, "errors", { errors: errors ?? null });
    }

    /**
     * Rechecks every open stream of `thingId` against live access. A stream whose person lost read is told `closed`
     * with `forbidden` and ended; the rest get a fresh `thing` event with their access and any lost role is visible.
     */
    revalidate(thingId: string, accessFor: ThingAccessFor): void {
        const state = this.#things.get(thingId);

        if (state === undefined) {
            return;
        }

        for (const connection of [...state.connections.values()]) {
            const live = this.#app.config.userById(connection.userId);
            const checked = accessFor(live);

            if (
                live === undefined ||
                checked === undefined ||
                checked.thing === undefined ||
                checked.role === "none"
            ) {
                this.closeConnection(connection, "closed", { reason: "forbidden" });
                continue;
            }

            this.#send(connection, this.#metaEvent, {
                [this.#metaEvent]: checked.thing,
                access: checked.access,
            });
        }
    }

    /** Tells every stream the Thing was deleted, closes them, and clears its presence. */
    deleted(thingId: string): void {
        const state = this.#things.get(thingId);

        if (state === undefined) {
            return;
        }

        for (const connection of [...state.connections.values()]) {
            this.#send(connection, "deleted", { thingId });

            try {
                connection.close();
            } catch {
                // Already gone.
            }
        }

        state.connections.clear();
        state.presence.clear();
        this.#things.delete(thingId);
    }

    /** Tells one stream it is closed (`forbidden`, `deleted`, or `closed`) and ends it. */
    closeConnection(connection: HubConnection, event: "closed" | "deleted", data: unknown): void {
        try {
            connection.send(event, data);
        } catch {
            // Already gone.
        }

        this.#end(connection);
    }

    /** Closes every stream; the server is stopping. */
    closeAll(): void {
        for (const thingId of [...this.#things.keys()]) {
            const state = this.#things.get(thingId);

            if (state === undefined) {
                continue;
            }

            for (const connection of [...state.connections.values()]) {
                try {
                    connection.close();
                } catch {
                    // Already gone.
                }
            }

            state.connections.clear();
            state.presence.clear();
        }

        this.#things.clear();
    }

    /** How many streams are open now (tests and diagnostics). */
    size(): number {
        let count = 0;

        for (const state of this.#things.values()) {
            count += state.connections.size;
        }

        return count;
    }

    /** The thing ids with at least one open stream. */
    activeThings(): string[] {
        return [...this.#things.keys()].filter(
            (id) => (this.#things.get(id)?.connections.size ?? 0) > 0,
        );
    }

    /** Max unsent bytes a stream may hold before it is cut off (`MAX_BACKLOG_BYTES`, for HTTP routes). */
    static get maxBacklogBytes(): number {
        return MAX_BACKLOG_BYTES;
    }
}
