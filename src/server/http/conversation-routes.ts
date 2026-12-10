/** `/api/c/:id`: one conversation's routes, for people the API has checked may see it. */
import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ConversationId } from "@earendil-works/pi-durable";
import { artifactDownload } from "../artifact-download.ts";
import { readState, writeState } from "../artifact-state.ts";
import { deleteArtifact } from "../artifacts.ts";
import { outcome } from "../background.ts";
import { readJobSupervision } from "../job-supervision.ts";
import { openNoFollow } from "../no-follow.ts";
import type { Attachment, SubmitRequest } from "../commands.ts";
import { describe, HttpError } from "../errors.ts";
import type { CommandRequest } from "../extension-commands.ts";
import {
    createUpload,
    MODEL_IMAGE_SIZE_ERROR,
    MODEL_IMAGE_TYPES_ERROR,
    requireImageCapableModel,
    requireSshModelImageWorkspace,
} from "../upload-references.ts";
import {
    cachePreparedModelImage,
    IMAGE_TYPES,
    MAX_INLINE_IMAGE,
    type ModelImage,
    prepareModelImage,
    prepareValidatedModelImage,
} from "../model-images.ts";
import { reveal } from "../reveal.ts";
import { actOnSurface } from "../surfaces/act.ts";
import { serveImage, TYPES } from "./assets.ts";
import { type ApiRequest, disconnectSignal, json, readJson, send } from "./io.ts";

import { MAX_UPLOAD, withUploadBytes } from "../upload-content.ts";

const ENTRY_IMAGE_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
]);

function safeName(name: string): string {
    const base = basename(name)
        .replace(/[^\w.\- ()]+/g, "_")
        .trim();

    return base === "" || base.startsWith(".") ? `upload${base}` : base.slice(0, 120);
}

/**
 * An upload's type: what the browser said, or the one its name gives when the browser said nothing
 * useful. A HEIC photo can arrive as `application/octet-stream` from a browser that does not know
 * it.
 */
export function uploadMime(name: string, header: string | undefined): string {
    const declared = String(header ?? "")
        .split(";")[0]!
        .trim();
    const mime =
        !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(declared) ||
        declared === "application/octet-stream"
            ? TYPES[extname(name).toLowerCase()]
            : declared;

    return (mime ?? "application/octet-stream").split(";")[0]!.trim();
}

const noop = (): void => {};

/**
 * Pull-based, immediately detachable `AsyncIterable<Uint8Array>` over an incoming HTTP request
 * body. Attaches zero stream listeners until iterated (so early denials read zero bytes), pauses
 * between chunks for backpressure, rejects truncated/aborted streams, and detaches/pauses
 * synchronously on `iterator.return()` without waiting for unread bytes or keepalive timeouts.
 */
