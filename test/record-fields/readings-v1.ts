/** Readings keeps a shared list of measurements for each session. */
import { randomUUID } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Host, Web, WebRequest } from "pi-pocket";

type Reading = { id: string; name: string; value: number };

export const pocketApi = 2;

const Readings = defineDoc<{ rows: Reading[] }>({
    kind: "x.readings.list",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ rows: [] }),
});

export default function setup(_host: Host, web: Web) {
    const sessionOf = (request: WebRequest) => {
        const found = request.sessions().find(({ id }) => String(id) === request.params.id);

        if (found === undefined) {
            throw web.error(404, "No such session");
        }

        return found.id as never;
    };

    web.route(
        "GET",
        "list/:id",
        async (request) =>
            (await request.snapshot(Readings, sessionOf(request), request.context)) ?? { rows: [] },
        { access: "view" },
    );

    // The page saves its whole table. This builds every row again from the fields that this version knows.
    web.route(
        "POST",
        "list/:id",
        async (request) => {
            const id = sessionOf(request);
            const rows = request.body.rows as Reading[];

            if (
                !Array.isArray(rows) ||
                !rows.every((row) => typeof row?.name === "string" && Number.isFinite(row.value))
            ) {
                throw web.error(400, "A reading has a name and a number.");
            }

            return request.commit(async (tx) => {
                const doc = await tx.doc(Readings, id);
                const known = new Set(doc.rows.map((row) => row.id));
                const next = rows.map((row) => ({
                    // A page cannot bring back an id. Each new row gets one that no row had before.
                    id: known.delete(row.id) ? row.id : randomUUID(),
                    name: row.name,
                    value: row.value,
                }));

                doc.rows = next;

                return { rows: next };
            });
        },
        { access: "steer" },
    );
}
