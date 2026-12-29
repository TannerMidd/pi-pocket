/** Workspace: arrange the session list, conversation, and panels to fit the screen. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-workspace", { access: "view" });
}
