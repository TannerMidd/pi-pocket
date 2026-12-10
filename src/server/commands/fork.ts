/**
 * Forks and resends (`Commands` hands these on): a new session from a session's history through one of Pi's replies,
 * or one of its messages sent again, edited or to another model, in a fork that ends just before it (`pocket.resend`).
 * A fork passes on only the uploads its history placed and the server still holds as they were.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
    type AgentChange,
    AgentDoc,
    type ConversationCreateOptions,
    type ConversationId,
    type Cursor,
    type EntryId,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { type DelegationRole, pruneForkRequestRefs, rawEntryText } from "../delegation.ts";
import type { StampPlan } from "../delegation-service.ts";
import {
    AuthorsDoc,
    ChatDoc,
    DeletedDoc,
    IssuedUploadsDoc,
    NotesDoc,
    PinsDoc,
    PlanDoc,
    RequestRefsDoc,
    SessionsDoc,
} from "../docs.ts";
import {
    ATTACHMENTS_HEADING,
    CONTEXT_BLOCK,
    extractUserHeader,
    FILE_BLOCK,
    isUserEntryKind,
    readInputStamp,
    splitAttachments,
} from "../entry-format.ts";
import { HttpError, optionalText } from "../errors.ts";
import { validatePeerOrigin } from "../peers/fence.ts";
import { type Resend, resendDraft, type resendTask, userContent } from "../resend.ts";
import { sameContent, uploadContent, type UploadContent } from "../upload-content.ts";
import { isModelOnlyUpload, requireImageCapableModel, uploadRefs } from "../upload-references.ts";
import type { MessagePrep } from "./message-prep.ts";
import type { RunQueue } from "./queue.ts";
import { MAX_TITLE, type Place, type SessionCommands } from "./sessions.ts";

const context = BACKGROUND_CONTEXT;

type ResendTask = ReturnType<typeof resendTask>;

/** An entry id from a request, or a 400. */
function entryIdOf(value: unknown): number {
    const id = Number(value);

    if (!Number.isInteger(id) || id < 0) {
        throw new HttpError(400, "entryId must be a message id");
    }

    return id;
}

