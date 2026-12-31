/** Search commands by initials, compare artifact versions, and navigate reviews. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function controlRoom(_: unknown, web: Web) {
    web.client("control-room.js", { access: "owner", screens: true });
}
