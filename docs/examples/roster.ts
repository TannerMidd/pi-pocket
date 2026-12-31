/** A replacement group roster for the owner's sessions. Disable it to go back to People. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    // Both routes and the browser module default to owner-only. The host checks the live request.
    web.client("roster.js");
    web.route("GET", "cast", (request) => web.sharing.read(request));
    web.route("POST", "cast", (request) => {
        const { revision, group, users } = request.body;

        if (
            typeof revision !== "string" ||
            typeof group !== "string" ||
            !Array.isArray(users) ||
            !users.every((id) => typeof id === "string")
        ) {
            throw web.error(400, "Choose a group and its members.");
        }

        // Replace a complete roster in one commit. Supply ids, not names or request.user.
        return web.sharing.change(request, revision, { roster: group, users });
    });
}
