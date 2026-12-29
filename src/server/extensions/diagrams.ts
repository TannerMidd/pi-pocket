/** Mermaid diagrams and inline math render with local browser libraries. */
import type { Web as ExtensionWeb, Host as PocketHost } from "pi-pocket";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("diagrams", { access: "view" });
}
