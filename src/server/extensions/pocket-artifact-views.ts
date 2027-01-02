/** Show artifact lists, cards and viewer controls. */
import type { Host, Web } from "pi-pocket";

export default function (_host: Host, web: Web): void {
    web.client("pocket-artifact-views", { access: "view" });
}
