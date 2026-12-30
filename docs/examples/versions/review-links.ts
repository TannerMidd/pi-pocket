/** Open the pending review queue from Find in the launcher. */
import type { Web } from "pi-pocket";

export default function setup(_host: unknown, web: Web) {
    web.client("review-links.js", { access: "owner" });
}
