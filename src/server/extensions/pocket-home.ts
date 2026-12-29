/** Home: the screen with no session open, with the latest sessions and the ways to begin. */
import type { Web as ExtensionWeb, Host as PocketHost } from "pi-pocket";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("pocket-home", { access: "view" });
}
