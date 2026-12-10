import { type App, context, owner, until } from "./helpers.ts";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, EntryRecord } from "@earendil-works/pi-durable";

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
