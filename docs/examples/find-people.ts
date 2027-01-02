/** Find with 2 switches, Only people and Any word order, in the open Find sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findPeople(_: unknown, web: Web) {
    web.client("find-people.js", { access: "owner" });
}
