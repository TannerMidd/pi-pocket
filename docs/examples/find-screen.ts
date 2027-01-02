/** Find by speaker: group each match with its speaker in the open Find sheet. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function findScreen(_: unknown, web: Web) {
    web.client("find-screen.js", { access: "owner" });
}
