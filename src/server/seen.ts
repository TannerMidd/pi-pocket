/**
 * When each person last looked at each session, shared between their own devices (`web/seen.js`). Kept in memory, as the
 * run ends it is compared with (`PocketApp.endedAt`): a restart forgets both, so nothing is saved.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { Client } from "./room.ts";

/** The most looks one `POST /api/seen` carries. */
export const MAX_SEEN_ITEMS = 500;

export class SeenLooks {
    readonly #app: PocketApp;
    /**
     * By person, then session: the first look the server heard that came at or after the session's last run ended, on
     * the server's clock. A later look at the same run changes nothing, so it is not kept or sent again.
     */
    readonly #looks = new Map<string, Map<number, number>>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * A person looked at sessions at these times. A look counts when it reads the session's last run for them: the run
     * ended at or before it, and no look they made before did. A time ahead of the server's is cut to now, so a fast
     * clock cannot hide a run that ends later. Sessions that are gone, that the person cannot see, or that ran no run
     * since the server started are left out. The person's tabs, and nobody else's, hear the looks that count.
     */
    add(user: User, items: readonly { id: number; at: number }[]): void {
        const now = Date.now();
        const mine = this.#looks.get(user.id) ?? new Map<number, number>();
        const counted: Record<number, number> = {};

        for (const { id, at } of items) {
            const conversation = id as unknown as ConversationId;
            const ended = this.#app.endedAt(conversation);
            const time = Math.min(at, now);

            if (
                ended === undefined ||
                time < ended ||
                (mine.get(id) ?? 0) >= ended ||
                this.#app.sessionMeta(conversation) === undefined ||
                !this.#app.canSee(user, conversation)
            ) {
                continue;
            }

            mine.set(id, time);
            counted[id] = time;
        }

        if (Object.keys(counted).length === 0) {
            return;
        }

        this.#looks.set(user.id, mine);

        for (const client of this.#app.clients) {
            if (client.user.id === user.id) {
                client.send("seen", counted);
            }
        }
    }

    /** A person who was removed: they can never connect again, so their looks go now. */
    forget(userId: string): void {
        this.#looks.delete(userId);
    }

    /** A session that was deleted: drop its looks for every person. */
    forgetSession(id: number): void {
        for (const [userId, mine] of this.#looks) {
            mine.delete(id);

            if (mine.size === 0) {
                this.#looks.delete(userId);
            }
        }
    }

    /** Drop looks for sessions that are gone or whose latest run ended after the look. */
    prune(): void {
        for (const [userId, mine] of this.#looks) {
            for (const [id, at] of mine) {
                const conversation = id as unknown as ConversationId;
                const ended = this.#app.endedAt(conversation);

                if (
                    ended === undefined ||
                    at < ended ||
                    this.#app.sessionMeta(conversation) === undefined
                ) {
                    mine.delete(id);
                }
            }

            if (mine.size === 0) {
                this.#looks.delete(userId);
            }
        }
    }

    /**
     * A tab that connects hears the looks of its person that still read a session's last run. A look at a session that
     * is gone, or whose run ended after it, can never count again, and is forgotten.
     */
    attached(client: Client): void {
        const mine = this.#looks.get(client.user.id);

        if (mine === undefined) {
            return;
        }

        const looks: Record<number, number> = {};

        for (const [id, at] of mine) {
            const conversation = id as unknown as ConversationId;
            const ended = this.#app.endedAt(conversation);

            if (
                ended === undefined ||
                at < ended ||
                this.#app.sessionMeta(conversation) === undefined
            ) {
                mine.delete(id);
            } else if (this.#app.canSee(client.user, conversation)) {
                looks[id] = at;
            }
        }

        if (mine.size === 0) {
            this.#looks.delete(client.user.id);
        }

        if (Object.keys(looks).length > 0) {
            client.send("seen", looks);
        }
    }
}
