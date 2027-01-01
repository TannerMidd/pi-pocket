// What the `web.data` recovery and speed tests share (Track A1): a drop-in `ledger` with store and plain records tables
// and a knot type, the manifest reader the engine uses in tests, and a world with the flags those need.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scriptedModel } from "../helpers.ts";
import { type DepthWorld, openWorld } from "./depth-kit.ts";

const { useManifestReader } = await import("../../src/server/data-web.ts");

/** The manifest of a drop-in from `<folder>/<module>/pocket.json` (Track B1 reads it in the app). */
export function readTestManifests(): () => void {
    return useManifestReader(({ module, directory, staged }) => {
        const path = `${module}/pocket.json`;
        const bytes =
            staged?.files.get(path) ??
            (existsSync(join(directory, path)) ? readFileSync(join(directory, path)) : undefined);

        return bytes === undefined ? undefined : JSON.parse(String(bytes));
    });
}

export const LEDGER_FILE = "ledger.ts";
export const LEDGER_MODULE = "ledger";

/**
 * `ledger`: `rows` (store), `log` (plain records), and the knot type `ledger.book` (store storage). Each load appends
 * its process id to `marker`, and each run of a job's writes appends to `<marker>.runs`.
 */
export function ledgerFiles(marker: string): Record<string, string> {
    return {
        [LEDGER_FILE]: `
import { appendFileSync } from "node:fs";

appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");

export default (_host: any, web: any) => {
    web.defineKnotType({
        name: "book",
        schemaVersion: 1,
        title: "Book",
        description: "A book of rows.",
        category: "content",
        summaryFields: { rows: "number" },
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: {},
        storage: { mode: "store" },
    });

    const rows = web.data.table("rows");
    const log = web.data.table("log");

    // A job with a store row, a plain records row and a knot summary: 2 host intents beside the row.
    web.route("POST", "job/:key", (request: any) =>
        web.data.job(request.params.key, (tx: any) => {
            appendFileSync(${JSON.stringify(`${marker}.runs`)}, request.params.key + "\\n");
            tx.put(rows, { id: request.params.key, n: 1 });
            tx.put(log, { key: request.params.key });
            tx.knot("ledger.book").summary(request.body.book, { rows: 1 });
        }),
    );
    // Many journaled writes in 1 turn: the store rows of 150 transactions.
    web.route("POST", "many/:count", async (request: any) => {
        const count = Number(request.params.count);
        const started = performance.now();
        const results = await Promise.all(
            Array.from({ length: count }, (_, at) =>
                web.data.job(undefined, (tx: any) => tx.put(rows, { id: "m" + at, n: at })),
            ),
        );

        return { ms: performance.now() - started, applied: results.filter((each: any) => each.outcome === "applied").length };
    });
    web.route("GET", "rows/:id", async (request: any) => ({ row: (await rows.get(request, request.params.id)) ?? null }));
    web.route("GET", "log", async (request: any) => (await log.query(request, { limit: 1000 })).rows);
};
`,
        "ledger/pocket.json": JSON.stringify({
            name: LEDGER_MODULE,
            api: 3,
            data: {
                tables: {
                    rows: { version: 1, fields: { id: "str", n: "int" } },
                    log: { version: 1, fields: { key: "str" }, live: "deltas" },
                },
            },
        }),
    };
}

export async function dataWorld(data?: string): Promise<DepthWorld> {
    return openWorld(["ownedStores", "recordsV2", "universalKnots"], scriptedModel(), data);
}
