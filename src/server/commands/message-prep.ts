/**
 * A message to Pi made ready, and made back into a draft (`Commands` hands these on): its attachment lines, the files
 * it mentions with `@`, the session a passage for PiP came from, who is talking, the session's title from it, and an
 * error when Pi could not answer it. A queued or held message goes back to the message box only as it was written.
 */
import { statSync } from "node:fs";
import { extname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ConversationId, UserInput } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { SubmitRequest } from "../commands.ts";
import type { User } from "../config.ts";
import { SessionsDoc } from "../docs.ts";
import {
    ATTACHMENTS_HEADING,
    CONTEXT_BLOCK,
    extractUserHeader,
    FILE_BLOCK,
    readInputStamp,
    splitAttachments,
} from "../entry-format.ts";
import { describe, HttpError } from "../errors.ts";
import { attribute, folderForModel } from "../fence.ts";
import { mentionedPaths, viewFile } from "../files.ts";
import { forModel, issuedModelImage, MAX_INLINE_IMAGE, modelImage } from "../model-images.ts";
import { snippet } from "../projection.ts";
import { unwrapSkill } from "../prompts.ts";
import { userContent } from "../resend.ts";
import { wantsTitle, writeTitle } from "../titles.ts";
import { type ReadableFile, withUploadBytes } from "../upload-content.ts";
import {
    type Attachment,
    checkedUploads,
    isModelOnlyUpload,
    uploadData,
    uploadRefs,
} from "../upload-references.ts";
import { WorkspaceAccessError } from "../workspace-access.ts";

const context = BACKGROUND_CONTEXT;

export function attachmentLine(file: Attachment): string {
    return `- ${file.path} (${file.name}, ${file.mime || "unknown type"}, ${file.size} bytes)`;
}

/** Do not withdraw what the composer cannot represent, including images with no uploaded original. */
export async function editableInput(
    app: PocketApp,
    id: ConversationId,
    content: UserInput,
    entry: unknown,
) {
    const { text: body, images } = userContent({ content });
    const written = extractUserHeader(body, { stamp: readInputStamp(entry) }).text;
    const data = uploadData(entry);
    const refs = uploadRefs(entry);
    const unsafe = () =>
        new HttpError(
            409,
            "The attachment list cannot be verified. This message has not changed. Attach the files again in a new message.",
        );

    if (
        Array.isArray(content) &&
        content.some((part, index) => index > 0 && part.type === "text")
    ) {
        // An inline file or quoted session context has no attachment the composer can restore.
        throw unsafe();
    }

    if (data === undefined && images.length === 0 && splitAttachments(written)[1] === undefined) {
        return { text: written, attachments: [] };
    }

    if (!Array.isArray(data?.uploads) || refs.length === 0 || refs.length !== data.uploads.length) {
        throw unsafe();
    }

    if (isModelOnlyUpload(entry)) {
        const attachments = await checkedUploads(app, id, { refs }).catch(() => {
            throw unsafe();
        });
        const bound = await checkedUploads(app, id, { attachments }).catch(() => {
            throw unsafe();
        });

        if (
            images.length !== bound.length ||
            !bound.every((file) => forModel(file.mime, file.size))
        ) {
            throw unsafe();
        }

        for (const [index, file] of bound.entries()) {
            const { image } = await issuedModelImage(file).catch(() => {
                throw unsafe();
            });

            if (image.mimeType !== images[index]!.mimeType || image.data !== images[index]!.data) {
                throw unsafe();
            }
        }

        return { text: written, attachments };
    }

    const at = written.lastIndexOf(ATTACHMENTS_HEADING);

    if (at < 0) {
        throw unsafe();
    }

    const lines = written.slice(at + ATTACHMENTS_HEADING.length).split("\n");
    const attachments = await checkedUploads(app, id, { refs }).catch(() => {
        throw unsafe();
    });

    if (
        lines.length !== attachments.length ||
        !attachments.every((file, index) => {
            const line = attachmentLine(file);

            return lines[index] === line || lines[index]!.startsWith(line + " [Image: ");
        })
    ) {
        throw unsafe();
    }

    if (images.length !== 0) {
        const originals = attachments.filter((file) => forModel(file.mime, file.size));
        const model = (await app.agentState(id))?.model;

        if (
            images.length !== originals.length ||
            model === undefined ||
            !app.models.getModel(model.provider, model.modelId)?.input.includes("image")
        ) {
            throw unsafe();
        }

        for (const [index, file] of originals.entries()) {
            const { image } = await modelImage(file.path, file.mime).catch(() => {
                throw unsafe();
            });

            if (image.mimeType !== images[index]!.mimeType || image.data !== images[index]!.data) {
                throw unsafe();
            }
        }
    }

    return { text: written.slice(0, at), attachments };
}

