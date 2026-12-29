/** Where the work stands: a plan and its review, Done when, and the summaries that stand for earlier messages. */
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("pocket-progress", { access: "view" });
}
