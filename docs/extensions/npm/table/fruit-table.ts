/** Keep a table of fruit in each session. Only the owner can add and read rows. */
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import type { Host, Web, WebRequest } from "pi-pocket";
import type { Table } from "@orchard/table/contract";

export const pocketApi = 2;

const Fruit = defineDoc<{ rows: string[] }>({
    kind: "x.fruit-table.rows",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ rows: [] }),
});

export default function setup(_host: Host, web: Web) {
    function session(request: WebRequest) {
        const current = request.sessions().find(({ id }) => String(id) === request.params.id);

        if (!current || request.user.role !== "owner") {
            throw web.error(404, "No such session.");
        }

        return current.id as ConversationId;
    }

    const read = async (request: WebRequest) =>
        (await request.snapshot(Fruit, session(request), request.context)) ?? { rows: [] };

    web.route("GET", "rows/:id", read);
    web.route("POST", "rows/:id", (request) => {
        const { fruit } = request.body;
        const id = session(request);

        if (typeof fruit !== "string" || !/^[a-z]{1,30}$/.test(fruit)) {
            throw web.error(400, "Give one fruit name in lowercase letters.");
        }

        return request.commit(async (tx) => {
            const table = await tx.doc(Fruit, id);

            if (table.rows.length >= 100) {
                throw web.error(409, "This table is full.");
            }

            table.rows.push(fruit);

            return { rows: [...table.rows] };
        });
    });
    web.provide({
        async counts(request) {
            const { rows } = await read(request);

            return Object.fromEntries(
                Array.from(new Set(rows), (fruit) => [
                    fruit,
                    rows.filter((row) => row === fruit).length,
                ]),
            );
        },
    } satisfies Table);
}
