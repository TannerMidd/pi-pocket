/** The session title, status and buttons that fit above the conversation. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-topbar", { access: "view" });
}
