import { cleanUp, newSession, openApp, say, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

/**
 * About 6,350 tokens: tool schemas and this plain prose run at about 2.75 characters a token (Anthropic's count, Claude
 * Opus 5.5), not 4. A guard against a prompt that grows by accident, not a squeeze: a rule that makes the work better
 * is worth its tokens, and the pull request that needs more raises it.
 */
// Agent Teams is now on for new profiles, including its tool schema and guide. Since 0.31.3 `background` is offered
// directly, not behind tool search, so its schema and prompt section (2,380 characters) count: 15,000 to 17,500.
const LIMIT = 17_500;
/** Pi's own tools, and the owner's AGENTS.md and skills: not Pi Pocket's to count. */
const NOT_OURS = new Set(["read", "bash", "edit", "write", "project_context", "skills"]);

type Tool = { name: string; description: string; parameters: unknown };
type System = { sections?: Record<string, string>; toolsAdded?: Tool[] };

test("a new session's sections and tool schemas fit the prompt budget", async () => {
    let first: { messages: System[] } | undefined;
    const app = await openApp(
        scriptedModel((request) => {
            first ??= request as never;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    await say(app, await newSession(app), "hello");
    await app.close();
    cleanUp();
    const items = first!.messages.flatMap((message) => [
        ...Object.entries(message.sections ?? {}).map(
            ([name, text]) => [name, String(text).length] as const,
        ),
        ...(message.toolsAdded ?? []).map(
            ({ name, description, parameters }) =>
                [name, JSON.stringify({ name, description, parameters }).length] as const,
        ),
    ]);
    const ours = items.filter(([name]) => !NOT_OURS.has(name)).sort((a, b) => b[1] - a[1]);
    const total = ours.reduce((sum, [, size]) => sum + size, 0);
    const names = ours.map(([name]) => name);

    // A change in the request's shape must fail here, not pass with nothing counted.
    for (const name of ["preamble", "guidelines", "artifacts", "artifact", "deferred_tools"]) {
        assert.ok(names.includes(name), `the first request has ${name}`);
    }

    const biggest = ours.slice(0, 5).map(([name, size]) => `${name} ${size}`);

    assert.ok(
        total <= LIMIT,
        `Pi Pocket's prompt is ${total} characters, over the budget of ${LIMIT}. Biggest: ${biggest.join(", ")}. Make it smaller, defer a tool (tool-search.ts), or raise the limit in the change that needs it.`,
    );
});