export function createCancellableRequestBody(
    request: Pick<
        IncomingMessage,
        "on" | "off" | "pause" | "resume" | "complete" | "destroyed" | "readableEnded" | "errored"
    >,
    signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
    return {
        [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
            const buffered: Buffer[] = [];
            let attached = false;
            let ended = false;
            let closed = false;
            let failed: Error | undefined;
            let pending:
                | {
                      resolve: (result: IteratorResult<Uint8Array>) => void;
                      reject: (error: Error) => void;
                  }
                | undefined;

            const detach = (abandoned = false): void => {
                if (!attached) {
                    return;
                }

                attached = false;
                signal?.removeEventListener("abort", onAbort);
                request.off("data", onData);
                request.off("end", onEnd);
                request.off("error", onError);
                request.off("close", onClose);
                request.pause();

                if (abandoned && !ended && !request.destroyed) {
                    request.on("error", noop);
                }
            };

            const fail = (error: Error): void => {
                if (failed !== undefined || closed) {
                    return;
                }

                failed = error;
                buffered.length = 0;
                detach(true);

                if (pending !== undefined) {
                    const waiter = pending;

                    pending = undefined;
                    waiter.reject(error);
                }
            };

            const onData = (chunk: Buffer | Uint8Array | string): void => {
                if (closed || failed !== undefined) {
                    request.pause();

                    return;
                }

                const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

                request.pause();

                if (pending !== undefined) {
                    const waiter = pending;

                    pending = undefined;
                    waiter.resolve({ value: part, done: false });
                } else {
                    buffered.push(part);
                }
            };

            const onEnd = (): void => {
                if (closed || failed !== undefined) {
                    return;
                }

                ended = true;
                detach(false);

                if (pending !== undefined) {
                    const waiter = pending;

                    pending = undefined;

                    if (buffered.length > 0) {
                        waiter.resolve({ value: buffered.shift()!, done: false });
                    } else if (request.complete === false) {
                        waiter.reject(new HttpError(400, "The upload stopped before it finished."));
                    } else {
                        waiter.resolve({ value: undefined, done: true });
                    }
                }
            };

            const onError = (error: unknown): void => {
                fail(
                    error instanceof HttpError
                        ? error
                        : new HttpError(400, "The upload stopped before it finished."),
                );
            };

            const onClose = (): void => {
                if (ended || closed || failed !== undefined) {
                    return;
                }

                fail(
                    signal?.aborted
                        ? new HttpError(409, "The remote upload was cancelled.")
                        : new HttpError(400, "The upload stopped before it finished."),
                );
            };

            const onAbort = (): void => {
                fail(new HttpError(409, "The remote upload was cancelled."));
            };

            const attach = (): void => {
                if (attached || closed) {
                    return;
                }

                if (signal?.aborted) {
                    fail(new HttpError(409, "The remote upload was cancelled."));

                    return;
                }

                if (request.errored !== null && request.errored !== undefined) {
                    fail(new HttpError(400, "The upload stopped before it finished."));

                    return;
                }

                if (request.readableEnded) {
                    onEnd();

                    return;
                }

                if (request.destroyed) {
                    fail(new HttpError(400, "The upload stopped before it finished."));

                    return;
                }

                attached = true;
                signal?.addEventListener("abort", onAbort, { once: true });
                request.on("end", onEnd);
                request.on("error", onError);
                request.on("close", onClose);
                request.on("data", onData);

                if (attached && pending !== undefined) {
                    request.resume();
                }
            };

            return {
                next(): Promise<IteratorResult<Uint8Array>> {
                    if (closed) {
                        return Promise.resolve({ value: undefined, done: true });
                    }

                    if (failed !== undefined) {
                        const error = failed;

                        detach(true);

                        return Promise.reject(error);
                    }

                    if (signal?.aborted) {
                        const error = new HttpError(409, "The remote upload was cancelled.");

                        fail(error);

                        return Promise.reject(error);
                    }

                    if (buffered.length > 0) {
                        return Promise.resolve({ value: buffered.shift()!, done: false });
                    }

                    if (ended) {
                        detach(false);

                        if (request.complete === false) {
                            return Promise.reject(
                                new HttpError(400, "The upload stopped before it finished."),
                            );
                        }

                        return Promise.resolve({ value: undefined, done: true });
                    }

                    return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
                        pending = { resolve, reject };

                        if (!attached) {
                            attach();
                        } else {
                            request.resume();
                        }
                    });
                },

                return(): Promise<IteratorResult<Uint8Array>> {
                    closed = true;
                    buffered.length = 0;
                    detach(true);

                    if (pending !== undefined) {
                        const waiter = pending;

                        pending = undefined;
                        waiter.resolve({ value: undefined, done: true });
                    }

                    return Promise.resolve({ value: undefined, done: true });
                },
            };
        },
    };
}

