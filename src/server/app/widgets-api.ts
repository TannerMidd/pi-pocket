/** Bind a widget operation to the requester of a tool call, including replays. */
import type { Widgets } from "../api/widgets.ts";
import type { PocketApp } from "../app.ts";
import { isThingId } from "../things.ts";

export function widgetsFor(app: PocketApp): Widgets {
    return async (api, context) => {
        const { conversationId, taskId, callId } = api;
        const by = await api.memo(
            "pocket.widget.requester",
            app.attribution.requesterOf(conversationId) ?? "",
            context,
        );

        const actor = () => {
            context.abortSignal?.throwIfAborted();
            const user = app.steeringUser(conversationId, by);

            if (user === undefined || by !== app.attribution.requesterOf(conversationId)) {
                throw new Error(
                    "No person who can steer this session is known for this call, so no widget can be read or changed.",
                );
            }

            return user;
        };

        const call = {
            conversationId,
            taskId,
            callId,
            commit: <T>(change: (tx: import("@earendil-works/pi-durable").Tx) => Promise<T>) =>
                api.commit(async (tx) => {
                    actor();
                    const result = await change(tx);

                    actor();

                    return result;
                }, context),
        };

        const idOf = (id: string) => {
            if (!isThingId(id)) {
                throw new Error("thing is a widget id (thg_...)");
            }

            return id;
        };

        actor();

        return {
            async list(q) {
                const { items } = await app.things.list(actor(), { q, limit: 100 });

                actor();

                return items.map(
                    ({ id, name, description, newestVersion, updatedAt, effectiveRole }) => ({
                        id,
                        name,
                        ...(description === undefined ? {} : { description }),
                        newestVersion,
                        updatedAt,
                        effectiveRole,
                    }),
                );
            },
            async describe(id) {
                const { thing } = await app.things.get(actor(), idOf(id));

                actor();

                return {
                    name: thing.name,
                    newestVersion: thing.newestVersion,
                    errors: thing.errors?.version === thing.newestVersion ? thing.errors.items : [],
                };
            },
            async read(id, wanted) {
                const { version, html } = await app.things.readVersion(actor(), idOf(id), wanted);

                actor();

                return { version, html };
            },
            async state(id) {
                const state = await app.things.getState(actor(), idOf(id));

                actor();

                return state;
            },
            async create(input) {
                const { thing, version } = await app.things.create(
                    actor(),
                    {
                        ...input,
                        conversationId: input.conversationId ?? conversationId,
                    },
                    call,
                );

                return { id: thing.id, name: thing.name, version: version.version };
            },
            async publish(id, change) {
                const { version } = await app.things.writeVersion(actor(), idOf(id), change, call);

                return version;
            },
            async changeState(id, ops, expectedRevision) {
                const { revision } = await app.things.changeState(
                    actor(),
                    idOf(id),
                    { ops, expectedRevision },
                    call,
                );

                return revision;
            },
        };
    };
}
