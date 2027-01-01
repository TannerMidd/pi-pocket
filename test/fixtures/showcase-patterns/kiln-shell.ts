/** Kiln's shell: browser only, a whole-window view and a layout preset (the pattern of Wickshade Studio's shell). */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function kilnShell(_host: Host, web: Web) {
    web.client("kiln-shell", { access: "owner", screens: true, editor: true });
}
