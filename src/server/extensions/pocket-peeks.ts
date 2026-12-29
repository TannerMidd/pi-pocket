/** Peek tiles: the live work of other sessions, beside the open one. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-peeks", { access: "view" });
}
