import { type App, context, newSession, openApp, owner, root, until, work } from "./helpers.ts";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type {
    ConversationId,
    Cursor,
    EntryDraft,
    EntryId,
    EntryRecord,
} from "@earendil-works/pi-durable";
import { TRANSCRIPT_RECALL_FILE } from "../src/server/transcript-recall.ts";

const USAGE = {
    input: 4,
    output: 4,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 8,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type UserContent =
    string | ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];

export function userTurn(content: UserContent, timestamp = Date.now()): EntryDraft {
    return { kind: "pi.user", model: [{ role: "user", content, timestamp }] };
}

export function assistantTurn(
    content: string | AssistantMessage["content"],
    options: Partial<
        Pick<AssistantMessage, "provider" | "model" | "stopReason" | "errorMessage" | "timestamp">
    > = {},
): EntryDraft {
    const provider = options.provider ?? "faux";

    return {
        kind: "pi.assistant",
        model: [
            {
                role: "assistant",
                content: typeof content === "string" ? [{ type: "text", text: content }] : content,
                api: provider,
                provider,
                model: options.model ?? "faux-1",
                usage: USAGE,
                stopReason:
                    options.stopReason ?? (typeof content === "string" ? "stop" : "toolUse"),
                ...(options.errorMessage === undefined
                    ? {}
                    : { errorMessage: options.errorMessage }),
                timestamp: options.timestamp ?? Date.now(),
            },
        ],
    };
}

export function toolResultTurn(
    toolCallId: string,
    toolName: string,
    text: string,
    options: {
        readonly isError?: boolean;
        readonly details?: ToolResultMessage["details"];
        readonly timestamp?: number;
    } = {},
): EntryDraft {
    return {
        kind: "pi.tool-result",
        model: [
            {
                role: "toolResult",
                toolCallId,
                toolName,
                content: [{ type: "text", text }],
                isError: options.isError ?? false,
                ...(options.details === undefined ? {} : { details: options.details }),
                timestamp: options.timestamp ?? Date.now(),
            },
        ],
    };
}

export function compactionTurn(head: number, summary: string): EntryDraft {
    return {
        kind: "pi.compaction",
        head: head as unknown as EntryId,
        model: [{ role: "user", content: summary, timestamp: Date.now() }],
    };
}

/** `count` alternating user and assistant turns: `${prefix}-u-n` and `${prefix}-a-n`. */
export function fillerTurns(count: number, prefix = "filler", provider = "faux"): EntryDraft[] {
    return Array.from({ length: count }, (_, at) =>
        at % 2 === 0
            ? userTurn(`${prefix}-u-${String(at + 1)}`)
            : assistantTurn(`${prefix}-a-${String(at + 1)}`, { provider }),
    );
}

/** Commit `turns` in order, 1,000 per transaction; returns their entry IDs. */
export async function appendTurns(
    app: App,
    id: ConversationId,
    turns: readonly EntryDraft[],
): Promise<number[]> {
    const ids: number[] = [];

    for (let at = 0; at < turns.length; at += 1_000) {
        await app.harness.commit(async (tx) => {
            for (const turn of turns.slice(at, at + 1_000)) {
                ids.push(Number((await tx.appendEntry(id, turn)).id));
            }
        }, context);
    }

    return ids;
}

export async function allRawEntries(app: App, id: ConversationId): Promise<EntryRecord[]> {
    const conversation = await app.conversation(id);
    const items: EntryRecord[] = [];
    let cursor: Cursor | undefined;

    do {
        const page = await conversation.entries({}, 200, cursor, context);

        items.push(...page.items);
        cursor = page.next;
    } while (cursor !== undefined);

    return items.reverse();
}

export function entryText(entry: EntryRecord): string {
    if (entry.model === undefined) {
        return "";
    }

    const parts: string[] = [];

    for (const message of entry.model) {
        if (typeof message.content === "string") {
            parts.push(message.content);
            continue;
        }

        for (const block of message.content) {
            if (block.type === "text") {
                parts.push(block.text);
            }
        }
    }

    return parts.join("\n");
}

export function activeTools(req: TranscriptContext): string[] {
    const tools = new Set<string>();

    for (const message of req.messages as {
        role: string;
        toolsAdded?: { name: string }[];
        toolsRemoved?: ({ name: string } | string)[];
    }[]) {
        if (message.role !== "system") {
            continue;
        }

        for (const tool of message.toolsRemoved ?? []) {
            tools.delete(typeof tool === "string" ? tool : tool.name);
        }

        for (const tool of message.toolsAdded ?? []) {
            tools.add(tool.name);
        }
    }

    return [...tools];
}

export function isCompactionPrompt(req: TranscriptContext): boolean {
    return req.messages.some(
        (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("context summarization assistant"),
    );
}

export function compactionUserPrompt(req: TranscriptContext): string {
    const user = req.messages.find((message) => message.role === "user");

    if (user === undefined) {
        return "";
    }

    if (typeof user.content === "string") {
        return user.content;
    }

    return user.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export async function compactAndWait(
    app: App,
    id: ConversationId,
    instructions?: string,
): Promise<EntryRecord> {
    const before = (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction");

    await app.commands.compact(id, owner(app), instructions);
    await until(
        async () =>
            (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction")
                .length > before.length,
        `compaction #${String(before.length + 1)}`,
        15_000,
    );

    const afterEntries = (await allRawEntries(app, id)).filter(
        (entry) => entry.kind === "pi.compaction",
    );

    return afterEntries.at(-1)!;
}

/** An app with Total Recall on, in `root/name`, and a new session; the model answers `reply` to each turn. */
export async function recallSession(
    openApps: App[],
    name: string,
    reply = "ok",
): Promise<{ app: App; id: ConversationId }> {
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage([fauxText(reply)])));

    const app = await openApp(faux as never, join(root, name));

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    return { app, id: await newSession(app, work) };
}
