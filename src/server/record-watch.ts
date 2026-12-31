/** Live invalidations share the tab's event connection. Index by target, collection and scope, never by row. */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { mayUse, recordServiceAccess } from "./extension-web.ts";
import type { RecordChange } from "./record-stores.ts";
import type { Client } from "./room.ts";

export const MAX_RECORD_WATCHES = 64;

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

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** An old consumer's subscriptions never transfer to its replacement. */
    #actor({ client, spec, consumerVersion }: Watch): User | undefined {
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

        this.drop(client);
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

    drop(client: Client) {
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
