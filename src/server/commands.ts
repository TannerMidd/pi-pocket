/**
 * What people ask of Pi: start and rename sessions, send messages (steer or queue), stop, withdraw, and change the
 * model, thinking level, or folder of a conversation; compact or reset its context and set its instructions; fork it,
 * or send a message again; set plan mode, a goal, or scheduled messages; and remove a session's worktree. Every
 * command checks who may do it, and changes others should know about become activity lines in the session's chat.
 * `Commands` sends messages, configures a conversation, and sets plan mode itself; the rest is in `commands/`.
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    clampThinkingLevel,
    type ImageContent,
    type ModelThinkingLevel,
    type TextContent,
} from "@earendil-works/pi-ai";
import {
    AgentDoc,
    type CompactionResult,
    configure,
    type Conversation,
    type ConversationId,
    type InputSubmissionDraft,
    LiveDoc,
    type ModelRef,
    type SubmissionId,
    type SubmissionRecord,
    type Task,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { DelegationRole, ResolvedMessage } from "./delegation.ts";
import { type StampPlan, TypedDecisionFallbackError } from "./delegation-service.ts";
import { PlanDoc, type Schedule, SessionsDoc, SubagentsDoc } from "./docs.ts";
import { ATTACHMENTS_HEADING, type DelegationCardData, NOTE_ENTRY } from "./entry-format.ts";
import { describe, HttpError, optionalText } from "./errors.ts";
import {
    type Attachment,
    checkedUploads,
    MODEL_IMAGE_TYPES_ERROR,
    requireImageCapableModel,
    requireSshModelImagesTx,
    uploadInput,
} from "./upload-references.ts";
import { forModel, issuedModelImage } from "./model-images.ts";
import { homePath } from "./paths.ts";
import { isThinkingLevel, THINKING_LEVELS } from "./models.ts";
import { piGlobalSettings, rememberedLevel } from "./project-model.ts";
import { expandPromptTemplate, expandSkillCommand } from "./prompts.ts";
import { isPeerRunInTx } from "./peers/queue.ts";
import { clientKey, ownRequest, requestFor, requestPerson } from "./requests.ts";
import { type CanSteer, type Interrupt, interruptTask, resendTask } from "./resend.ts";
import { Automations } from "./commands/automations.ts";
import { checkModel, Forks } from "./commands/fork.ts";
import { attachmentLine, MessagePrep } from "./commands/message-prep.ts";
import { RunQueue } from "./commands/queue.ts";
import { type Place, SessionCommands } from "./commands/sessions.ts";
import {
    type Dismissal,
    type Followed,
    followFailureTask,
    type Hiding,
    SubagentFailures,
} from "./commands/subagent-failures.ts";

const context = BACKGROUND_CONTEXT;

export type { Attachment } from "./upload-references.ts";
export { dealtWith } from "./commands/subagent-failures.ts";

export interface SubmitRequest {
    text: string;
    attachments?: Attachment[];
    /**
     * `steer` joins the running work after its current tool round; `interrupt` stops the run at once (as Stop does) and
     * sends the message to the idle conversation; anything else queues a follow-up while busy.
     */
    mode?: "steer" | "followUp" | "interrupt";
    /** Client-generated, so a retried POST does not submit twice. */
    requestId: string;
    /** Send the files the message mentions with `@` along with it, so Pi need not read them first. */
    inlineFiles?: boolean;
    /**
     * PiP only: the session a passage quoted in the message came from (Ask PiP by a selection). PiP gets which session
     * it is, unseen by people (`CONTEXT_BLOCK`).
     */
    about?: { session: number };
}

/** Verified relay-owner text segments built by `Inbox.deliver` for atomic `[ref: mN]` stamping. */
export type RelaySubmitAuthority = {
    readonly connector: string;
    readonly beforeRef: string;
    readonly afterRefBeforeBody: string;
    readonly body: string;
    readonly afterBody: string;
    readonly attachmentCount: number;
    readonly cut?: true;
    readonly trimmed?: true;
    readonly normalized?: true;
};

/** Human-authored standing-instruction prefix for schedule, webhook, and repo-watch ref stamping. */
export type StandingSubmitAuthority = {
    readonly channel: "schedule" | "webhook" | "watch";
    readonly body: string;
    readonly afterBody: string;
    readonly authorBy?: string;
    readonly authorName?: string;
    readonly authorRole?: DelegationRole;
};

export type SubmitOptions = {
    /** Set `false` for non-human server/extension sends that use `via === undefined` (never stamp a ref). */
    readonly authoritative?: boolean;
    /** Present only for verified owner relay deliveries from `Inbox.deliver`. */
    readonly relayAuthority?: RelaySubmitAuthority;
    /** Present only for human-authored standing instructions (webhooks / non-Pi repo watches). */
    readonly standingAuthority?: StandingSubmitAuthority;
    /** Server-authored structured card metadata attached atomically to the admitted entry. */
    readonly delegationCard?: DelegationCardData;
    /** Follow-up provenance additions merged atomically into the target conversation's `DelegationDoc`. */
    readonly inheritedAdditions?: readonly ResolvedMessage[];
    /** When true, allocates the submission key under the server-reserved `p:` namespace (`requestFor`). */
    readonly serverRequest?: true;
    /**
     * Internal hook invoked inside the admitting `tx` when `draft.requestId` already exists in storage,
     * allowing atomic plan-decision callers to verify live authorization and distinguish idempotent
     * retries from fresh duplicate clicks without admitting a second submission.
     */
    readonly onExisting?: (tx: Tx, existing: SubmissionRecord) => Promise<void> | void;
};

/** The extension that makes plan mode block changes; without it, plan mode would do nothing. */
const PLAN_EXTENSION = "pocket-plan";
/** What Pi is told when someone approves its plan. */
const PLAN_APPROVED = "The plan is approved. Go ahead and carry it out.";
/** Longest handoff note for a new context, and longest instructions for Pi. */
const MAX_HANDOFF = 20_000;
const MAX_INSTRUCTIONS = 8000;

export class Commands {
    readonly #app: PocketApp;
    /**
     * Follows a person's message to a failed subagent to its end and settles the failure by it (`settle`): a task of the
     * parent's, beside its work, so a restart before the run ends still settles it, as the subagent's reports do Pi's
     * work. It finds the message by its request id, and never sends one (`followed`). Answered, the parent's activity
     * says who dealt with the failure. A message left in the queue by a run that failed ends it, settling nothing.
     * Defined in `commands/subagent-failures.ts` (`followFailureTask`).
     */
    readonly followTask: Task<Followed, { phase: "wait" }, null, object>;
    /** An Interrupt (`submit`, `moveQueued`): it stops the run it was made for, by that run's id. */
    readonly interruptTask: Task<Interrupt, { phase: "send" }, null, object>;

