/**
 * `pi.live` for saved widgets: what a person's sessions and agents do now, read only, for a widget version that this
 * person allowed. A page asks for it with `<meta name="pocket-live" content="1">` (docs/widgets.md).
 *
 * The page runs code that nobody checked. So each person allows one exact version and its topics, only through the app
 * (`PUT /api/things/:id/live`): no tool of the agent, no page, and no public link can. Such a page also runs without the
 * network, and changes nothing that other people or other versions read (`http/thing-frame.ts`, `web/widget-bridge.js`).
 *
 * It keeps no history. It works only while an allowed page is open: the changes of a moment go out together, each
 * filtered to what the person may see then. It gives titles and names, never text of a message, a path, a command, an
 * error, or what an approval is about.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { ThingBodyDoc, type ThingLiveGrant, ThingLiveGrantsDoc, ThingsDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";

const context = BACKGROUND_CONTEXT;

export const LIVE_TOPICS = ["agents", "usage", "jobs", "events"] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

/** Changes that come close together go out as one. */
const GATHER_MS = 300;

/** A page asks for it in its head, as for the kit: only the start of the document counts. */
const ASKS = /<meta\s+name=["']?pocket-live["']?\s+content=["']?1["']?\s*\/?>/i;

export const asksLive = (html: string): boolean =>
    ASKS.test(html.slice(0, 4096).split(/<(?:style|script|body)\b/i, 1)[0]!);

/** One conversation as the app knows it now (`PocketApp.liveRows`). `ask` and `linkedFrom` are not for everyone. */
export type LiveRow = {
    id: ConversationId;
    kind: "session" | "subagent";
    parentId?: ConversationId;
    linkedFrom?: ConversationId;
    title: string;
    state: "working" | "waiting" | "failed" | "stopped" | "idle";
    /** It waits for a person: everyone who sees it knows, or only the owner. */
    ask?: "all" | "owner";
    archived: boolean;
    model?: string;
    createdAt?: number;
    updatedAt?: number;
};

export type LiveEventKind = "brief" | "report" | "message";
type LiveEvent = { kind: LiveEventKind; from: ConversationId; to: ConversationId; at: number };
type Row = { id: number };
type Table = Exclude<LiveTopic, "events">;

/** What a page asked for. `page` names the page to its tab, so that a late answer never reaches the next one. */
export type LiveWish = { version: number; topics: LiveTopic[]; page: number };

/** The topics in the order of `LIVE_TOPICS`, or undefined when `value` is not a list of them. */
export function checkedTopics(value: unknown): LiveTopic[] | undefined {
    return Array.isArray(value) &&
        value.length > 0 &&
        value.every((each) => (LIVE_TOPICS as readonly unknown[]).includes(each))
        ? LIVE_TOPICS.filter((each) => value.includes(each))
        : undefined;
}

type Subscription = LiveWish & {
    thingId: string;
    userId: string;
    send: (data: unknown) => void;
    status?: "online" | "permission" | "denied";
    epoch: string;
    seq: number;
    observedFrom: number;
    /** What the page has, by table and id, as JSON. */
    sent: Record<Table, Map<number, string>>;
    events: LiveEvent[];
    /** How many events the page got: their ids. A count of all would tell of those it may not see. */
    told: number;
};

const TABLES = ["agents", "usage", "jobs"] as const;
const keyOf = (thingId: string, userId: string) => `${thingId}:${userId}`;

export class WidgetLive {
    readonly #app: PocketApp;
    readonly #open = new Set<Subscription>();
    #grants: Record<string, ThingLiveGrant> = {};
    #timer: NodeJS.Timeout | undefined;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The stored permissions, at the start and after each commit that changes them. */
    indexCommitted(items: Record<string, ThingLiveGrant> | undefined): void {
        this.#grants = items ?? {};
        this.recheck();
    }

    /** The person allows `version` of a widget to read `topics`. It takes the place of what they allowed before. */
    async allow(
        user: User,
        thingId: string,
        input: { version?: unknown; topics?: unknown },
    ): Promise<void> {
        const topics = checkedTopics(input.topics);

        if (topics === undefined) {
            throw new HttpError(400, `topics must be some of ${LIVE_TOPICS.join(", ")}`);
        }

        // A version's page never changes.
        const page = Number.isSafeInteger(input.version)
            ? await this.#app.harness.snapshot(ThingBodyDoc, `${thingId}@${input.version}`, context)
            : undefined;

        if (page !== undefined && !asksLive(page.html)) {
            throw new HttpError(400, "This version does not ask for live data");
        }

        await this.#app.harness.commit(async (tx) => {
            const { items: things } = await tx.doc(ThingsDoc);
            const record = Object.hasOwn(things, thingId) ? things[thingId] : undefined;
            const meta = record?.versions.find((each) => each.version === input.version);

            if (
                page === undefined ||
                meta === undefined ||
                this.#app.things.liveAccess(thingId, user.id) === undefined
            ) {
                throw new HttpError(404, "No such version");
            }

            (await tx.doc(ThingLiveGrantsDoc)).items[keyOf(thingId, user.id)] = {
                thingId,
                userId: user.id,
                version: meta.version,
                sha256: meta.sha256,
                topics,
                grantedAt: this.#app.now(),
            };
        }, context);
    }

    /** The person takes it back: each of their open pages of the widget ends at once. */
    async refuse(user: User, thingId: string): Promise<void> {
        await this.#forget((grant) => grant.thingId === thingId && grant.userId === user.id);
    }

    /** A person was removed: what they allowed goes too. */
    async forgetPerson(userId: string): Promise<void> {
        await this.#forget((grant) => grant.userId === userId);
    }

    async #forget(goes: (grant: ThingLiveGrant) => boolean): Promise<void> {
        if (!Object.values(this.#grants).some(goes)) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const { items } = await tx.doc(ThingLiveGrantsDoc);

            for (const [key, grant] of Object.entries(items)) {
                if (goes(grant)) {
                    delete items[key];
                }
            }
        }, context);
    }

    /** A page that shows in a tab asks for `wish`. It hears of its permission too. Returns how to stop. */
    follow(
        userId: string,
        thingId: string,
        wish: LiveWish,
        send: (data: unknown) => void,
    ): () => void {
        const one: Subscription = {
            ...wish,
            thingId,
            userId,
            send,
            epoch: "",
            seq: 0,
            observedFrom: 0,
            sent: { agents: new Map(), usage: new Map(), jobs: new Map() },
            events: [],
            told: 0,
        };

        this.#open.add(one);
        this.#update([one]);

        return () => this.#open.delete(one);
    }

    #allowed(one: Subscription): boolean {
        const key = keyOf(one.thingId, one.userId);
        const grant = Object.hasOwn(this.#grants, key) ? this.#grants[key]! : undefined;
        const record = this.#app.things.liveAccess(one.thingId, one.userId)?.record;
        const meta = record?.versions.find((each) => each.version === one.version);

        return (
            grant !== undefined &&
            meta !== undefined &&
            grant.version === meta.version &&
            grant.sha256 === meta.sha256 &&
            one.topics.every((each) => grant.topics.includes(each))
        );
    }

    get #busy(): boolean {
        return [...this.#open].some((one) => one.status === "online");
    }

    /** Something about a session changed: look again soon. Costs nothing while no allowed page is open. */
    changed(): void {
        if (this.#timer === undefined && this.#busy) {
            this.#timer = setTimeout(() => {
                this.#timer = undefined;
                this.#update(this.#open);
            }, GATHER_MS);
            this.#timer.unref();
        }
    }

    /** What someone may see changed: nothing old stays, not even for a moment. */
    recheck(): void {
        this.#update(this.#open);
    }

    /** One agent handed work or words to another. Only who, when, and which sort. */
    handoff(from: ConversationId, to: ConversationId, kind: LiveEventKind, at: number): void {
        let heard = false;

        for (const one of this.#open) {
            if (
                one.status === "online" &&
                one.topics.includes("events") &&
                at >= one.observedFrom
            ) {
                one.events.push({ kind, from, to, at });
                heard = true;
            }
        }

        if (heard) {
            this.changed();
        }
    }

    close(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#open.clear();
    }

    /** A session that people work in, and that this person sees: PiP is nobody's to show, not even to its own person. */
    #sees(user: User, id: ConversationId): boolean {
        const meta = this.#app.sessionMeta(this.#app.rootOf(id));

        return meta !== undefined && meta.pip === undefined && this.#app.canSee(user, id);
    }

    #update(subscriptions: Iterable<Subscription>): void {
        // Read once for all of them.
        let rows: LiveRow[] | undefined;

        for (const one of [...subscriptions]) {
            const user = this.#app.config.userById(one.userId);

            if (user === undefined || !this.#allowed(one)) {
                const status = one.status === undefined ? "permission" : "denied";

                if (one.status === undefined || one.status === "online") {
                    one.status = status;
                    one.events = [];
                    TABLES.forEach((table) => one.sent[table].clear());
                    one.send({ page: one.page, status });
                }

                continue;
            }

            this.#tell(one, user, (rows ??= this.#app.liveRows()));
        }
    }

    #tell(one: Subscription, user: User, rows: readonly LiveRow[]): void {
        const full = one.status !== "online";

        if (full) {
            one.status = "online";
            one.epoch = randomUUID();
            one.seq = 0;
            one.told = 0;
            one.observedFrom = this.#app.now();
        }

        const seen = rows.filter((row) => this.#sees(user, row.id));
        const now: Record<Table, Row[]> = {
            agents: seen.map((row) => this.#agent(row, user)),
            usage: seen.flatMap(({ id }) => {
                const used = this.#app.spend.used(id);

                return used === undefined ? [] : [{ id: Number(id), ...used }];
            }),
            jobs: seen.flatMap(({ id }) => {
                const active = this.#app.backgroundCount(id);

                return active === 0 ? [] : [{ id: Number(id), active }];
            }),
        };
        const set: Partial<Record<Table, Row[]>> = {};
        const drop: Partial<Record<Table, number[]>> = {};

        for (const table of TABLES) {
            if (!one.topics.includes(table)) {
                continue;
            }

            const had = one.sent[table];
            const has = new Map(now[table].map((row) => [row.id, JSON.stringify(row)]));
            const news = now[table].filter((row) => had.get(row.id) !== has.get(row.id));
            const gone = [...had.keys()].filter((id) => !has.has(id));

            one.sent[table] = has;

            if (news.length > 0 || full) {
                set[table] = news;
            }

            if (gone.length > 0) {
                drop[table] = gone;
            }
        }

        // Both ends are asked for now, when it goes out: what was seen before gives no right.
        const events = one.events
            .filter(({ from, to }) => this.#sees(user, from) && this.#sees(user, to))
            .map(({ kind, from, to, at }) => ({
                id: ++one.told,
                kind,
                from: Number(from),
                to: Number(to),
                at,
            }));

        one.events = [];

        if (!full && Object.keys({ ...set, ...drop }).length === 0 && events.length === 0) {
            return;
        }

        one.send({
            page: one.page,
            status: "online",
            epoch: one.epoch,
            seq: ++one.seq,
            observedFrom: one.observedFrom,
            full,
            set,
            drop,
            events,
        });
    }

    /** Built from named fields only, so that nothing new in a session's record goes out by itself. */
    #agent(row: LiveRow, user: User) {
        const { linkedFrom } = row;

        return {
            id: Number(row.id),
            kind: row.kind,
            ...(row.parentId === undefined ? {} : { parentId: Number(row.parentId) }),
            // A link shares nothing: who sees only the new session learns that there is another one, and not which.
            ...(linkedFrom === undefined
                ? {}
                : this.#sees(user, linkedFrom)
                  ? { linkedFromId: Number(linkedFrom) }
                  : { linkedOrigin: true }),
            title: row.title,
            state: row.state,
            needsAttention: row.ask === "all" || (row.ask === "owner" && user.role === "owner"),
            archived: row.archived,
            ...(row.model === undefined ? {} : { model: row.model }),
            ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
            ...(row.updatedAt === undefined ? {} : { updatedAt: row.updatedAt }),
        };
    }
}
