/** Plan who carries each item on a trip. The checklist stays with the session. */
import type { ConversationWebRequest, Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function packing(_host: Host, web: Web) {
    if (typeof web.records !== "function") {
        throw new Error("Update Pi Pocket for versioned records.");
    }

    const list = web.records("departure", [
        { version: 1, fields: { packed: "boolean", title: "string" } },
        {
            version: 2,
            fields: { title: "string", packed: "boolean", carrier: "string" },
            migrate: { carrier: "" },
            earlier: "project",
        },
    ]);

    async function plan(request: ConversationWebRequest) {
        const { revision, carrier, title, packed, id } = request.body;

        if (typeof revision !== "string" || typeof carrier !== "string" || carrier.length > 100) {
            throw web.error(
                400,
                "Give the list revision and a short carrier name, or an empty name.",
            );
        }

        if (typeof id === "string") {
            const before = await list.read(request);
            const item = before.rows.find((row) => row.id === id);

            if (!item) {
                throw web.error(409, "That item is gone.");
            }

            return list.save(request, revision, [
                { replace: id, fields: { ...item.fields, carrier } },
            ]);
        }

        if (typeof title !== "string" || !title.trim() || typeof packed !== "boolean") {
            throw web.error(400, "Name the item and say if it is ready.");
        }

        return list.save(request, revision, [{ add: { title, packed, carrier } }]);
    }

    web.conversationRoute("GET", "list/:id", list.read, { conversation: "id", access: "view" });
    web.conversationRoute("POST", "list/:id", plan, { conversation: "id", access: "steer" });
}
