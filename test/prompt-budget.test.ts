import { cleanUp, newSession, openApp, owner, say, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

/**
 * About 5,500 tokens: tool schemas and this plain prose run at about 2.75 characters a token (Anthropic's count, Claude
 * Opus 5.5), not 4. A guard against a prompt that grows by accident, not a squeeze: a rule that makes the work better
 * is worth its tokens, and the pull request that needs more raises it.
 */
// Agent Teams is on for new profiles, and deferred-tool hints expanded in 0.31.3 (headroom for OS path lengths).
// 0.32.0: Agent Teams' lead part (the session you talk to answers first and delegates), about 300 characters.
// 0.34.0: Total Recall is on by default: its section and 2 tools, 4,422 characters (about 1,600 tokens).
// Session plan drafts add two direct tools, about 700 characters, also available to strict leads.
// Saved Widget Things add the `widget` tool and the `widgets` section, about 3,000 characters.
const LIMIT = 25_000;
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

    await app.setExtensionEnabled(owner(app), "tool-search.ts", true);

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
    for (const name of [
        "preamble",
        "guidelines",
        "artifacts",
        "artifact",
        "deferred_tools",
        "widget",
        "widgets",
    ]) {
        assert.ok(names.includes(name), `the first request has ${name}`);
    }

    const biggest = ours.slice(0, 5).map(([name, size]) => `${name} ${size}`);

    assert.ok(
        total <= LIMIT,
        `Pi Pocket's prompt is ${total} characters, over the budget of ${LIMIT}. Biggest: ${biggest.join(", ")}. Make it smaller, defer a tool (tool-search.ts), or raise the limit in the change that needs it.`,
    );
});
