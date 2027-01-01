/** A stand-in for Data Lab's machine-built engine in the beta 4 fixture: it offers `cap:sql-engine` with no Polars. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export default (host: { dataDir: string }, web: any) => {
    const home = resolve(host.dataDir, "data-lab");

    web.provide(
        {
            status: () => ({ ready: true, engine: "stand-in" }),
            writeRows: ({ rows, to }: { rows: unknown[]; to: string }) => {
                const path = resolve(home, to);

                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, JSON.stringify(rows));

                return { rows: rows.length };
            },
            describe: async () => ({ rows: 3, columns: [{ name: "at", type: "Datetime" }] }),
            query: async () => ({ columns: [], rows: [], ms: 0 }),
            explain: () => ({ plan: "" }),
        },
        { capability: "sql-engine" },
    );
};
