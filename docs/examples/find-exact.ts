/** Find whole words only: "port" does not find "import", in the open Find sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findExact(_: unknown, web: Web) {
    web.client("find-exact.js", { access: "owner" });
}
