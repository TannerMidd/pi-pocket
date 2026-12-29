/** The conversation: people's messages, Pi's answers, and the page they stand on. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-transcript", { access: "view" });
}
