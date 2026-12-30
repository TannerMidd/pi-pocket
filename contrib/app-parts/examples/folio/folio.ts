/** Read numbered HTML documents and bookmark a version in the current session. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function folio(_host: Host, web: Web) {
    web.client("folio", { access: "owner" });
}