/** How many `@` mentioned files go along with a message, and how much of them. */
const MAX_MENTIONED = 10;
const MAX_MENTIONED_FILE = 100_000;
const MAX_MENTIONED_TOTAL = 300_000;
const IMAGE_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
};

export class MessagePrep {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * For a message to PiP that asks about a passage: which session it came from, for PiP alone (`CONTEXT_BLOCK`). Only
     * a session its person may see, and never another PiP; nothing for a message to anyone else.
     */
    aboutSession(
        id: ConversationId,
        user: User,
        about: SubmitRequest["about"],
    ): string | undefined {
        const app = this.#app;

        if (about === undefined) {
            return undefined;
        }

        const session = typeof about === "object" && about !== null ? about.session : undefined;

        if (app.pip.ownerOf(id) === undefined) {
            throw new HttpError(400, "Only a message to PiP says which session it is about");
        }

        if (typeof session !== "number" || !Number.isSafeInteger(session) || session <= 0) {
            throw new HttpError(400, "about.session must be a session's number");
        }

        const target = session as unknown as ConversationId;
        const meta = app.sessionMeta(target);

        if (meta === undefined || meta.pip !== undefined) {
            throw new HttpError(404, "There is no such session.");
        }

        app.requireSee(user, target);

        // Anyone in that session can name it: no invisible characters carry words past people to PiP.
        const plain = (text: string, max: number) =>
            attribute(snippet(text.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " "), max));
        const title = plain(app.hidden.replace(meta.title ?? "untitled", target), 120);
        const folder = plain(folderForModel(meta.cwd), 300);

