/**
 * What people ask of Pi: start and rename sessions, send messages (steer or queue), stop, withdraw, and change the
 * model, thinking level, or folder of a conversation; compact or reset its context and set its instructions; fork it,
 * or send a message again; set plan mode, a goal, or scheduled messages; and remove a session's worktree. Every
 * command checks who may do it, and changes others should know about become activity lines in the session's chat.
 * `Commands` sends messages, configures a conversation, and sets plan mode itself; the rest is in `commands/`.
 */
import { createHash, randomUUID } from "node:crypto";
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
    ResetEntry,
    type SubmissionId,
    type Task,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { PlanDoc, PlanDraftDoc, type Schedule, SessionsDoc, SubagentsDoc } from "./docs.ts";
import {
    ATTACHMENTS_HEADING,
    NOTE_ENTRY,
    WIDGET_SEND_ENTRY,
    type WidgetSendData,
    widgetSendTag,
} from "./entry-format.ts";
import { describe, HttpError, optionalText } from "./errors.ts";
import { type Attachment, checkedUploads, uploadInput } from "./upload-references.ts";
import type { WorktreePreviewView } from "./worktree-storage.ts";
import type { Worktree } from "./worktrees.ts";
import { forModel, issuedModelImage } from "./model-images.ts";
import { homePath } from "./paths.ts";
import { isThinkingLevel, THINKING_LEVELS } from "./models.ts";
import { piGlobalSettings, rememberedLevel } from "./project-model.ts";
import { folders } from "./folders.ts";
import { expandPromptTemplate } from "./prompts.ts";
import { clientKey, ownRequest, requestFor } from "./requests.ts";
import { afterStops, type CanSteer, type Interrupt, interruptTask, resendTask } from "./resend.ts";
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
        this.#canSteer = (id, by) => app.steeringUser(id, by) !== undefined;
        this.resendTask = resendTask(this.#canSteer, (id, resend) =>
            this.#forks.resendGrants(id, resend),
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
            (tx, id, behindInterrupts) => this.#queue.gate(tx, id, behindInterrupts),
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

    /** Start a worktree session that the person can cancel (`SessionCommands.createCancellable`). */
    createCancellable(
        ...args: Parameters<SessionCommands["createCancellable"]>
    ): Promise<{ id: ConversationId }> {
        return this.#sessions.createCancellable(...args);
    }

    cancelStart(user: User, key: string): boolean {
        return this.#sessions.cancelStart(user, key);
    }

    /**
     * Run `create` with the folder a new session works in: `cwd` itself, or, when `isolated`, the matching folder in a
     * new git worktree of its own, discarded when `create` fails (`SessionCommands.inPlace`).
     */
    inPlace<T>(
        cwd: string,
        isolated: boolean,
        label: string,
        create: (place: Place) => Promise<T>,
        options?: { isOwner?: boolean; signal?: AbortSignal },
    ): Promise<T> {
        return this.#sessions.inPlace(cwd, isolated, label, create, options);
    }

    previewWorktree(user: User, cwd?: string, signal?: AbortSignal): Promise<WorktreePreviewView> {
        return this.#sessions.previewWorktree(user, cwd, signal);
    }

    previewConversationWorktree(
        id: ConversationId,
        user: User,
        signal?: AbortSignal,
    ): Promise<WorktreePreviewView> {
        return this.#sessions.previewConversationWorktree(id, user, signal);
    }

    /** Continue one of Pi's sessions from the terminal here (`pi-sessions.ts`). */
    continuePiSession(user: User, path: string): Promise<{ id: ConversationId }> {
        return this.#sessions.continuePiSession(user, path);
    }

    isWorktreeInFlight(
        worktree: Worktree,
        options?: { ignoreSelfRemoving?: string },
    ): "removing" | "moving" | "placing" | undefined {
        return this.#sessions.isWorktreeInFlight(worktree, options);
    }

    /** Remove a session's worktree folder; its branch stays. One with uncommitted changes stays too, unless `force`. */
    removeWorktree(
        id: ConversationId,
        user: User,
        force: unknown,
        options?: Parameters<SessionCommands["removeWorktree"]>[3],
    ): Promise<void> {
        return this.#sessions.removeWorktree(id, user, force, options);
    }

    releaseCompletedWorktree(
        id: ConversationId,
        worktree: Worktree,
        options: Parameters<SessionCommands["releaseCompletedWorktree"]>[2],
    ): ReturnType<SessionCommands["releaseCompletedWorktree"]> {
        return this.#sessions.releaseCompletedWorktree(id, worktree, options);
    }

    closeRemovedWorktree(id: ConversationId, worktree: Worktree, token: string): Promise<void> {
        return this.#sessions.closeRemovedWorktree(id, worktree, token);
    }

    /** Run `remove` as the one removal of `worktree` (`SessionCommands.whileRemoving`). */
    whileRemoving<T>(
        worktree: Worktree,
        remove: () => Promise<T>,
        options?: { again?: boolean },
    ): Promise<T> {
        return this.#sessions.whileRemoving(worktree, remove, options);
    }

    /** At start: undo the worktrees that a stop left half made (`SessionCommands.recoverWorktrees`). */
    get stopping(): boolean {
        return this.#sessions.stopping;
    }

    removalsSettled(): Promise<void> {
        return this.#sessions.removalsSettled();
    }

    regainWorktree(id: ConversationId): Promise<void> {
        return this.#sessions.regainWorktree(id);
    }

    recoverWorktrees(): Promise<void> {
        return this.#sessions.recoverWorktrees();
    }

    /** Go on with the removal of a released worktree that began (`SessionCommands.continueWorktreeRelease`). */
    continueWorktreeRelease(
        ...args: Parameters<SessionCommands["continueWorktreeRelease"]>
    ): ReturnType<SessionCommands["continueWorktreeRelease"]> {
        return this.#sessions.continueWorktreeRelease(...args);
    }

    /** At start: finish the worktree removals that a stop cut off (`SessionCommands.finishWorktreeRemovals`). */
    finishWorktreeRemovals(): Promise<void> {
        return this.#sessions.finishWorktreeRemovals();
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
     * With `admission.keep`, a Stop that does not hold the queue (a spend limit's) leaves the message queued: for a
     * message its sender cannot send again, such as a linked session's report.
     */
    async submit(
        id: ConversationId,
        user: User,
        request: SubmitRequest,
        via?: string,
        admission?: {
            beforeSubmit(): Promise<{ user: User; context: Context }>;
            afterSubmit(): void;
            keep?: true;
        },
        checkCurrent?: () => void,
        checkPolicy?: (tx: Tx) => Promise<void>,
    ): Promise<{ submissionId: SubmissionId; requestId: string }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        user = this.#queue.requireRequester(id, user.id);
        await app.requireDriver(id, user);
        await this.regainWorktree(id);
        app.requireWorktreeNotReleased(id);

        // PiP turned off takes nothing, from its person either: it would run without its rules, and be compacted without
        // its own summary (`pip-compact.ts`). What else goes to it (reports, schedules, watches) waits meanwhile.
        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        const workspaceUnavailable =
            typeof app.workspaceUnavailable === "function" && typeof app.cwdOf === "function"
                ? app.workspaceUnavailable(app.cwdOf(id))
                : undefined;

        if (workspaceUnavailable !== undefined) {
            throw new HttpError(409, workspaceUnavailable);
        }

        const conversation = await app.conversation(id);
        const typed = request.text.trim();
        // `/skill:name request` sends the skill with the request; `/name arguments`, Pi's prompt template of that name.
        const expanded = typed.startsWith("/skill:")
            ? ((await folders.read(
                  app.cwdOf(id),
                  "expandSkill",
                  typed,
                  await app.skillCommands(id),
              )) ?? typed)
            : typed.startsWith("/")
              ? (expandPromptTemplate(typed, await app.promptTemplates(id)) ?? typed)
              : typed;
        // A value an extension hides (`host.hide`), pasted into the message, is never stored nor sent to the model.
        const text = app.hidden.replace(expanded, id);
        const attachments = await checkedUploads(app, id, {
            attachments: request.attachments ?? [],
        });
        const refs = attachments.map((file) => `${id}/${basename(file.path)}`);

        if (text === "" && attachments.length === 0) {
            throw new HttpError(400, "Nothing to send");
        }

        const agent = await app.agentState(id);
        const model =
            agent?.model === undefined
                ? undefined
                : app.models.getModel(agent.model.provider, agent.model.modelId);

        if (model === undefined) {
            throw new HttpError(409, "Pick a model for this conversation first.");
        }

        app.spend.check(user, id);

        // Most were made ready as they were uploaded (`model-images.ts`); the rest are made side by
        // side, in their order.
        const images = model.input.includes("image")
            ? attachments.filter((file) => forModel(file.mime, file.size))
            : [];
        const made = await Promise.allSettled(images.map(issuedModelImage));
        // What differs between a file and the image the model gets goes on the file's line.
        const notes = new Map<Attachment, string>();

        made.forEach((result, index) => {
            if (result.status === "fulfilled" && result.value.note !== undefined) {
                notes.set(images[index]!, result.value.note);
            }
        });

        const lines = attachments.map((file) => {
            const note = notes.get(file);
            const line = attachmentLine(file);

            return note === undefined ? line : `${line} ${note}`;
        });
        // The heading whole, with files alone too: what reads the message splits it there.
        const written =
            lines.length === 0 ? text : `${text}${ATTACHMENTS_HEADING}${lines.join("\n")}`;
        const body = this.messageText(
            user,
            via === undefined ? written : `[via ${via}] ${written}`,
        );
        const about = this.#prep.aboutSession(id, user, request.about);
        const mentioned =
            request.inlineFiles === true
                ? await this.#prep.mentionedFiles(id, user, typed, model.input.includes("image"))
                : [];
        // A file's text that a message brings along hides what extensions hide (`host.hide`), as the message does.
        const parts: (TextContent | ImageContent)[] = [
            { type: "text", text: body },
            ...mentioned.map((part) =>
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

        const content = parts.length === 1 ? body : parts;
        const requestId =
            via === undefined
                ? ownRequest(user.id, clientKey(request.requestId))
                : requestFor(user.id, clientKey(request.requestId));
        // A failed subagent's failure as the person writes to it: what their message comes to settles it.
        const failure = await this.#failures.failureOf(id);

        // A message sent while a Stop still ends the run goes in after it, else it waits in the queue of a stopped run. An
        // Interrupt waits too: else the Stop could stop the run the Interrupt starts. The admission commit checks again.
        await this.#queue.stopped(id);

        // A retry of a request finds its first submission: it is no new message, and no event goes out for it again.
        // Only run a standalone pre-check commit when annotators or Interrupt need `known` before admission; otherwise
        // `#submitInput` checks `submissionByRequest` inside its own admission commit.
        const precheckKnown =
            app.pip.ownerOf(id) === undefined &&
            ((!app.freehand && app.turnNotes.hasAnnotators) ||
                (request.mode === "interrupt" && via === undefined));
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
            ...uploadInput(refs),
            whenBusy: request.mode === "steer" ? ("steer" as const) : ("followUp" as const),
            requestId,
            ...(admission?.keep === true ? { onAbort: "keep" as const } : {}),
        };
        const admitted = await (
            request.mode === "interrupt" && via === undefined
                ? this.#queue.interrupt(id, draft, submitContext)
                : this.#submitInput(
                      conversation,
                      draft,
                      user,
                      via,
                      text,
                      known,
                      submitContext,
                      checkCurrent,
                      checkPolicy,
                  )
        ).finally(() => admission?.afterSubmit());
        let submissionId: SubmissionId;

        if ("task" in admitted) {
            if (admitted.started) {
                app.sessionCleanup.autoWorktreeCleanup.cancelCompletionRelease(id);
                await app.collab.activity(id, user, "interrupted the run");
            }

            await app.harness.waitForTask(admitted.task, context);
            const sent = await app.harness.commit(
                (tx) => tx.submissionByRequest(id, requestId),
                context,
            );

            if (sent === undefined) {
                throw new HttpError(409, "The Interrupt message could not be sent. Try again.");
            }

            submissionId = sent.id;
        } else {
            submissionId = admitted.submissionId;

            if ("known" in admitted && admitted.known === true) {
                known = true;
            }

            if (!known) {
                app.sessionCleanup.autoWorktreeCleanup.cancelCompletionRelease(id);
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
        checkCurrent?: () => void,
        checkPolicy?: (tx: Tx) => Promise<void>,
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

        let notedAdmitted = false;

        // In the commit that admits it, a Stop under way sends the message after it (`RunQueue.gate`), and the wheel is
        // checked again: it may have moved while the message was made ready.
        const gated = async (tx: Tx) => {
            notedAdmitted = false;
            await this.#queue.gate(tx, conversation.id);
            await app.requireDriver(conversation.id, user, tx);
            await app.requireWorktreeNotReleasedInTx(tx, conversation.id);
            await checkPolicy?.(tx);
            notedAdmitted = true;
        };

        check();

        return afterStops(async () => {
            notedAdmitted = false;
            const noted =
                !known && !app.freehand && app.pip.ownerOf(conversation.id) === undefined
                    ? await app.turnNotes.submit(
                          conversation,
                          draft,
                          {
                              by: user.id,
                              ...(via === undefined ? {} : { via }),
                              text,
                              at: app.now(),
                          },
                          submitContext,
                          check,
                          gated,
                          () => !app.freehand,
                      )
                    : undefined;

            if (noted !== undefined) {
                return { submissionId: noted, known: !notedAdmitted };
            }

            return app.harness.commit(async (tx) => {
                const existed =
                    !known && app.pip.ownerOf(conversation.id) === undefined
                        ? (await tx.submissionByRequest(conversation.id, draft.requestId)) !==
                          undefined
                        : known;

                await checkPolicy?.(tx);
                check();

                if (!existed) {
                    await this.#queue.gate(tx, conversation.id);
                    await app.requireDriver(conversation.id, user, tx);
                    await app.requireWorktreeNotReleasedInTx(tx, conversation.id);
                }

                const id = await conversation.admit(tx, draft);

                check();

                return { submissionId: id, known: existed };
            }, submitContext);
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
     * Deliver a Saved Widget Thing's value to Pi as the signed-in person's input (`things.ts`, `pi.send` in a frame):
     * one visible `pocket.widget-send` entry, queued behind a running turn (followUp), attributed to `user`. Retries
     * with the same `(person, thing, requestId)` return the same submission without a second entry.
     */
    async sendWidget(
        id: ConversationId,
        user: User,
        widget: { thing: string; name: string; version: number; json: string; requestId: string },
        checkPolicy: (tx: Tx) => Promise<void>,
    ): Promise<{ submissionId: number; requestId: string; entryId?: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        user = this.#queue.requireRequester(id, user.id);
        await app.requireDriver(id, user);
        await this.regainWorktree(id);
        app.requireWorktreeNotReleased(id);

        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        const workspaceUnavailable =
            typeof app.workspaceUnavailable === "function" && typeof app.cwdOf === "function"
                ? app.workspaceUnavailable(app.cwdOf(id))
                : undefined;

        if (workspaceUnavailable !== undefined) {
            throw new HttpError(409, workspaceUnavailable);
        }

        const agent = await app.agentState(id);
        const model =
            agent?.model === undefined
                ? undefined
                : app.models.getModel(agent.model.provider, agent.model.modelId);

        if (model === undefined) {
            throw new HttpError(409, "Pick a model for this conversation first.");
        }

        app.spend.check(user, id);

        const data: WidgetSendData = {
            thing: widget.thing,
            name: app.hidden.replace(widget.name, id),
            version: widget.version,
            json: app.hidden.replaceJson(widget.json, id),
            by: user.id,
            byName: app.hidden.replace(user.name, id),
        };
        const tag = app.hidden.replace(widgetSendTag(data), id);
        const content = app.hidden.replace(this.messageText(user, tag), id);
        const key = createHash("sha256").update(widget.requestId).digest("hex").slice(0, 32);
        const requestId = ownRequest(user.id, `widget-${widget.thing}-${key}`);
        const draft = {
            type: "input" as const,
            content,
            entry: { kind: WIDGET_SEND_ENTRY, data },
            whenBusy: "followUp" as const,
            requestId,
        };
        const conversation = await app.conversation(id);

        await this.#queue.stopped(id);
        const known =
            app.turnNotes.hasAnnotators &&
            (await app.harness.commit((tx) => tx.submissionByRequest(id, requestId), context)) !==
                undefined;
        const admitted = await this.#submitInput(
            conversation,
            draft,
            user,
            undefined,
            tag,
            known,
            context,
            undefined,
            checkPolicy,
        );
        const submission = (await app.harness.submission(admitted.submissionId, context))!;
        const record = await submission.status(context);

        app.collab.setTyping(id, user, null);
        this.#prep.reportUnanswered(id, submission.wait(context));

        if (!admitted.known && app.pip.ownerOf(id) === undefined && this.#announce(submission.id)) {
            app.events.emit("message.sent", {
                conversationId: Number(id),
                by: user.id,
                submissionId: String(submission.id),
                text: tag,
            });
        }

        return {
            submissionId: submission.id as unknown as number,
            requestId,
            ...(record?.entry === undefined ? {} : { entryId: Number(record.entry) }),
        };
    }

    /**
     * Send the request of a run that waits for a provider's limit now, rather than at its time (`limit-gate.ts`): of
     * this conversation, or of its subagents. The request goes whether or not the limit has cleared: the provider
     * rejects it at no cost, or answers. Who may see and steer the session may. False: nothing there waits.
     */
    async retryLimit(id: ConversationId, user: User): Promise<boolean> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);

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

    /**
     * In a commit that admits a message to `id` some other way than `submit` (a scheduled message): throws
     * `StopUnderway` while a Stop still ends the run, so the message goes in after it (`RunQueue.gate`).
     */
    gate(tx: Tx, id: ConversationId): Promise<void> {
        return this.#queue.gate(tx, id);
    }

    /** Drop revoked people's queued and held inputs before recovery resumes or revoked runs stop. */
    pruneQueued(ids: Iterable<ConversationId>, personId?: string): Promise<void> {
        return this.#queue.pruneQueued(ids, personId);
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
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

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
            await this.regainWorktree(id);
            app.requireWorktreeNotReleased(id);
            app.requireWorkspaceOwner(user, request.cwd);
        }

        await app.conversation(id);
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

        const cwd = request.cwd === undefined ? undefined : await app.resolveCwd(request.cwd);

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

        const save = async () => {
            if (request.pipPanel === true) {
                // Check and save together: a turn may have started while the picker was open.
                await app.harness.commit(async (tx) => {
                    const live = await tx.doc(LiveDoc, id);

                    if (live.run !== undefined || (live.compactions?.length ?? 0) > 0) {
                        throw new HttpError(
                            409,
                            "PiP is working. Change its model when it is idle.",
                        );
                    }

                    Object.assign(await tx.doc(AgentDoc, id), change);
                }, context);
            } else {
                // With the wheel checked again in the same commit: it may have moved meanwhile.
                await app.harness.commit(async (tx) => {
                    await app.requireDriver(id, user, tx);
                    await configure(tx, id, change);
                }, context);
            }

            if (cwd !== undefined && app.sessionMeta(id) !== undefined) {
                await app.harness.commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta !== undefined) {
                        meta.cwd = cwd;
                    }
                }, context);
            }
        };

        // A move into a worktree that is being removed would leave the session in a folder that is gone.
        if (cwd !== undefined && cwd !== currentCwd) {
            await this.#sessions.whileMoving(cwd, save);
        } else {
            await save();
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

        const conversation = await app.conversation(id);
        // `Conversation.reset`'s write, with the wheel checked again in the same commit: it may have moved meanwhile.
        const entry = {
            kind: ResetEntry.kind,
            head: "self" as const,
            ...(handoff === undefined
                ? {}
                : { model: [{ role: "user" as const, content: handoff, timestamp: app.now() }] }),
        };

        await app.harness.commit(async (tx) => {
            await app.requireDriver(id, user, tx);
            await conversation.admit(tx, { type: "write", entry });
        }, context);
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

        await app.conversation(id);
        await app.harness.commit(async (tx) => {
            await app.requireDriver(id, user, tx);
            await configure(tx, id, { instructions: instructions === "" ? null : instructions });
        }, context);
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

        if (
            await app.harness.commit(async (tx) => {
                await app.requireDriver(id, user, tx);

                return this.#switchPlan(tx, id, user, on);
            }, context)
        ) {
            await app.collab.activity(
                id,
                user,
                on ? "turned on plan mode" : "turned off plan mode",
            );
        }
    }

    async planDraft(id: ConversationId, user: User, rev: number) {
        const app = this.#app;

        app.requireSee(user, id);
        this.#requireSession(id);
        const draft = await app.harness.snapshot(PlanDraftDoc, id, context);

        if (!draft?.rev || draft.rev !== rev) {
            throw new HttpError(409, "The plan changed. Open the current revision.");
        }

        return { rev, text: app.hidden.replace(draft.text, id) };
    }

    /** Check the revision, leave Plan mode and admit the approval in the same transaction. */
    async approvePlan(
        id: ConversationId,
        user: User,
        rev?: unknown,
        planAt?: unknown,
    ): Promise<{ submissionId: SubmissionId }> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        this.#requireSession(id);
        const text =
            typeof rev === "number"
                ? `The plan is approved (draft revision ${rev}). Carry out only that revision. Use read_plan if needed. If it changed, ask for review.`
                : PLAN_APPROVED;
        const result = await this.submit(
            id,
            user,
            { text, requestId: randomUUID() },
            undefined,
            undefined,
            undefined,
            async (tx) => {
                const mode = await tx.doc(PlanDoc, id);
                const draft = await tx.doc(PlanDraftDoc, id);

                if (!mode.on) {
                    throw new HttpError(409, "Plan mode is not on.");
                }

                if (
                    rev !== (draft.rev || undefined) ||
                    (draft.rev &&
                        (planAt !== mode.at || (await tx.doc(LiveDoc, id)).run !== undefined))
                ) {
                    throw new HttpError(
                        409,
                        "Wait for the answer and review the current plan before approving it.",
                    );
                }

                await this.#switchPlan(tx, id, user, false);
            },
        );

        await app.collab.activity(id, user, "approved the plan");

        return result;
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
    async #switchPlan(tx: Tx, id: ConversationId, user: User, on: boolean): Promise<boolean> {
        const plan = await tx.doc(PlanDoc, id);

        if (plan.on === on) {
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

        const at = Math.max(Date.now(), (plan.at ?? 0) + 1);

        for (const each of conversations) {
            Object.assign(await tx.doc(PlanDoc, each), { on, by: user.id, at });
        }

        return true;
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
