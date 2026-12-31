/** A bar chart of the fruit shared with you, without a second copy of the rows. */
import type { Table } from "@orchard/table/contract";
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("fruit-chart.js", { access: "view" });
    web.conversationRoute(
        "GET",
        "chart/:id",
        async (request) => {
            const table = web.use<Table>("cap:fruit-table");

            if (typeof table?.counts !== "function") {
                throw web.error(409, "Turn on the fruit table to see this chart.");
            }

            const counts = await table.counts(request);

            return {
                bars: Object.entries(counts).map(
                    ([fruit, count]) => fruit + " " + "▇".repeat(count),
                ),
            };
        },
        { conversation: "id", access: "view" },
    );
}
