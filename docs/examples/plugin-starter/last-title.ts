/** Show the latest active session title in a notice, for the owner. */
import type { Host, Web } from "pi-pocket";
import { snippet } from "pi-pocket/api/fence";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    web.client("last-title.js", { access: "owner" });
    web.route("GET", "latest", ({ sessions }) => {
        const [last] = sessions()
            .filter((session) => !session.archived)
            .sort((a, b) => b.updatedAt - a.updatedAt);

        return { title: snippet(last?.title || "No active session", 80) };
    });
}
