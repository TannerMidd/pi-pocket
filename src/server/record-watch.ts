/**
 * Live invalidations share the tab's event connection. Index by target, collection and scope, never by row. With
 * `recordsV2`, a tab can also watch a query: the host runs it again for the tab's own person on each change of what it
 * reads, and sends only the difference (`record-delta.ts`) as a `records.delta` event.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    MAX_QUERY_WATCHES,
    type RecordQueryDeltaEvent,
    type RecordQueryResultV2,
    type RecordQueryV2,
} from "./api/records-v2.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";
import { ExtensionRequest } from "./extension-request.ts";
import { mayUse, recordServiceAccess } from "./extension-web.ts";
import type { WebRequest } from "./host.ts";
import { MaterializedWatch } from "./record-delta.ts";
import { prepareQuery } from "./record-query.ts";
import type { RecordChange } from "./record-stores.ts";
import type { Client } from "./room.ts";

export const MAX_RECORD_WATCHES = 64;
export { MAX_QUERY_WATCHES };

/** A live query of one tab (`POST /api/extension-records/watch-query`). */
export interface QueryWatchSpec extends RecordWatchSpec {
    watchId: string;
    query: RecordQueryV2;
}

type QueryWatch = {
    client: Client;
    spec: QueryWatchSpec;
    consumerVersion: string;
    /** The collections the query reads: its root and each join's. */
    reads: ReadonlySet<string>;
    seq: number;
    state: MaterializedWatch;
    running: Promise<void> | undefined;
    dirty: boolean;
    closed: boolean;
};

export interface RecordWatchSpec {
    consumer: string;
    module: string;
    collection: string;
    conversationId?: number;
}

type Watch = {
    client: Client;
    spec: RecordWatchSpec;
    consumerVersion: string;
    authorized: boolean;
};

type Tab = { seq: number; watches: Watch[] };

const scopeKey = (collection: string, id?: number) => `${collection}:${id ?? "app"}`;

