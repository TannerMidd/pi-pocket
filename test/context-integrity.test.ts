/**
 * Focused unit and integration tests for Pi Pocket 0.33.1 context integrity and efficiency fixes:
 * - CE-03: Ordinary session compaction serialization (tails, tool names/status, [image], structural bounds,
 *          trust framing, multi-compaction, restart survival, drop-in beforeCompact precedence).
 * - CE-01: Mid-conversation prompt section replay elimination across permutations, restart, and compaction.
 * - CE-02: API-aware native additive tool additions (OpenAI Responses, Kimi K3, Anthropic, offline pi-ai shapers,
 *          post-compaction tool retention, codemode fallback & live guide parity, codemode-only policy).
 * - CE-05: Bounded/fenced subagent reports + head+tail linked reports + scoped read-only `team read`.
 * - CE-07: Section/schema leak elimination (`artifacts`, `schedules` with `[scheduled]` provenance, worker `team`).
 * - CE-08: Instruction conflict fixes (`browser` dev-server guidance, `LEAD` same-turn delegation, safe plan-mode
 *          read-only actions, active-loop vs idle-stall classifier wording).
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    collapseSystemMessages,
    getCurrentSystemMessage,
    getCurrentTools,
    resolveTranscriptTools,
} from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { compactSystemReplays } from "../src/server/prompt-replay.ts";
import {
    serializeSessionConversation,
    sessionSummaryPrompt,
} from "../src/server/session-compact.ts";
import { blockedInPlanMode } from "../src/server/extensions/plan.ts";
import { formatSubagentAnswer } from "../src/server/extensions/subagents.ts";
import { supportsNativeToolAdditions } from "../src/server/extensions/tool-search.ts";
import { ACTIVE_LOOP_QUESTIONS, STALL_VERDICT_QUESTIONS } from "../src/server/stall-facts.ts";
import createAgentTeams from "../src/server/extensions/agent-teams.ts";
import createBrowser from "../src/server/extensions/browser.ts";
import type { PocketHost } from "../src/server/host.ts";
// @ts-expect-error Plain browser ES module with no .d.ts; tested directly in Node as agent-messages.test.ts does.
import { parseAgentMessage } from "../web/agent-messages.js";

after(cleanUp);

// =============================================================================
// CE-03: Ordinary session compaction serialization & integrated path
// =============================================================================

test("CE-03 unit: serializeSessionConversation preserves tails, tool names/status, images, short text, and bounds bulky mentions/args", () => {
    const messages: Message[] = [
        {
            role: "user",
            timestamp: 1,
            content: [
                {
                    type: "text",
                    text: "Fix auth.ts and keep SENTINEL-USER-CONSTRAINT strictly intact.",
                },
                {
                    type: "text",
                    text: `<file name="/repo/spec.md">\nSPEC_HEAD\n${"M".repeat(38_000)}\nSENTINEL-MENTION-TAIL\n</file>`,
                },
                {
                    type: "image",
                    data: "iVBORw0KGgo=",
                    mimeType: "image/png",
                },
            ],
        },
        {
            role: "assistant",
            timestamp: 2,
            api: "anthropic-messages",
            provider: "faux",
            model: "faux-1",
            stopReason: "toolUse",
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content: [
                {
                    type: "toolCall",
                    id: "c1",
                    name: "write",
                    arguments: {
                        path: "src/gen.ts",
                        content: `W_HEAD\n${"A".repeat(24_000)}\nSENTINEL-WRITE-ARG-END-24K`,
                    },
                },
                {
                    type: "toolCall",
                    id: "c2",
                    name: "bash",
                    arguments: { command: "npm test" },
                },
                {
                    type: "toolCall",
                    id: "c3",
                    name: "read",
                    arguments: { path: "shot.png" },
                },
            ],
        },
        {
            role: "toolResult",
            timestamp: 3,
            toolCallId: "c1",
            toolName: "write",
            isError: false,
            content: [{ type: "text", text: "Wrote src/gen.ts" }],
        },
        {
            role: "toolResult",
            timestamp: 4,
            toolCallId: "c2",
            toolName: "bash",
            isError: true,
            content: [
                {
                    type: "text",
                    text: `TEST_START\n${"x".repeat(20_000)}\nAssertionError: SENTINEL-BASH-ERROR-TAIL`,
                },
            ],
        },
        {
            role: "toolResult",
            timestamp: 5,
            toolCallId: "c3",
            toolName: "read",
            isError: false,
            content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
        },
    ];

    const out = serializeSessionConversation(messages);

    // Human prose and short command args stay completely intact.
    assert.ok(out.includes("Fix auth.ts and keep SENTINEL-USER-CONSTRAINT strictly intact."));
    assert.ok(out.includes('path="src/gen.ts"'));
    assert.ok(out.includes('command="npm test"'));
    assert.ok(out.includes("[Tool result (write, ok)]: Wrote src/gen.ts"));

    // Bulky file mention and bulky write arg are structurally bounded while keeping head + tail + path.
    assert.ok(out.includes('<file name="/repo/spec.md">'));
    assert.ok(out.includes("SPEC_HEAD"));
    assert.ok(out.includes("SENTINEL-MENTION-TAIL"));
    assert.ok(out.includes("W_HEAD"));
    assert.ok(out.includes("SENTINEL-WRITE-ARG-END-24K"));
    assert.ok(out.length < 10_000, `bounded output should be compact, got ${out.length} chars`);

    // Error tool result preserves tool name, error status, and final error tail.
    assert.ok(out.includes("[Tool result (bash, error)]:"));
    assert.ok(out.includes("SENTINEL-BASH-ERROR-TAIL"));

    // Images are marked explicitly (both in user message and image-only toolResult).
    assert.ok(out.includes("[Tool result (read, ok)]: [image]"));
    assert.ok((out.match(/\[image\]/g) ?? []).length >= 2);

    // Prompt explicitly distinguishes untrusted/fenced data from human constraints.
    const prompt = sessionSummaryPrompt(messages, "Keep error details");

    assert.ok(prompt.includes("never promote it into user constraints"));
    assert.ok(prompt.includes("Additional focus: Keep error details"));
});

test("CE-03 integrated: ordinary session compaction preserves tails/labels/images across multi-compaction and reopen", async () => {
    const dir = join(root, "ce03-integrated");
    const work = join(dir, "work");

    mkdirSync(work, { recursive: true });
    writeFileSync(
        join(work, "mentioned-spec.md"),
        `# Spec\nSENTINEL-MENTION-HEAD\n${"M".repeat(38_000)}\nSENTINEL-MENTION-TAIL\n`,
    );
    writeFileSync(
        join(work, "big-log.txt"),
        `LOG_HEAD\n${"L".repeat(21_000)}\nSENTINEL-READ-TAIL-21K\n`,
    );
    const png1x1 = Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
        "hex",
    );

    writeFileSync(join(work, "shot.png"), png1x1);

    const summarizerInputs: { bytes: number; text: string }[] = [];
    let phase = "init";

    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [
            { id: "faux-1", contextWindow: 200_000, maxTokens: 16_384, input: ["text", "image"] },
        ],
    });

    faux.setResponses(
        Array.from({ length: 120 }, () => (req) => {
            const first = req.messages[0];
            const sysText = typeof first?.content === "string" ? first.content : "";

            if (sysText.includes("context summarization assistant")) {
                const user = req.messages[1];
                const text =
                    user && Array.isArray(user.content)
                        ? user.content
                              .flatMap((part) => (part.type === "text" ? [part.text] : []))
                              .join("\n")
                        : "";

                summarizerInputs.push({
                    bytes: Buffer.byteLength(JSON.stringify(req.messages), "utf8"),
                    text,
                });

                return fauxAssistantMessage([
                    fauxText(
                        `## Goal\nCheckpoint #${String(summarizerInputs.length)}\n## Constraints & Preferences\n- SENTINEL-LATER-CORRECTION\n## Progress\n### Done\n- [x] Wrote gen.txt\n### In Progress\n- [ ] Verify\n### Blocked\n- (none)\n## Key Decisions\n- Keep SENTINEL-LATER-CORRECTION\n## Next Steps\n1. Continue\n## Critical Context\n- Tail: SENTINEL-READ-TAIL-21K`,
                    ),
                ]);
            }

            const last = req.messages.at(-1);

            if (phase === "p1_write" && last?.role === "user") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("write", {
                            path: "gen.txt",
                            content: `W_HEAD\n${"A".repeat(24_000)}\nSENTINEL-WRITE-ARG-END-24K\n`,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (phase === "p2_read" && last?.role === "user") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("read", { path: "big-log.txt" }),
                        fauxToolCall("read", { path: "shot.png" }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText(`ack ${phase}`)]);
        }),
    );

    const dataDir = join(dir, "data");
    const app1 = await openApp(faux as never, dataDir);

    try {
        const me = owner(app1);
        const { id } = await app1.commands.createSession(me, { cwd: work });

        await app1.commands.configure(id, me, {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });

        phase = "p1_write";
        const sub1 = await app1.commands.submit(id, me, {
            text: "Write gen.txt and read @mentioned-spec.md",
            requestId: crypto.randomUUID(),
            inlineFiles: true,
        });

        await (await app1.harness.submission(sub1.submissionId, context))!.wait(context);

        phase = "p2_read";
        await say(app1, id, "Read big-log.txt and shot.png; SENTINEL-LATER-CORRECTION.");

        for (let i = 1; i <= 5; i++) {
            phase = `pad1_${String(i)}`;
            await say(app1, id, `Pad1 ${String(i)}: ${"P".repeat(16_000)}`);
        }

        const conv = await app1.conversation(id);
        const c1 = await conv.compact(undefined, context);

        await app1.harness.waitForTask(c1, context);
        assert.equal(summarizerInputs.length, 1);

        const first = summarizerInputs[0]!;

        assert.ok(
            first.bytes < 32_000,
            `compaction #1 input must be bounded (<32KB, down from 66KB), got ${first.bytes} B`,
        );
        assert.ok(first.text.includes("SENTINEL-READ-TAIL-21K"), "read tail preserved");
        assert.ok(
            first.text.includes("[Tool result (read, ok)]:"),
            "tool name + ok status present",
        );
        assert.ok(first.text.includes("[image]"), "image marker preserved");
        assert.ok(first.text.includes("SENTINEL-MENTION-HEAD"), "mention head preserved");
        assert.ok(first.text.includes("SENTINEL-MENTION-TAIL"), "mention tail preserved");
        assert.ok(first.text.includes("SENTINEL-WRITE-ARG-END-24K"), "write arg tail preserved");
        assert.ok(first.text.includes("SENTINEL-LATER-CORRECTION"), "human correction preserved");

        // Second compaction folds prior summary cleanly.
        for (let i = 1; i <= 6; i++) {
            phase = `pad2_${String(i)}`;
            await say(app1, id, `Pad2 ${String(i)}: ${"Q".repeat(16_000)}`);
        }

        const c2 = await conv.compact(undefined, context);

        await app1.harness.waitForTask(c2, context);
        assert.equal(summarizerInputs.length, 2);
        assert.ok(summarizerInputs[1]!.text.includes("[Earlier summary]:"), "prior summary folded");
        assert.ok(
            summarizerInputs[1]!.text.includes("Checkpoint #1"),
            "compaction #1 checkpoint present in compaction #2 input",
        );

        await app1.close();

        // Reopen on the same dataDir: summary survives restart.
        const app2 = await openApp(faux as never, dataDir);

        try {
            const view = await (await app2.conversation(id)).context(context);
            const json = JSON.stringify(view.messages);

            assert.equal((json.match(/<summary>/g) ?? []).length, 1, "single active summary");
            assert.ok(json.includes("Checkpoint #2"), "latest summary survived reopen");
            assert.ok(json.includes("SENTINEL-LATER-CORRECTION"), "correction survived reopen");
        } finally {
            await app2.close();
        }
    } finally {
        await app1.close().catch(() => {});
    }
});

// =============================================================================
// CE-01: Mid-conversation prompt section replay elimination
// =============================================================================

test("CE-01 unit: compactSystemReplays collapses delete-all + re-add-all pairs while preserving tools and delta semantics", () => {
    const base: SystemMessage = {
        role: "system",
        content: "",
        sections: { preamble: "P", guidelines: "G", instructions: "I" },
        timestamp: 1,
    };
    const delAll: SystemMessage = {
        role: "system",
        content: "",
        sections: { preamble: null, guidelines: null, instructions: null },
        timestamp: 2,
    };
    const addAll: SystemMessage = {
        role: "system",
        content: "",
        sections: {
            preamble: "P",
            guidelines: "G",
            browser: "<browser>B</browser>",
            instructions: "I",
        },
        toolsAdded: [
            { name: "browser", description: "b", parameters: { type: "object" } as never },
        ],
        timestamp: 2,
    };
    const user: Message = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 };

    const result = compactSystemReplays([base, user, delAll, addAll]);

    assert.ok(result !== undefined);
    assert.equal(result.length, 3);
    const deltaMsg = result[2] as SystemMessage;

    assert.deepEqual(deltaMsg.sections, { browser: "<browser>B</browser>" });
    assert.deepEqual(
        deltaMsg.toolsAdded?.map((t) => t.name),
        ["browser"],
    );
    assert.equal(compactSystemReplays([base, user]), undefined, "no-op returns undefined");
});

test("CE-01 integrated: native and collapsed adapters eliminate redundant section replay across permutations and preserve precedence", async () => {
    const requests: { step: string; modelId: string; messages: Message[] }[] = [];
    let step = "init";

    const app = await openApp(
        scriptedModel((req) => {
            const messages = (req as { messages: Message[] }).messages;
            const last = messages.at(-1);

            requests.push({
                step,
                modelId: step.startsWith("collapsed_") ? "faux-1" : "faux-native",
                messages,
            });

            if (step.endsWith("load_browser") && last?.role === "user") {
                return fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "ce01-integrated"),
    );

    try {
        const me = owner(app);

        // Out-of-order permutation WITH session instructions on faux-native:
        // Turn 1 (instructions set) -> Turn 2 (plan_mode ON) -> Turn 3 (memory lesson) -> Turn 4 (browser load) -> Turn 5 (plan_mode OFF) -> Turn 6 (plan_mode ON again) -> Turn 7 (unchanged)
        const nativeId = await newSession(app);

        await app.commands.configure(nativeId, me, {
            model: { provider: "faux", modelId: "faux-native" },
            thinkingLevel: "off",
        });
        await app.commands.setInstructions(nativeId, me, "OWNER-SESSION-RULE: stay terse.");

        step = "n1_base";
        await say(app, nativeId, "hello");

        step = "n2_plan_on";
        await app.commands.setPlan(nativeId, me, true);
        await say(app, nativeId, "plan on");

        step = "n3_memory";
        await app.memory.add(
            nativeId,
            app.cwdOf(nativeId),
            { userId: me.id, byPi: false, name: me.name },
            { text: "Run lint before commit.", scope: "session" },
        );
        await say(app, nativeId, "memory added");

        step = "n4_load_browser";
        await say(app, nativeId, "load browser");

        step = "n5_plan_off";
        await app.commands.setPlan(nativeId, me, false);
        await say(app, nativeId, "plan off");

        step = "n6_plan_on_again";
        await app.commands.setPlan(nativeId, me, true);
        await say(app, nativeId, "plan on again");

        step = "n7_unchanged";
        await say(app, nativeId, "unchanged turn");

        const finalNative = requests.findLast((r) => r.step === "n7_unchanged")!;
        const sysMsgs = finalNative.messages.filter((m): m is SystemMessage => m.role === "system");

        // Zero delete-all system messages and zero re-emitted unchanged section bodies!
        const seenValues = new Map<string, string>();
        let deleteAllCount = 0;
        let redundantReemits = 0;

        for (const [idx, msg] of sysMsgs.entries()) {
            const entries = Object.entries(msg.sections ?? {});

            if (idx > 0 && entries.length >= 4 && entries.every(([, v]) => v === null)) {
                deleteAllCount++;
            }

            for (const [key, val] of entries) {
                if (val === null) {
                    seenValues.delete(key);
                } else {
                    if (seenValues.get(key) === val) {
                        redundantReemits++;
                    }

                    seenValues.set(key, val);
                }
            }
        }

        assert.equal(deleteAllCount, 0, "no delete-all system messages on native model");
        assert.equal(redundantReemits, 0, "no unchanged section bodies re-emitted");

        const effective = getCurrentSystemMessage(finalNative.messages);
        const tools = getCurrentTools(finalNative.messages).map((t) => t.name);

        assert.ok(effective?.sections?.browser?.includes("Chromium"));
        assert.ok(effective?.sections?.memory?.includes("Run lint before commit."));
        assert.ok(effective?.sections?.plan_mode?.includes("Plan mode is on."));
        assert.ok(effective?.sections?.instructions?.includes("OWNER-SESSION-RULE"));
        assert.ok(tools.includes("browser"), "browser tool remains offered");

        // Collapsed adapter preserves canonical order (instructions strictly last) with zero duplicates.
        const collapsedId = await newSession(app);

        await app.commands.setInstructions(collapsedId, me, "COLLAPSED-OWNER-RULE");
        step = "collapsed_base";
        await say(app, collapsedId, "hello");
        step = "collapsed_plan";
        await app.commands.setPlan(collapsedId, me, true);
        await say(app, collapsedId, "plan on");

        const lastCollapsed = requests.findLast((r) => r.step === "collapsed_plan")!;
        const collapsed = collapseSystemMessages({ messages: lastCollapsed.messages } as never);
        const keys = Object.keys((collapsed.messages[0] as SystemMessage).sections ?? {});

        assert.equal(keys.at(-1), "instructions", "instructions stays last on collapsed adapter");
        assert.ok(keys.includes("plan_mode"));
    } finally {
        await app.close();
    }
});

// =============================================================================
// CE-02: Native additive tool additions & offline pi-ai request shapers
// =============================================================================

test("CE-02 unit & offline shapers: OpenAI Responses and Kimi K3 adapters emit native additive tools without prefix rewrite", () => {
    assert.equal(
        supportsNativeToolAdditions({
            api: "anthropic-messages",
            compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
        }),
        true,
    );
    assert.equal(
        supportsNativeToolAdditions({
            api: "openai-responses",
            compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
        }),
        true,
    );
    assert.equal(
        supportsNativeToolAdditions({
            api: "openai-responses",
            compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
        }),
        false,
        "Responses adapter rejects completions-only flag",
    );
    assert.equal(
        supportsNativeToolAdditions({
            api: "openai-completions",
            compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
        }),
        true,
    );
    assert.equal(
        supportsNativeToolAdditions({
            api: "openai-completions",
            compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
        }),
        false,
        "Completions adapter rejects responses-only flag",
    );
    assert.equal(
        supportsNativeToolAdditions({
            api: "openai-responses",
            compat: { supportsMidConvoSystemMessages: false, supportsAdditionalTools: true },
        }),
        false,
    );

    const readTool = {
        name: "read",
        description: "Read a file",
        parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
        } as never,
    };
    const browserTool = {
        name: "browser",
        description: "Control Chromium",
        parameters: {
            type: "object",
            properties: { action: { type: "string" } },
            required: ["action"],
        } as never,
    };
    const messages: Message[] = [
        { role: "system", content: "Base prompt", toolsAdded: [readTool], timestamp: 1 },
        { role: "user", content: [{ type: "text", text: "load browser" }], timestamp: 2 },
        {
            role: "system",
            content: "",
            sections: { browser: "<browser>Guide</browser>" },
            toolsAdded: [browserTool],
            timestamp: 3,
        },
        { role: "user", content: [{ type: "text", text: "open page" }], timestamp: 4 },
    ];

    // OpenAI Responses offline shaper (`prepareResponsesPrompt`):
    const responsesModel = {
        id: "gpt-6-sol",
        name: "GPT-6",
        api: "openai-responses",
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
        contextWindow: 400_000,
        maxTokens: 32_768,
        compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    } as const;
    const prepared = prepareResponsesPrompt(
        responsesModel as never,
        { messages } as never,
        new Set(["openai"]),
        { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    );

    assert.equal(prepared.requestTools.length, 0, "Responses puts tools in additional_tools items");
    const addItems = prepared.input.filter(
        (item) => (item as { type?: string }).type === "additional_tools",
    ) as { tools: { name: string }[] }[];

    assert.equal(addItems.length, 2, "initial + incremental additional_tools items");
    assert.deepEqual(
        addItems[0]!.tools.map((t) => t.name),
        ["read"],
    );
    assert.deepEqual(
        addItems[1]!.tools.map((t) => t.name),
        ["browser"],
    );

    // Kimi K3 / OpenAI-compatible Completions offline shaper (`convertMessages` + `resolveTranscriptTools`):
    const kimiModel = {
        id: "k3",
        name: "Kimi K3",
        api: "openai-completions",
        provider: "kimi-coding",
        baseUrl: "https://api.kimi.com/coding/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
        contextWindow: 256_000,
        maxTokens: 32_768,
        compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
    } as const;
    const resolvedTools = resolveTranscriptTools(messages, "additions");

    assert.deepEqual(
        resolvedTools.requestTools.map((t) => t.name),
        ["read"],
        "top-level tools stay stable on initial set",
    );
    const kimiMsgs = convertMessages(
        kimiModel as never,
        { messages } as never,
        {
            supportsMidConvoSystemMessages: true,
            supportsMidConvoToolAdditions: true,
            supportsDeveloperRole: false,
        } as never,
    );
    const midToolMsg = kimiMsgs.find(
        (m) => m.role === "system" && Array.isArray((m as unknown as { tools?: unknown[] }).tools),
    ) as unknown as { tools: { function: { name: string } }[] } | undefined;

    assert.ok(midToolMsg !== undefined, "Kimi emits mid-conversation system tools message");
    assert.deepEqual(
        midToolMsg.tools.map((t) => t.function.name),
        ["browser"],
    );
});

test("CE-02 integrated: OpenAI Responses and Kimi models load deferred tools natively and retain them after compaction; fallback preserves live guides", async () => {
    const dir = join(root, "ce02-integrated");
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [
            { id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 },
            { id: "faux-openai-resp", contextWindow: 400_000, maxTokens: 32_768 },
            { id: "faux-kimi", contextWindow: 256_000, maxTokens: 32_768 },
        ],
    });

    Object.assign(faux.getModel("faux-openai-resp")!, {
        compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    });
    Object.assign(faux.getModel("faux-kimi")!, {
        compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
    });

    let lastRequestTools: string[] = [];

    faux.setResponses(
        Array.from({ length: 80 }, () => (req) => {
            const first = req.messages[0];

            if (
                typeof first?.content === "string" &&
                first.content.includes("context summarization assistant")
            ) {
                return fauxAssistantMessage([fauxText("## Goal\nCompacted summary.")]);
            }

            lastRequestTools = getCurrentTools(req.messages).map((t) => t.name);
            const { role, text } = lastText(req as never);

            if (role === "user" && text.includes("load browser")) {
                return fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], {
                    stopReason: "toolUse",
                });
            }

            if (role === "user" && text.includes("load background")) {
                return fauxAssistantMessage(
                    [fauxToolCall("tool_search", { query: "background" })],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    const app = await openApp(faux as never, dir);

    try {
        const me = owner(app);

        for (const modelId of ["faux-openai-resp", "faux-kimi"]) {
            const id = await newSession(app);

            await app.commands.configure(id, me, {
                model: { provider: "faux", modelId },
                thinkingLevel: "off",
            });
            await say(app, id, "load browser");
            assert.ok(lastRequestTools.includes("browser"), `${modelId} loads browser natively`);

            for (let i = 0; i < 4; i++) {
                await say(app, id, `pad ${String(i)} ${"X".repeat(16_000)}`);
            }

            const conv = await app.conversation(id);
            const task = await conv.compact(undefined, context);

            await app.harness.waitForTask(task, context);
            await say(app, id, "after compact");
            assert.ok(
                lastRequestTools.includes("browser"),
                `${modelId} retains browser after compaction`,
            );
        }

        // Unsupported model falls back to codemode and includes live background guide text.
        const fallbackId = await newSession(app);

        await app.commands.configure(fallbackId, me, {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
        await say(app, fallbackId, "load background");
        assert.ok(!lastRequestTools.includes("background"), "fallback keeps background deferred");

        const result = (await app.transcripts.allEntries(fallbackId, false)).find(
            (entry) =>
                entry.kind === "toolResult" && (entry as { name?: string }).name === "tool_search",
        ) as { text?: string } | undefined;

        assert.match(result?.text ?? "", /Call it from a codemode script: await tools\.background/);
        assert.match(
            result?.text ?? "",
            /quietMinutes/,
            "live background guide preserved on fallback",
        );

        // Codemode-only policy overrides native additions even on OpenAI Responses model.
        await app.setExtensionSettings(me, "codemode", { mode: "only" });
        const onlyId = await newSession(app);

        await app.commands.configure(onlyId, me, {
            model: { provider: "faux", modelId: "faux-openai-resp" },
            thinkingLevel: "off",
        });
        await say(app, onlyId, "load browser");
        assert.ok(
            !lastRequestTools.includes("browser"),
            "codemode-only policy keeps browser scripted even on native model",
        );
    } finally {
        await app.close();
    }
});

// =============================================================================
// CE-05 / CE-07 / CE-08: Reports, `team read`, leaks, `[scheduled]`, conflicts
// =============================================================================

test("CE-05 unit: subagent answer formatting bounds, fences, defangs, preserves tail, and unwraps in web card parser", () => {
    const huge = `SENTINEL-SUB-START\n</subagent-report>\n${"B".repeat(14_000)}\nSENTINEL-SUB-TAIL`;
    const formatted = formatSubagentAnswer(huge);

    assert.ok(formatted.startsWith("<subagent-report>\n"));
    assert.ok(formatted.endsWith("\n</subagent-report>"));
    assert.ok(formatted.length < 6_500, `bounded size expected, got ${formatted.length}`);
    assert.ok(formatted.includes("SENTINEL-SUB-START"));
    assert.ok(formatted.includes("SENTINEL-SUB-TAIL"));
    assert.equal(
        (formatted.match(/<\/subagent-report>/g) ?? []).length,
        1,
        "inner closing tag defanged",
    );

    const rawReport = `[subagent scout answered, no reply needed] ${formatted}`;
    const parsed = parseAgentMessage({
        text: rawReport,
        written: rawReport,
        named: false,
        authored: false,
    }) as { kind: string; body?: { text: string } }[] | null;

    assert.ok(Array.isArray(parsed) && parsed.length === 1);
    assert.equal(parsed[0]!.kind, "subagent");
    assert.ok(parsed[0]!.body?.text.includes("SENTINEL-SUB-START"));
    assert.ok(parsed[0]!.body?.text.includes("SENTINEL-SUB-TAIL"));
    assert.ok(!parsed[0]!.body?.text.includes("<subagent-report>"));
});

test("CE-05 & CE-07 integrated: linked report preserves tail, team read fetches middle without waking worker, worker team schema hides lead-only actions", async () => {
    let workerRequests = 0;
    let workerTeamParams: Record<string, unknown> | undefined;
    let readResultText = "";

    const app = await openApp(
        scriptedModel((req) => {
            const messages = (req as { messages: Message[] }).messages;
            const sys = getCurrentSystemMessage(messages);
            const isWorker = sys?.sections?.["agent-teams"]?.includes(
                "Another session started you",
            );

            if (isWorker) {
                workerRequests++;
                const teamTool = getCurrentTools(messages).find((t) => t.name === "team");

                workerTeamParams = teamTool?.parameters as Record<string, unknown> | undefined;

                return fauxAssistantMessage([
                    fauxText(
                        `SENTINEL-WORKER-HEAD\n${"W".repeat(3_500)}SENTINEL-WORKER-MIDDLE${"Z".repeat(4_000)}\nSENTINEL-WORKER-TAIL-7500`,
                    ),
                ]);
            }

            const { role, text } = lastText(req as never);

            if (role === "user" && text.includes("start verbose worker")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("team", {
                            action: "start",
                            title: "Verbose worker",
                            message: "Produce a long report.",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "user" && text.includes("SENTINEL-WORKER-TAIL-7500")) {
                const match = /Linked session (\S+) finished its run/.exec(text);
                const addr = match?.[1] ?? "session-1";

                return fauxAssistantMessage(
                    [fauxToolCall("team", { action: "read", to: addr, from: 3_000, limit: 2_000 })],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "toolResult" && text.includes("SENTINEL-WORKER-MIDDLE")) {
                readResultText = text;
            }

            return fauxAssistantMessage([fauxText("lead done")]);
        }),
        join(root, "ce05-ce07-linked"),
    );

    try {
        const lead = await newSession(app);

        await say(app, lead, "start verbose worker");
        await until(
            () => readResultText.includes("SENTINEL-WORKER-MIDDLE"),
            "lead reads middle via team read",
            15_000,
        );

        // Worker ran once; team read did NOT wake the worker!
        assert.equal(workerRequests, 1, "team read must not wake the worker");
        assert.ok(
            readResultText.includes("<linked-session-message>"),
            "team read output is fenced",
        );

        // Lead report contained both head and tail sentinels.
        const entries = await app.transcripts.allEntries(lead, true);
        const report = entries.find(
            (e) => e.kind === "user" && e.text.includes("finished its run"),
        );

        assert.ok(report?.kind === "user");
        assert.ok(report.text.includes("SENTINEL-WORKER-HEAD"));
        assert.ok(report.text.includes("SENTINEL-WORKER-TAIL-7500"));
        assert.ok(report.text.includes("call team read with from=3000"));

        // Worker's team schema omitted lead-only actions (start, stop, archive).
        const schemaJson = JSON.stringify(workerTeamParams ?? {});

        assert.ok(!schemaJson.includes('"start"'), "worker team schema excludes start");
        assert.ok(!schemaJson.includes('"stop"'), "worker team schema excludes stop");
        assert.ok(!schemaJson.includes('"archive"'), "worker team schema excludes archive");
        assert.ok(schemaJson.includes('"read"'), "worker team schema includes read");
        assert.ok(schemaJson.includes('"list"'), "worker team schema includes list");

        // Audience visibility check: if a scoped viewer can see the lead but NOT the worker, `read` refuses (403).
        const { user: guest } = app.config.addUser("Scoped Guest", "viewer", [String(lead)]);
        const peers = await app.linkedSessions.list(lead);
        const workerAddr = peers[0]!.address;

        assert.equal(app.canSee(guest, lead), true);
        await assert.rejects(
            app.linkedSessions.read(lead, { to: workerAddr }),
            /Not everyone who sees this session can see that linked session's answer/,
        );
    } finally {
        await app.close();
    }
});

test("CE-07 integrated: clean chat & restricted subagents omit unused sections, while [scheduled] provenance still shows when a one-shot schedule fires", async () => {
    const captured = new Map<string, Record<string, string | null>>();
    let phase = "clean";

    const dataDir = join(root, "ce07-sections");
    const model = scriptedModel((req) => {
        const messages = (req as { messages: Message[] }).messages;
        const sys = getCurrentSystemMessage(messages);
        const isSub = JSON.stringify(sys ?? "").includes("You are the subagent ");

        captured.set(isSub ? "subagent" : phase, sys?.sections ?? {});

        const { role, text } = lastText(req as never);

        if (!isSub && role === "user" && text.includes("spawn restricted")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("subagent", {
                        action: "spawn",
                        name: "tiny",
                        message: "Check files.",
                        tools: ["read", "bash"],
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    let app = await openApp(model, dataDir);

    try {
        const me = owner(app);
        const id = await newSession(app);

        phase = "clean";
        await say(app, id, "hello");
        assert.equal(
            captured.get("clean")?.schedules,
            undefined,
            "clean chat omits schedules section",
        );

        // Restricted subagent omits both artifacts and schedules.
        await loadTools(app, id, "subagent");
        phase = "parent";
        await say(app, id, "spawn restricted");
        await until(() => captured.has("subagent"), "restricted subagent runs", 10_000);
        assert.equal(
            captured.get("subagent")?.artifacts,
            undefined,
            "restricted subagent omits artifacts",
        );
        assert.equal(
            captured.get("subagent")?.schedules,
            undefined,
            "restricted subagent omits schedules",
        );

        // A session without `schedule` tool loaded still gets [scheduled] provenance when a one-shot schedule fires!
        const schedId = await newSession(app);

        await app.schedules.add(schedId, {
            when: "in 1m",
            text: "check build status",
            by: me,
        });
        await app.close();
        phase = "scheduled_delivery";
        app = await openApp(model, dataDir, () => Date.now() + 2 * 60_000);
        await until(
            () => captured.get("scheduled_delivery")?.schedules !== undefined,
            "scheduled message receives [scheduled] provenance section",
            10_000,
        );
        assert.match(captured.get("scheduled_delivery")?.schedules ?? "", /\[scheduled\]/);
    } finally {
        await app.close();
    }
});

test("CE-08 unit: browser dev-server guidance, LEAD same-turn delegation, plan-mode read-only actions, and active-loop wording", async () => {
    // Browser section never tells Pi to run `nohup ... &` with bash.
    const browserExt = createBrowser({} as PocketHost);
    const browserSection = browserExt.sections![0]!;
    const withBg = String(
        await browserSection.render(
            {
                agent: {
                    tools: [{ name: "browser" }],
                    deferred: [{ name: "background" }],
                    callable: [],
                },
            } as never,
            context,
        ),
    );
    const withoutBg = String(
        await browserSection.render(
            {
                agent: { tools: [{ name: "browser" }], deferred: [], callable: [] },
            } as never,
            context,
        ),
    );

    assert.doesNotMatch(withBg, /nohup|with bash/i);
    assert.match(withBg, /background tool.*tool_search.*quietMinutes: 0/);
    assert.doesNotMatch(withoutBg, /nohup|with bash/i);
    assert.match(withoutBg, /stop it when done/);

    // LEAD explicitly specifies same-turn delegation and gates watch_pr on availability.
    const teamExt = createAgentTeams({
        linkedSessions: { role: () => "lead" },
        text: {},
        thinkingLevels: ["off", "low", "high"],
    } as unknown as PocketHost);
    const teamSection = (Array.isArray(teamExt) ? teamExt[0]! : teamExt).sections![0]!;
    const leadNoWatch = String(
        await teamSection.render(
            {
                agent: { tools: [], deferred: [], callable: [] },
                conversationId: 1 as unknown as ConversationId,
            } as never,
            context,
        ),
    );
    const leadDeferredWatch = String(
        await teamSection.render(
            {
                agent: { tools: [], deferred: [{ name: "watch_pr" }], callable: [] },
                conversationId: 1 as unknown as ConversationId,
            } as never,
            context,
        ),
    );

    assert.match(leadNoWatch, /in the same turn/);
    assert.doesNotMatch(leadNoWatch, /watch_pr/);
    assert.match(leadDeferredWatch, /watch_pr \(load it with tool_search if waiting\)/);

    // Plan mode allows strictly read-only built-in actions while keeping mutating actions blocked.
    assert.equal(blockedInPlanMode("team", { action: "list" }), undefined);
    assert.equal(blockedInPlanMode("team", { action: "read", to: "s1" }), undefined);
    assert.ok(
        blockedInPlanMode("team", { action: "start", title: "x", message: "y" }) !== undefined,
    );
    assert.ok(blockedInPlanMode("team", { action: "send", to: "s1", message: "y" }) !== undefined);
    assert.equal(blockedInPlanMode("memory", { action: "list" }), undefined);
    assert.ok(blockedInPlanMode("memory", { action: "add", text: "x" }) !== undefined);
    assert.equal(blockedInPlanMode("schedule", { action: "list" }), undefined);
    assert.ok(
        blockedInPlanMode("schedule", { action: "add", when: "in 5m", message: "x" }) !== undefined,
    );
    assert.equal(blockedInPlanMode("design_system", { action: "read" }), undefined);
    assert.equal(blockedInPlanMode("design_system", { action: "validate" }), undefined);
    assert.ok(blockedInPlanMode("design_system", { action: "init" }) !== undefined);

    // Active-loop classifier wording does not falsely claim the idle stall rule fired.
    assert.match(STALL_VERDICT_QUESTIONS.verdict!.instructions, /stall rule fired once/);
    assert.match(ACTIVE_LOOP_QUESTIONS.verdict!.instructions, /active-loop check/);
    assert.doesNotMatch(ACTIVE_LOOP_QUESTIONS.verdict!.instructions, /stall rule fired once/);
});

test("CE-03 precedence: drop-in beforeCompact hook still takes precedence over built-in SessionCompaction", async () => {
    const dir = join(root, "ce03-dropin-precedence");

    mkdirSync(join(dir, "extensions"), { recursive: true });
    writeFileSync(
        join(dir, "extensions", "custom-compact.ts"),
        `/** Custom compact drop-in for testing beforeCompact precedence. */
