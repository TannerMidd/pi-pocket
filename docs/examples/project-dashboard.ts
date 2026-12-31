/** Show open work from the current project-workload provider, with the reader's permissions. */
import type { Host, Web } from "pi-pocket";
import type { Workload } from "./project-data.ts";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("project-dashboard.js", { access: "view" });
    web.route(
        "GET",
        "summary",
        async (request) => {
            const service = web.use<Workload>("cap:project-workload");

            return typeof service?.open === "function"
                ? { entries: await service.open(request) }
                : { unavailable: true };
        },
        { access: "view" },
    );
}
