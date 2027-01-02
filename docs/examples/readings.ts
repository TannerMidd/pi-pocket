/** Readings adds a note to each measurement. Its first save requires bridge-aware code from then on. */
import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationWebRequest, Host, Web } from "pi-pocket";

export const pocketApi = 2;

type Reading = { id: string; name: string; value: number };

// The original definition from test/record-fields/readings-v1.ts. No new fields here.
const Readings = defineDoc<{ rows: Reading[] }>({
    kind: "x.readings.list",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ rows: [] }),
});

export default function setup(_host: Host, web: Web) {
    if (typeof web.adoptRecords !== "function") {
        throw new Error("Update Pi Pocket for existing record lists.");
    }

    const list = web.adoptRecords("list", Readings, [
        { version: 1, fields: { name: "string", value: "number" } },
        {
            version: 2,
            fields: { name: "string", value: "number", note: "string" },
            migrate: { note: "" },
            earlier: "project",
        },
    ]);
    const original = (request: ConversationWebRequest) =>
        request.snapshot(Readings, request.conversation.id, request.context);

    web.conversationRoute(
        "GET",
        "list/:id",
        async (request) => list.read(request, await original(request)),
        { conversation: "id", access: "view" },
    );
    web.conversationRoute(
        "POST",
        "list/:id",
        async (request) => {
            const { action, drift, revision, changes } = request.body;

            if (action === "reconcile" && typeof drift === "string") {
                return list.reconcile(request, await original(request), drift);
            }

            if (action !== "save" || typeof revision !== "string" || !Array.isArray(changes)) {
                throw web.error(400, "Send a revision and the edits you want to save.");
            }

            return list.save(request, await original(request), revision, changes);
        },
        { conversation: "id", access: "steer" },
    );
}
