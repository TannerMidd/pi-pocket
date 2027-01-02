/**
 * Lancet Guard for Pi Pocket's tools. Before a bash, write, or edit call, the guard from the user's Pi install judges
 * it. Before any call, core's rule blocks one that would read a file Pi Pocket keeps secrets in (`secrets.ts`).
 * Blocks become error results for the model. "Ask" verdicts wait for anyone in the conversation to approve or deny the
 * call in the app. The answer is stored in the call's memo, so a restart after the answer never asks twice.
 */
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { Host, Web } from "pi-pocket";
import { guardTool } from "pi-pocket/api/approvals";

export default function createGuard(host: Host, web?: Web) {
    // A server that has not restarted since its update has the guard itself here: the version that runs stays.
    if ("installDir" in host.guard) {
        throw new Error("Lancet Guard's module needs a newer running server.");
    }

    // Core then checks the commands of people and goals too, whichever module is the guard.
    web?.provide(Object.freeze({}), { capability: "guard" });

    return defineExtension({
        name: "pocket-guard",
        hooks: [hook(ToolTask, { beforeTool: guardTool(host) })],
    });
}
