/**
 * Opt-in seeded disposable demo for manually testing Compaction Evidence & Transcript Recall in a browser
 * with zero API credentials and zero access to live user data.
 *
 * NOTE: This uses a deterministic scripted `fauxProvider` to exercise server/UI mechanics (validated `[src: e#id]`
 * citations, `(clipped)` badges, deep archived-window jumps, `transcript_search` / `transcript_read` tool cards,
 * and interactive `/compact`). It proves deterministic mechanics only — NOT live-LLM model eagerness or quality.
 *
 *   node test/serve-recall-demo.ts [port] [host]     (defaults: 8899 and 127.0.0.2 on Linux / 127.0.0.1 on macOS)
 */
// helpers.ts first: redirects Pi and Pi Pocket folders to an isolated temp dir before src/ loads.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { APP_ROOT } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import { watchTree } from "../src/server/reload.ts";
import { TRANSCRIPT_RECALL_FILE } from "../src/server/transcript-recall.ts";

const DEMO_USAGE = {
    input: 8,
    output: 8,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 16,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type FauxContext = {
    messages: readonly { role: string; content: unknown }[];
};

function promptTextOf(req: FauxContext): string {
    const user = req.messages.find((message) => message.role === "user");

    if (user === undefined) {
        return "";
    }

    if (typeof user.content === "string") {
        return user.content;
    }

    if (!Array.isArray(user.content)) {
        return "";
    }

    return (user.content as { type?: string; text?: string }[])
        .flatMap((block) =>
            block.type === "text" && typeof block.text === "string" ? [block.text] : [],
        )
        .join("\n");
}

function buildDemoCitedSummary(promptText: string): string {
    const earlier =
        /\[Earlier summary\]:[\s\S]*?(?=\n\n\[(?:User|Assistant|Tool|Recalled)|<\/conversation>)/.exec(
            promptText,
        )?.[0];
    const carried = earlier
        ? [...earlier.matchAll(/\[src:\s*([^\]]+)\]/g)]
              .flatMap((m) => [...m[1]!.matchAll(/e#(\d+)/g)].map((id) => Number(id[1])))
              .filter((id, idx, arr) => id > 0 && arr.indexOf(id) === idx)
        : [];

    const userRefs = [...promptText.matchAll(/\[User e#(\d+)\]:\s*([^\n]+)/g)].map((m) => ({
        id: Number(m[1]),
        text: m[2]!.trim(),
    }));
    const toolRefs = [
        ...promptText.matchAll(/\[Tool result e#(\d+) \(([^)]+)\)\]:\s*([^\n]+)/g),
    ].map((m) => ({
        id: Number(m[1]),
        meta: m[2]!,
        text: m[3]!.trim(),
    }));

    const canaryUser = userRefs.find((u) => u.text.includes("DEPLOY_CANARY_POLICY"));
    const deepUser = userRefs.find((u) => u.text.includes("DEEP_ORIGIN_INVARIANT"));
    const readTool = toolRefs.find((t) => t.meta.startsWith("read,"));
    const clippedBash = toolRefs.find((t) => t.meta.startsWith("bash,"));

    const goalBullets: string[] = [];

    if (canaryUser !== undefined) {
        goalBullets.push(
            `- Require 10% canary rollout before production cutover [src: e#${String(canaryUser.id)}]`,
        );
    }

    if (deepUser !== undefined) {
        goalBullets.push(
            `- Keep billing webhooks strictly idempotent across retries [src: e#${String(deepUser.id)}]`,
        );
    }

    if (carried.length > 0 && goalBullets.length === 0) {
        goalBullets.push(
            `- Carried original requirements across compaction [src: ${carried
                .slice(0, 3)
                .map((id) => `e#${String(id)}`)
                .join(", ")}]`,
        );
    }

    if (goalBullets.length === 0 && userRefs.length > 0) {
        const first = userRefs[0]!;

        goalBullets.push(`- Summarized session goal [src: e#${String(first.id)}]`);
    }

    const contextBullets: string[] = [];

    if (readTool !== undefined) {
        contextBullets.push(`- Inspected fixture release manifest [src: e#${String(readTool.id)}]`);
    }

    if (clippedBash !== undefined) {
        contextBullets.push(
            `- Large command output truncated before storage [src: e#${String(clippedBash.id)}]`,
        );
    }

    if (carried.length > 1 && readTool === undefined && clippedBash === undefined) {
        contextBullets.push(`- Retained earlier tool evidence [src: e#${String(carried[1]!)}]`);
    }

    return [
        "## Goal",
        ...(goalBullets.length > 0 ? goalBullets : ["- Demonstrate compaction evidence recall."]),
        "",
        "## Constraints & Preferences",
        "- Demo uses deterministic fauxProvider responses (mechanics proof, not live-LLM eval).",
        "",
        "## Progress",
        "### Done",
        "- [x] Seeded pre-compaction turns and verified server-side citations.",
        "### In Progress",
        "- [ ] Interactive inspection in the browser UI.",
        "### Blocked",
        "- (none)",
        "",
        "## Key Decisions",
        ...(goalBullets.slice(0, 1).length > 0
            ? goalBullets.slice(0, 1)
            : ["- **Citations**: Keep original entry IDs across repeated compactions."]),
        "",
        "## Next Steps",
        "1. Tap any [e#id] citation chip to jump directly to its original entry.",
        "",
        "## Critical Context",
        ...(contextBullets.length > 0 ? contextBullets : ["- (none)"]),
    ].join("\n");
}

/** Deterministic scripted model supporting cited compaction, tool calls, and recall tools. */
export function recallDemoModel() {
    let deepTargetForRead = 0;

    const model = scriptedModel((req) => {
        const system = req.messages.find((m) => m.role === "system");
        const systemText = typeof system?.content === "string" ? system.content : "";

        if (systemText.includes("context summarization assistant")) {
            const prompt = promptTextOf(req);

            if (prompt.includes("Source citations:")) {
                return fauxAssistantMessage([fauxText(buildDemoCitedSummary(prompt))]);
            }

            return fauxAssistantMessage([
                fauxText("## Goal\n- Plain compaction summary (citations turned off)."),
            ]);
        }

        const last = lastText(req);

        if (last.role === "user" && last.text.includes("DEMO_READ_README")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
                stopReason: "toolUse",
            });
        }

        if (last.role === "user" && last.text.includes("DEMO_CLIPPED_BASH")) {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: "echo 'CLIPPED_DEMO_START'; seq 1 2500" })],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "user" && last.text.includes("DEMO_RUN_RECALL")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("transcript_search", {
                        query: "DEPLOY_CANARY_POLICY",
                        role: "user",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "user" && last.text.includes("DEMO_DEEP_READ")) {
            const target = deepTargetForRead > 0 ? deepTargetForRead : 1;

            return fauxAssistantMessage(
                [fauxToolCall("transcript_read", { entryId: target, before: 1, after: 1 })],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "toolResult" && last.text.includes("DEPLOY_CANARY_POLICY")) {
            const m = /e#(\d+)/.exec(last.text);

            if (m !== null && last.text.includes("Search query=")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("transcript_read", {
                            entryId: Number(m[1]),
                            before: 0,
                            after: 1,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([
                fauxText(
                    "Recalled original canary rollout policy from pre-compaction history via transcript_search + transcript_read.",
                ),
            ]);
        }

        if (last.role === "toolResult" && last.text.includes("DEEP_ORIGIN_INVARIANT")) {
            return fauxAssistantMessage([
                fauxText(
                    "Reopened the 4,500+ entry deep original citation directly via transcript_read.",
                ),
            ]);
        }

        if (last.role === "toolResult") {
            return fauxAssistantMessage([fauxText("Tool step complete.")]);
        }

        return fauxAssistantMessage([
            fauxText(
                `Demo reply (scripted fauxProvider): received "${last.text.slice(0, 80)}". Run /compact to test live citation validation.`,
            ),
        ]);
    });

    return {
        model,
        setDeepTarget(entryId: number) {
            deepTargetForRead = entryId;
        },
    };
}

async function compactAndWait(app: App, id: ConversationId): Promise<void> {
    const before = (await app.transcripts.allEntries(id, true)).filter(
        (entry) => entry.kind === "compaction",
    ).length;

    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () => {
            const live = await app.harness.snapshot(LiveDoc, id, context);
            const count = (await app.transcripts.allEntries(id, true)).filter(
                (entry) => entry.kind === "compaction",
            ).length;

            return count > before && (live?.compactions ?? []).length === 0;
        },
        "demo compaction",
        20_000,
    );
}

/** Seed two disposable demo sessions (standard + 4,500+ entry deep citation) for manual or Chromium verification. */
export async function seedRecallDemo(
    app: App,
    setDeepTarget: (entryId: number) => void,
    options?: { readonly deepFillerCount?: number },
): Promise<{
    readonly standardSession: ConversationId;
    readonly deepSession: ConversationId;
    readonly deepOriginEntryId: number;
    readonly deepToolResultEntryId: number;
}> {
    const deepFillerCount = options?.deepFillerCount ?? 4_400;

    writeFileSync(
        join(work, "README.md"),
        "# Recall Demo Fixture\n\nRELEASE_MARKER_ALPHA: Canary stage is 10% for 30 minutes.\n",
    );

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 40 } });

    // Session 1: Standard cited compaction + clipped tool output + recall tool cards.
    const standardSession = await newSession(app, work);

    await app.commands.updateSession(standardSession, owner(app), {
        title: "Recall demo · citations & tool jump",
    });
    await say(
        app,
        standardSession,
        "DEPLOY_CANARY_POLICY: Require 10% canary rollout before production cutover.",
    );
    await say(app, standardSession, "DEMO_READ_README");
    await say(app, standardSession, "DEMO_CLIPPED_BASH");
    await say(app, standardSession, `Work log batch 1 ${"notes ".repeat(40)}`);
    await compactAndWait(app, standardSession);
    await say(app, standardSession, `Work log batch 2 ${"progress ".repeat(40)}`);
    await compactAndWait(app, standardSession);
    await say(app, standardSession, "DEMO_RUN_RECALL");

    // Session 2: Deep citation (4,400+ entries behind head) exercising direct archived-window UI jump & O(1) read.
    const deepSession = await newSession(app, work);

    await app.commands.updateSession(deepSession, owner(app), {
        title: `Recall demo · deep citation (${String(deepFillerCount)}+ turns)`,
    });
    await say(
        app,
        deepSession,
        "DEEP_ORIGIN_INVARIANT: Keep billing webhooks strictly idempotent across retries.",
    );
    await say(app, deepSession, "DEMO_READ_README");

    const initialEntries = await app.transcripts.allEntries(deepSession, true);
    const deepOriginEntryId = initialEntries.find(
        (e) => e.kind === "user" && e.text.includes("DEEP_ORIGIN_INVARIANT"),
    )!.id;
    const deepToolResultEntryId = initialEntries.find((e) => e.kind === "toolResult")!.id;

    setDeepTarget(deepOriginEntryId);

    await say(app, deepSession, `Early deep batch ${"detail ".repeat(40)}`);
    await compactAndWait(app, deepSession);

    // Insert batched synthetic Durable turns so the original citations sit >4,000 entries behind the tail.
    const batchSize = 500;
    const now = Date.now();

    for (let offset = 0; offset < deepFillerCount; offset += batchSize) {
        const count = Math.min(batchSize, deepFillerCount - offset);

        await app.harness.commit(async (tx) => {
            for (let i = 0; i < count; i++) {
                const n = offset + i + 1;

                if (n % 2 === 1) {
                    await tx.appendEntry(deepSession, {
                        kind: "pi.user",
                        model: [
                            {
                                role: "user",
                                content: `Synthetic filler turn #${String(n)}`,
                                timestamp: now + n,
                            },
                        ],
                    });
                } else {
                    await tx.appendEntry(deepSession, {
                        kind: "pi.assistant",
                        model: [
                            {
                                role: "assistant",
                                content: [{ type: "text", text: `Filler ack #${String(n)}` }],
                                api: "faux",
                                provider: "faux",
                                model: "faux-1",
                                usage: DEMO_USAGE,
                                stopReason: "stop",
                                timestamp: now + n,
                            },
                        ],
                    });
                }
            }
        }, context);
    }

    await say(
        app,
        deepSession,
        `Latest batch after ${String(deepFillerCount)} turns ${"x ".repeat(40)}`,
    );
    await compactAndWait(app, deepSession);
    await say(app, deepSession, "DEMO_DEEP_READ");

    return { standardSession, deepSession, deepOriginEntryId, deepToolResultEntryId };
}

const isMain =
    process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    const port = Number(process.argv[2] ?? 8899);
    const host = process.argv[3] ?? loopback;
    const demo = recallDemoModel();
    const app = await openApp(demo.model);
    const server = createServer(createHandler({ app, listen: { host, port }, restart: () => {} }));
    const stopWatching = watchTree(join(APP_ROOT, "web"), (file) => app.reloadClients(file));

    app.loader.watch();
    app.themes.watch();

    await new Promise<void>((resolveListen) => server.listen(port, host, resolveListen));

    const seeded = await seedRecallDemo(app, demo.setDeepTarget);
    const guest = app.config.addUser("Guest", "guest");
    const base = `http://${host}:${String(port)}`;

    console.log(`Seeded Transcript Recall Demo (deterministic fauxProvider — zero credentials)`);
    console.log(`  data dir: ${root} (disposable, deleted on exit)`);
    console.log(`  owner:    ${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    console.log(`  guest:    ${base}/login?token=${encodeURIComponent(guest.token)}`);
    console.log(
        `  standard: ${base}/s/${String(seeded.standardSession)} (cited compaction + clipped output + recall cards)`,
    );
    console.log(
        `  deep:     ${base}/s/${String(seeded.deepSession)} (e#${String(seeded.deepOriginEntryId)} & tool e#${String(seeded.deepToolResultEntryId)} sit 4,400+ entries back)`,
    );
    console.log(
        "  note:     Transcript recall is pre-enabled ONLY in this disposable demo (real profiles default OFF).",
    );
    console.log(`Ctrl+C, or kill ${String(process.pid)}, stops it and deletes its data.`);

    const stop = async () => {
        stopWatching();
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
        process.exit(0);
    };

    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
}