export async function conversationRoutes(
    api: ApiRequest,
    id: ConversationId,
    parts: string[],
): Promise<void> {
    const { app, request, response, url, user } = api;
    const method = request.method ?? "GET";
    const [, , third, fourth] = parts;

    if (third === "submit" && method === "POST") {
        const body = await readJson<SubmitRequest>(request);

        if (typeof body.text !== "string" || typeof body.requestId !== "string") {
            throw new HttpError(400, "text and requestId are required");
        }

        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
            throw new HttpError(400, "attachments must be a list");
        }

        return json(response, 200, await app.commands.submit(id, user, body));
    }

    if (third === "extension-commands" && fourth === undefined && method === "POST") {
        const body = await readJson<CommandRequest>(request);
        const gone = new AbortController();

        // The browser stopped waiting: so does this request. The run goes on, and a retry finds it.
        response.on("close", () => gone.abort());

        return json(response, 200, await app.extensionCommands.run(id, user, body, gone.signal));
    }

    if (third === "extension-commands" && parts[4] === "stop" && method === "POST") {
        await app.extensionCommands.stop(id, user, Number(fourth));

        return json(response, 200, { ok: true });
    }

    if (third === "chat" && method === "POST") {
        const body = await readJson<{
            text?: unknown;
            requestId?: unknown;
            quote?: { entryId?: unknown };
        }>(request);

        if (typeof body.text !== "string" || typeof body.requestId !== "string") {
            throw new HttpError(400, "text and requestId are required");
        }

        const quote =
            typeof body.quote === "object" && body.quote !== null
                ? { entryId: body.quote.entryId }
                : undefined;

        return json(
            response,
            200,
            await app.collab.postChat(id, user, {
                text: body.text,
                requestId: body.requestId,
                ...(quote === undefined ? {} : { quote }),
            }),
        );
    }

    if (third === "react" && method === "POST") {
        const body = await readJson<{ entryId?: unknown; emoji?: unknown }>(request);

        await app.collab.react(id, user, Number(body.entryId), String(body.emoji ?? ""));

        return json(response, 200, { ok: true });
    }

    if (third === "pin" && method === "POST") {
        return json(response, 200, await app.collab.pin(id, user, await readJson(request)));
    }

    if (third === "notes" && method === "POST") {
        const body = await readJson<{ text?: unknown; rev?: unknown }>(request);

        if (typeof body.text !== "string" || typeof body.rev !== "number") {
            throw new HttpError(400, "text and rev are required");
        }

        return json(response, 200, await app.collab.saveNotes(id, user, body.text, body.rev));
    }

    if (third === "turns" && method === "POST") {
        await app.collab.turns(id, user, await readJson(request));

        return json(response, 200, { ok: true });
    }

    if (third === "typing" && method === "POST") {
        const body = await readJson<{ where?: unknown }>(request);

        app.collab.setTyping(id, user, body.where);

        return json(response, 200, { ok: true });
    }

    if (third === "abort" && method === "POST") {
        await app.commands.abort(id, user);

        return json(response, 200, { ok: true });
    }

    // A run waiting for its provider's limit tries now, rather than at its time.
    if (third === "limit" && fourth === "retry" && method === "POST") {
        return json(response, 200, { ok: await app.commands.retryLimit(id, user) });
    }

    // A failed subagent dealt with: `at` says which failure the person saw.
    if (third === "dismiss" && method === "POST") {
        const body = await readJson<{ at?: unknown }>(request);

        return json(response, 200, await app.commands.dismissSubagent(id, user, body.at));
    }

    // A finished subagent hidden from its parent's bar, or shown again: `at` says what the person saw it do last.
    if (third === "hidden" && method === "POST") {
        const body = await readJson<{ hidden?: unknown; at?: unknown }>(request);

        return json(response, 200, await app.commands.hideSubagent(id, user, body.hidden, body.at));
    }

    if (third === "withdraw" && method === "POST") {
        const body = await readJson<{ submissionId?: number }>(request);

        return json(response, 200, {
            result: await app.commands.withdraw(id, user, Number(body.submissionId)),
        });
    }

    if (third === "edit-queued" && method === "POST") {
        const body = await readJson<{ submissionId?: number }>(request);

        return json(
            response,
            200,
            await app.commands.editQueued(id, user, Number(body.submissionId)),
        );
    }

    // What a Stop held: `send` them all, or `drop` or `edit` one, by its `key`.
    if (third === "held" && method === "POST") {
        const body = await readJson<{ action?: unknown; key?: unknown }>(request);
        const key = String(body.key ?? "");

        if (body.action === "send") {
            return json(response, 200, { sent: await app.commands.sendHeld(id, user) });
        }

        if (body.action === "drop") {
            await app.commands.dropHeld(id, user, key);

            return json(response, 200, { ok: true });
        }

        if (body.action === "edit") {
            return json(response, 200, await app.commands.editHeld(id, user, key));
        }

        throw new HttpError(400, "Say send, drop, or edit.");
    }

    if (third === "move" && method === "POST") {
        const body = await readJson<{ submissionId?: number; mode?: string }>(request);

        await app.commands.moveQueued(id, user, Number(body.submissionId), String(body.mode));

        return json(response, 200, { ok: true });
    }

    if (third === "configure" && method === "POST") {
        const body = await readJson<Parameters<typeof app.commands.configure>[2]>(request);
        const { signal, dispose } = disconnectSignal(request, response);

        try {
            await app.commands.configure(id, user, body, { signal });

            return json(response, 200, { ok: true });
        } catch (error) {
            if (signal.aborted) {
                return;
            }

            throw error;
        } finally {
            dispose();
        }
    }

    if (third === "reset" && method === "POST") {
        const body = await readJson<{ note?: unknown }>(request);

        await app.commands.reset(id, user, body.note);

        return json(response, 200, { ok: true });
    }

    if (third === "instructions" && method === "POST") {
        const body = await readJson<{ text?: unknown }>(request);

        await app.commands.setInstructions(id, user, body.text);

        return json(response, 200, { ok: true });
    }

    if (third === "plan" && method === "POST") {
        const body = await readJson<{ on?: unknown; approve?: unknown }>(request);

        if (body.approve === true) {
            return json(response, 200, await app.commands.approvePlan(id, user));
        }

        await app.commands.setPlan(id, user, body.on);

        return json(response, 200, { ok: true });
    }

    if (third === "schedules" && fourth === undefined && method === "POST") {
        return json(response, 200, await app.commands.schedule(id, user, await readJson(request)));
    }

    if (
        third === "schedules" &&
        fourth !== undefined &&
        parts[4] === undefined &&
        method === "PUT"
    ) {
        return json(
            response,
            200,
            await app.commands.updateSchedule(id, user, fourth, await readJson(request)),
        );
    }

    if (
        third === "schedules" &&
        fourth !== undefined &&
        parts[4] === "pause" &&
        method === "POST"
    ) {
        const body = await readJson<{ paused?: unknown }>(request);

        return json(response, 200, await app.commands.pauseSchedule(id, user, fourth, body.paused));
    }

    if (
        third === "schedules" &&
        fourth !== undefined &&
        parts[4] === "cancel" &&
        method === "POST"
    ) {
        await app.commands.cancelSchedule(id, user, fourth);

        return json(response, 200, { ok: true });
    }

    if (third === "watch" && method === "POST") {
        const body = await readJson<{ pr?: unknown; stop?: unknown }>(request);

        if (body.stop === true) {
            await app.commands.unwatchPr(id, user);

            return json(response, 200, { ok: true });
        }

        return json(response, 200, await app.commands.watchPr(id, user, body.pr));
    }

    // Memory normally applies here. The owner's pending queue reviews all projects, but never adds or edits: `Memory`
    // checks who may use it, and what it may do with a lesson.
    const pendingMemory = third === "memory" && url.searchParams.get("pending") === "all";

    if (third === "memory" && fourth === undefined) {
        if (method === "GET") {
            return json(response, 200, await app.memory.view(id, user, pendingMemory));
        }

        if (method === "POST") {
            // Saving takes no queue: it would save a lesson as usual.
            if (pendingMemory) {
                throw new HttpError(400, "The pending queue only approves or discards lessons.");
            }

            return json(
                response,
                200,
                await app.memory.remember(id, user, await readJson(request)),
            );
        }
    }

    if (third === "memory" && fourth !== undefined && method === "POST") {
        const action = parts[4];
        const change =
            action === "remove" || action === "approve" || action === "discard"
                ? action
                : action === undefined
                  ? { text: (await readJson<{ text?: unknown }>(request)).text }
                  : undefined;

        // An approval says what the person saw: it holds only if that is still what waits.
        if (change === "approve") {
            const seen = await readJson<{ text?: unknown; forget?: unknown }>(request);

            return json(
                response,
                200,
                await app.memory.edit(
                    id,
                    user,
                    fourth,
                    change,
                    {
                        text: typeof seen.text === "string" ? seen.text : undefined,
                        forget: seen.forget === true,
                    },
                    pendingMemory,
                ),
            );
        }

        if (change !== undefined) {
            return json(
                response,
                200,
                await app.memory.edit(id, user, fourth, change, undefined, pendingMemory),
            );
        }
    }

    if (third === "goal" && method === "POST") {
        const body = await readJson<{ command?: unknown; clear?: unknown }>(request);

        if (body.clear === true) {
            await app.commands.clearGoal(id, user);
        } else {
            await app.commands.setGoal(id, user, body.command);
        }

        return json(response, 200, { ok: true });
    }

    if (third === "worktree" && method === "POST") {
        const body = await readJson<{ remove?: unknown; force?: unknown }>(request);

        if (body.remove !== true) {
            throw new HttpError(400, "Only removing a worktree is asked for here");
        }

        await app.commands.removeWorktree(id, user, body.force);

        return json(response, 200, { ok: true });
    }

    // Whether Pi trusts the session's project, which its own skills wait for; only the owner answers.
    if (third === "trust" && method === "GET") {
        return json(response, 200, app.projectTrust(id, user));
    }

    if (third === "trust" && method === "POST") {
        const body = await readJson<{ choice?: unknown }>(request);

        if (
            body.choice !== "trust" &&
            body.choice !== "trust-parent" &&
            body.choice !== "distrust"
        ) {
            throw new HttpError(400, "choice must be trust, trust-parent, or distrust");
        }

        return json(response, 200, app.setProjectTrust(id, user, body.choice));
    }

    if (third === "fork" && method === "POST") {
        return json(response, 200, await app.commands.fork(id, user, await readJson(request)));
    }

    if (third === "resend" && method === "POST") {
        return json(response, 200, await app.commands.resend(id, user, await readJson(request)));
    }

    if (third === "compact" && method === "POST") {
        const body = await readJson<{ instructions?: unknown }>(request);

        if (
            body.instructions !== undefined &&
            body.instructions !== null &&
            typeof body.instructions !== "string"
        ) {
            throw new HttpError(400, "instructions must be text");
        }

        await app.commands.compact(
            id,
            user,
            (body.instructions as string | null | undefined)?.trim() || undefined,
        );

        return json(response, 200, { ok: true });
    }

    if (third === "image" && fourth !== undefined && method === "GET") {
        const image = await app.transcripts.entryImage(id, Number(fourth), Number(parts[4] ?? 0));

        if (image === undefined || !ENTRY_IMAGE_TYPES.has(image.mimeType)) {
            throw new HttpError(404, "No such image");
        }

        // Stored entries never change.
        return send(response, 200, image.data, image.mimeType, {
            "cache-control": "private, max-age=31536000, immutable",
        });
    }

    // Show a path in the file manager of the machine the server runs on: the owner's, at that machine (`reveal.ts`).
    if (third === "reveal" && method === "POST") {
        app.requireSee(user, id);

        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner opens the server's file manager");
        }

        const body = await readJson<{ path?: unknown }>(request);

        if (typeof body.path !== "string" || body.path.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        await reveal(app.workspace.conversationPath(id, body.path));

        return json(response, 200, { ok: true });
    }

    if (third === "file" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        return serveImage(request, response, app.workspace.conversationFile(user, id, requested));
    }

    // A file of the session's folder as a download (a design's export): whom the file viewer lets read it, as it is.
    if (third === "download" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        // As the viewer's own route (`view`): reading a file whole takes the right to steer, not only to see.
        app.requireSteerIn(id, user);

        const file = app.workspace.readableFile(user, id, requested);
        const name = basename(typeof file === "string" ? file : file.path);
        const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        const headers = (size: number) => ({
            "content-type": "application/octet-stream",
            "content-length": size,
            "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
        });

        if (typeof file !== "string") {
            return withUploadBytes(file, async (bytes) => {
                response.writeHead(200, headers(bytes.length));
                await pipeline(Readable.from([bytes]), response);
            });
        }

        let handle: FileHandle;

        try {
            handle = await openNoFollow(file);
        } catch {
            throw new HttpError(404, "File not found");
        }

        try {
            const stats = await handle.stat();

            if (!stats.isFile()) {
                throw new HttpError(404, "File not found");
            }

            response.writeHead(200, headers(stats.size));

            await pipeline(handle.createReadStream({ autoClose: false }), response);
        } finally {
            await handle.close();
        }

        return;
    }

    if (third === "entry" && fourth !== undefined && method === "GET") {
        const entry = await app.transcripts.fullEntry(id, Number(fourth));

        if (entry === undefined) {
            throw new HttpError(404, "No such entry");
        }

        return json(response, 200, entry);
    }

    if (third === "export" && method === "GET") {
        const { filename, markdown } = await app.transcripts.exportMarkdown(id, user);

        return send(response, 200, markdown, "text/markdown; charset=utf-8", {
            "content-disposition": `attachment; filename="${filename}"`,
        });
    }

    if (third === "changes" && fourth === undefined && method === "GET") {
        return json(response, 200, await app.workspace.changes(id, user));
    }

    if (third === "changes" && fourth === "diff" && method === "GET") {
        return send(
            response,
            200,
            await app.workspace.changeDiff(id, user, url.searchParams.get("path") ?? ""),
            "text/plain; charset=utf-8",
        );
    }

    // What an artifact's page saved for this person (`artifact-state.ts`): anyone who sees the session keeps their own.
    if (third === "artifact-state" && fourth !== undefined && parts.length === 4) {
        if (method === "GET") {
            return json(
                response,
                200,
                await readState(app, id, user, fourth, url.searchParams.get("schema")),
            );
        }

        if (method === "POST") {
            return json(
                response,
                200,
                await writeState(app, id, user, fourth, await readJson(request)),
            );
        }
    }

    // Step 2 delegation plan confirmation (`POST /api/c/:id/delegation-plans/:planId/decide`): core auth + planHash check.
    if (
        third === "delegation-plans" &&
        fourth !== undefined &&
        parts[4] === "decide" &&
        parts.length === 5 &&
        method === "POST"
    ) {
        const body = await readJson<{
            decision?: unknown;
            planHash?: unknown;
            requestId?: unknown;
        }>(request);

        if (body.decision !== "approve" && body.decision !== "cancel") {
            throw new HttpError(400, 'decision must be "approve" or "cancel".');
        }

        if (body.planHash !== undefined && typeof body.planHash !== "string") {
            throw new HttpError(400, "planHash must be a string.");
        }

        if (body.requestId !== undefined && typeof body.requestId !== "string") {
            throw new HttpError(400, "requestId must be a string.");
        }

        const plan = await app.delegation.decidePlanFromWeb(id, user, fourth, {
            decision: body.decision,
            ...(body.planHash === undefined ? {} : { planHash: body.planHash }),
            ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
        });

        return json(response, 200, { ok: true, plan });
    }

    // A person's action on a surface Pi showed (`surfaces/act.ts`): core, so that session-invited guests can act too.
    if (
        third === "surfaces" &&
        fourth !== undefined &&
        parts[4] === "act" &&
        parts.length === 5 &&
        method === "POST"
    ) {
        return json(
            response,
            200,
            await actOnSurface(app, id, user, fourth, await readJson(request)),
        );
    }

    // Downloading one artifact version locally (native file, or ZIP with bundled local assets): anyone who sees the session.
    if (
        third === "artifacts" &&
        fourth !== undefined &&
        parts[4] === "download" &&
        parts.length === 5 &&
        (method === "GET" || method === "HEAD")
    ) {
        const raw = url.searchParams.get("version");
        const version = raw === null || raw === "latest" ? undefined : Number(raw);

        if (
            version !== undefined &&
            (!/^[1-9][0-9]*$/.test(raw!) || !Number.isSafeInteger(version))
        ) {
            throw new HttpError(400, "Version must be a positive integer.");
        }

        const file = await artifactDownload(app, id, fourth, version);

        return send(response, 200, file.bytes, file.contentType, {
            "content-disposition": file.disposition,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
        });
    }

    // Deleting an artifact with all its versions (`artifacts.ts`): anyone who sees the session and steers.
    if (
        third === "artifacts" &&
        fourth !== undefined &&
        parts.length === 4 &&
        method === "DELETE"
    ) {
        return json(response, 200, await deleteArtifact(app, id, user, fourth));
    }

    // An artifact published to anyone with its address: the shares of this session, and ending one.
    if (third === "shares" && fourth === undefined && method === "GET") {
        // The address others reach this server by, as webhooks give it: a tunnel's, when one is up.
        return json(response, 200, {
            shares: await app.shares.list(id, user),
            base: app.access?.url ?? null,
        });
    }

    if (third === "shares" && fourth === undefined && method === "POST") {
        return json(response, 200, await app.shares.create(id, user, await readJson(request)));
    }

    if (third === "shares" && fourth !== undefined && method === "POST") {
        await app.shares.revoke(user, id, fourth);

        return json(response, 200, { ok: true });
    }

    // The folder's files for `@` mentions. A browser that has the newest list says so with `since` and gets only
    // that; a whole list goes compressed when the browser takes it so.
    if (third === "files" && method === "GET") {
        const listing = await app.workspace.fileList(id, user);

        if (url.searchParams.get("since") === listing.version) {
            return json(response, 200, { version: listing.version, same: true });
        }

        if (!/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) {
            return send(response, 200, listing.json, "application/json");
        }

        return send(response, 200, await listing.gzipped(), "application/json", {
            "content-encoding": "gzip",
            vary: "accept-encoding",
        });
    }

    // Prompt templates and skills, for the message box's slash commands.
    if (third === "prompts" && method === "GET") {
        const templates = app.promptTemplates(id).map(({ name, description, argumentHint }) => ({
            name,
            description,
            ...(argumentHint === undefined ? {} : { argumentHint }),
        }));
        const skills = app.skillCommands(id).map(({ name, description }) => ({
            name: `skill:${name}`,
            description,
            argumentHint: "[what to do]",
            skill: true,
        }));

        return json(response, 200, [...templates, ...skills]);
    }

    if (third === "view" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        return json(response, 200, await app.workspace.viewFile(id, user, requested));
    }

    if (
        third === "changes" &&
        fourth === "revert" &&
        parts[4] === "preflight" &&
        method === "POST"
    ) {
        const body = await readJson<{ path?: unknown }>(request);

        if (typeof body.path !== "string" || body.path === "") {
            throw new HttpError(400, "path is required");
        }

        return json(response, 200, await app.workspace.preflightRemoteRevert(id, user, body.path));
    }

    if (third === "changes" && fourth === "revert" && parts[4] === undefined && method === "POST") {
        const body = await readJson<{ path?: unknown; confirm?: unknown }>(request);

        if (typeof body.path !== "string" || body.path === "") {
            throw new HttpError(400, "path is required");
        }

        await app.workspace.revertChange(id, user, body.path, body.confirm);

        return json(response, 200, { ok: true });
    }

    if (third === "branches" && fourth === undefined && method === "GET") {
        return json(response, 200, await app.workspace.branches(id, user));
    }

    if (
        third === "branch" &&
        fourth === "preflight" &&
        parts[4] === undefined &&
        method === "POST"
    ) {
        const body = (await readJson<{ name?: unknown }>(request)) ?? {};

        return json(
            response,
            200,
            await app.workspace.preflightRemoteSwitchBranch(id, user, body.name),
        );
    }

    if (third === "branch" && fourth === undefined && method === "POST") {
        return json(
            response,
            200,
            await app.workspace.switchBranch(id, user, (await readJson(request)) ?? {}),
        );
    }

    if (third === "shell" && fourth === undefined && method === "POST") {
        return json(response, 200, await app.shell.start(id, user, await readJson(request)));
    }

    if (third === "shell" && fourth !== undefined && parts[4] === "stop" && method === "POST") {
        await app.shell.stop(id, user, Number(fourth));

        return json(response, 200, { ok: true });
    }

    // A session's background commands, newest first, and what one of them prints as it runs: anyone who may see the
    // session watches them, also one who only watches. A look moves nothing: what Pi reads next stays as it is.
    if (third === "background" && fourth === undefined && method === "GET") {
        app.requireSee(user, id);

        return json(response, 200, {
            tasks: (await app.background.list(id)).map((item) => ({
                id: item.id,
                taskId: item.taskId,
                command: app.hidden.replace(item.command, id),
                cwd: item.cwd,
                status: item.status,
                // A heavy task that waits for its turn among the heavy tasks of this machine.
                queued: item.queued === true,
                outcome: outcome(item),
                code: item.code ?? null,
                notify: item.notify,
                startedAt: item.startedAt,
                endedAt: item.endedAt ?? null,
                // The module that started it, from its key (`antigravity:…`): the app opens that module's own view.
                source: /^([a-z][a-z0-9-]*):/.exec(item.key ?? "")?.[1] ?? null,
            })),
        });
    }

    if (third === "background" && fourth === "jobs" && parts.length === 4 && method === "GET") {
        return json(
            response,
            200,
            await readJobSupervision(app, id, user, url.searchParams.get("after") ?? undefined),
        );
    }

    // What a background task printed, from a byte on: `from` is where the last look ended, and `to` where this one did.
    if (
        third === "background" &&
        fourth !== undefined &&
        parts[4] === "output" &&
        method === "GET"
    ) {
        app.requireSee(user, id);
        const from = Number(url.searchParams.get("from"));
        const chars = Number(url.searchParams.get("chars"));
        const read = await app.background.output(id, fourth, {
            ...(url.searchParams.has("from") && Number.isFinite(from) ? { from } : {}),
            ...(Number.isFinite(chars) && chars > 0 ? { chars } : {}),
        });

        if (read === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        return json(response, 200, {
            text: read.text,
            from: read.from,
            to: read.to,
            skipped: read.skipped,
            item: {
                id: read.item.id,
                status: read.item.status,
                outcome: outcome(read.item),
                code: read.item.code ?? null,
                startedAt: read.item.startedAt,
                endedAt: read.item.endedAt ?? null,
            },
        });
    }

    // Running now's Stop for a command Pi runs in the background: anyone who may steer the session.
    if (
        third === "background" &&
        fourth !== undefined &&
        parts[4] === "stop" &&
        method === "POST"
    ) {
        app.requireSee(user, id);
        app.requireSteerIn(id, user);
        const item = await app.background.byTask(id, fourth);

        if (item === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        await app.background.stop(id, item.id, "person");

        return json(response, 200, { ok: true });
    }

    if (third === "history" && method === "GET") {
        return json(
            response,
            200,
            await app.transcripts.history(
                id,
                Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER),
            ),
        );
    }

    // Earlier entries of the active context, for a tab that got only the newest with its view (protocol 4).
    if (third === "context" && method === "GET") {
        const number = (name: string) => {
            const value = url.searchParams.get(name);

            return value === null ? undefined : Number(value);
        };

        const before = number("before");
        const rows = number("rows");
        const from = number("from");

        if (
            before === undefined ||
            ![before, rows ?? 1, from ?? 1].every(
                (value) => Number.isSafeInteger(value) && value > 0,
            )
        ) {
            throw new HttpError(
                400,
                "before (an entry id), and rows or from, if given, must be positive whole numbers",
            );
        }

        const room = await app.room(id);

        try {
            return json(response, 200, room.entriesBefore(before, { rows, from }));
        } finally {
            app.releaseRoom(room);
        }
    }

    // The people's messages, a page at a time, for extensions' outlines (`pocket.messages`).
    if (third === "messages" && method === "GET") {
        const before = url.searchParams.get("before");
        const limit = Number(url.searchParams.get("limit") ?? 50);

        if (
            (before !== null && !(Number.isSafeInteger(Number(before)) && Number(before) > 0)) ||
            !(Number.isSafeInteger(limit) && limit > 0 && limit <= 200)
        ) {
            throw new HttpError(
                400,
                "before is an entry id, and limit a whole number from 1 to 200, if given",
            );
        }

        const room = await app.room(id);

        try {
            const page = room.userMessages(before === null ? undefined : Number(before), limit);

            if (page === null) {
                throw new HttpError(409, "That page is gone: the session's context changed.");
            }

            return json(response, 200, page);
        } finally {
            app.releaseRoom(room);
        }
    }

    if (third === "upload" && method === "POST") {
        app.requireSteer(user);
        await app.conversation(id);

        const cwd = app.cwdOf(id);
        const scheme = app.workspaceScheme(cwd);
        const modelOnly = scheme === "ssh";
        const name = safeName(url.searchParams.get("name") ?? "upload");
        const declaredMime = uploadMime(name, request.headers["content-type"]);

        if (modelOnly) {
            requireSshModelImageWorkspace(app, id);
            app.requireSteerIn(id, user);

            if (user.role !== "owner" || user.sessions !== undefined) {
                throw new HttpError(403, "Only the owner can attach images in an SSH session.");
            }

            requireImageCapableModel(app, (await app.agentState(id))?.model);

            if (!IMAGE_TYPES.has(declaredMime)) {
                throw new HttpError(400, MODEL_IMAGE_TYPES_ERROR);
            }

            if (Number(request.headers["content-length"] ?? 0) > MAX_INLINE_IMAGE) {
                throw new HttpError(413, MODEL_IMAGE_SIZE_ERROR);
            }
        } else {
            if (Number(request.headers["content-length"] ?? 0) > MAX_UPLOAD) {
                throw new HttpError(413, "Files can be up to 50 MB");
            }

            // A remote session's machine cannot read a file stored on this one.
            app.workspace.requireLocal(id);
            app.requireSteerIn(id, user);
        }

        const limit = modelOnly ? MAX_INLINE_IMAGE : MAX_UPLOAD;
        // Unique, and never written over: pasted images all arrive as image.png, often at once.
        const upload = await createUpload(
            app,
            id,
            `${Date.now().toString(36)}-${randomUUID()}-${name}`,
            modelOnly ? { mode: "model-images", expectedCwd: cwd } : undefined,
        );
        const received = createHash("sha256");
        let size = 0;
        let attachment: Attachment;
        let sha256: string;
        let prepared: { mime: string; result: ModelImage } | undefined;

        try {
            for await (const chunk of request) {
                const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

                size += part.length;

                if (size > limit) {
                    throw new HttpError(
                        413,
                        modelOnly ? MODEL_IMAGE_SIZE_ERROR : "Files can be up to 50 MB",
                    );
                }

                received.update(part);
                await upload.handle.writeFile(part);
            }

            sha256 = received.digest("hex");

            if (modelOnly) {
                if (size === 0) {
                    throw new HttpError(400, "That image file is empty.");
                }

                try {
                    prepared = await prepareValidatedModelImage(
                        (use) => upload.withVerifiedBytes(size, sha256, use),
                        declaredMime,
                        size,
                    );
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw error;
                    }

                    throw new HttpError(
                        400,
                        `Could not prepare ${name} for the model: ${describe(error)}`,
                    );
                }
            }

            attachment = await upload.accept(
                user.id,
                { name, mime: prepared?.mime ?? declaredMime, size },
                sha256,
            );
        } catch (error) {
            if (error instanceof HttpError || request.complete) {
                throw error;
            }

            throw new HttpError(400, "The upload stopped before it finished");
        } finally {
            await upload.close();
        }

        const issued = {
            path: attachment.path,
            mime: attachment.mime,
            content: { size, sha256 },
        };

        if (prepared !== undefined) {
            cachePreparedModelImage(issued, prepared.result);
        } else {
            prepareModelImage(issued);
        }

        return json(response, 200, attachment);
    }

    if (third === "remote-upload" && fourth === undefined && method === "POST") {
        const confirm = url.searchParams.get("confirm") === "1";
        const expectedCwd = url.searchParams.get("cwd") ?? "";
        const expectedGeneration = url.searchParams.get("generation") ?? "";
        const originalName = url.searchParams.get("name") ?? "upload";
        const { signal, dispose } = disconnectSignal(request, response);
        let tornDown = false;

        const teardownIncompleteRequest = (): void => {
            if (tornDown || request.complete || request.destroyed) {
                return;
            }

            tornDown = true;
            request.pause();
            request.on("error", noop);

            if (signal.aborted || response.writableFinished || response.destroyed) {
                request.destroy();

                return;
            }

            if (!response.headersSent) {
                response.setHeader("connection", "close");
            }

            response.once("finish", () => {
                if (!request.complete && !request.destroyed) {
                    request.destroy();
                }
            });
        };

        try {
            const rawLength = request.headers["content-length"];
            let contentLength: number | undefined;

            if (rawLength !== undefined) {
                if (Array.isArray(rawLength) || !/^\d+$/.test(rawLength.trim())) {
                    throw new HttpError(400, "Invalid Content-Length header.");
                }

                const parsed = Number(rawLength.trim());

                if (!Number.isSafeInteger(parsed) || parsed < 0) {
                    throw new HttpError(400, "Invalid Content-Length header.");
                }

                contentLength = parsed;
            }

            const bytes = createCancellableRequestBody(request, signal);
            const result = await app.workspace.uploadRemoteFile(id, user, {
                confirm,
                expectedCwd,
                expectedGeneration,
                originalName,
                ...(contentLength === undefined ? {} : { contentLength }),
                bytes,
                signal,
            });

            return json(response, 200, result);
        } catch (error) {
            teardownIncompleteRequest();

            if (signal.aborted) {
                return;
            }

            throw error;
        } finally {
            dispose();
        }
    }

    throw new HttpError(404, "Unknown API route");
}
