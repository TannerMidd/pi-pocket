/** Keep fruit in each session. The owner adds and shares rows; services count only visible fruit. */
import type { Host, RecordSnapshot, Web } from "pi-pocket";
import type { Table } from "@orchard/table/contract";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    const fruit = web.records("fruit", {
        scope: "conversation",
        versions: [{ version: 1, fields: { name: "string" } }],
        grants: true,
        services: "read",
    });
    const page = ({ rows, revision }: RecordSnapshot) => ({
        revision,
        ids: rows.map(({ id }) => id),
        rows: rows.map(({ fields }) => String(fields.name)),
    });
    const owner = { conversation: "id", access: "owner" } as const;

    web.client("fruit-table.js", { access: "owner" });
    web.conversationRoute(
        "GET",
        "rows/:id",
        async (request) => ({ rows: page(await fruit.read(request)).rows }),
        { conversation: "id", access: "view" },
    );
    web.conversationRoute(
        "POST",
        "rows/:id",
        async (request) => {
            const name = request.body.fruit;

            if (typeof name !== "string" || !/^[a-z]{1,30}$/.test(name)) {
                throw web.error(400, "Give one fruit name in lowercase letters.");
            }

            const { rows, revision } = await fruit.read(request);

            if (rows.length >= 100) {
                throw web.error(409, "This table is full.");
            }

            return page(await fruit.save(request, revision, [{ add: { name } }]));
        },
        owner,
    );
    // The server trial exercises a programmatic grant and revoke. The panel uses the host sheet.
    web.conversationRoute(
        "GET",
        "recipients/:id",
        async (request) => ({ recipients: await fruit.recipients(request) }),
        owner,
    );
    web.conversationRoute("GET", "share/:id", fruit.read, owner);
    web.conversationRoute(
        "POST",
        "share/:id",
        async (request) => {
            const { revision, row, user, access } = request.body;

            if (
                typeof revision !== "string" ||
                typeof row !== "string" ||
                typeof user !== "string" ||
                (access !== "read" && access !== null)
            ) {
                throw web.error(400, "Give a revision, row id, account id and read or null.");
            }

            return page(await fruit.save(request, revision, [{ grant: row, user, access }]));
        },
        owner,
    );
    const table: Table = {
        async counts(request) {
            const { rows } = page(await fruit.read(request));

            return Object.fromEntries(
                Array.from(new Set(rows), (name) => [
                    name,
                    rows.filter((row) => row === name).length,
                ]),
            );
        },
    };

    web.provide(table, { capability: "fruit-table" });
}
