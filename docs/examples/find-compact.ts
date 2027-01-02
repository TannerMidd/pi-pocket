/** Compact Find results: two columns when they fit, in the open sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findCompact(_: unknown, web: Web) {
    web.client("find-compact.js", { access: "owner" });
}
