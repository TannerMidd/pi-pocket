/** Review desk shows all sessions or just the sessions that need you. */
import type { Web } from "pi-pocket";

export default function setup(_host: unknown, web: Web) {
    web.client("review.js", { access: "owner" });
}
