/** A session menu for clearing a list: archive and go on to the next session that wants you, or start a pinned one. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function (_host: Host, web: Web): void {
    web.client("session-next.js", { access: "owner" });
}
