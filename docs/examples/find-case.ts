/** Find with 2 switches, Match case and Whole words, in the open Find sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findCase(_: unknown, web: Web) {
    web.client("find-case.js", { access: "owner" });
}
