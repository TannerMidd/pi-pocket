/** Jump to a recent Folio preview and switch tabs with a single button. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function jump(_host: Host, web: Web) {
    web.client("folio-jump", { access: "owner" });
}
