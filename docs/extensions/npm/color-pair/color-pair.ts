/** Invert a color in the owner's browser with Photon. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("color-pair", { access: "owner" });
}
