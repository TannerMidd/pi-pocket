/** The session title, status and buttons that fit above the conversation. */
import type { Host, Web } from "pi-pocket";

export default function (_host: Host, web: Web): void {
    web.client("pocket-topbar", { access: "view" });
}
