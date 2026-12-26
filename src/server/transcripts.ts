/**
 * A conversation's stored history, as people read it: single entries (its own, or ones a fork inherited), the images
 * in them, what came before the active context, and the whole session as Markdown.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ConversationId,
    ConversationRecord,
    Cursor,
    EntryId,
    EntryRecord,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { AuthorsDoc } from "./docs.ts";
import { transcriptMarkdown } from "./export.ts";
import { presentationOptions } from "./entry-presentation.ts";
import { homePath } from "./paths.ts";
import { type ClientEntry, projectEntry, sharedEntry } from "./projection.ts";

const context = BACKGROUND_CONTEXT;
/** How far before the transcript a jump window may start and still join it; the client's history page size. */
const HISTORY_JOIN = 400;

type AuthorMap = Readonly<Record<string, string>>;

export class Transcripts {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** An image part of a stored message: a pasted image, or an image a tool returned. */
    async entryImage(
        id: ConversationId,
        entryId: number,
        index: number,
    ): Promise<{ mimeType: string; data: Buffer } | undefined> {
        if (!Number.isInteger(entryId) || !Number.isInteger(index) || index < 0) {
            return undefined;
        }

        const entry = await this.visibleEntry(id, entryId);

        if (entry === undefined) {
            return undefined;
        }

        const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;

        if (!Array.isArray(content)) {
            return undefined;
        }

        const part = (content as { type?: string; data?: unknown; mimeType?: unknown }[]).filter(
            (each) => each?.type === "image",
        )[index];

        if (typeof part?.data !== "string" || typeof part.mimeType !== "string") {
            return undefined;
        }

        return { mimeType: part.mimeType, data: Buffer.from(part.data, "base64") };
    }

    async fullEntry(id: ConversationId, entryId: number): Promise<ClientEntry | undefined> {
        const entry = await this.visibleEntry(id, entryId);

        return entry === undefined
            ? undefined
            : this.#project(entry, true, await this.#authors(id));
    }

