/** Navigation: the sidebar rail, the phone's bottom bar, and their menus. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-navigation", { access: "view" });
}
