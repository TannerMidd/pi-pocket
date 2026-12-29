/** Home: the screen with no session open, with the latest sessions and the ways to begin. */
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    web.client("pocket-home", { access: "view" });
}
