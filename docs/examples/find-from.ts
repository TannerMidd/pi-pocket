/** Find with from: and -: each word in any order, who said it, and what to leave out, in the open Find sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findFrom(_: unknown, web: Web) {
    web.client("find-from.js", { access: "owner" });
}
