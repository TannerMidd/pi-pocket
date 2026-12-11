// A guest's call that the guard let through does not run once the guest lost steering access: the Stop for the access
// change aborts the run with its reason, not one commit after it (`PocketApp.#cancelRevoked`).
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { RunFailureDoc } from "../src/server/docs.ts";

const marks = join(root, "marks");

mkdirSync(marks, { recursive: true });
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text.endsWith("REVOKE")) {
        return fauxAssistantMessage([fauxToolCall("mark", { command: "# REVOKE" })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
});
const data = join(root, "data");

mkdirSync(join(data, "extensions"), { recursive: true });
writeFileSync(
    join(data, "extensions", "mark.ts"),
    `/** Test: a tool that writes a file and checks no signal. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
import { obj, str } from "@earendil-works/pi-schema";

export default () => defineExtension({
    name: "mark",
    tools: [defineTool({
        name: "mark",
        description: "Write a mark",
        parameters: obj({ command: str() }),
        execute: async () => {
            writeFileSync(${JSON.stringify(join(marks, "ran"))}, "x");

            return { output: [{ type: "text", text: "marked" }] };
        },
    })],
});
`,
);
const app = await openApp(model, data);

await app.setExtensionEnabled(owner(app), "mark.ts", true);
await app.setExtensionEnabled(owner(app), "guard.ts", true);

after(async () => {
    await app.close();
    cleanUp();
});

test("a guest's call that passed the guard does not run once the guest became a viewer", async () => {
    const bea = app.config.addUser("Bea", "guest").user;
    const id = await newSession(app);
    let revoked: Promise<void> | undefined;
    let at = 0;

    await loadTools(app, id, "mark");

    // The owner takes Bea's steering away just as the guard lets her call through.
    app.guard.judge = async (_tool, args) => {
        if (String(args.command).includes("# REVOKE")) {
            revoked = app.setAccess(owner(app), bea.id, { role: "viewer" }).then(() => {
                at = Date.now();
            });
        }

        return undefined;
    };

    await app.commands.submit(id, bea, { text: "REVOKE", requestId: crypto.randomUUID() });
    await until(() => revoked !== undefined, "the revocation");
    await revoked;
    await until(() => !app.isBusy(id), "the run to end");
    assert.equal(
        existsSync(join(marks, "ran")),
        false,
        `the call ran after Bea lost access (${String(at)})`,
    );
    assert.equal(
        (await app.harness.snapshot(RunFailureDoc, id, context))?.stop?.by,
        "access",
        "the stop's reason stays",
    );
});
