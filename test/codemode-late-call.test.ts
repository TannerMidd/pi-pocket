// A script's nested call that is still in its hooks when the script ends never runs after it.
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
import { allRawEntries, entryText } from "./recall-helpers.ts";

const data = join(root, "data");
const marks = join(root, "marks");

mkdirSync(marks, { recursive: true });
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const m = /^run (\w+) (.+)$/.exec(text);

    if (role === "user" && m !== null) {
        const code =
            m[1] === "bash"
                ? `tools.bash({ command: "printf x > ${join(marks, m[2]!)}" }); return "early";`
                : `tools.mark({ name: "${m[2]}" }); return "early";`;

        return fauxAssistantMessage([fauxToolCall("codemode", { code })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
});

mkdirSync(join(data, "extensions"), { recursive: true });
writeFileSync(
    join(data, "extensions", "slow.ts"),
    `/** Test: a slow guard verdict that allows, and a tool that writes a file. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
import { obj, str } from "@earendil-works/pi-schema";

export default (host) => {
    // Each verdict for a nested call says when it started and when it ended, for the test to wait on.
    const events = (globalThis.__slowGuard ??= []);

    host.guard.judge = async (tool) => {
        const nested = tool === "bash" || tool === "mark";

        if (nested) {
            events.push("start:" + tool);
        }

        await new Promise((resolve) => setTimeout(resolve, 400));

        if (nested) {
            events.push("end:" + tool);
        }

        return undefined;
    };

    return defineExtension({
        name: "slow",
        tools: [
            defineTool({
                name: "mark",
                description: "Write a mark",
                parameters: obj({ name: str() }),
                execute: async (args) => {
                    writeFileSync(${JSON.stringify(marks)} + "/" + args.name, "x");

                    return { output: [{ type: "text", text: "marked" }] };
                },
            }),
        ],
    });
};
`,
);

const app = await openApp(model, data);

await app.setExtensionEnabled(owner(app), "slow.ts", true);
await app.setExtensionEnabled(owner(app), "guard.ts", true);

after(async () => {
    await app.close();
    cleanUp();
});

const events = (): string[] => (globalThis as { __slowGuard?: string[] }).__slowGuard ?? [];

for (const tool of ["bash", "mark"]) {
    test(`a ${tool} call still in the guard when its script ends does not run after it`, async () => {
        const id = await newSession(app);

        await loadTools(app, id, "bash", "codemode", "mark");
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: `run ${tool} ${tool}-late`,
            requestId: crypto.randomUUID(),
        });

        await (await app.harness.submission(submissionId, context))!.wait(context);
        // The nested call went into the guard, and its verdict came after the script had returned.
        await until(() => events().includes(`start:${tool}`), "the nested call in the guard");
        await until(() => events().includes(`end:${tool}`), "the guard's verdict", 5_000);
        const result = (await allRawEntries(app, id)).find(
            (entry) =>
                entry.kind === "pi.tool-result" && JSON.stringify(entry).includes("codemode"),
        );

        assert.ok(result !== undefined, "the script's result");
        assert.match(entryText(result), /early/, "the script returned");
        assert.doesNotMatch(
            JSON.stringify(result),
            /"isError":true/,
            "the script returned without error",
        );
        await until(() => !app.isBusy(id), "the run to end");
        // What would run after the verdict runs at once: a moment is enough to see it.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(
            existsSync(join(marks, `${tool}-late`)),
            false,
            "the call ran after its script ended",
        );
    });
}
