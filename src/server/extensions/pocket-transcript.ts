/** The conversation: people's messages, Pi's answers, and the page they stand on. */
import type { Host, Web } from "pi-pocket";

export default function (_host: Host, web: Web): void {
    web.client("pocket-transcript", { access: "view" });
}