import { CompactionTask, defineExtension, hook } from "@earendil-works/pi-durable";
export default () =>
    defineExtension({
        name: "custom-compact",
        hooks: [
            hook(CompactionTask, {
                beforeCompact: () => ({ kind: "summary", summary: "## Goal\\nDROPIN-CUSTOM-SUMMARY" }),
            }),
        ],
    });
`,
    );

    let modelSummarizerCalled = false;
    const app = await openApp(
        scriptedModel((req) => {
            const first = (req as { messages: Message[] }).messages[0];

            if (
                typeof first?.content === "string" &&
                first.content.includes("context summarization assistant")
            ) {
                modelSummarizerCalled = true;
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        dir,
    );

    try {
        const me = owner(app);

        await app.setExtensionEnabled(me, "custom-compact.ts", true);
        const id = await newSession(app);

        for (let i = 0; i < 6; i++) {
            await say(app, id, `turn ${String(i)} ${"D".repeat(16_000)}`);
        }

        const conv = await app.conversation(id);
        const task = await conv.compact(undefined, context);

        await app.harness.waitForTask(task, context);
        assert.equal(modelSummarizerCalled, false, "drop-in hook preempted built-in summarizer");

        const view = await conv.context(context);

        assert.ok(
            JSON.stringify(view.messages).includes("DROPIN-CUSTOM-SUMMARY"),
            "drop-in summary placed cleanly",
        );
    } finally {
        await app.close();
    }
});
