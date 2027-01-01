/** Ledger: records with a reference, a join and an aggregate, knots with `participate`, a store (Data Lab's patterns). */
import { randomUUID } from "node:crypto";
import type { Host, Web } from "pi-pocket";
import { Calls } from "./ledger/tables.ts";

export const pocketApi = 2;

type Row = Record<string, any>;

export default function ledger(_host: Host, web: Web) {
    const w = web as any;

    if (typeof w.store !== "function" || typeof w.records !== "function" || !w.knots) {
        throw new Error("Ledger needs owned stores, records and knots.");
    }

    const store = w.store({
        optIn: true,
        purpose: "Ledger's calls.",
        tables: [Calls],
        quotaMiB: 16,
    });
    const models = w.records("models", {
        scope: "app",
        typed: true,
        versions: [{ version: 1, fields: { name: "string" }, indexes: { byName: ["name"] } }],
    });
    const usage = w.records("usage", {
        scope: "app",
        typed: true,
        versions: [
            {
                version: 1,
                fields: { model: { ref: "models" }, cost: "number", at: "number" },
                indexes: { byModel: ["model", "at"] },
            },
        ],
    });
    const book = w.defineKnotType({
        name: "book",
        schemaVersion: 1,
        title: "Book",
        description: "A shared ledger book",
        category: "content",
        liveHub: true,
        summaryFields: { notes: "number" },
        capabilities: {
            read: { label: "Read", atLeast: "viewer" },
            note: { label: "Add a note", atLeast: "participant", implies: ["read"] },
        },
        actions: {
            read: { capability: "read", replay: "safe", handler: (ctx: Row) => ctx.knot.summary },
            note: {
                capability: "note",
                handler: async (ctx: Row) => {
                    const notes = Number(ctx.knot.summary.notes ?? 0) + 1;

                    await ctx.updateSummary({ notes });

                    return { notes };
                },
            },
        },
        storage: { mode: "envelope" },
    });

    web.route("POST", "books", async (request) => {
        const { name, placeId } = request.body as Row;

        return {
            id: (
                await w.knots.create(request, {
                    type: book.type,
                    name,
                    ...(placeId && { placeId }),
                })
            ).id,
        };
    });
    web.route(
        "POST",
        "books/:id/note",
        (request) => w.knots.invoke(request, request.params.id, "note"),
        {
            access: "view",
        },
    );
    web.route("POST", "calls", async (request) => {
        const { model, cost } = request.body as Row;
        const at = Date.now();

        await store.tx(async (tx: any) => tx.put(Calls, { id: randomUUID(), model, cost, at }));

        const known = await models.read(request);
        const found = known.rows.find((row: Row) => row.fields.name === model);
        const saved = found
            ? known
            : await models.save(request, known.revision, [{ add: { name: model } }]);
        const ref = (found ?? saved.rows.find((row: Row) => row.fields.name === model)).id;
        const spent = await usage.read(request);

        await usage.save(request, spent.revision, [{ add: { model: ref, cost, at } }]);

        return { ok: true };
    });
    web.route("GET", "usage", async (request) => {
        const q = await usage.query(request, {
            orderBy: ["model"],
            join: { via: "model" },
            groupBy: "model",
            aggregate: { cost: { op: "sum", field: "cost" } },
        });

        return {
            groups: (q.groups ?? []).map((g: Row) => ({
                model: g.linked?.fields?.name ?? g.key,
                count: g.count,
                cost: g.aggregate?.cost ?? 0,
            })),
        };
    });

    if (typeof w.agentFacet === "function") {
        w.agentRpc({ spend: async () => ({ calls: (await store.stats()).tables.calls ?? 0 }) });
        w.agentFacet("./ledger/agent.ts");
    }
}
