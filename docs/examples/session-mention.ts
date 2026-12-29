/**
 * `@` finds sessions: type a few letters of a title after `@`, and pick one to put its link in the message.
 * An example drop-in: copy it and `session-mention.js` into `~/.pi-pocket/extensions/`, then turn it on in
 * Menu → Extensions.
 */
// A type import is gone when the module runs. In the drop-in folder, import the types from "./_pocket.d.ts".
import type { Web } from "../../types/pocket.d.ts";

export default function createSessionMention(_host: unknown, web: Web) {
    // GET /api/x/session-mention/sessions?q=…: `sessions()` gives only what the person who asks can see.
    web.route(
        "GET",
        "sessions",
        ({ query, sessions }) => {
            const words = (query.get("q") ?? "").toLowerCase();

            return sessions()
                .filter((each) => !each.archived && each.title.toLowerCase().includes(words))
                .slice(0, 3)
                .map(({ id, title }) => ({ id, title }));
        },
        { access: "steer" },
    );
    web.client("session-mention.js", { access: "steer" });
}
