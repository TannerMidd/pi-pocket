/** The session list: every session in groups, with search, tabs, and what needs you first. */
import type { Web as ExtensionWeb, Host as PocketHost } from "pi-pocket";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("pocket-sessions", { access: "view" });
}
