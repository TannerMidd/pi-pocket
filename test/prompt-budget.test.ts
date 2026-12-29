import { cleanUp, newSession, openApp, owner, root, say, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

/**
 * Tool schemas and this plain prose run at about 2.75 characters a token (Anthropic's count, Claude Opus 5.5), not 4.
 * A guard against a prompt that grows by accident, not a squeeze: a rule that makes the work better is worth its
 * tokens, and the pull request that needs more raises the limit.
 */
// Tool search is off by default: the default prompt offers every tool directly, and the lean prompt puts the
// waiting tools behind tool_search. Both budgets cover Pi Pocket's own sections and tools.
// Agent Teams is on for new profiles, and deferred-tool hints expanded in 0.31.3 (headroom for OS path lengths).
// 0.32.0: Agent Teams' lead part (the session you talk to answers first and delegates), about 300 characters.
// 0.34.0: Total Recall is on by default: its section and 2 tools, 4,422 characters (about 1,600 tokens).
// Session plan drafts add two direct tools, about 700 characters, also available to strict leads.
// Saved Widget Things add the `widget` tool and the `widgets` section, about 3,000 characters.
// 0.37.0: Agent Teams says who approves a worker's command and what an accept deletes, about 130 characters.
// 0.38.0: pocket_docs says that people can ask to change the app itself, and gives the playbook's path, about 370 characters.
// The total has absolute paths in it, so a long checkout or temporary path adds about 100 more.
const LEAN_LIMIT = 25_700;
const DEFAULT_LIMIT = 50_000;
/** Pi's own tools, and the owner's AGENTS.md and skills: not Pi Pocket's to count. */
const NOT_OURS = new Set(["read", "bash", "edit", "write", "project_context", "skills"]);

type Tool = { name: string; description: string; parameters: unknown };
type System = { sections?: Record<string, string>; toolsAdded?: Tool[] };

async function measure(enableToolSearch: boolean, name: string) {
    let first: { messages: System[] } | undefined;
    const app = await openApp(
        scriptedModel((request) => {
            first ??= request as never;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, name),
    );

    if (enableToolSearch) {
        await app.setExtensionEnabled(owner(app), "tool-search.ts", true);
    }

    await say(app, await newSession(app), "hello");
    await app.close();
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
    const biggest = ours.slice(0, 5).map(([name, size]) => `${name} ${size}`);

    return { total, names, biggest };
}

test("a new session's sections and tool schemas fit the lean and default prompt budgets", async () => {
    try {
        const lean = await measure(true, "lean");

        for (const name of [
            "preamble",
            "guidelines",
            "artifacts",
            "artifact",
            "deferred_tools",
            "tool_search",
            "widget",
            "widgets",
        ]) {
            assert.ok(lean.names.includes(name), `the lean request has ${name}`);
        }

        assert.ok(
            lean.total <= LEAN_LIMIT,
            `Pi Pocket's lean prompt is ${lean.total} characters, over the budget of ${LEAN_LIMIT}. Biggest: ${lean.biggest.join(", ")}. Make it smaller, defer a tool (tool-search.ts), or raise the limit in the change that needs it.`,
        );

        const fallback = await measure(false, "default");

        for (const name of [
            "preamble",
            "guidelines",
            "artifacts",
            "artifact",
            "browser",
            "subagent",
            "widget",
            "widgets",
        ]) {
            assert.ok(fallback.names.includes(name), `the default request has ${name}`);
        }

        assert.ok(!fallback.names.includes("tool_search"), "tool search is off by default");
        assert.ok(
            !fallback.names.includes("deferred_tools"),
            "the default request has no deferred tools section",
        );
        assert.ok(
            fallback.total <= DEFAULT_LIMIT,
            `Pi Pocket's default prompt is ${fallback.total} characters, over the budget of ${DEFAULT_LIMIT}. Biggest: ${fallback.biggest.join(", ")}. Make it smaller or raise the limit in the change that needs it.`,
        );
    } finally {
        cleanUp();
    }
});
