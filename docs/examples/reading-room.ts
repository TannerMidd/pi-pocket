/** Reading room: try Focus or Review in Appearance → Layout → Saved layouts. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function readingRoom(_host: unknown, web: Web) {
    web.client("reading-room.js", { access: "owner" });
}
