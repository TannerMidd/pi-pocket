/** The session list: every session in groups, with search, tabs, and what needs you first. */
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("pocket-sessions", { access: "view" });
}