        return [
            `${CONTEXT_BLOCK} session="${session}" title="${title}" folder="${folder}">`,
            `The quoted passage at the start of this message comes from Pi's reply in session ${session}.`,
            "Read that session with session_read for more context when the question needs it.",
            "</pocket-context>",
        ].join("\n");
    }

    /**
     * The files a message mentions with `@`, for Pi: text files as `<file>` blocks, as Pi's terminal app sends files
     * given on its command line, and images as images when the model takes them. Only files this person may load
     * through the session; anything else stays a mention, which Pi can read itself.
     */
    async mentionedFiles(
        id: ConversationId,
        user: User,
        text: string,
        images: boolean,
    ): Promise<(TextContent | ImageContent)[]> {
        const app = this.#app;

        if (app.workspaceScheme(app.cwdOf(id)) !== undefined) {
            return this.#mentionedRemoteFiles(id, user, text);
        }

        const parts: (TextContent | ImageContent)[] = [];
        let total = 0;

        for (const mention of mentionedPaths(text).slice(0, MAX_MENTIONED)) {
            let file: ReadableFile | undefined;

            for (const candidate of mention.candidates) {
                try {
                    const resolved = app.workspace.readableFile(user, id, candidate);

                    if (typeof resolved !== "string" || statSync(resolved).isFile()) {
                        file = resolved;
                        break;
                    }
                } catch {
                    // Not there, or not this person's to load.
                }
            }

            if (file === undefined) {
                continue;
            }

            try {
                const path = typeof file === "string" ? file : file.path;
                const mime = IMAGE_MIME[extname(path).toLowerCase()];

                if (mime !== undefined) {
                    if (
                        images &&
                        (typeof file === "string" ? statSync(file).size : file.content.size) <=
                            MAX_INLINE_IMAGE
                    ) {
                        parts.push(
                            (typeof file === "string"
                                ? await modelImage(file, mime)
                                : await withUploadBytes(file, (bytes) => modelImage(bytes, mime))
                            ).image,
                        );
                    }

                    continue;
                }

                const view = await viewFile(file);

                if (view.kind !== "text" || total >= MAX_MENTIONED_TOTAL) {
                    continue;
                }

                const room = Math.min(MAX_MENTIONED_FILE, MAX_MENTIONED_TOTAL - total);
                const content = view.text.slice(0, room);

                total += content.length;
                const cut =
                    view.truncated || view.text.length > room
                        ? "\n… (the rest of the file is left out)"
                        : "";

                parts.push({
                    type: "text",
                    text: `${FILE_BLOCK}${path}">\n${content}${cut}\n</file>`,
                });
            } catch (error) {
                app.notice("warning", `Could not send ${mention.written}: ${describe(error)}`, id);
            }
        }

        return parts;
    }

    /**
     * Explicit owner-only `@` mention expansion for remote workspaces. Runs strictly after live
     * owner authorization (before provider acquisition or network I/O), expands bounded text files
     * only (skipping images, binaries, folders, secrets, and escapes), and never broadcasts room
     * notices to other participants.
     */
    async #mentionedRemoteFiles(
        id: ConversationId,
        user: User,
        text: string,
    ): Promise<TextContent[]> {
        const app = this.#app;
        const mentions = mentionedPaths(text).slice(0, MAX_MENTIONED);

        if (mentions.length === 0) {
            return [];
        }

        const fence = app.workspace.remoteReadFenceForMention(id, user);

        if (fence === undefined) {
            return [];
        }

        const parts: TextContent[] = [];
        let total = 0;

        for (const mention of mentions) {
            if (total >= MAX_MENTIONED_TOTAL) {
                break;
            }

            if (!fence.isCurrent()) {
                return [];
            }

            const room = Math.min(MAX_MENTIONED_FILE, MAX_MENTIONED_TOTAL - total);

            for (const candidate of mention.candidates) {
                if (!fence.isCurrent()) {
                    return [];
                }

                try {
                    const view = await fence.access.viewFile(candidate, { maxBytes: room });

                    // Revalidate authority, cwd, provider generation, and availability before keeping content.
                    if (!fence.isCurrent()) {
                        return [];
                    }

                    if (view.kind !== "text") {
                        break;
                    }

                    const content = view.text.slice(0, room);

                    total += content.length;
                    const cut =
                        view.truncated || view.text.length > room
                            ? "\n… (the rest of the file is left out)"
                            : "";

                    parts.push({
                        type: "text",
                        text: `${FILE_BLOCK}${attribute(view.display)}">\n${content}${cut}\n</file>`,
                    });
                    break;
                } catch (error) {
                    if (!fence.isCurrent()) {
                        return [];
                    }

                    if (
                        error instanceof WorkspaceAccessError &&
                        (error.code === "unsupported_platform" || error.code === "unavailable")
                    ) {
                        return parts;
                    }
                }
            }
        }

        return fence.isCurrent() ? parts : [];
    }

    /** The server-added `[from: Name] ` speaker prefix on multi-user servers, or `""` on single-user servers. */
    fromPrefix(user: Pick<User, "name">): string {
        return this.#app.config.users.length > 1
            ? `[from: ${user.name.replace(/[[\]]/g, "")}] `
            : "";
    }

    /** A message to Pi as the model gets it: with more than one person on this server, it says who is talking. */
    messageText(user: Pick<User, "name">, text: string): string {
        return `${this.fromPrefix(user)}${text}`;
    }

    /**
     * A session just got a message: it moves up the list, and its first message names it. A long first message gets a
     * short title written for it afterwards (`titles.ts`), and so does a command (`/skill:name`, a prompt template),
     * whose name says little: written from the command and what it `expanded` to, which says what it asks (a skill's
     * instructions without the paths of its files, which would pull the title toward a folder's name).
     */
    async touched(
        id: ConversationId,
        text: string,
        expanded?: string,
        throttle = false,
    ): Promise<void> {
        const existing = this.#app.sessionMeta(id);

        if (existing === undefined) {
            return;
        }

        // Automated bursts (linked-session starts/reports) do not need to rewrite global `SessionsDoc` every few ms
        // once a session already has a title and a fresh timestamp.
        if (throttle && existing.title !== undefined) {
            const now = Date.now();

            if (now >= existing.updatedAt && now - existing.updatedAt < 1_000) {
                return;
            }
        }

        let provisional: string | undefined;

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                return;
            }

            meta.updatedAt = Date.now();

            if (meta.title === undefined && text !== "") {
                meta.title = provisional = text.replace(/\s+/g, " ").slice(0, 80);
            }
        }, context);

        if (provisional !== undefined && (expanded !== undefined || wantsTitle(text))) {
            void writeTitle(
                this.#app,
                id,
                expanded === undefined ? text : `${text}\n\n${unwrapSkill(expanded)}`,
                provisional,
            );
        }
    }

    /** A message Pi could not answer, other than one someone stopped, shows as an error to the people there. */
    reportUnanswered(
        id: ConversationId,
        settled: Promise<{ status: string; reason?: string; detail?: unknown }>,
    ): void {
        const app = this.#app;

        void settled.then(
            (result) => {
                if (result.status === "unanswered" && result.reason !== "aborted") {
                    const detail =
                        result.detail === undefined
                            ? ""
                            : `: ${JSON.stringify(result.detail).slice(0, 400)}`;

                    app.notice("error", `No answer (${result.reason})${detail}`, id);
                }
            },
            (error: unknown) => {
                if (app.isClosingError(error)) {
                    return;
                }

                app.notice("error", describe(error), id);
            },
        );
    }
}
