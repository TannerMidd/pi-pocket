/** The message box, its suggestions and the controls that fit beside Send. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-composer", { access: "view" });
}
