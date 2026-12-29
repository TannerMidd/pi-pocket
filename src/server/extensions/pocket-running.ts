/** What runs now: the boards, the work bar over the message box, and linked sessions. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-running", { access: "view" });
}