export class RecordWatch {
    readonly #app: PocketApp;
    readonly #tabs = new Map<Client, Tab>();
    readonly #targets = new Map<string, Map<string, Set<Watch>>>();
    readonly #queries = new Map<Client, Map<string, QueryWatch>>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    #client(user: User, connection: string) {
        return [...this.#app.clients].find(
            (tab) => tab.connection === connection && tab.user.id === user.id,
        );
    }

    /** Run the watch's query as a GET route of its consumer would, for its person: the same checks, nothing more. */
    async #execute({ spec }: QueryWatch, actor: User): Promise<RecordQueryResultV2> {
        const entry = this.#app.webs.recordHandle(
            this.#provider(spec.module) ?? "",
            spec.collection,
        );
        const caller = this.#app.webs.clientPart(spec.consumer);

        if (!entry || !caller) {
            throw new HttpError(404, "No such record collection.");
        }

        // The host runs this query, so no route rule of the module applies: as for a tool, a collection without
        // grants is the owner's alone, also as a join target. Check the live declarations on each run.
        if (actor.role !== "owner") {
            const { target, bindings } = prepareQuery(entry.binding, spec.query);

            if ([entry.binding, target, ...bindings].some((set) => set && !set.reader.grants)) {
                throw new HttpError(403, "This tab cannot watch these records.");
            }
        }

        // A read, never the owner's management view: grants and places stay out of every delta.
        const access = "view";
        const source =
            spec.conversationId === undefined
                ? undefined
                : (spec.conversationId as unknown as ConversationId);
        const scope = new ExtensionRequest(this.#app, actor.id, access, source);

        try {
            const input: WebRequest = {
                method: "GET",
                params: {},
                query: new URLSearchParams(),
                body: {},
                user: scope.current(),
                signal: scope.signal,
                context: scope.context,
                snapshot: scope.snapshot,
                commit: scope.commit,
                createSession: (options) => scope.createSession(options),
                sessions: () => [],
            };

            this.#app.webs.bindRequest(input, caller, access, () => scope.current(), source);

            return (await entry.handle.query(
                input,
                structuredClone(spec.query),
            )) as RecordQueryResultV2;
        } finally {
            scope.close();
        }
    }

    /** Register (or replace) a live query and give its first result. Later changes come as `records.delta`. */
    async watchQuery(user: User, connection: string, spec: QueryWatchSpec) {
        const client = this.#client(user, connection);

        if (!client) {
            throw new HttpError(409, "This tab's event connection is gone. Connect again.");
        }

        const tab = this.#queries.get(client) ?? new Map<string, QueryWatch>();

        if (!tab.has(spec.watchId) && tab.size >= MAX_QUERY_WATCHES) {
            throw new HttpError(429, `A tab can watch at most ${MAX_QUERY_WATCHES} queries.`);
        }

        const consumerVersion = this.#app.webs.clientPart(spec.consumer)?.client?.rev;
        const provider = this.#provider(spec.module);
        const entry = provider && this.#app.webs.recordHandle(provider, spec.collection);

        if (!consumerVersion || !entry) {
            throw new HttpError(404, "No such record collection.");
        }

        if (spec.query.after !== undefined) {
            throw new HttpError(400, "A live query watches its first page: leave out after.");
        }

        // Who asks is checked before the query is read, so a refused tab learns no field or join names.
        const actor = this.#actor({ client, spec, consumerVersion });

        if (!actor || !this.#allowed(spec, provider, actor)) {
            throw new HttpError(403, "This tab cannot watch these records.");
        }

        const { target, bindings } = prepareQuery(entry.binding, spec.query);
        const watch: QueryWatch = {
            client,
            spec,
            consumerVersion,
            reads: new Set(
                [entry.binding, ...(target ? [target] : []), ...bindings].map(
                    (set) => set.reader.name,
                ),
            ),
            seq: 1,
            state: new MaterializedWatch(spec.query.limit ?? 100),
            running: undefined,
            dirty: false,
            closed: false,
        };
        const old = tab.get(spec.watchId);

        if (old) {
            old.closed = true;
        }

        tab.set(spec.watchId, watch);
        this.#queries.set(client, tab);
        const { promise, resolve } = Promise.withResolvers<void>();

        // A change while the first result is read runs the query again after it, as seq 2.
        watch.running = promise;

        try {
            const result = await this.#execute(watch, actor);

            watch.state.adopt(result);

            return { watchId: spec.watchId, seq: 1, result };
        } catch (error) {
            this.#close(watch);

            throw error;
        } finally {
            watch.running = undefined;
            resolve();

            if (watch.dirty && !watch.closed) {
                this.#schedule(watch);
            }
        }
    }

    /** Stop one live query of this tab. */
    stopQuery(user: User, connection: string, watchId: string) {
        const client = this.#client(user, connection);
        const watch = client && this.#queries.get(client)?.get(watchId);

        if (watch) {
            this.#close(watch);
        }
    }

    #close(watch: QueryWatch) {
        watch.closed = true;
        const tab = this.#queries.get(watch.client);

        if (tab?.get(watch.spec.watchId) === watch) {
            tab.delete(watch.spec.watchId);

            if (!tab.size) {
                this.#queries.delete(watch.client);
            }
        }
    }

    #send(watch: QueryWatch, event: RecordQueryDeltaEvent) {
        watch.client.send("records.delta", event);
    }

    /** End a watch with `revoked` or `reset`: the tab registers it again to read it in full. */
    #end(watch: QueryWatch, kind: "revoked" | "reset") {
        this.#close(watch);
        this.#send(
            watch,
            kind === "revoked"
                ? { watchId: watch.spec.watchId, seq: ++watch.seq, kind }
                : {
                      watchId: watch.spec.watchId,
                      seq: ++watch.seq,
                      kind,
                      revision: watch.state.revision,
                  },
        );
    }

    /** Run the query again once the run in flight ends. Many changes during one run make one more run. */
    #schedule(watch: QueryWatch) {
        if (watch.closed) {
            return;
        }

        if (watch.running) {
            watch.dirty = true;

            return;
        }

        watch.running = this.#refresh(watch).finally(() => {
            watch.running = undefined;
        });
    }

    async #refresh(watch: QueryWatch) {
        do {
            watch.dirty = false;
            const actor = this.#actor(watch);

            if (!actor || !this.#allowed(watch.spec, this.#provider(watch.spec.module), actor)) {
                this.#end(watch, "revoked");

                return;
            }

            let result: RecordQueryResultV2;

            try {
                result = await this.#execute(watch, actor);
            } catch (error) {
                if (!watch.closed) {
                    this.#end(
                        watch,
                        error instanceof HttpError && error.status === 403 ? "revoked" : "reset",
                    );
                }

                return;
            }

            if (watch.closed) {
                return;
            }

            const event = watch.state.diff(result, watch.spec.watchId, watch.seq + 1);

            if (event?.kind === "reset") {
                this.#end(watch, "reset");

                return;
            }

            if (event) {
                watch.seq++;
                watch.state.adopt(result);
                this.#send(watch, event);
            }
        } while (watch.dirty && !watch.closed);
    }

    /** Run again each live query that reads this collection in this scope, from this provider. */
    #refreshReaders(module: string, collection: string, source: number | undefined) {
        for (const tab of this.#queries.values()) {
            for (const watch of tab.values()) {
                const { spec } = watch;

                if (
                    this.#provider(spec.module) === module &&
                    watch.reads.has(collection) &&
                    spec.conversationId === source
                ) {
                    this.#schedule(watch);
                }
            }
        }
    }

    /** An old consumer's subscriptions never transfer to its replacement. */
    #actor({
        client,
        spec,
        consumerVersion,
    }: Pick<Watch, "client" | "spec" | "consumerVersion">): User | undefined {
        const user = this.#app.config.userById(client.user.id);
        const browser = this.#app.webs.clientPart(spec.consumer)?.client;

        if (!user || !browser || browser.rev !== consumerVersion || !mayUse(user, browser.access)) {
            return undefined;
        }

        if (spec.conversationId !== undefined) {
            const id = spec.conversationId as unknown as ConversationId;
            const meta = this.#app.sessionMeta(id);

            if (!meta || meta.pip !== undefined || !this.#app.canSee(user, id)) {
                return undefined;
            }
        }

        return user;
    }

    #provider(target: string) {
        return target.startsWith("cap:") ? this.#app.webs.provider(target) : target;
    }

    #allowed(spec: RecordWatchSpec, provider: string | undefined, user: User) {
        const entry = provider && this.#app.webs.recordHandle(provider, spec.collection);

        if (
            !entry ||
            (entry.binding.reader.scope === "app") !== (spec.conversationId === undefined)
        ) {
            return false;
        }

        // A plain collection may have additional rules inside its routes. Never infer guest access.
        if (!entry.binding.reader.grants && user.role !== "owner") {
            return false;
        }

        const access = recordServiceAccess(entry.binding, spec.consumer, user.role === "owner");

        return (
            spec.consumer === provider ||
            (!!entry.part.service && (access === "read" || access === "edit"))
        );
    }

    /** Replace the bounded list, ignoring a late request from this tab or a different person's connection. */
    set(user: User, connection: string, seq: number, specs: readonly RecordWatchSpec[]) {
        const client = [...this.#app.clients].find(
            (tab) => tab.connection === connection && tab.user.id === user.id,
        );

        if (!client || seq <= (this.#tabs.get(client)?.seq ?? -1)) {
            return;
        }

        // Only the invalidation list: the tab's live queries stay (`watchQuery`).
        this.#dropWatches(client);
        const watches: Watch[] = [];

        this.#tabs.set(client, { seq, watches });

        for (const spec of specs) {
            const consumerVersion = this.#app.webs.clientPart(spec.consumer)?.client?.rev;

            if (!consumerVersion) {
                continue;
            }

            const watch = { client, spec, consumerVersion, authorized: false };
            const actor = this.#actor(watch);

            if (!actor) {
                continue;
            }

            watch.authorized = this.#allowed(spec, this.#provider(spec.module), actor);
            const scopes = this.#targets.get(spec.module) ?? new Map<string, Set<Watch>>();
            const key = scopeKey(spec.collection, spec.conversationId);
            const group = scopes.get(key) ?? new Set<Watch>();

            group.add(watch);
            scopes.set(key, group);
            this.#targets.set(spec.module, scopes);
            watches.push(watch);
        }
    }

    /** The tab is gone: end its live queries and its invalidation list. */
    drop(client: Client) {
        // And its `pocket.data` watches (`http/data-routes.ts`).
        this.#app.data?.tabGone(client);

        for (const watch of this.#queries.get(client)?.values() ?? []) {
            watch.closed = true;
        }

        this.#queries.delete(client);
        this.#dropWatches(client);
    }

    #dropWatches(client: Client) {
        for (const watch of this.#tabs.get(client)?.watches ?? []) {
            const { module, collection, conversationId } = watch.spec;
            const scopes = this.#targets.get(module)!;
            const key = scopeKey(collection, conversationId);
            const group = scopes.get(key)!;

            group.delete(watch);

            if (!group.size) {
                scopes.delete(key);
            }

            if (!scopes.size) {
                this.#targets.delete(module);
            }
        }

        this.#tabs.delete(client);
    }

    /** A session gate closed. Signal its old subscribers once so they discard already displayed results. */
    revalidate(client: Client) {
        for (const watch of this.#queries.get(client)?.values() ?? []) {
            this.#schedule(watch);
        }

        for (const watch of this.#tabs.get(client)?.watches ?? []) {
            const actor = this.#actor(watch);
            const allowed =
                !!actor && this.#allowed(watch.spec, this.#provider(watch.spec.module), actor);

            if (watch.authorized !== allowed) {
                watch.authorized = allowed;
                client.send("records", watch.spec);
            }
        }
    }

    /** Visit only listeners for this particular list. Resolve the capability at most once per write. */
    recordChanged({ module, collection, source, users }: RecordChange) {
        // `web.data` watches of the records tier (`data-web.ts`): the table changed.
        this.#app.data?.changed(module, collection);

        if (this.#queries.size) {
            this.#refreshReaders(
                module,
                collection,
                source === undefined ? undefined : Number(source),
            );
        }

        const key = scopeKey(collection, source === undefined ? undefined : Number(source));

        const send = (group?: Set<Watch>) => {
            for (const watch of group ?? []) {
                const actor = this.#actor(watch);

                if (
                    actor &&
                    (actor.role === "owner" || users?.has(actor.id)) &&
                    this.#allowed(watch.spec, module, actor)
                ) {
                    watch.client.send("records", watch.spec);
                }
            }
        };

        send(this.#targets.get(module)?.get(key));
        const capability = this.#app.webs.recordHandle(module, collection)?.part.capability;
        const group = capability && this.#targets.get(capability)?.get(key);

        if (capability && group && this.#provider(capability) === module) {
            send(group);
        }
    }

    /** The selected provider changed. Clear the old view even if the replacement no longer permits it. */
    serviceChanged(name: string) {
        for (const tab of this.#queries.values()) {
            for (const watch of tab.values()) {
                if (watch.spec.module === name) {
                    this.#schedule(watch);
                }
            }
        }

        const scopes = this.#targets.get(name);

        if (!scopes) {
            return;
        }

        const provider = this.#provider(name);

        for (const group of scopes.values()) {
            for (const watch of group) {
                const actor = this.#actor(watch);
                const before = watch.authorized;

                watch.authorized = !!actor && this.#allowed(watch.spec, provider, actor);

                if (actor && (before || watch.authorized)) {
                    watch.client.send("records", watch.spec);
                }
            }
        }
    }
}