    readonly resendTask: ReturnType<typeof resendTask>;
    readonly #canSteer: CanSteer;
    readonly #sessions: SessionCommands;
    readonly #prep: MessagePrep;
    readonly #failures: SubagentFailures;
    readonly #queue: RunQueue;
    readonly #automations: Automations;
    readonly #forks: Forks;

    constructor(app: PocketApp) {
        this.#app = app;
        this.#canSteer = (id, by, peerScope) => app.canRunAsRequester(id, by, peerScope);
        this.resendTask = resendTask(
            (id, by) => app.steeringUser(id, by) !== undefined,
            (id, resend) => this.#forks.resendGrants(id, resend),
            (tx, conversation, draft, plan) =>
                app.delegation.admitInTx(tx, conversation, draft, plan),
        );
        this.interruptTask = interruptTask(
            async (run, context, allowed) => {
                const harness = this.#app.harness;
                const task = run as unknown as TaskId;
                const record = await harness.getTask(task, context);

                if (record === undefined || record.state.status === "terminal" || !allowed()) {
                    return;
                }

                await harness.abortTask(task, context);
                await harness.waitForTask(task, context);
            },
            this.#canSteer,
            (tx, id, expectedCwd) => requireSshModelImagesTx(app, tx, id, { expectedCwd }),
            (id, requestId) => {
                const person = requestPerson(requestId);

                return person?.peer !== true || app.spend.heldBack(id, person.userId) === undefined;
            },
            {
                admitStamped: (tx, conversation, draft, plan) =>
                    app.delegation.admitInTx(tx, conversation, draft, plan),
                rebind: (tx, conversation, draft) =>
                    app.delegation.rebindInTx(tx, conversation, draft),
                dropEntryRef: (tx, id, entry) => app.delegation.dropEntryRefInTx(tx, id, entry),
            },
        );
        this.followTask = followFailureTask(app);
        this.#sessions = new SessionCommands(app);
        this.#prep = new MessagePrep(app);
        this.#failures = new SubagentFailures(app, this.followTask);
        this.#queue = new RunQueue(app, this.#canSteer, this.interruptTask);
        this.#automations = new Automations(app);
        this.#forks = new Forks(app, this.#sessions, this.#prep, this.#queue, this.resendTask);
    }

    /** Start a session in a folder; with `worktree`, in a git worktree of its own made from that folder. */
    createSession(
        user: User,
        request: { cwd?: string; title?: string; worktree?: unknown },
        options: Parameters<SessionCommands["createSession"]>[2] = {},
    ): Promise<{ id: ConversationId }> {
        return this.#sessions.createSession(user, request, options);
    }

    /**
     * Run `create` with the folder a new session works in: `cwd`, or with `isolated` the matching folder in a new git
     * worktree of its own, discarded when `create` fails (`SessionCommands.inPlace`).
     */
    inPlace<T>(
        cwd: string,
        isolated: boolean,
        label: string,
        create: (place: Place) => Promise<T>,
    ): Promise<T> {
        return this.#sessions.inPlace(cwd, isolated, label, create);
    }

    /** Continue one of Pi's sessions from the terminal here (`pi-sessions.ts`). */
    continuePiSession(user: User, path: string): Promise<{ id: ConversationId }> {
        return this.#sessions.continuePiSession(user, path);
    }

    /** Remove a session's worktree folder; its branch stays. One with uncommitted changes stays too, unless `force`. */
    removeWorktree(id: ConversationId, user: User, force: unknown): Promise<void> {
        return this.#sessions.removeWorktree(id, user, force);
    }

    /** The model and thinking level a new session starts with now. */
    defaultModel(): { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } {
        return this.#sessions.defaultModel();
    }

    updateSession(
        id: ConversationId,
        user: User,
        patch: { title?: string; archived?: boolean },
    ): Promise<{ repeating: number }> {
        return this.#sessions.updateSession(id, user, patch);
    }

