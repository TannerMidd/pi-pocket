/** Edit a dispatch note beside the conversation with other steering users. */
import type { Host, Web } from "pi-pocket";
import { registerLiveText } from "./dispatch/live-text-server.ts";

export const pocketApi = 2;

export default function dispatch(_host: Host, web: Web) {
    web.client("dispatch", { access: "steer" });
    registerLiveText(web, {
        docKind: "x.dispatch.live-note",
        routePrefix: "note",
        limit: 4000,
        scope: { access: "steer" },
    });
}
