/** The session's background commands, schedules, webhooks and watches. Never starts a tool. */
import type { Host, Web } from "../../../types/pocket.d.ts";

export default function (_host: Host, web: Web): void {
    web.client("pocket-automations", { access: "view" });
}
