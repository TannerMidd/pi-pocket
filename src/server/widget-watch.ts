/**
 * The widgets that a tab has open, over the connection the tab already has (`/api/events`, or polling): its `widget`
 * events carry what a widget's own stream would (`ThingHub`). A browser allows six connections to a server without
 * HTTP/2, so a stream for each widget would stop the app at the fifth.
 */
import type { PocketApp } from "./app.ts";
import type { Client } from "./room.ts";
import type { HubConnection } from "./thing-hub.ts";
import type { LiveWish } from "./widget-live.ts";

/** The most widgets one tab hears of: as many as a layout holds (`widget-layouts.ts`). */
export const MAX_WATCHED = 32;
/** Access that ends without a change of the widget (a session no longer shared) is seen this soon. */
const RECHECK_MS = 15_000;

type Watch = {
    connection?: HubConnection;
    /** Events that came before the first state: the newest of each kind, as each one has all of its kind. */
    held?: Map<string, unknown>;
    /** What its page reads live (`widget-live.ts`), and how that stops. */
    live?: { page: number; stop: () => void };
};

export class WidgetWatch {
    readonly #app: PocketApp;
    readonly #tabs = new Map<Client, { seq: number; watches: Map<string, Watch> }>();
    #timer: NodeJS.Timeout | undefined;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * The widgets that a connection has open now, whole: those it had and does not name end. One the person may not see
     * is answered with `closed`. Those in `fresh` start again from their state: the tab missed something. A list numbered `seq` below one already taken arrived late, and is dropped.
     */
    set(
        client: Client,
        ids: readonly string[],
        seq: number,
        fresh: readonly string[] = [],
        live: Readonly<Record<string, LiveWish>> = {},
    ): void {
        const tab = this.#tabs.get(client) ?? { seq: -Infinity, watches: new Map() };

        if (seq <= tab.seq) {
            return;
        }

        tab.seq = seq;
        this.#tabs.set(client, tab);
        const wanted = new Set(ids.slice(0, MAX_WATCHED));

        for (const id of [...tab.watches.keys()]) {
            if (!wanted.has(id) || fresh.includes(id)) {
                this.#end(client, id);
            }
        }

        for (const id of wanted) {
            if (!tab.watches.has(id)) {
                void this.#open(client, id);
            }

            this.#follow(client, id, Object.hasOwn(live, id) ? live[id] : undefined);
        }

        this.#timer ??= setInterval(() => this.#recheck(), RECHECK_MS).unref();
    }

    /** What the page of a widget that is open here reads live: another page of it, or none, ends what was there. */
    #follow(client: Client, id: string, wish: LiveWish | undefined): void {
        const watches = this.#tabs.get(client)?.watches;
        const watch = watches?.get(id);

        if (watch === undefined || watch.live?.page === wish?.page) {
            return;
        }

        watch.live?.stop();
        watch.live = undefined;

        if (wish !== undefined) {
            const stop = this.#app.widgetLive.follow(client.user.id, id, wish, (data) => {
                if (watches?.get(id) === watch) {
                    client.send("widget", { thing: id, event: "live", data });
                }
            });

            watch.live = { page: wish.page, stop };
        }
    }

    /** The tab went. */
    drop(client: Client): void {
        for (const id of [...(this.#tabs.get(client)?.watches.keys() ?? [])]) {
            this.#end(client, id);
        }

        this.#tabs.delete(client);

        if (this.#tabs.size === 0) {
            clearInterval(this.#timer);
            this.#timer = undefined;
        }
    }

    #end(client: Client, id: string): void {
        const watches = this.#tabs.get(client)?.watches;
        const connection = watches?.get(id)?.connection;

        watches?.get(id)?.live?.stop();
        watches?.delete(id);

        if (connection !== undefined) {
            this.#app.things.hub.remove(connection);
        }
    }

    async #open(client: Client, id: string): Promise<void> {
        const { things } = this.#app;
        const send = (event: string, data: unknown) =>
            client.send("widget", { thing: id, event, data });
        const opened = things.liveAccess(id, client.user.id);

        if (opened === undefined) {
            send("closed", { reason: "forbidden" });

            return;
        }

        const watches = this.#tabs.get(client)!.watches;
        const watch: Watch = { held: new Map() };

        watches.set(id, watch);
        watch.connection = things.addStream(id, opened.user, opened.access.role, {
            thingId: id,
            userId: client.user.id,
            role: opened.access.role,
            send: (event, data) => {
                if (watches.get(id) !== watch) {
                    return false;
                }

                if (watch.held && event !== "closed" && event !== "deleted") {
                    watch.held.set(event, data);
                } else {
                    send(event, data);
                }

                return true;
            },
            close: () => {
                watch.live?.stop();

                if (watches.get(id) === watch) {
                    watches.delete(id);
                }
            },
        });

        try {
            const state = await things.getState(opened.user, id);
            const { held } = watch;

            if (watches.get(id) !== watch || held === undefined) {
                return;
            }

            watch.held = undefined;
            send("ready", { state, presence: things.hub.people(id) });

            const newer = held.get("state") as { revision: number } | undefined;

            if (newer !== undefined && newer.revision > state.revision) {
                send("state", newer);
            }

            // `ready` has the people, and the tab reads the widget itself after it: nothing else held is newer.
        } catch {
            // Deleted, or no longer theirs, while its state was read.
            if (watches.get(id) === watch) {
                this.#end(client, id);
                send("closed", { reason: "forbidden" });
            }
        }
    }

    #recheck(): void {
        for (const [client, { watches }] of this.#tabs) {
            for (const [id, { connection }] of [...watches]) {
                if (
                    connection !== undefined &&
                    this.#app.things.liveAccess(id, client.user.id) === undefined
                ) {
                    this.#app.things.hub.closeConnection(connection, "closed", {
                        reason: "forbidden",
                    });
                }
            }
        }
    }
}
