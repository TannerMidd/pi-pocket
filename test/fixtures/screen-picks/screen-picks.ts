/** Put common tags first and switch preview sizes from beside the Design canvas. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("screen-picks.js", { access: "owner" });
}
