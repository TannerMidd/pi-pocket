/** Prepare a meeting agenda with other steering users. */
import type { Host, Web } from "pi-pocket";
import { registerLiveText } from "./agenda/live-text-server.ts";

export const pocketApi = 2;

export default function agenda(_host: Host, web: Web) {
    web.client("agenda", { access: "steer" });
    registerLiveText(web, {
        docKind: "x.agenda.topics",
        routePrefix: "topics",
        limit: 2000,
        scope: { access: "steer" },
    });
}
