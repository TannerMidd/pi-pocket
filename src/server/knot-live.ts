/**
 * Live knots: presence, metadata, and the events of a knot type for each knot whose type asks for them (`liveHub`). One
 * more `ThingHub` (`thing-hub.ts`), with the knots' own access check. The check runs for every frame, so it reads a
 * cache of the committed catalog and sharing graph, refreshed after each change: a person who loses the knot gets
 * `closed` with `forbidden` at the next refresh, and the stream ends. Nothing here is durable.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { KnotEnvelope } from "./api/knots.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { KnotRow } from "./docs.ts";
import { HttpError } from "./errors.ts";
import type { KnotService } from "./knot-mesh.ts";
import type { KnotTypeEntry } from "./knot-types.ts";
import { ThingHub } from "./thing-hub.ts";

type Graph = Awaited<ReturnType<KnotService["graph"]>>;
type Cache = { rows: Readonly<Record<string, KnotRow>>; graph: Graph };

/** The events the host sends itself: a type cannot publish these. */
const RESERVED = new Set(["ready", "presence", "knot", "closed", "deleted", "event"]);
const EVENT = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_EVENT_BYTES = 64 * 1024;

export class KnotLive {
    readonly hub: ThingHub;
    readonly #app: PocketApp;
    readonly #service: KnotService;
    #cache: Cache | undefined;
    /** A commit came while no stream was open: the cache is behind, and the next stream reads it again. */
    #stale = true;
    #queue: Promise<void> = Promise.resolve();
    #closed = false;

    constructor(app: PocketApp, service: KnotService) {
        this.#app = app;
        this.#service = service;
        this.hub = new ThingHub(app, {
            liveAccess: (id, userId) => this.#open(id, userId) !== undefined,
            metaEvent: "knot",
        });
    }

    /** The cache is there: the first stream waits for it. */
    async ready(): Promise<void> {
        if (this.#stale || this.#cache === undefined) {
            await this.refresh(true);
        }
    }

    /**
     * Reads the committed catalog and graph again, then checks every open stream: a deleted knot ends its streams, a
     * lost role closes one, and the others get the knot as their person sees it now. Refreshes run one at a time.
     * With no stream open, it only marks the cache behind, unless `load` asks for it.
     */
    refresh(load = false): Promise<void> {
        this.#queue = this.#queue
            .catch(() => {})
            .then(async () => {
                if (this.#closed) {
                    return;
                }

                // No stream is open: the next stream reads the documents again.
                if (!load && this.hub.activeThings().length === 0) {
                    this.#stale = true;

                    return;
                }

                this.#stale = false;

                const [rows, graph] = await Promise.all([
                    this.#service.catalog.rows(),
                    this.#service.graph(),
                ]);

                this.#cache = { rows, graph };

                for (const id of this.hub.activeThings()) {
                    if (!Object.hasOwn(rows, id)) {
                        this.hub.deleted(id);
                        continue;
                    }

                    this.hub.revalidate(id, (user) => {
                        const knot = user === undefined ? undefined : this.#envelope(id, user);

                        return knot && { role: knot.access.role, thing: knot, access: knot.access };
                    });
                }
            });

        return this.#queue;
    }

    #envelope(id: string, user: User): KnotEnvelope | undefined {
        const cache = this.#cache;
        const row =
            cache !== undefined && Object.hasOwn(cache.rows, id) ? cache.rows[id] : undefined;

        if (row === undefined || cache === undefined) {
            return undefined;
        }

        try {
            const principal = { kind: "person" as const, user };
            const decision = this.#service.role(principal, row, cache.graph);

            return decision.role === "none"
                ? undefined
                : this.#service.envelope(principal, row, decision);
        } catch {
            return undefined;
        }
    }

    #open(id: string, userId: string): KnotEnvelope | undefined {
        const user = this.#app.config.userById(userId);

        return user === undefined ? undefined : this.#envelope(id, user);
    }

    /** The knot a person may stream, or a refusal: 404 when hidden, 409 when its type has no live hub. */
    opened(id: string, user: User): KnotEnvelope {
        if (this.#service.widgets.owns(id)) {
            throw new HttpError(409, "A widget streams at /api/things/:id/stream.");
        }

        const knot = this.#envelope(id, user);

        if (knot === undefined) {
            throw new HttpError(404, "No such knot.");
        }

        const entry = this.#service.types.live(knot.type);

        if (entry === undefined) {
            throw new HttpError(503, `Knot type "${knot.type}" is currently disabled`);
        }

        if (entry.spec.liveHub !== true) {
            throw new HttpError(409, "This knot type has no live stream.");
        }

        return knot;
    }

    /** A type's own event, to everyone who has the knot open and may still read it. */
    publish(entry: KnotTypeEntry, id: string, name: string, data: JsonValue): void {
        if (entry.spec.liveHub !== true) {
            throw new Error("publish: declare the knot type with liveHub: true");
        }

        if (typeof name !== "string" || !EVENT.test(name) || RESERVED.has(name)) {
            throw new Error(
                "publish: name the event in kebab-case, not ready, presence, knot, closed, or deleted",
            );
        }

        const text = JSON.stringify(data ?? null);

        if (Buffer.byteLength(text) > MAX_EVENT_BYTES) {
            throw new Error("publish: send 64 KiB of JSON at most");
        }

        const row = this.#cache?.rows[id];

        if (row === undefined || row.type !== entry.id) {
            return;
        }

        this.hub.broadcast(id, "event", { name, data: JSON.parse(text) as JsonValue });
    }

    close(): void {
        this.#closed = true;
        this.hub.closeAll();
    }
}