    /**
     * Send a message to Pi as `user`. With `via`, an assistant (PiP) sends it for them: it is marked as sent through it,
     * and is theirs to pay for and steer, but not their own words (`requestFor`). Only server code passes `via`.
     */
    async submit(
        id: ConversationId,
        user: User,
        request: SubmitRequest,
        via?: string,
        admission?: {
            beforeSubmit(): Promise<{ user: User; context: Context }>;
            afterSubmit(): void;
        },
        checkCurrent?: () => void,
        checkPolicy?: (tx: Tx) => Promise<void>,
        options?: SubmitOptions,
    ): Promise<{ submissionId: SubmissionId; requestId: string }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);

        // Report an unavailable workspace (e.g. provider extension turned off) as 409 before the workspace steering gate
        // fails closed as 403 when no provider is registered.
        const workspaceUnavailable =
            typeof app.workspaceUnavailable === "function" && typeof app.cwdOf === "function"
                ? app.workspaceUnavailable(app.cwdOf(id))
                : undefined;

        if (workspaceUnavailable !== undefined) {
            throw new HttpError(409, workspaceUnavailable);
        }

        app.requireSteerIn(id, user);
        user = this.#queue.requireRequester(id, user.id);
        await app.requireDriver(id, user);

        if (app.workspace?.hasRemoteMutationInFlight?.(id) === true) {
            throw new HttpError(
                409,
                "A remote Git change is already in progress here: wait for it to finish first.",
            );
        }

        // PiP turned off takes nothing, from its person either: it would run without its rules, and be compacted without
        // its own summary (`pip-compact.ts`). What else goes to it (reports, schedules, watches) waits meanwhile.
        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        const conversation = await app.conversation(id);
        const relayAuthority = options?.relayAuthority;
        const typed = request.text.trim();
        const trimmed = typed !== request.text;
        // `/skill:name request` sends the skill with the request; `/name arguments`, Pi's prompt template of that name.
        // Only direct human typing (`via === undefined`) triggers slash-command expansion.
        const expanded =
            via === undefined
                ? typed.startsWith("/skill:")
                    ? (expandSkillCommand(typed, app.skillCommands(id)) ?? typed)
                    : typed.startsWith("/")
                      ? (expandPromptTemplate(typed, app.promptTemplates(id)) ?? typed)
                      : typed
                : typed;
        const wasExpanded = expanded !== typed;
        // A value an extension hides (`host.hide`), pasted into the message, is never stored nor sent to the model.
        const text = app.hidden.replace(expanded, id);
        const redacted = text !== expanded;
        const attachments = await checkedUploads(app, id, {
            attachments: request.attachments ?? [],
        });
        const refs = attachments.map((file) => `${id}/${basename(file.path)}`);

        if (text === "" && attachments.length === 0) {
            throw new HttpError(400, "Nothing to send");
        }

        // Step 2: intercept exact typed `yes`/`approve`/`no`/`cancel` in the app when exactly one
        // pending delegation plan waits and this person is authorized to decide it. The plan state
        // transition, idempotency marker, and wake submission commit atomically in one transaction.
        if (
            app.delegation !== undefined &&
            via === undefined &&
            options?.authoritative !== false &&
            attachments.length === 0 &&
            request.about === undefined &&
            !wasExpanded &&
            request.mode !== "interrupt"
        ) {
            const candidate = await app.delegation.prepareTypedPlanDecision(
                id,
                user,
                typed,
                request.requestId,
            );

            if (candidate.kind === "replayed") {
                return this.submit(
                    id,
                    user,
                    {
                        text: candidate.wakeText,
                        requestId: request.requestId,
                        mode: request.mode ?? "followUp",
                    },
                    undefined,
                    admission,
                    checkCurrent,
                    checkPolicy,
                    { authoritative: false },
                );
            }

            if (candidate.kind === "decide") {
                let decidedNow = false;

                try {
                    const submitted = await this.submit(
                        id,
                        user,
                        {
                            text: candidate.wakeText,
                            requestId: request.requestId,
                            mode: request.mode ?? "followUp",
                        },
                        undefined,
                        admission,
                        checkCurrent,
                        async (tx) => {
                            await checkPolicy?.(tx);
                            const applied = await app.delegation.applyTypedPlanDecisionInTx(
                                tx,
                                id,
                                user,
                                {
                                    planId: candidate.planId,
                                    decision: candidate.decision,
                                    wakeText: candidate.wakeText,
                                    requestId: request.requestId,
                                },
                            );

                            decidedNow = applied.decidedNow;
                        },
                        { authoritative: false },
                    );

                    if (decidedNow) {
                        const verbPast =
                            candidate.decision === "approve" ? "approved" : "cancelled";

                        await app.collab.activity(
                            id,
                            user,
                            `${verbPast} delegation plan ${candidate.planId}`,
                        );
                    }

                    return submitted;
                } catch (error) {
                    if (error instanceof TypedDecisionFallbackError) {
                        if (error.expired) {
                            await app.delegation.expirePlans(id);
                        }
                    } else {
                        throw error;
                    }
                }
            }
        }

        const agent = await app.agentState(id);
        const model =
            agent?.model === undefined
                ? undefined
                : app.models.getModel(agent.model.provider, agent.model.modelId);

        if (model === undefined) {
            throw new HttpError(409, "Pick a model for this conversation first.");
        }

        const cwd = attachments.length > 0 ? app.cwdOf(id) : undefined;
        const scheme = cwd === undefined ? undefined : app.workspaceScheme(cwd);
        const modelOnly = scheme === "ssh";
        const submitUnsupportedModel =
            "The current model does not accept images. Switch to an image-capable model or remove the attached images.";

        if (scheme !== undefined && scheme !== "ssh") {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }

        if (modelOnly) {
            if (user.role !== "owner" || user.sessions !== undefined) {
                throw new HttpError(403, "Only the owner can attach images in an SSH session.");
            }

            requireImageCapableModel(app, agent?.model, submitUnsupportedModel);

            if (!attachments.every((file) => forModel(file.mime, file.size))) {
                throw new HttpError(400, MODEL_IMAGE_TYPES_ERROR);
            }
        }

        app.spend.check(user, id);

        // Most were made ready as they were uploaded (`model-images.ts`); the rest are made side by
        // side, in their order.
        const images = modelOnly
            ? attachments
            : model.input.includes("image")
              ? attachments.filter((file) => forModel(file.mime, file.size))
              : [];
        const made = await Promise.allSettled(images.map(issuedModelImage));

        if (modelOnly) {
            const failed = made.findIndex((result) => result.status === "rejected");

            if (failed !== -1) {
                const reason = (made[failed] as PromiseRejectedResult).reason;

                throw new HttpError(
                    400,
                    `Could not prepare ${images[failed]!.name} for the model: ${describe(reason)}`,
                );
            }
        }

        // What differs between a file and the image the model gets goes on the file's line.
        const notes = new Map<Attachment, string>();

        if (!modelOnly) {
            made.forEach((result, index) => {
                if (result.status === "fulfilled" && result.value.note !== undefined) {
                    notes.set(images[index]!, result.value.note);
                }
            });
        }

        const lines = modelOnly
            ? []
            : attachments.map((file) => {
                  const note = notes.get(file);
                  const line = attachmentLine(file);

                  return note === undefined ? line : `${line} ${note}`;
              });
        // The heading whole, with files alone too: what reads the message splits it there.
        const written =
            lines.length === 0 ? text : `${text}${ATTACHMENTS_HEADING}${lines.join("\n")}`;
        const fromPrefix = this.#prep.fromPrefix(user);
        const viaPrefix = via === undefined ? "" : `[via ${via}] `;
        const body = `${fromPrefix}${viaPrefix}${written}`;
        const about = this.#prep.aboutSession(id, user, request.about);
        const mentionCwd = request.inlineFiles === true ? app.cwdOf(id) : undefined;
        const mentionRemoteCwd =
            mentionCwd !== undefined && app.workspaceScheme(mentionCwd) !== undefined
                ? mentionCwd
                : undefined;
        const mentionProviderToken =
            mentionRemoteCwd === undefined
                ? undefined
                : app.workspaceProviderToken(mentionRemoteCwd);
        const mentionGeneration =
            mentionRemoteCwd === undefined ? undefined : app.workspaceGeneration(mentionRemoteCwd);
        const mentioned =
            request.inlineFiles === true && (via === undefined || mentionRemoteCwd === undefined)
                ? await this.#prep.mentionedFiles(id, user, typed, model.input.includes("image"))
                : [];

        // If remote `@` mention expansion returned file content, verify principal, cwd, provider
        // generation, and availability still hold before assembling or persisting the message.
        const remoteMentioned =
            mentionRemoteCwd !== undefined && mentioned.length > 0
                ? app.workspace.remoteReadCapabilities(id, user) !== undefined &&
                  app.cwdOf(id) === mentionRemoteCwd &&
                  app.workspaceProviderToken(mentionRemoteCwd) === mentionProviderToken &&
                  app.workspaceGeneration(mentionRemoteCwd) === mentionGeneration
                    ? mentioned
                    : []
                : mentioned;
        // A file's text that a message brings along hides what extensions hide (`host.hide`), as the message does.
        const parts: (TextContent | ImageContent)[] = [
            ...(body === "" && modelOnly ? [] : [{ type: "text" as const, text: body }]),
            ...remoteMentioned.map((part) =>
                part.type === "text" ? { ...part, text: app.hidden.replace(part.text, id) } : part,
            ),
            ...(about === undefined ? [] : [{ type: "text" as const, text: about }]),
        ];

        made.forEach((result, index) => {
            if (result.status === "fulfilled") {
                parts.push(result.value.image);
            } else {
                app.notice(
                    "warning",
                    `Could not attach ${images[index]!.name}: ${describe(result.reason)}`,
                    id,
                );
            }
        });

        let stampPlan: StampPlan;

        const standingAuthority = options?.standingAuthority;

        if (relayAuthority !== undefined && via !== undefined && user.role === "owner") {
            const safeBeforeRef = app.hidden.replace(relayAuthority.beforeRef, id);
            const safeAfterRefBeforeBody = app.hidden.replace(
                relayAuthority.afterRefBeforeBody,
                id,
            );
            const safeBody = app.hidden.replace(relayAuthority.body, id);
            const safeAfterBody = app.hidden.replace(relayAuthority.afterBody, id);
            const relayRedacted = safeBody !== relayAuthority.body;

            stampPlan = {
                kind: "relay",
                by: user.id,
                name: user.name,
                connector: relayAuthority.connector,
                serverFromPrefixLength: fromPrefix.length,
                beforeRef: `${fromPrefix}${viaPrefix}${safeBeforeRef}`,
                afterRefBeforeBody: safeAfterRefBeforeBody,
                body: safeBody,
                afterBody: safeAfterBody,
                attachmentCount: relayAuthority.attachmentCount,
                ...(relayAuthority.cut === true ? { cut: true } : {}),
                ...(relayRedacted ? { redacted: true } : {}),
                ...(relayAuthority.trimmed === true ? { trimmed: true } : {}),
                ...(relayAuthority.normalized === true ? { normalized: true } : {}),
            };
        } else if (
            standingAuthority !== undefined &&
            via !== undefined &&
            standingAuthority.body !== "" &&
            (user.role === "owner" || user.role === "guest")
        ) {
            const safeBody = app.hidden.replace(standingAuthority.body, id);
            const safeAfterBody = app.hidden.replace(standingAuthority.afterBody, id);

            stampPlan = {
                kind: "standing",
                channel: standingAuthority.channel,
                by: standingAuthority.authorBy ?? user.id,
                name: standingAuthority.authorName ?? user.name,
                role: standingAuthority.authorRole ?? (user.role as DelegationRole),
                serverFromPrefixLength: fromPrefix.length,
                beforeRef: fromPrefix,
                afterRefBeforeBody: viaPrefix,
                body: safeBody,
                afterBody: safeAfterBody,
                ...(safeBody !== standingAuthority.body ? { redacted: true } : {}),
            };
        } else if (
            via === undefined &&
            options?.authoritative !== false &&
            (user.role === "owner" || user.role === "guest")
        ) {
            stampPlan = {
                kind: "web",
                by: user.id,
                name: user.name,
                role: user.role as DelegationRole,
                serverFromPrefixLength: fromPrefix.length,
                textLength: text.length,
                attachmentCount: attachments.length + remoteMentioned.length,
                ...(wasExpanded ? { expanded: true } : {}),
                ...(redacted ? { redacted: true } : {}),
                ...(trimmed ? { trimmed: true } : {}),
                ...(about !== undefined ? { omittedContext: true } : {}),
            };
        } else {
            stampPlan = {
                kind: "unstamped",
                serverFromPrefixLength: fromPrefix.length,
            };
        }

        const content = parts.length === 1 && parts[0]!.type === "text" ? body : parts;
        const requestId =
            via === undefined && options?.serverRequest !== true
                ? ownRequest(user.id, clientKey(request.requestId))
                : requestFor(user.id, clientKey(request.requestId));
        // A failed subagent's failure as the person writes to it: what their message comes to settles it.
        const failure = await this.#failures.failureOf(id);

        // A retry of a request finds its first submission: it is no new message, and no event goes out for it again.
        // Only run a standalone pre-check commit when annotators or Interrupt need `known` before admission; otherwise
        // `#submitInput` checks `submissionByRequest` inside its own admission commit.
        const precheckKnown =
            app.pip.ownerOf(id) === undefined &&
            (app.turnNotes.hasAnnotators || (request.mode === "interrupt" && via === undefined));
        let known =
            precheckKnown &&
            (await app.harness.commit((tx) => tx.submissionByRequest(id, requestId), context)) !==
                undefined;
        let submitContext = context;

        // Human extension starts acquire a short policy lease after preparation. Its context checks policy again
        // when durable admission reaches the mutation line, not just before it joins the queue.
        if (admission !== undefined) {
            const accepted = await admission.beforeSubmit();

            user = accepted.user;
            submitContext = accepted.context;
        }

        // Only a person's own message interrupts, never one sent for them (`via`). The same durable handoff as a
        // queued message's Interrupt keeps everything waiting, before it stops the run. Admission releases its lease
        // once that handoff is stored, not while the task stops the run and puts the messages back.
        const draft = {
            type: "input" as const,
            content,
            ...uploadInput(refs, modelOnly ? { modelOnly: true } : undefined),
            whenBusy: request.mode === "steer" ? ("steer" as const) : ("followUp" as const),
            requestId,
        };
        const submitPolicy = modelOnly
            ? async (tx: Tx) => {
                  await checkPolicy?.(tx);
                  await requireSshModelImagesTx(app, tx, id, {
                      expectedCwd: cwd,
                      unsupportedModelMessage: submitUnsupportedModel,
                  });
              }
            : checkPolicy;

        const checkRemoteMention = () => {
            if (
                mentionRemoteCwd !== undefined &&
                remoteMentioned.length > 0 &&
                (app.workspace.remoteReadCapabilities(id, user) === undefined ||
                    app.cwdOf(id) !== mentionRemoteCwd ||
                    app.workspaceProviderToken(mentionRemoteCwd) !== mentionProviderToken ||
                    app.workspaceGeneration(mentionRemoteCwd) !== mentionGeneration)
            ) {
                throw new HttpError(409, "The remote workspace is currently unavailable.");
            }
        };

        const effectiveCheckCurrent =
            mentionRemoteCwd !== undefined && remoteMentioned.length > 0
                ? () => {
                      checkCurrent?.();
                      checkRemoteMention();
                  }
                : checkCurrent;

        if (request.mode === "interrupt" && via === undefined) {
            checkRemoteMention();
        }

        const admitted = await (
            request.mode === "interrupt" && via === undefined
                ? this.#queue.interrupt(
                      id,
                      { ...draft, stampPlan },
                      submitContext,
                      modelOnly ? cwd : undefined,
                  )
                : this.#submitInput(
                      conversation,
                      draft,
                      user,
                      via,
                      text,
                      known,
                      submitContext,
                      stampPlan,
                      effectiveCheckCurrent,
                      submitPolicy,
                      options?.delegationCard,
                      options?.inheritedAdditions,
                      options?.onExisting,
                  )
        ).finally(() => admission?.afterSubmit());
        let submissionId: SubmissionId;

        if ("task" in admitted) {
            if (admitted.started) {
                await app.collab.activity(id, user, "interrupted the run");
            }

            const { outcome } = (await app.harness.waitForTask(admitted.task, context)).state;
            const sent = await app.harness.commit(
                (tx) => tx.submissionByRequest(id, requestId),
                context,
            );

            if (sent === undefined) {
                throw new HttpError(
                    409,
                    outcome.status === "failed"
                        ? outcome.error.message
                        : "The Interrupt message could not be sent. Try again.",
                );
            }

            submissionId = sent.id;
        } else {
            submissionId = admitted.submissionId;

            if ("known" in admitted && admitted.known === true) {
                known = true;
            }
        }

        const submission = (await app.harness.submission(submissionId, context))!;

        app.collab.setTyping(id, user, null);
        // The title comes from the message as it was stored: without hidden values.
        const titled = app.hidden.replace(typed, id);

        await this.#prep.touched(id, titled, text === titled ? undefined : text, via !== undefined);
        this.#prep.reportUnanswered(id, submission.wait(context));

        if (failure !== undefined) {
            await this.#failures.followFailure(id, user, failure, requestId);
        }

        // For extensions (`host.on`): once for each message (two retries at once, too), never for PiP's conversation,
        // which is its person's alone.
        if (app.pip.ownerOf(id) === undefined && !known && this.#announce(submission.id)) {
            app.events.emit("message.sent", {
                conversationId: Number(id),
                by: user.id,
                submissionId: String(submission.id),
                text,
                ...(via === undefined ? {} : { via }),
            });
        }

        return { submissionId: submission.id, requestId };
    }

    /** A retry (`known`) asks no annotator again, and PiP's conversation gets no notes. */
    async #submitInput(
        conversation: Conversation,
        draft: InputSubmissionDraft & { requestId: string },
        user: User,
        via: string | undefined,
        text: string,
        known: boolean,
        submitContext: Context,
        stampPlan: StampPlan,
        checkCurrent?: () => void,
        checkPolicy?: (tx: Tx) => Promise<void>,
        delegationCard?: DelegationCardData,
        inheritedAdditions?: readonly ResolvedMessage[],
        onExisting?: (tx: Tx, existing: SubmissionRecord) => Promise<void> | void,
    ): Promise<{ submissionId: SubmissionId; known?: boolean }> {
        const app = this.#app;

        const check = () => {
            checkCurrent?.();
            submitContext.abortSignal?.throwIfAborted();
            app.spend.check(
                this.#queue.requireRequester(conversation.id, user.id),
                conversation.id,
            );
        };

        check();
        const delegationHooks =
            delegationCard === undefined &&
            inheritedAdditions === undefined &&
            onExisting === undefined
                ? undefined
                : {
                      ...(delegationCard === undefined ? {} : { delegationCard }),
                      ...(inheritedAdditions === undefined ? {} : { inheritedAdditions }),
                      ...(onExisting === undefined ? {} : { onExisting }),
                  };
        const noted =
            !known && app.pip.ownerOf(conversation.id) === undefined
                ? await app.turnNotes.submit(
                      conversation,
                      draft,
                      { by: user.id, ...(via === undefined ? {} : { via }), text, at: app.now() },
                      submitContext,
                      check,
                      checkPolicy,
                      stampPlan,
                      delegationHooks,
                  )
                : undefined;

        if (noted !== undefined) {
            return { submissionId: noted };
        }

        return app.harness.commit(async (tx) => {
            // Never steer a local input into an active peer-paid run at a postTools boundary;
            // queue it as a followUp so it executes cleanly in its own pure-local turn next.
            const effectiveDraft =
                draft.whenBusy === "steer" &&
                (await isPeerRunInTx(tx, (await tx.doc(LiveDoc, conversation.id)).run))
                    ? { ...draft, whenBusy: "followUp" as const }
                    : draft;

            if (app.delegation !== undefined) {
                const admitted = await app.delegation.admitInTx(
                    tx,
                    conversation,
                    effectiveDraft,
                    stampPlan,
                    {
                        beforeAdmit: async (innerTx) => {
                            await checkPolicy?.(innerTx);
                            check();
                        },
                        afterAdmit: check,
                        ...delegationHooks,
                    },
                );

                return { submissionId: admitted.submissionId, known: known || admitted.existed };
            }

            const existing = await tx.submissionByRequest(conversation.id, draft.requestId);

            if (existing !== undefined) {
                return { submissionId: existing.id, known: true };
            }

            await checkPolicy?.(tx);
            check();

            const id = await conversation.admit(tx, effectiveDraft);

            check();

            return { submissionId: id, known };
        }, submitContext);
    }

    /** Submissions `message.sent` went out for lately: a retry that raced its first try finds its id here. */
    readonly #announced = new Set<string>();

    /** Whether to send `message.sent` for a submission: once only, as far as this process knows. */
    #announce(submissionId: unknown): boolean {
        const key = String(submissionId);

        if (this.#announced.has(key)) {
            return false;
        }

        this.#announced.add(key);

        // The newest few hundred are enough: a retry comes within seconds.
        if (this.#announced.size > 500) {
            this.#announced.delete(this.#announced.values().next().value!);
        }

        return true;
    }

    /** A person dealt with a failed subagent (`id`, its conversation): seen or dismissed, it needs nobody now. */
    dismissSubagent(id: ConversationId, user: User, at: unknown): Promise<Dismissal> {
        return this.#failures.dismissSubagent(id, user, at);
    }

    /** A person hid a finished subagent from its parent's subagents bar, or showed it again. */
    hideSubagent(id: ConversationId, user: User, hidden: unknown, at: unknown): Promise<Hiding> {
        return this.#failures.hideSubagent(id, user, hidden, at);
    }

    /** A message to Pi as the model gets it: with more than one person on this server, it says who is talking. */
    messageText(user: Pick<User, "name">, text: string): string {
        return this.#prep.messageText(user, text);
    }

    /**
     * A line in the transcript about something a person did that Pi should know about, such as undoing a file's
     * changes. Pi gets it too, with its next message; while Pi works, it waits for a place in the conversation.
     */
    async note(id: ConversationId, user: User, text: string): Promise<void> {
        const conversation = await this.#app.conversation(id);
        const model = [
            {
                role: "user" as const,
                content: [{ type: "text" as const, text: `[note] ${user.name} ${text}` }],
                timestamp: Date.now(),
            },
        ];

        // The person's, as their messages are: Pi works for them from there.
        await conversation.submit(
            {
                type: "write",
                entry: { kind: NOTE_ENTRY, data: { text, by: user.id, name: user.name }, model },
                requestId: ownRequest(user.id, `note-${randomUUID()}`),
            },
            context,
        );
    }

    /**
     * Send the request of a run that waits for a provider's limit now, rather than at its time (`limit-gate.ts`): of
     * this conversation, or of its subagents. The request goes whether or not the limit has cleared: the provider
     * rejects it at no cost, or answers. Who may see and steer the session may. False: nothing there waits.
     */
    async retryLimit(id: ConversationId, user: User): Promise<boolean> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteerIn(id, user);

        let sent = app.limits.retryNow(Number(id));

        for (const wait of app.limits.waits()) {
            if (app.rootOf(wait.conversationId as unknown as ConversationId) === id) {
                sent = app.limits.retryNow(wait.conversationId) || sent;
            }
        }

        if (sent) {
            await app.collab.activity(id, user, "tried again without waiting for the limit");
        }

        return sent;
    }

    /**
     * Stop the run. Anyone who can steer may, even while someone else drives: stopping is the safe direction. With
     * `cause`, its lead session or the stall watch stops it (`RunQueue.abort`).
     */
    abort(
        id: ConversationId,
        user: User,
        cause?: { by: "lead" | "deadline"; note?: string },
    ): Promise<{ withdrawn: number }> {
        return this.#queue.abort(id, user, cause);
    }

    /** Drop revoked people's queued and held inputs before recovery resumes or revoked runs stop. */
    pruneQueued(
        ids: Iterable<ConversationId>,
        personId?: string,
        options?: { readonly live?: boolean },
    ): Promise<void> {
        return this.#queue.pruneQueued(ids, personId, options);
    }

    /** Send the messages a Stop held, in their order, each as it was queued. */
    sendHeld(id: ConversationId, user: User): Promise<number> {
        return this.#queue.sendHeld(id, user);
    }

    /** Take a held message away for good. Someone else's needs the right to drive, as in the queue. */
    dropHeld(id: ConversationId, user: User, key: string): Promise<void> {
        return this.#queue.dropHeld(id, user, key);
    }

    /** Take one's own held message back into the message box, as Edit does for a queued one. */
    editHeld(
        id: ConversationId,
        user: User,
        key: string,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        return this.#queue.editHeld(id, user, key);
    }

    /** Take back a queued message. Anyone may take back their own; someone else's needs the right to drive. */
    withdraw(id: ConversationId, user: User, submissionId: number): Promise<string> {
        return this.#queue.withdraw(id, user, submissionId);
    }

    editQueued(
        id: ConversationId,
        user: User,
        submissionId: number,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        return this.#queue.editQueued(id, user, submissionId);
    }

    /** Move a queued message to Steer or Queue, or send it now as an Interrupt. Only its sender may. */
    moveQueued(id: ConversationId, user: User, submissionId: number, mode: string): Promise<void> {
        return this.#queue.moveQueued(id, user, submissionId, mode);
    }

    async configure(
        id: ConversationId,
        user: User,
        request: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
            pipPanel?: boolean;
        },
        options: { signal?: AbortSignal } = {},
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (request.cwd !== undefined && app.workspace?.hasRemoteMutationInFlight?.(id) === true) {
            throw new HttpError(
                409,
                "A remote Git change is already in progress here: wait for it to finish first.",
            );
        }

        if (request.pipPanel === true && app.pip.ownerOf(id) !== user.id) {
            throw new HttpError(403, "Only your own PiP can use this control.");
        }

        const asked = request.model as { provider?: unknown; modelId?: unknown } | undefined;

        checkModel(asked);

        if (
            optionalText(request.thinkingLevel, "thinkingLevel") !== undefined &&
            !isThinkingLevel(request.thinkingLevel)
        ) {
            throw new HttpError(400, `thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
        }

        optionalText(request.cwd, "cwd");

        // Someone invited to one session sees files in its folder only: moving it would move what they see.
        if (request.cwd !== undefined && user.sessions !== undefined) {
            throw new HttpError(
                403,
                "You were invited to one session and cannot move it to another folder.",
            );
        }

        if (request.cwd !== undefined) {
            app.requireWorkspaceOwner(user, request.cwd);
            app.assertPeerOriginNoWorkspace(id, request.cwd);
        }

        const conversation = await app.conversation(id);
        const current = await app.agentState(id);
        const ref = request.model ?? current?.model;
        const model =
            ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

        if (request.model !== undefined && model === undefined) {
            throw new HttpError(
                400,
                `Unknown model ${request.model.provider}/${request.model.modelId}`,
            );
        }

        if (request.model !== undefined) {
            app.assertPeerOriginModelChangeAllowed(
                id,
                `${request.model.provider}/${request.model.modelId}`,
            );
        }

        // A model picked with no level takes the level Pi's TUI keeps for it; PiP's panel keeps its own.
        const remembered =
            request.model === undefined ||
            request.thinkingLevel !== undefined ||
            request.pipPanel === true
                ? undefined
                : rememberedLevel(
                      piGlobalSettings(app.defaultCwd),
                      request.model.provider,
                      request.model.modelId,
                  );
        const wanted = (request.thinkingLevel ??
            remembered ??
            current?.thinkingLevel ??
            "off") as ModelThinkingLevel;
        const thinkingLevel = model === undefined ? wanted : clampThinkingLevel(model, wanted);
        const currentCwd = current?.cwd ?? app.cwdOf(id);

        if (
            request.cwd !== undefined &&
            request.cwd !== currentCwd &&
            (app.isIsolatedWorkspace(currentCwd) ||
                app.isIsolatedWorkspace(request.cwd) ||
                app.isIsolatedConversation(id))
        ) {
            throw new HttpError(
                400,
                "Isolated sandbox sessions cannot be moved to another folder or workspace.",
            );
        }

        const cwd =
            request.cwd === undefined
                ? undefined
                : await app.resolveCwd(request.cwd, options.signal);

        if (cwd !== undefined) {
            app.assertPeerOriginNoWorkspace(id, cwd);
        }

        if (
            cwd !== undefined &&
            cwd !== currentCwd &&
            (app.isIsolatedWorkspace(currentCwd) ||
                app.isIsolatedWorkspace(cwd) ||
                app.isIsolatedConversation(id))
        ) {
            throw new HttpError(
                400,
                "Isolated sandbox sessions cannot be moved to another folder or workspace.",
            );
        }

        const change = {
            ...(request.model === undefined
                ? {}
                : { model: { provider: request.model.provider, modelId: request.model.modelId } }),
            thinkingLevel,
            ...(cwd === undefined ? {} : { cwd }),
        };

        if (request.pipPanel === true) {
            // Check and save together: a turn may have started while the picker was open.
            await app.harness.commit(async (tx) => {
                const live = await tx.doc(LiveDoc, id);

                if (live.run !== undefined || (live.compactions?.length ?? 0) > 0) {
                    throw new HttpError(409, "PiP is working. Change its model when it is idle.");
                }

                Object.assign(await tx.doc(AgentDoc, id), change);
            }, context);
        } else if (app.isPeerOriginConversation(id)) {
            // Recheck peer-origin workspace & stored model ceiling atomically in the commit that writes AgentDoc.
            await app.harness.commit(async (tx) => {
                const root = app.rootOf(id);
                const sessions = await tx.doc(SessionsDoc);
                const origin =
                    sessions.items[String(root)]?.peerOrigin ??
                    sessions.items[String(id)]?.peerOrigin;

                if (origin !== undefined) {
                    if (cwd !== undefined && app.workspaceScheme(cwd) !== undefined) {
                        throw new HttpError(
                            403,
                            "Peer-origin sessions cannot use remote or sandbox workspaces.",
                        );
                    }

                    if (change.model !== undefined) {
                        app.assertPeerOriginModelAllowed(
                            origin,
                            `${change.model.provider}/${change.model.modelId}`,
                        );
                    }
                }

                await configure(tx, id, change);

                if (cwd !== undefined) {
                    const meta = sessions.items[String(id)];

                    if (meta !== undefined) {
                        meta.cwd = cwd;
                    }
                }
            }, context);
        } else {
            await conversation.configure(change, context);

            if (cwd !== undefined && app.sessionMeta(id) !== undefined) {
                await app.harness.commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta !== undefined) {
                        meta.cwd = cwd;
                    }
                }, context);
            }
        }

        if (cwd !== undefined && cwd !== current?.cwd) {
            app.workspace.invalidateRemoteForConversation(id, current?.cwd);
        }

        if (ref !== undefined && request.pipPanel !== true) {
            app.config.lastModel = { provider: ref.provider, modelId: ref.modelId, thinkingLevel };
        }

        const changes: string[] = [];
        const modelChanged =
            request.model !== undefined &&
            (request.model.provider !== current?.model?.provider ||
                request.model.modelId !== current?.model?.modelId);

        if (modelChanged) {
            changes.push(`switched the model to ${model?.name ?? request.model!.modelId}`);
        }

        if (
            request.thinkingLevel !== undefined &&
            thinkingLevel !== (current?.thinkingLevel ?? "off")
        ) {
            changes.push(`set thinking to ${thinkingLevel}`);
        }

        if (cwd !== undefined && cwd !== current?.cwd) {
            changes.push(`moved the session to ${homePath(cwd)}`);
        }

        if (changes.length > 0) {
            await app.collab.activity(id, user, changes.join(" and "));
        }
    }

    /** Start a new context: Pi no longer sees what came before, though everyone still can. An optional note carries over. */
    async reset(id: ConversationId, user: User, note: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const handoff = optionalText(note, "note")?.trim() || undefined;

        if (handoff !== undefined && handoff.length > MAX_HANDOFF) {
            throw new HttpError(413, `Handoff notes are limited to ${MAX_HANDOFF} characters`);
        }

        await (await app.conversation(id)).reset(handoff, context);
        await app.collab.activity(
            id,
            user,
            handoff === undefined
                ? "started a new context"
                : "started a new context with a handoff note",
        );
    }

    /**
     * Set what Pi is told in every request of a session, after its own system prompt: ground rules everyone here shares.
     * Empty text clears them. Subagents keep theirs: they say who the subagent is.
     */
    async setInstructions(id: ConversationId, user: User, text: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions have instructions for Pi");
        }

        const instructions = (optionalText(text, "instructions") ?? "").trim();

        if (instructions.length > MAX_INSTRUCTIONS) {
            throw new HttpError(413, `Instructions are limited to ${MAX_INSTRUCTIONS} characters`);
        }

        const before = (await app.agentState(id))?.instructions ?? "";

        if (instructions === before) {
            return;
        }

        await (
            await app.conversation(id)
        ).configure({ instructions: instructions === "" ? null : instructions }, context);
        await app.collab.activity(
            id,
            user,
            instructions === ""
                ? "cleared the instructions for Pi"
                : "changed the instructions for Pi",
        );
    }

    /** Turn plan mode on or off: while it is on, Pi reads and proposes a plan, and anything that changes something is blocked. */
    async setPlan(id: ConversationId, user: User, on: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (typeof on !== "boolean") {
            throw new HttpError(400, "on must be true or false");
        }

        this.#requireSession(id);

        if (on && !app.loader.extensionNames().includes(PLAN_EXTENSION)) {
            throw new HttpError(409, "Plan mode is turned off in Extensions.");
        }

        if (await this.#switchPlan(id, user, on)) {
            await app.collab.activity(
                id,
                user,
                on ? "turned on plan mode" : "turned off plan mode",
            );
        }
    }

    /** Approve Pi's plan: plan mode goes off, and Pi is told to carry the plan out. */
    async approvePlan(id: ConversationId, user: User): Promise<{ submissionId: SubmissionId }> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        this.#requireSession(id);

        if (!(await this.#switchPlan(id, user, false))) {
            throw new HttpError(409, "Plan mode is not on.");
        }

        await app.collab.activity(id, user, "approved the plan");

        return this.submit(
            id,
            user,
            { text: PLAN_APPROVED, requestId: randomUUID() },
            undefined,
            undefined,
            undefined,
            undefined,
            { authoritative: false },
        );
    }

    /** Plan mode is set for a whole session, not for one of its subagents. */
    #requireSession(id: ConversationId): void {
        if (this.#app.parentOf(id) !== undefined) {
            throw new HttpError(
                400,
                "Plan mode is set for the whole session, in its main conversation.",
            );
        }
    }

    /** Set plan mode for a session and the subagents under it; true when that changed it. */
    #switchPlan(id: ConversationId, user: User, on: boolean): Promise<boolean> {
        return this.#app.harness.commit(async (tx) => {
            if ((await tx.doc(PlanDoc, id)).on === on) {
                return false;
            }

            // Subagents follow their session: one already at work stops changing things too.
            const conversations = [id];

            for (let index = 0; index < conversations.length; index++) {
                for (const agent of Object.values(
                    (await tx.doc(SubagentsDoc, conversations[index]!)).agents,
                )) {
                    conversations.push(agent.conversationId);
                }
            }

            const at = Date.now();

            for (const each of conversations) {
                Object.assign(await tx.doc(PlanDoc, each), { on, by: user.id, at });
            }

            return true;
        }, context);
    }

    /** Set up a message to Pi for later, or on repeat: `when` is when, then what it says (`in 2h check the deploy`). */
    schedule(
        id: ConversationId,
        user: User,
        request: Parameters<Automations["schedule"]>[2],
    ): Promise<Schedule> {
        return this.#automations.schedule(id, user, request);
    }

    /** Change a scheduled message: its text, and when it goes out. */
    updateSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        request: Parameters<Automations["updateSchedule"]>[3],
    ): Promise<Schedule> {
        return this.#automations.updateSchedule(id, user, scheduleId, request);
    }

    /** Pause a scheduled message, or resume it: paused, it sends nothing until someone resumes it. */
    pauseSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        paused: unknown,
    ): Promise<Schedule> {
        return this.#automations.pauseSchedule(id, user, scheduleId, paused);
    }

    cancelSchedule(id: ConversationId, user: User, scheduleId: string): Promise<void> {
        return this.#automations.cancelSchedule(id, user, scheduleId);
    }

    /** Watch the session's pull request (its branch's, or `pr`): Pi hears of failed checks, conflicts, and reviews. */
    watchPr(id: ConversationId, user: User, pr: unknown): Promise<{ number: number }> {
        return this.#automations.watchPr(id, user, pr);
    }

    /** Stop watching the session's pull request, or clear a watch that ended. */
    unwatchPr(id: ConversationId, user: User): Promise<void> {
        return this.#automations.unwatchPr(id, user);
    }

    /** The webhooks and repository watches a person may manage, and the server's public address. */
    hooks(user: User): ReturnType<Automations["hooks"]> {
        return this.#automations.hooks(user);
    }

    /** Make a webhook that messages a session (or PiP) for this person. */
    addHook(
        user: User,
        body: Parameters<Automations["addHook"]>[1],
    ): ReturnType<Automations["addHook"]> {
        return this.#automations.addHook(user, body);
    }

    removeHook(user: User, hookId: string): Promise<void> {
        return this.#automations.removeHook(user, hookId);
    }

    /** Pi keeps working until `command` passes, checked after each of its answers. */
    setGoal(id: ConversationId, user: User, command: unknown): Promise<void> {
        return this.#automations.setGoal(id, user, command);
    }

    /** Drop the goal: Pi stops checking. Anyone who can steer may, as with stopping a run. */
    clearGoal(id: ConversationId, user: User): Promise<void> {
        return this.#automations.clearGoal(id, user);
    }

    /** Start a session from this one's history through one of Pi's finished replies (`commands/fork.ts`). */
    fork(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        return this.#forks.fork(id, user, request);
    }

    /**
     * Send one of this session's messages again in a fork that ends just before it: edited (`text`), or as it was, maybe
     * to another model (`model`). The original stays as it is.
     */
    resend(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; text?: unknown; model?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        return this.#forks.resend(id, user, request);
    }

    async compact(id: ConversationId, user: User, instructions: string | undefined): Promise<void> {
        await this.mayCompact(id, user);
        const conversation = await this.#app.conversation(id);
        const taskId = await conversation.compact(instructions, context);

        await this.compacting(id, user, taskId, "started compacting the context");
    }

    /**
     * The checks of a compaction for `user`, a person's or an extension's (`extension-compaction.ts`, in its commit
     * `tx`): they see the session and may drive it, PiP is on for PiP's own, and a summary fits the spend limit.
     */
    async mayCompact(id: ConversationId, user: User, tx?: Tx): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user, tx);

        // PiP's summaries are its own, written by its extension's hook with outside text left out: while PiP is off,
        // there is no hook, and Pi Durable's summary would read what came from outside as it is.
        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        // Compacting asks the model for a summary, which costs like any other request.
        app.spend.check(user, id);
    }

    /** Tell the session that compaction `taskId` started (`activity`, as `user`'s chat line), and later how it ended. */
    async compacting(
        id: ConversationId,
        user: User,
        taskId: TaskId<CompactionResult>,
        activity: string,
    ): Promise<void> {
        const app = this.#app;
        const pip = app.pip.ownerOf(id) !== undefined;
        const done = pip ? "PiP's context compacted." : "Compacted.";

        app.notice("info", pip ? "Compacting PiP's context…" : "Compacting…", id);
        await app.collab.activity(id, user, activity, false);
        void app.harness.waitForTask(taskId, context).then(
            (receipt) => {
                const outcome = receipt.state.outcome;

                if (outcome.status === "completed") {
                    const { entryId, submissionId } = outcome.result;
                    // PiP's own summary could not be written: it declined, rather than let Pi Durable write one.
                    const failed = pip ? app.pipCompaction.failure(Number(taskId)) : undefined;

                    if (failed !== undefined) {
                        app.notice("error", `PiP's context was not compacted: ${failed}`, id);
                    } else {
                        app.notice(
                            "info",
                            entryId === undefined && submissionId === undefined
                                ? "Nothing to compact: the context fits in the recent window."
                                : done,
                            id,
                        );
                    }
                } else if (outcome.status === "aborted") {
                    app.notice("info", "Compaction aborted.", id);
                } else {
                    const why = "error" in outcome ? outcome.error?.message : undefined;

                    app.notice("error", `Compaction ${outcome.status}${why ? `: ${why}` : ""}`, id);
                }
            },
            (error: unknown) => app.notice("error", describe(error), id),
        );
    }
}