/** A request's model, when it names one, must name a provider and a model id. */
export function checkModel(asked: { provider?: unknown; modelId?: unknown } | undefined): void {
    if (
        asked !== undefined &&
        (typeof asked !== "object" ||
            asked === null ||
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string")
    ) {
        throw new HttpError(400, "model must name a provider and a model id");
    }
}

export class Forks {
    readonly #app: PocketApp;
    readonly #sessions: SessionCommands;
    readonly #prep: MessagePrep;
    readonly #queue: RunQueue;
    readonly #resendTask: ResendTask;

    constructor(
        app: PocketApp,
        sessions: SessionCommands,
        prep: MessagePrep,
        queue: RunQueue,
        resendTask: ResendTask,
    ) {
        this.#app = app;
        this.#sessions = sessions;
        this.#prep = prep;
        this.#queue = queue;
        this.#resendTask = resendTask;
    }

    async fork(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        this.#requireForkable(id, user);

        if (request.entryId === undefined) {
            const latest = await this.#latestReply(id);

            return {
                id: await this.#branch(id, user, {
                    at: latest,
                    atIsAssistant: latest !== undefined,
                    label: "fork",
                    worktree: request.worktree === true,
                }),
            };
        }

        const entryId = entryIdOf(request.entryId);
        const entry = await this.#app.transcripts.visibleEntry(id, entryId);

        if (entry === undefined) {
            throw new HttpError(404, "No such message");
        }

        // A fork goes on from one of Pi's replies. One that called tools would leave the fork waiting for their results.
        const reply = entry.model?.[0];

        if (
            entry.kind !== "pi.assistant" ||
            (reply?.role === "assistant" && reply.stopReason === "toolUse")
        ) {
            throw new HttpError(400, "Fork from one of Pi's finished replies.");
        }

        return {
            id: await this.#branch(id, user, {
                at: entryId,
                atIsAssistant: true,
                label: "fork",
                worktree: request.worktree === true,
            }),
        };
    }

    /**
     * Send one of this session's messages again in a fork that ends just before it: edited (`text`), or as it was, maybe
     * to another model (`model`). The original stays as it is.
     */
    async resend(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; text?: unknown; model?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        const app = this.#app;

        this.#requireForkable(id, user);
        const entryId = entryIdOf(request.entryId);
        const rawEdited = optionalText(request.text, "text");
        const edited = rawEdited?.trim();
        const asked = request.model as { provider?: unknown; modelId?: unknown } | undefined;

        checkModel(asked);

        const entry = await app.transcripts.visibleEntry(id, entryId);

        if (entry === undefined || !isUserEntryKind(entry.kind)) {
            throw new HttpError(404, "No such message to Pi");
        }

        app.spend.check(user, id);
        const source = await app.agentState(id);
        const ref =
            asked === undefined
                ? source?.model
                : { provider: asked.provider as string, modelId: asked.modelId as string };
        const model =
            ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

        if (ref === undefined || model === undefined) {
            throw new HttpError(
                400,
                ref === undefined
                    ? "Pick a model first."
                    : `Unknown model ${ref.provider}/${ref.modelId}`,
            );
        }

        app.assertPeerOriginModelChangeAllowed(id, `${ref.provider}/${ref.modelId}`);

        const original = userContent(entry.model?.[0]);
        const isSsh = app.workspaceScheme(app.cwdOf(id)) === "ssh";
        const modelOnly = isModelOnlyUpload(entry) || (isSsh && original.images.length > 0);

        if (modelOnly && original.images.length > 0) {
            requireImageCapableModel(app, ref);
        }

        const originalStamp = readInputStamp(entry);
        const originalHeader = extractUserHeader(original.text, { stamp: originalStamp });
        const strippedOriginal = originalHeader.text;
        // Who sent it comes first, then the heading, whole or (from before 0.14.0) without its blank line.
        // Model-only and SSH entries carry no generated file lines, so literal attachment-heading text stays intact.
        const [written, files] =
            isModelOnlyUpload(entry) || isSsh
                ? [strippedOriginal, undefined]
                : splitAttachments(strippedOriginal);
        // An edit that changes nothing is the same as sending the message again.
        const edit =
            edited !== undefined && edited !== written.trim()
                ? app.hidden.replace(edited, id)
                : undefined;
        const images = model.input.includes("image") ? original.images : [];

        if (edit === "" && files === undefined && images.length === 0) {
            throw new HttpError(400, "Nothing to send");
        }

        const authoredId = (await app.harness.snapshot(AuthorsDoc, id, context))?.entries[
            String(entryId)
        ];
        const originalRef = (await app.harness.snapshot(RequestRefsDoc, id, context))?.items.find(
            (item) => item.entryId === entryId,
        );
        const author = originalRef?.by ?? authoredId ?? user.id;
        const droppedImages = !model.input.includes("image") ? original.images.length : 0;
        const rawParts = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
        const strippedExtraParts = Array.isArray(rawParts)
            ? (rawParts as { type?: unknown; text?: unknown }[]).filter(
                  (part, index) =>
                      index > 0 &&
                      part?.type === "text" &&
                      typeof part.text === "string" &&
                      (part.text.startsWith(FILE_BLOCK) || part.text.startsWith(CONTEXT_BLOCK)),
              )
            : [];
        const strippedFiles = strippedExtraParts.filter((part) =>
            String(part.text).startsWith(FILE_BLOCK),
        ).length;
        const strippedContext = strippedExtraParts.some((part) =>
            String(part.text).startsWith(CONTEXT_BLOCK),
        );
        const fileLineCount =
            files === undefined ? 0 : files.split("\n").filter((line) => line.trim() !== "").length;
        const allows = await this.#approvedUploads(id);
        const contentByRef: Record<string, UploadContent> = {};

        if (!isModelOnlyUpload(entry)) {
            for (const ref of new Set(uploadRefs(entry))) {
                const content = await allows(ref);

                if (content) {
                    contentByRef[ref] = content;
                }
            }
        }

        const refs = Object.keys(contentByRef);
        const attachmentCount =
            Math.max(refs.length, fileLineCount) +
            (edit === undefined ? strippedFiles + droppedImages : droppedImages);
        let text: string;
        let stampPlan: StampPlan;

        if (edit !== undefined) {
            // A genuine edit is new human text authored by the person submitting the edit.
            const fromPrefix = this.#prep.fromPrefix(user);
            const trimmed = rawEdited !== undefined && edited !== rawEdited;
            const redacted = edit !== edited;

            text = `${fromPrefix}${files === undefined ? edit : `${edit}${ATTACHMENTS_HEADING}${files}`}`;
            stampPlan =
                user.role === "owner" || user.role === "guest"
                    ? {
                          kind: "web",
                          by: user.id,
                          name: user.name,
                          role: user.role as DelegationRole,
                          serverFromPrefixLength: fromPrefix.length,
                          textLength: edit.length,
                          attachmentCount,
                          ...(redacted ? { redacted: true } : {}),
                          ...(trimmed ? { trimmed: true } : {}),
                          ...(strippedContext ? { omittedContext: true } : {}),
                      }
                    : { kind: "unstamped", serverFromPrefixLength: fromPrefix.length };
        } else {
            // Unchanged retry: separate permission to retry (`user.id`) from original authorship.
            // Only an entry with a verified `RequestRef` retains provenance; unverifiable historical
            // or extension inputs fail closed as unstamped.
            const rawFull = rawEntryText(entry) ?? original.text;

            if (originalRef !== undefined && originalRef.channel === "relay") {
                const origFromLen = originalStamp?.fromLen ?? 0;
                const rawAfterFrom = rawFull.slice(origFromLen);
                const relStart = originalRef.textStart - origFromLen;
                const relEnd = originalRef.textEnd - origFromLen;
                const origRefToken = `[ref: ${originalRef.ref}]`;
                const prefixBeforeBody =
                    relStart >= 0 && relStart <= rawAfterFrom.length
                        ? rawAfterFrom.slice(0, relStart)
                        : "";
                const refIdx = prefixBeforeBody.indexOf(origRefToken);

                if (
                    relStart >= 0 &&
                    relEnd >= relStart &&
                    relEnd <= rawAfterFrom.length &&
                    refIdx >= 0
                ) {
                    const origFromPrefix =
                        origFromLen > 0
                            ? rawFull.slice(0, origFromLen)
                            : this.#prep.fromPrefix({ name: originalRef.name });
                    const exactBody = rawAfterFrom.slice(relStart, relEnd);
                    const beforeRef = `${origFromPrefix}${prefixBeforeBody.slice(0, refIdx)}`;
                    const afterRefBeforeBody = prefixBeforeBody.slice(refIdx + origRefToken.length);
                    const afterBody = rawAfterFrom.slice(relEnd);

                    text = `${beforeRef}${afterRefBeforeBody}${exactBody}${afterBody}`;
                    stampPlan = {
                        kind: "relay",
                        actorBy: user.id,
                        by: originalRef.by,
                        name: originalRef.name,
                        role: originalRef.role,
                        connector: originalRef.connector ?? "relay",
                        serverFromPrefixLength: origFromPrefix.length,
                        beforeRef,
                        afterRefBeforeBody,
                        body: exactBody,
                        afterBody,
                        attachmentCount: originalRef.attachmentCount + droppedImages,
                        authoredAt: originalRef.at,
                        ...(originalRef.cut === true ? { cut: true } : {}),
                        ...(originalRef.redacted === true ? { redacted: true } : {}),
                        ...(originalRef.trimmed === true ? { trimmed: true } : {}),
                        ...(originalRef.normalized === true ? { normalized: true } : {}),
                    };
                } else {
                    const origFromPrefix =
                        originalHeader.from === undefined ? "" : `[from: ${originalHeader.from}] `;

                    text = `${origFromPrefix}${strippedOriginal}`;
                    stampPlan = {
                        kind: "unstamped",
                        serverFromPrefixLength: origFromPrefix.length,
                    };
                }
            } else if (
                originalRef !== undefined &&
                (originalRef.channel === "schedule" ||
                    originalRef.channel === "webhook" ||
                    originalRef.channel === "watch")
            ) {
                const origFromLen = originalStamp?.fromLen ?? 0;
                const rawAfterFrom = rawFull.slice(origFromLen);
                const relStart = originalRef.textStart - origFromLen;
                const relEnd = originalRef.textEnd - origFromLen;
                const origRefTag = `[ref: ${originalRef.ref}] `;
                const prefixBeforeBody =
                    relStart >= 0 && relStart <= rawAfterFrom.length
                        ? rawAfterFrom.slice(0, relStart)
                        : "";
                const refIdx = prefixBeforeBody.indexOf(origRefTag);

                if (
                    relStart >= 0 &&
                    relEnd >= relStart &&
                    relEnd <= rawAfterFrom.length &&
                    refIdx >= 0
                ) {
                    const origFromPrefix = origFromLen > 0 ? rawFull.slice(0, origFromLen) : "";
                    const exactBody = rawAfterFrom.slice(relStart, relEnd);
                    const beforeRef = `${origFromPrefix}${prefixBeforeBody.slice(0, refIdx)}`;
                    const afterRefBeforeBody = prefixBeforeBody.slice(refIdx + origRefTag.length);
                    const afterBody = rawAfterFrom.slice(relEnd);

                    text = `${beforeRef}${afterRefBeforeBody}${exactBody}${afterBody}`;
                    stampPlan = {
                        kind: "standing",
                        actorBy: user.id,
                        channel: originalRef.channel,
                        by: originalRef.by,
                        name: originalRef.name,
                        role: originalRef.role,
                        serverFromPrefixLength: origFromPrefix.length,
                        beforeRef,
                        afterRefBeforeBody,
                        body: exactBody,
                        afterBody,
                        authoredAt: originalRef.at,
                        ...(originalRef.redacted === true ? { redacted: true } : {}),
                        ...(originalRef.trimmed === true ? { trimmed: true } : {}),
                    };
                } else {
                    const origFromPrefix =
                        originalHeader.from === undefined ? "" : `[from: ${originalHeader.from}] `;

                    text = `${origFromPrefix}${strippedOriginal}`;
                    stampPlan = {
                        kind: "unstamped",
                        serverFromPrefixLength: origFromPrefix.length,
                    };
                }
            } else if (
                originalRef !== undefined &&
                originalRef.channel === "web" &&
                originalRef.textStart >= 0 &&
                originalRef.textEnd >= originalRef.textStart &&
                originalRef.textEnd <= rawFull.length
            ) {
                const exactBody = rawFull.slice(originalRef.textStart, originalRef.textEnd);
                const origFromPrefix = this.#prep.fromPrefix({ name: originalRef.name });
                const omittedContext = strippedContext || originalRef.omittedContext === true;

                text = `${origFromPrefix}${files === undefined ? exactBody : `${exactBody}${ATTACHMENTS_HEADING}${files}`}`;
                stampPlan = {
                    kind: "web",
                    actorBy: user.id,
                    by: originalRef.by,
                    name: originalRef.name,
                    role: originalRef.role,
                    serverFromPrefixLength: origFromPrefix.length,
                    textLength: exactBody.length,
                    attachmentCount: Math.max(originalRef.attachmentCount, attachmentCount),
                    authoredAt: originalRef.at,
                    ...(originalRef.cut === true ? { cut: true } : {}),
                    ...(originalRef.expanded === true ? { expanded: true } : {}),
                    ...(originalRef.redacted === true ? { redacted: true } : {}),
                    ...(originalRef.trimmed === true ? { trimmed: true } : {}),
                    ...(originalRef.normalized === true ? { normalized: true } : {}),
                    ...(omittedContext ? { omittedContext: true } : {}),
                };
            } else {
                // Fail closed: unverifiable historical or non-authoritative inputs never gain a ref
                // or inherit the resender's identity.
                const origFromPrefix =
                    originalHeader.from === undefined ? "" : `[from: ${originalHeader.from}] `;
                const body = written.trim();

                text = `${origFromPrefix}${files === undefined ? body : `${body}${ATTACHMENTS_HEADING}${files}`}`;
                stampPlan = { kind: "unstamped", serverFromPrefixLength: origFromPrefix.length };
            }
        }

        const resend: Resend = {
            text,
            ...(refs.length === 0 ? {} : { uploads: refs, uploadsApproved: true, contentByRef }),
            by: user.id,
            ...(images.length === 0 ? {} : { images: { entry: entryId as unknown as EntryId } }),
            stampPlan,
        };

        const previous = (
            await (
                await app.conversation(id)
            ).entries({ maxEntryId: (entryId - 1) as unknown as EntryId }, 1, undefined, context)
        ).items[0];
        const agent: AgentChange = {
            model: ref,
            thinkingLevel: clampThinkingLevel(
                model,
                (source?.thinkingLevel ?? "off") as ModelThinkingLevel,
            ),
        };
        const label = edit !== undefined ? "edit" : asked !== undefined ? model.name : "retry";
        const forked = await this.#branch(id, user, {
            at: previous?.id as unknown as number | undefined,
            atIsAssistant: previous?.kind === "pi.assistant",
            label,
            agent,
            worktree: request.worktree === true,
            resend,
        });
        const conversation = await app.conversation(forked);
        const grants = await this.resendGrants(forked, resend);
        const submissionId = await app.harness.commit(async (tx) => {
            const fork = (await tx.doc(SessionsDoc)).items[String(forked)];
            const draft = resendDraft(resend, images, grants, fork);

            if (app.delegation !== undefined) {
                const admitted = await app.delegation.admitInTx(
                    tx,
                    conversation,
                    draft,
                    stampPlan,
                    {
                        beforeAdmit: () => {
                            this.#queue.requireRequester(forked, user.id);
                        },
                        afterAdmit: () => {
                            this.#queue.requireRequester(forked, user.id);
                        },
                    },
                );

                return admitted.submissionId;
            }

            this.#queue.requireRequester(forked, user.id);
            const placed = await conversation.admit(tx, draft);

            this.#queue.requireRequester(forked, user.id);

            return placed;
        }, context);
        const whose =
            author === user.id
                ? "a message"
                : `${app.config.userById(author)?.name ?? "someone"}’s message`;
        const line =
            edit !== undefined
                ? "edited a message and sent it again"
                : asked !== undefined
                  ? `sent ${whose} again to ${model.name}`
                  : `sent ${whose} again`;

        await app.collab.activity(forked, user, line, false);
        const submission = (await app.harness.submission(submissionId, context))!;

        this.#prep.reportUnanswered(forked, submission.wait(context));

        return { id: forked };
    }

    /** A reply that called tools is not finished: a fork from it would wait for their results. */
    async #latestReply(id: ConversationId): Promise<number | undefined> {
        const conversation = await this.#app.conversation(id);
        let cursor: Cursor | undefined;

        do {
            const page = await conversation.entries({}, 64, cursor, context);

            for (const entry of page.items) {
                const reply = entry.model?.[0];

                if (
                    entry.kind === "pi.assistant" &&
                    !(reply?.role === "assistant" && reply.stopReason === "toolUse")
                ) {
                    return Number(entry.id);
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        return undefined;
    }

    /** Forks are new sessions: who may start one may fork, from a session they can see. */
    #requireForkable(id: ConversationId, user: User): void {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteerIn(id, user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions can be forked");
        }

        // The fork works in this session's folder: a remote one is the owner's to start sessions in.
        app.requireWorkspaceOwner(user, app.cwdOf(id));
        app.assertPeerOriginNoWorkspace(id, app.cwdOf(id));

        // A fork would carry PiP's tools and none of PiP: they act as PiP's person, which a fork is not.
        if (app.sessionMeta(id)?.pip !== undefined) {
            throw new HttpError(400, "PiP's conversation cannot be forked. Start fresh instead.");
        }
    }

    /**
     * Start a session from this one's history through entry `at`, or from none of it, named after this one with
     * `label`; in a git worktree of its own when asked.
     */
    async #branch(
        id: ConversationId,
        user: User,
        branch: {
            at: number | undefined;
            atIsAssistant?: boolean;
            label: string;
            agent?: AgentChange;
            worktree: boolean;
            resend?: Resend;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const meta = app.sessionMeta(id)!;
        const source = await app.agentState(id);
        const sourceTitle = meta.title ?? "New session";
        const title = `${sourceTitle} · ${branch.label}`.slice(0, MAX_TITLE);

        const sourceCwd = source?.cwd ?? meta.cwd;

        if (branch.worktree && app.workspaceScheme(sourceCwd) !== undefined) {
            throw new HttpError(400, "Remote workspaces do not support worktrees.");
        }

        return this.#sessions.inPlace(sourceCwd, branch.worktree, title, (place) =>
            this.#fork(id, user, { ...branch, title, sourceTitle, place }),
        );
    }

    async #approvedUploads(id: ConversationId) {
        const app = this.#app;
        const allows = app.workspace.uploadGrant(id);
        const own = String(id) + "/";
        const issued = (await app.harness.snapshot(IssuedUploadsDoc, id, context))?.files ?? {};

        return (ref: string) =>
            allows(
                ref,
                ref.startsWith(own) && Object.hasOwn(issued, ref.slice(own.length))
                    ? issued[ref.slice(own.length)]
                    : undefined,
            );
    }

    async resendGrants(id: ConversationId, resend: Resend): Promise<Set<string>> {
        const refs = new Set<string>();

        if (
            resend.uploadsApproved === true &&
            resend.contentByRef &&
            Array.isArray(resend.uploads)
        ) {
            const allows = this.#app.workspace.uploadGrant(id);

            for (const ref of new Set(resend.uploads)) {
                if (
                    typeof ref === "string" &&
                    sameContent(await allows(ref), uploadContent(resend.contentByRef[ref]))
                ) {
                    refs.add(ref);
                }
            }
        }

        return refs;
    }

    /** Only placed inputs in the durable branch through `at` can pass their uploads on. */
    async #forkUploads(
        id: ConversationId,
        at: number | undefined,
        resend?: Resend,
    ): Promise<Record<string, UploadContent>> {
        const app = this.#app;
        const inherited = app.sessionMeta(id)?.inheritedUploads;
        const refs = new Set<string>();

        if (
            at !== undefined &&
            (inherited?.length || existsSync(join(app.dataDir, "uploads", String(id))))
        ) {
            const source = await app.conversation(id);
            let cursor: Cursor | undefined;

            do {
                const page = await source.entries(
                    { maxEntryId: at as unknown as EntryId },
                    32,
                    cursor,
                    context,
                );

                for (const entry of page.items) {
                    if (isModelOnlyUpload(entry)) {
                        continue;
                    }

                    for (const ref of uploadRefs(entry)) {
                        refs.add(ref);
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined);
        }

        const content: Record<string, UploadContent> = {};

        if (refs.size === 0 && !resend?.uploads?.length) {
            return content;
        }

        const allowed = await this.#approvedUploads(id);

        for (const ref of new Set([...refs, ...(resend?.uploads ?? [])])) {
            const verified = await allowed(ref);

            if (verified && (refs.has(ref) || sameContent(verified, resend?.contentByRef?.[ref]))) {
                content[ref] = verified;
            }
        }

        return content;
    }

    /**
     * Make the fork in `place`. It starts its own chat, with the pins of messages it inherited; both sessions get an
     * activity line about it. With `resend`, the fork comes with the task that sends that message.
     */
    async #fork(
        id: ConversationId,
        user: User,
        fork: {
            at: number | undefined;
            atIsAssistant?: boolean;
            title: string;
            sourceTitle: string;
            agent?: AgentChange;
            place: Place;
            resend?: Resend;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const source = await app.agentState(id);
        const { at, title, place } = fork;
        const inheritedUploadContent = await this.#forkUploads(id, at, fork.resend);
        const agent: AgentChange = {
            ...fork.agent,
            ...(place.worktree === undefined ? {} : { cwd: place.cwd }),
        };
        const now = Date.now();
        // A new session rather than a fork gets plan mode and the notes by hand.
        const plan =
            at === undefined ? await app.harness.snapshot(PlanDoc, id, context) : undefined;
        const notes =
            at === undefined ? await app.harness.snapshot(NotesDoc, id, context) : undefined;

        const init: ConversationCreateOptions["init"] = async (tx, forked) => {
            // Removed while the fork was made: its uploads may be on their way out (`session-cleanup.ts`).
            if ((await tx.doc(DeletedDoc)).items[String(id)] !== undefined) {
                throw new HttpError(409, "That session was removed.");
            }

            this.#requireForkable(id, this.#queue.requireRequester(id, user.id));
            const sessions = await tx.doc(SessionsDoc);
            const parentOrigin = sessions.items[String(id)]?.peerOrigin ?? app.peerOriginOf(id);
            const stampedOrigin =
                parentOrigin === undefined ? undefined : validatePeerOrigin(parentOrigin);

            if (stampedOrigin !== undefined) {
                if (app.workspaceScheme(place.cwd) !== undefined) {
                    throw new HttpError(
                        403,
                        "Peer-origin sessions cannot use remote or sandbox workspaces.",
                    );
                }

                const forkedAgent = await tx.doc(AgentDoc, forked);

                if (forkedAgent.model !== undefined) {
                    app.assertPeerOriginModelAllowed(
                        stampedOrigin,
                        `${forkedAgent.model.provider}/${forkedAgent.model.modelId}`,
                    );
                }
            }

            sessions.items[String(forked)] = {
                cwd: place.cwd,
                title,
                createdAt: now,
                updatedAt: now,
                createdBy: user.id,
                ...(stampedOrigin === undefined ? {} : { peerOrigin: { ...stampedOrigin } }),
                forkedFrom: { id: Number(id), ...(at === undefined ? {} : { entryId: at }) },
                inheritedUploads: Object.keys(inheritedUploadContent),
                inheritedUploadContent,
                ...(place.worktree === undefined ? {} : { worktree: place.worktree }),
            };
            await app.memory.forked(tx, id, forked, title);

            if (fork.resend !== undefined) {
                await tx.createTask(this.#resendTask, fork.resend, {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: forked,
                });
            }

            if (at === undefined) {
                if (plan !== undefined) {
                    Object.assign(await tx.doc(PlanDoc, forked), structuredClone(plan));
                }

                if (notes !== undefined) {
                    Object.assign(await tx.doc(NotesDoc, forked), structuredClone(notes));
                }

                return;
            }

            // A fork copies its parent's documents. The chat is the parent's conversation, not this one's.
            const chat = await tx.doc(ChatDoc, forked);

            chat.messages.splice(0);
            const pins = await tx.doc(PinsDoc, forked);

            for (let index = pins.items.length - 1; index >= 0; index--) {
                const pin = pins.items[index]!;

                if (pin.entryId === undefined || pin.entryId > at) {
                    pins.items.splice(index, 1);
                }
            }

            // Authors of the parent's later messages did not take part here.
            const authors = await tx.doc(AuthorsDoc, forked);

            for (const entryId of Object.keys(authors.entries)) {
                if (Number(entryId) > at) {
                    delete authors.entries[entryId];
                }
            }

            // Prune copied RequestRefsDoc to entries at or before the fork point.
            const requestRefs = await tx.doc(RequestRefsDoc, forked);

            pruneForkRequestRefs(requestRefs, at, fork.atIsAssistant === true);
        };

        const ownership = { kind: "ownerless" } as const;

        if (
            at !== undefined &&
            (await app.harness.snapshot(DeletedDoc, context))?.items[String(id)] !== undefined
        ) {
            throw new HttpError(409, "That session was removed.");
        }

        const forked =
            at === undefined
                ? // Before the first message there is nothing to fork: a new session that runs like this one.
                  await app.harness.createConversation(
                      {
                          ownership,
                          agent: {
                              ...(source?.model === undefined ? {} : { model: source.model }),
                              ...(source?.thinkingLevel === undefined
                                  ? {}
                                  : { thinkingLevel: source.thinkingLevel }),
                              ...(source?.instructions === undefined
                                  ? {}
                                  : { instructions: source.instructions }),
                              cwd: place.cwd,
                              ...agent,
                          },
                          init,
                      },
                      context,
                  )
                : await (
                      await app.conversation(id)
                  )
                      .fork(at as unknown as EntryId, { ownership, agent, init }, context)
                      .catch(async (error: unknown) => {
                          if (
                              !(error instanceof HttpError) &&
                              (await app.harness.snapshot(DeletedDoc, context))?.items[
                                  String(id)
                              ] !== undefined
                          ) {
                              throw new HttpError(409, "That session was removed.");
                          }

                          throw error;
                      });
        const where =
            place.worktree === undefined
                ? ""
                : ` into a worktree on ${place.worktree.branch}${place.skipped.length === 0 ? "" : ` (${place.skipped.length} big new files were not copied)`}`;

        await app.collab.activity(
            forked.id,
            user,
            `forked this from “${fork.sourceTitle}”${where}`,
            false,
        );
        await app.collab.activity(id, user, `forked “${title}” from this session${where}`, false);

        return forked.id;
    }
}
