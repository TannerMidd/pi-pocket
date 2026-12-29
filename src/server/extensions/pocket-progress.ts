/** Where the work stands: a plan and its review, Done when, and the summaries that stand for earlier messages. */
import type { Host, Web } from "pi-pocket";

export default function (_host: Host, web: Web): void {
    web.client("pocket-progress", { access: "view" });
}
