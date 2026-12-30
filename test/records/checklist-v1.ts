/** A departure checklist for each session. Anyone on the trip can read it. People who steer can change it. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function checklist(_host: Host, web: Web) {
    if (typeof web.records !== "function") {
        throw new Error("This checklist needs a newer Pi Pocket with web.records.");
    }

    const items = web.records("departure", [
        { version: 1, fields: { title: "string", packed: "boolean" } },
    ]);

    web.conversationRoute("GET", "list/:trip", (request) => items.read(request), {
        conversation: "trip",
        access: "view",
    });
    web.conversationRoute(
        "POST",
        "list/:trip",
        (request) => {
            const { revision, title, id, packed, remove } = request.body;

            if (typeof revision !== "string") {
                throw web.error(400, "Read the checklist before changing it.");
            }

            if (Array.isArray(remove) && remove.every((key) => typeof key === "string")) {
                return items.save(
                    request,
                    revision,
                    remove.map((key) => ({ remove: key })),
                );
            }

            if (typeof id === "string" && remove === true) {
                return items.save(request, revision, [{ remove: id }]);
            }

            if (typeof title !== "string" || !title.trim() || typeof packed !== "boolean") {
                throw web.error(400, "Give the item a name and packing status.");
            }

            const fields = { title: title.trim(), packed };

            return items.save(request, revision, [
                typeof id === "string" ? { replace: id, fields } : { add: fields },
            ]);
        },
        { conversation: "trip", access: "steer" },
    );
}
