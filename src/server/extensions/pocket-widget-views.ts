/** Show the widget library, cards and panel controls. */
import type { Host, Web } from "pi-pocket";

export default function (_host: Host, web: Web): void {
    web.client("pocket-widget-views", { access: "view" });
}