    /**
     * An entry of a conversation's history: its own, or one it inherited as a fork (the fork's parent's entries up to
     * the fork point, and so on up the line). Undefined for an entry of any other conversation.
     */
    async visibleEntry(id: ConversationId, entryId: number): Promise<EntryRecord | undefined> {
        if (!Number.isInteger(entryId)) {
            return undefined;
        }

        return this.#app.harness.commit(async (tx) => {
            const entry = await tx.entry(entryId as unknown as EntryId);

            if (entry === undefined) {
                return undefined;
            }

            // Walk up the forks: each one inherits its parent's entries through `parent.at`, and no later ones.
            let conversation = id;
            let through = Number.POSITIVE_INFINITY;

            const seen = new Set<ConversationId>();

            while (!seen.has(conversation)) {
                seen.add(conversation);

                if (entry.conversationId === conversation) {
                    return entryId <= through ? entry : undefined;
                }

                const parent: ConversationRecord["parent"] = (await tx.conversation(conversation))
                    ?.parent;

                if (
                    parent === undefined ||
                    !Number.isSafeInteger(parent.at) ||
                    Number(parent.at) <= 0
                ) {
                    return undefined;
                }

                through = Math.min(through, parent.at as unknown as number);
                conversation = parent.conversationId;
            }

            return undefined;
        }, context);
    }

    /** Who wrote which entry here. A prefix matches only an id that is absent. */
    async #authors(id: ConversationId): Promise<AuthorMap> {
        return (await this.#app.harness.snapshot(AuthorsDoc, id, context))?.entries ?? {};
    }

    /** One stored entry as browsers get it, using the presentations that are on now. */
    #project(entry: EntryRecord, full: boolean, authors: AuthorMap): ClientEntry | undefined {
        return projectEntry(
            entry,
            full,
            presentationOptions(
                this.#app.webs.presentations(),
                authors,
                entry.id as unknown as number,
            ),
        );
    }

    /** Entries before the active context: what compaction or a reset hid from the model. Oldest first. */
    async history(id: ConversationId, before: number, limit = 400): Promise<ClientEntry[]> {
        const conversation = await this.#app.conversation(id);
        const authors = await this.#authors(id);
        const out: ClientEntry[] = [];
        let cursor: Cursor | undefined;

        do {
            const page = await conversation.entries(
                { maxEntryId: (before - 1) as unknown as EntryId },
                256,
                cursor,
                context,
            );

            for (const entry of page.items) {
                const projected = this.#project(entry, false, authors);

                if (projected !== undefined) {
                    out.push(projected);
                }
            }

            cursor = page.next;
        } while (cursor !== undefined && out.length < limit);

        return out.slice(0, limit).reverse();
    }

    /**
     * A bounded archived window around one visible entry (`<= around` plus a few following entries so assistant tool
     * calls and their results stay paired), oldest first; empty when `around` is not visible here. With `until` at most
     * `HISTORY_JOIN` entries after `around`, the window runs on to the entry before `until`, so it joins the transcript.
     */
    async historyAround(
        id: ConversationId,
        around: number,
        until?: number,
    ): Promise<ClientEntry[]> {
        if (
            !Number.isSafeInteger(around) ||
            around < 1 ||
            (await this.visibleEntry(id, around)) === undefined
        ) {
            return [];
        }

        const conversation = await this.#app.conversation(id);
        const authors = await this.#authors(id);
        const joins =
            until !== undefined &&
            Number.isSafeInteger(until) &&
            until > around &&
            until - around <= HISTORY_JOIN;

        const scan = async (
            query: Parameters<typeof conversation.entries>[0],
            want: number,
            rawLimit: number,
            pageSize: number,
        ) => {
            const out: ClientEntry[] = [];
            let cursor: Cursor | undefined;
            let scanned = 0;

            do {
                const page = await conversation.entries(query, pageSize, cursor, context);

                for (const entry of page.items) {
                    const projected = this.#project(entry, false, authors);

                    if (projected !== undefined) {
                        out.push(projected);
                    }

                    if (++scanned >= rawLimit || out.length >= want) {
                        return out;
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined);

            return out;
        };

        const before = await scan(
            { maxEntryId: around as unknown as EntryId, order: "descending" },
            30,
            400,
            64,
        );
        const after = await scan(
            {
                minEntryId: (around + 1) as unknown as EntryId,
                ...(joins ? { maxEntryId: (until! - 1) as unknown as EntryId } : {}),
                order: "ascending",
            },
            joins ? Number.POSITIVE_INFINITY : 15,
            joins ? HISTORY_JOIN : 200,
            joins ? 64 : 32,
        );

        return [...before.reverse(), ...after];
    }

    /** A conversation's whole history, oldest first, as browsers get it (`full`: nothing clipped). */
    async allEntries(id: ConversationId, full: boolean): Promise<ClientEntry[]> {
        return (await this.entriesAfter(id, 0, full)).entries;
    }

    /**
     * The entries of a conversation's history newer than `after`, oldest first, as browsers get them, and the newest id
     * read (`after` when there is none). Entries never change, and a later one has a larger id, inherited ones too.
     * `newest`: read about that many of the newest at most.
     */
    async entriesAfter(
        id: ConversationId,
        after: number,
        full: boolean,
        newest = Number.POSITIVE_INFINITY,
    ): Promise<{ entries: ClientEntry[]; last: number }> {
        const conversation = await this.#app.conversation(id);
        const authors = await this.#authors(id);
        const query = after > 0 ? { minEntryId: (after + 1) as unknown as EntryId } : {};
        const entries: ClientEntry[] = [];
        let last = after;
        let cursor: Cursor | undefined;
        let read = 0;

        do {
            const page = await conversation.entries(query, 256, cursor, context);

            for (const entry of page.items) {
                last = Math.max(last, entry.id as unknown as number);
                const projected = this.#project(entry, full, authors);

                if (projected !== undefined) {
                    entries.push(projected);
                }
            }

            read += page.items.length;
            cursor = page.next;
        } while (cursor !== undefined && read < newest);

        return { entries: entries.reverse(), last };
    }

    /** A session as a Markdown file: its whole history, with who wrote what. */
    async exportMarkdown(
        id: ConversationId,
        user: User,
    ): Promise<{ filename: string; markdown: string }> {
        this.#app.requireSee(user, id);
        const entries = await this.allEntries(id, true);
        const authors: Record<number, string> = {};

        for (const [entryId, userId] of Object.entries(
            (await this.#app.harness.snapshot(AuthorsDoc, id, context))?.entries ?? {},
        )) {
            authors[Number(entryId)] = this.#app.config.userById(userId)?.name ?? "Someone";
        }

        const agent = await this.#app.agentState(id);
        const title = await this.#app.conversationTitle(id);
        const markdown = transcriptMarkdown({
            title,
            cwd: homePath(this.#app.cwdOf(id)),
            ...(agent?.model === undefined
                ? {}
                : { model: `${agent.model.provider}/${agent.model.modelId}` }),
            exportedAt: new Date(),
            entries: user.role === "owner" ? entries : entries.map(sharedEntry),
            authors,
        });
        const slug =
            title
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 60) || "session";

        return { filename: `${slug}.md`, markdown };
    }
}
