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
// The total has absolute paths in it, so a long checkout or temporary path adds about 100 more.
const LEAN_LIMIT = 25_700;
// Beta 4's depth defaults offer 4 knot tools and machine builds in `apply_customization`: about 2,300 more.
const DEFAULT_LIMIT = 52_500;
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

        assert.ok(lean.names.includes("tool_search"));

        assert.ok(
            lean.total <= LEAN_LIMIT,
            `Pi Pocket's lean prompt is ${lean.total} characters, over the budget of ${LEAN_LIMIT}. Biggest: ${lean.biggest.join(", ")}. Make it smaller, defer a tool (tool-search.ts), or raise the limit in the change that needs it.`,
        );

        const fallback = await measure(false, "default");

        assert.ok(fallback.names.includes("browser"));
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
