/** What the menu of a session offers its owner: which actions, in what order, and what follows one. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function (_host: Host, web: Web): void {
    // The owner's alone, so that an edit of it reaches nobody else: they get the app's own menu, with or without this.
    web.client("pocket-session-menu", { access: "owner" });
}
