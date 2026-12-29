/** Files: the session's folder as a tree beside a file viewer, and Changes, a review of its uncommitted changes. */
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function (_host: PocketHost, web: ExtensionWeb): void {
    // The app's own routes serve the files, and check each request: this module adds none. A viewer gets no panel, but
    // hears why when they tap a file's path.
    web.client("pocket-files", { access: "view" });
}
