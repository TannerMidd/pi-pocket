/** Kiln: the core of an app of 2 drop-ins (the pattern of Wickshade Studio's core). */
import { randomUUID } from "node:crypto";
import type { Host, Web } from "pi-pocket";
import { Firings, queries } from "./kiln/tables.ts";

export const pocketApi = 2;

type Row = Record<string, any>;

export default function kiln(_host: Host, web: Web) {
    const w = web as any;

    if (typeof w.store !== "function" || typeof w.defineKnotType !== "function") {
        throw new Error("Kiln needs owned stores and knots.");
    }

    const store = w.store({
        optIn: true,
        purpose: "Kiln's firings.",
        tables: [Firings],
        queries,
        quotaMiB: 16,
        durableIntents: true,
    });
    const log = w.records("log", {
        scope: "app",
        typed: true,
        versions: [{ version: 1, fields: { piece: "string", state: "string", at: "number" } }],
    });
    const piece = w.defineKnotType({
        name: "piece",
        schemaVersion: 1,
        title: "Piece",
        description: "A piece to fire",
        category: "content",
        summaryFields: { firings: "number" },
        capabilities: {
            read: { label: "Read", atLeast: "viewer" },
            comment: { label: "Comment", atLeast: "participant", implies: ["read"] },
            fire: { label: "Fire", atLeast: "editor", implies: ["comment"], for: "people" },
        },
        actions: {
            read: {
                capability: "read",
                replay: "safe",
                handler: (ctx: Row) => ({ name: ctx.knot.name }),
            },
            fire: { capability: "fire", handler: (ctx: Row) => fire(ctx.knot.id) },
        },
        storage: { mode: "store" },
    });

    /** The runner: work with no request. Its rows, the log mirror and the knot's summary go through intents. */
    async function fire(id: string) {
        const at = Date.now();

        await store.withDurable(
            `kiln:fire:${randomUUID()}`,
            async (tx: any) => tx.put(Firings, { id: randomUUID(), piece: id, state: "done", at }),
            {
                kind: "record.applyChanges",
                collection: "log",
                changes: [{ add: { piece: id, state: "done", at } }],
            },
        );

        const firings = (await store.queries.firingsOfPiece.page({ piece: id }, 1000)).items.length;

        await store.withDurable(`kiln:count:${randomUUID()}`, async () => {}, {
            kind: "knot.upsertSummary",
            knotId: id,
            summary: { firings },
        });

        return { firings };
    }

    // The owner's first visit stores the log once (an added and removed row), as Wickshade's sync does: an intent
    // applies only to records that are stored.
    web.route("POST", "sync", async (request) => {
        const { rows, revision } = await log.read(request);

        if (rows.length === 0) {
            const added = await log.save(request, revision, [
                { add: { piece: "_", state: "", at: 0 } },
            ]);

            await log.save(
                request,
                added.revision,
                added.rows.map((row: Row) => ({ remove: row.id })),
            );
        }

        return { log: rows.length };
    });
    web.route("POST", "pieces", async (request) => ({
        id: (await w.knots.create(request, { type: piece.type, name: String(request.body.name) }))
            .id,
    }));
    web.route("POST", "pieces/:id/fire", (request) =>
        w.knots.invoke(request, request.params.id, "fire"),
    );
    web.route("GET", "pieces/:id", (request) => w.knots.get(request, request.params.id), {
        access: "view",
    });
    web.route("GET", "log", (request) => log.read(request));

    if (typeof w.agentFacet === "function") {
        w.agentRpc({
            status: async () => ({ firings: (await store.stats()).tables.firings ?? 0 }),
        });
        w.agentFacet("./kiln/agent.ts");
    }

    web.client("kiln", { access: "owner" });
}
