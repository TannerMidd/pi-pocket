/**
 * The run and the messages that wait for it (`Commands` hands these on): Stop, which holds people's queued messages;
 * held messages sent, withdrawn, or edited; queued messages withdrawn, edited, or moved to Steer, Queue, or Interrupt;
 * and an Interrupt stored with every waiting input before it stops the run (`pocket.interrupt`). Also who may still
 * request work in a session, and dropping the queued inputs of people who no longer may.
 */
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type InputEntry,
    InboxDoc,
    LiveDoc,
    type SubmissionId,
    type Task,
    type TaskId,
    type Tx,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { HeldDoc, type HeldMessage, InterruptsDoc, RunFailureDoc, SubagentsDoc } from "../docs.ts";
import { describe, HttpError } from "../errors.ts";
import { ownRequest, requestPerson } from "../requests.ts";
import {
    afterStops,
    canRequeue,
    type CanSteer,
    type Interrupt,
    type Requeue,
    StopUnderway,
} from "../resend.ts";
import type { Attachment } from "../upload-references.ts";
import { editableInput } from "./message-prep.ts";

const context = BACKGROUND_CONTEXT;

export class RunQueue {
    readonly #app: PocketApp;
    readonly #canSteer: CanSteer;
    readonly #interruptTask: Task<Interrupt, { phase: "send" }, null, object>;
    /** The Stops of each session that have not ended its run yet. */
    readonly #stopping = new Map<ConversationId, Set<Promise<void>>>();

    constructor(
        app: PocketApp,
        canSteer: CanSteer,
        interruptTask: Task<Interrupt, { phase: "send" }, null, object>,
    ) {
        this.#app = app;
        this.#canSteer = canSteer;
        this.#interruptTask = interruptTask;
    }

    /**
     * Stop the run. Anyone who can steer may, even while someone else drives: stopping is the safe direction. With
     * `cause`, its lead session or the stall watch stops it for `user`. A lead's stop withdraws the messages that agents
     * queued, rather than holding them. Returns how many were withdrawn that way.
     */
    async abort(
        id: ConversationId,
        user: User,
        cause?: { by: "lead" | "deadline"; note?: string },
    ): Promise<{ withdrawn: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        // Until the run has stopped, a message sent waits for it (`stopped`): it goes in after the Stop, not into its run.
        let ended!: () => void;
        const stopping = new Promise<void>((resolve) => {
            ended = resolve;
        });

        const stops = this.#stopping.get(id) ?? new Set<Promise<void>>();

        const end = () => {
            ended();
            stops.delete(stopping);

            if (stops.size === 0 && this.#stopping.get(id) === stops) {
                this.#stopping.delete(id);
            }
        };

        let aborting = false;

        stops.add(stopping);
        this.#stopping.set(id, stops);

        try {
            const conversation = await app.conversation(id);
            const busy = app.isBusy(id);

            await app.noteStop(id, {
                by: cause?.by ?? "person",
                who: user.name,
                ...(cause?.note === undefined ? {} : { note: cause.note }),
            });
            // People's waiting messages are held, before the stop can withdraw them: they wait until someone sends them. PiP's
            // panel has no place to show them, so a Stop there withdraws them, as before. Lead and stall-watch stops withdraw
            // agent-queued messages rather than stranding them in HeldDoc.
            const { held, withdrawn } =
                app.pip.ownerOf(id) === undefined
                    ? await this.#hold(id, cause?.by === "lead" || cause?.by === "deadline")
                    : { held: 0, withdrawn: 0 };

            // Subagents' reports go: a person meant the work stopped.
            await this.#discardReports(id);
            await this.#stoppedByPerson(id);
            aborting = true;
            void conversation
                .abort(context)
                .catch((error: unknown) =>
                    app.notice("error", `Abort failed: ${describe(error)}`, id),
                )
                .finally(end);

            if (busy || held > 0) {
                const what =
                    cause === undefined
                        ? "stopped the run"
                        : `stopped the run, through ${cause.by === "lead" ? "Pi in the lead session" : "the stall watch of its lead"}`;

                await app.collab.activity(
                    id,
                    user,
                    held === 0
                        ? what
                        : `${what}; ${held} queued ${held === 1 ? "message waits" : "messages wait"} to be sent`,
                );
            }

            return { withdrawn };
        } finally {
            if (!aborting) {
                end();
            }
        }
    }

    /**
     * Until the Stop of `id` has ended its run. A message queued before that waits behind a run that ends aborted, and
     * an aborted run starts no next run: the message would wait until someone sends another one.
     */
    async stopped(id: ConversationId): Promise<void> {
        for (let stops = this.#stopping.get(id); stops !== undefined && stops.size > 0;) {
            await Promise.all(stops);
            stops = this.#stopping.get(id);
        }
    }

    /**
     * In an admission commit, before it writes: throws `StopUnderway` while a Stop still ends the run of `id`, or the
     * run has an abort mark (a Stop before a restart, a spend limit's), so the message goes in once the run has ended.
     * A message also waits for each Interrupt under way (`pocket.interrupt`), so it goes in behind the Interrupt's
     * message and the ones it restores. An Interrupt's own admissions (`behindInterrupts: false`) wait for no
     * Interrupt, and not for the run one stops: that Interrupt sends its message once the run has ended.
     */
    async gate(tx: Tx, id: ConversationId, behindInterrupts = true): Promise<void> {
        const harness = this.#app.harness;

        if (this.#stopping.has(id)) {
            throw new StopUnderway(() => this.stopped(id));
        }

        const pending = Object.values((await tx.doc(InterruptsDoc, id)).pending).map(
            (task) => task as unknown as TaskId,
        );

        if (behindInterrupts) {
            const running: TaskId[] = [];

            for (const task of pending) {
                const record = await tx.task(task);

                if (record !== undefined && record.state.status !== "terminal") {
                    running.push(task);
                }
            }

            if (running.length > 0) {
                throw new StopUnderway((waiting) =>
                    Promise.all(running.map((task) => harness.waitForTask(task, waiting))),
                );
            }
        }

        // Read here: the document cannot be read once the commit has settled.
        const run = (await tx.doc(LiveDoc, id)).run?.taskId;

        if (run === undefined || (await tx.task(run))?.abortRequested !== true) {
            return;
        }

        if (behindInterrupts || pending.length === 0) {
            throw new StopUnderway((waiting) => harness.waitForTask(run, waiting));
        }
    }

    /** A subagent a person stops: its report to its parent says a person did, not that it failed. */
    async #stoppedByPerson(id: ConversationId): Promise<void> {
        if (this.#app.parentOf(id) !== undefined && this.#app.isBusy(id)) {
            await this.#app.harness.commit((tx) => this.#markStopped(tx, id), context);
        }
    }

    async #markStopped(tx: Tx, id: ConversationId): Promise<void> {
        const parent = this.#app.parentOf(id);

        if (parent !== undefined) {
            const agents = (await tx.doc(SubagentsDoc, parent)).agents;
            const name = Object.keys(agents).find((each) => agents[each]!.conversationId === id);

            if (name !== undefined) {
                agents[name]!.stoppedBy = "person";
            }
        }
    }

    requireRequester(id: ConversationId, person: string | undefined): User {
        const user = this.#app.steeringUser(id, person);

        if (user === undefined) {
            throw new HttpError(403, "This person can no longer steer this session.");
        }

        return user;
    }

    /** Drop revoked people's queued and held inputs before recovery resumes or revoked runs stop. */
    async pruneQueued(ids: Iterable<ConversationId>, personId?: string): Promise<void> {
        if (personId !== undefined) {
            // Join the mutation line synchronously, before a later boundary can select the queued inputs.
            await Promise.all(
                Array.from(ids, (id) =>
                    this.#canSteer(id, personId)
                        ? undefined
                        : this.#pruneQueue(id, personId, true, true),
                ),
            );

            return;
        }

        // Startup runs with the harness paused. Do not create inbox or held documents for empty sessions.
        for (const id of ids) {
            const inbox = (await this.#app.harness.snapshot(InboxDoc, id, context))?.items.length;
            const held = (await this.#app.harness.snapshot(HeldDoc, id, context))?.items.length;

            if (inbox || held) {
                await this.#pruneQueue(id, undefined, Boolean(inbox), Boolean(held));
            }
        }
    }

    async #pruneQueue(
        id: ConversationId,
        personId: string | undefined,
        hasInbox: boolean,
        hasHeld: boolean,
    ): Promise<void> {
        const drop = (requestId: string | undefined) =>
            personId === undefined
                ? !canRequeue(id, requestId, this.#canSteer)
                : requestPerson(requestId)?.userId === personId;

        await this.#app.harness.commit(async (tx) => {
            if (hasHeld) {
                const held = await tx.doc(HeldDoc, id);

                for (let at = held.items.length - 1; at >= 0; at--) {
                    if (drop(held.items[at]!.requestId)) {
                        held.items.splice(at, 1);
                    }
                }
            }

            if (hasInbox) {
                const inbox = await tx.doc(InboxDoc, id);
                const removed = new Set<SubmissionId>();

                for (const item of inbox.items) {
                    if (item.mode !== "write" && drop((await tx.submission(item.id))?.requestId)) {
                        removed.add(item.id);
                    }
                }

                if (removed.size > 0) {
                    inbox.items = inbox.items.filter((item) => !removed.has(item.id));

                    for (const item of removed) {
                        tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
                    }
                }
            }
        }, context);
    }

    /**
     * Take the queue's messages out of it into `HeldDoc`, in one commit, so the stop that follows cannot withdraw them.
     * Writes stay queued, and a batch of subagents' reports goes back to its courier. With `agentsOut`, only people's
     * own messages are held, and those that agents queued are withdrawn. How many were held, and withdrawn that way.
     */
    async #hold(
        id: ConversationId,
        agentsOut = false,
    ): Promise<{ held: number; withdrawn: number }> {
        const app = this.#app;

        return app.harness.commit(async (tx) => {
            const items = (await tx.doc(InboxDoc, id)).items;
            // Every table read comes before the commit's first table write.
            const subagents = await tx.doc(SubagentsDoc, id);
            const batch =
                subagents.sending === undefined
                    ? undefined
                    : await tx.submissionByRequest(id, subagents.sending.request);
            const now = app.now();
            const taken = new Set<SubmissionId>();
            const adding: HeldMessage[] = [];
            let withdrawn = 0;

            for (const item of items) {
                if (item.mode === "write" || item.id === batch?.id) {
                    continue;
                }

                const first = (await tx.submission(item.id))?.requestId;
                const person = requestPerson(first);

                taken.add(item.id);

                if (agentsOut && person?.wrote !== true) {
                    withdrawn += 1;
                    continue;
                }

                if (first === undefined || !canRequeue(id, first, this.#canSteer)) {
                    continue;
                }

                adding.push({
                    key: String(item.id),
                    content: copyJson(item.content) as JsonValue,
                    mode: item.mode,
                    // The person is in the request id: the new one keeps it, for who wrote it and whose work it is.
                    requestId: `${first.replace(/(~\d+)+$/, "")}~${String(item.id)}`,
                    ...(item.entry === undefined
                        ? {}
                        : { entry: copyJson(item.entry) as JsonValue }),
                    ...(person?.wrote === true ? { by: person.userId } : {}),
                    ...(item.onAbort === "keep" ? { keep: true as const } : {}),
                    heldAt: now,
                });
            }

            if (taken.size === 0) {
                return { held: 0, withdrawn: 0 };
            }

            for (let at = items.length - 1; at >= 0; at--) {
                if (taken.has(items[at]!.id)) {
                    items.splice(at, 1);
                }
            }

            if (adding.length > 0) {
                (await tx.doc(HeldDoc, id)).items.push(...adding);
            }

            for (const item of taken) {
                tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
            }

            return { held: adding.length, withdrawn };
        }, context);
    }

    /**
     * Send the messages a Stop held, in their order, each as it was queued: they go to Pi as the people who wrote them.
     * Sending them is sending to Pi: it takes the wheel and the spend limit, as a message does. Each keeps its request
     * id, so a retry after a failure sends none twice.
     */
    async sendHeld(id: ConversationId, user: User): Promise<number> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        await app.requireDriver(id, user);

        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        app.spend.check(user, id);
        await app.commands.regainWorktree(id);
        app.requireWorktreeNotReleased(id);
        app.sessionCleanup.autoWorktreeCleanup.cancelCompletionRelease(id);
        await this.stopped(id);
        const conversation = await app.conversation(id);
        const held = (await app.harness.snapshot(HeldDoc, id, context))?.items ?? [];
        let sent = 0;

        for (const { key } of held) {
            // Each goes in the commit that takes it from the list: one withdrawn meanwhile is not there to send.
            const went = await afterStops(
                () =>
                    app.harness.commit(async (tx) => {
                        const doc = await tx.doc(HeldDoc, id);
                        const item = doc.items.find((each) => each.key === key);

                        if (item === undefined) {
                            return false;
                        }

                        await this.gate(tx, id);
                        // The wheel may have moved since the first check, or between two of these.
                        await app.requireDriver(id, user, tx);
                        await app.requireWorktreeNotReleasedInTx(tx, id);

                        app.spend.check(this.requireRequester(id, user.id), id);
                        const allowed = canRequeue(id, item.requestId, this.#canSteer);

                        if (allowed) {
                            await conversation.admit(tx, {
                                type: "input",
                                content: (item.keep === true
                                    ? lateReport(item.content, item.heldAt)
                                    : item.content) as unknown as UserInput,
                                whenBusy: item.mode,
                                requestId: item.requestId,
                                ...(item.keep === true ? { onAbort: "keep" as const } : {}),
                                ...(item.entry === undefined
                                    ? {}
                                    : { entry: item.entry as unknown as InputEntry }),
                            });
                        }

                        doc.items = doc.items.filter((each) => each.key !== key);

                        return allowed;
                    }, context),
                context,
            );

            sent += went ? 1 : 0;
        }

        if (sent > 0) {
            await app.collab.activity(
                id,
                user,
                `sent the ${sent === 1 ? "held message" : `${sent} held messages`}`,
            );
        }

        return sent;
    }

    /** Take a held message away for good. Anyone may their own; someone else's needs the right to drive, as in the queue. */
    async dropHeld(id: ConversationId, user: User, key: string): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const item = await this.#heldItem(id, key);

        if (item.by !== user.id) {
            await app.requireDriver(id, user);
        }

        await this.#unhold(id, key);

        if (item.by !== undefined && item.by !== user.id) {
            const author = app.config.userById(item.by)?.name ?? "someone";

            await app.collab.activity(id, user, `withdrew ${author}’s held message`);
        }
    }

    /** Take one's own held message back into the message box, as Edit does for a queued one. */
    async editHeld(
        id: ConversationId,
        user: User,
        key: string,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const item = await this.#heldItem(id, key);

        if (item.by !== user.id) {
            throw new HttpError(403, "Only its sender can edit a held message.");
        }

        const draft = await editableInput(app, id, item.content as UserInput, item.entry);

        await this.#unhold(id, key);

        return draft;
    }

    async #heldItem(id: ConversationId, key: string): Promise<HeldMessage> {
        const item = (await this.#app.harness.snapshot(HeldDoc, id, context))?.items.find(
            (each) => each.key === key,
        );

        if (item === undefined) {
            throw new HttpError(409, "That message is no longer held.");
        }

        return item;
    }

    async #unhold(id: ConversationId, key: string): Promise<void> {
        const gone = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(HeldDoc, id);
            const before = doc.items.length;

            doc.items = doc.items.filter((item) => item.key !== key);

            return doc.items.length < before;
        }, context);

        if (!gone) {
            throw new HttpError(409, "That message is no longer held.");
        }
    }

    /**
     * Mark the batch of subagents' reports in `id`'s queue (or, given `submissionId`, only if that is it) as a person's
     * to withdraw: the courier then lets it go instead of sending it again, as it does with one a spend limit's stop
     * withdrew.
     */
    async #discardReports(id: ConversationId, submissionId?: number): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const state = await tx.doc(SubagentsDoc, id);
            const sending = state.sending;

            if (sending === undefined || sending.discarded === true) {
                return;
            }

            if (submissionId !== undefined) {
                const record = await tx.submissionByRequest(id, sending.request);

                if (record === undefined || Number(record.id) !== submissionId) {
                    return;
                }
            }

            state.sending = { ...sending, discarded: true };
        }, context);
    }

    /** Take back a queued message. Anyone may take back their own; someone else's needs the right to drive. */
    async withdraw(id: ConversationId, user: User, submissionId: number): Promise<string> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const by = await app.attribution.submitter(submissionId);

        if (by !== user.id) {
            await app.requireDriver(id, user);
        }

        await this.#discardReports(id, submissionId);
        const result = await app.harness.abortSubmission(
            submissionId as unknown as SubmissionId,
            context,
            id,
        );

        if (by !== undefined && by !== user.id) {
            const author = app.config.userById(by)?.name ?? "someone";

            await app.collab.activity(id, user, `withdrew ${author}’s queued message`);
        }

        return result;
    }

    async editQueued(
        id: ConversationId,
        user: User,
        submissionId: number,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);

        if (!Number.isInteger(submissionId) || submissionId <= 0) {
            throw new HttpError(400, "Say which queued message to edit.");
        }

        if ((await app.attribution.submitter(submissionId)) !== user.id) {
            throw new HttpError(403, "Only its sender can edit a queued message.");
        }

        const item = (await app.harness.snapshot(InboxDoc, id, context))?.items.find(
            (entry) => Number(entry.id) === submissionId,
        );

        if (item === undefined || item.mode === "write") {
            throw new HttpError(409, "That message has already gone to Pi.");
        }

        const draft = await editableInput(app, id, item.content, item.entry);
        const result = await app.harness.abortSubmission(
            submissionId as unknown as SubmissionId,
            context,
            id,
        );

        if (result !== "aborted") {
            throw new HttpError(409, "That message has already gone to Pi.");
        }

        return draft;
    }

    /**
     * Move a queued message to Steer or Queue, or send it now as an Interrupt. Only its sender may, as with taking it
     * back (`withdraw`): who else may move someone's message is left to the maintainers. Interrupt stops the run like
     * the composer's Interrupt, but only this message goes now: the others in the queue, from everyone, stay queued
     * in their order, with their senders and modes (Stop withdraws them; the stop here would, so the task queues them
     * again). Subagents' reports it withdraws wait again for the courier. The message leaves the queue, and the others
     * are noted in the task, in one commit.
     */
    async moveQueued(
        id: ConversationId,
        user: User,
        submissionId: number,
        mode: string,
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);

        if (!Number.isInteger(submissionId) || submissionId <= 0) {
            throw new HttpError(400, "Say which queued message to move.");
        }

        if (mode !== "steer" && mode !== "followUp" && mode !== "interrupt") {
            throw new HttpError(400, "Move a message to steer, followUp, or interrupt.");
        }

        // Its sender moves it, as with taking it back: after a restart this process may not know the sender yet.
        if ((await app.attribution.submitter(submissionId)) !== user.id) {
            throw new HttpError(403, "Only its sender can move a queued message.");
        }

        // To the queue, it only waits longer. To Steer or Interrupt, it acts on the run now: that is the driver's turn,
        // as sending is.
        if (mode !== "followUp") {
            await app.requireDriver(id, user);
        }

        if (mode !== "interrupt") {
            const moved = await app.harness.commit(async (tx) => {
                const item = (await tx.doc(InboxDoc, id)).items.find(
                    (entry) => Number(entry.id) === submissionId,
                );

                if (item === undefined || item.mode === "write") {
                    return false;
                }

                this.requireRequester(id, user.id);

                // To Steer, with the wheel checked again here: it may have moved meanwhile.
                if (mode !== "followUp") {
                    await app.requireDriver(id, user, tx);
                }

                item.mode = mode;

                return true;
            }, context);

            if (!moved) {
                throw new HttpError(409, "That message has already gone to Pi.");
            }

            return;
        }

        await this.interrupt(id, {
            submissionId,
            requestId: ownRequest(user.id, `interrupt-${submissionId}`),
        });
        await app.collab.activity(id, user, "interrupted the run");
    }

    /** Store an Interrupt and every waiting input together, before stopping only the run seen in this commit. */
    async interrupt(
        id: ConversationId,
        input: { requestId: string } & (
            { content: UserInput; entry?: InputEntry } | { submissionId: number }
        ),
        admissionContext: Context = context,
    ): Promise<
        { submissionId: SubmissionId; known?: boolean } | { task: TaskId; started: boolean }
    > {
        const app = this.#app;
        const conversation = await app.conversation(id);

        const check = () => {
            admissionContext.abortSignal?.throwIfAborted();
            app.spend.check(this.requireRequester(id, requestPerson(input.requestId)?.userId), id);
        };

        return afterStops(
            () =>
                app.harness.commit(async (tx) => {
                    const known = await tx.submissionByRequest(id, input.requestId);
                    const interrupts = await tx.doc(InterruptsDoc, id);
                    const pending = interrupts.pending[input.requestId];

                    // The task is the receipt until the actual submission exists. Two concurrent POSTs, and a retry after
                    // a restart between stop and send, find that same handoff rather than stopping a newer run.
                    if (known !== undefined) {
                        return { submissionId: known.id, known: true };
                    }

                    if (pending !== undefined) {
                        return { task: pending as unknown as TaskId, started: false };
                    }

                    await this.gate(tx, id, false);
                    // Only the driver interrupts: checked again here, as the wheel may have moved meanwhile.
                    await app.requireDriver(
                        id,
                        this.requireRequester(id, requestPerson(input.requestId)?.userId),
                        tx,
                    );

                    const items = (await tx.doc(InboxDoc, id)).items;
                    const item =
                        "submissionId" in input
                            ? items.find((entry) => Number(entry.id) === input.submissionId)
                            : undefined;

                    if (item?.mode === "write" || ("submissionId" in input && item === undefined)) {
                        throw new HttpError(409, "That message has already gone to Pi.");
                    }

                    // Every table read comes before the commit's first table write.
                    const subagents = await tx.doc(SubagentsDoc, id);
                    const batch =
                        subagents.sending === undefined
                            ? undefined
                            : await tx.submissionByRequest(id, subagents.sending.request);
                    const live = await tx.doc(LiveDoc, id);

                    if (live.run === undefined && "content" in input) {
                        check();
                        await app.requireWorktreeNotReleasedInTx(tx, id);

                        return {
                            submissionId: await conversation.admit(tx, {
                                type: "input",
                                content: input.content,
                                ...(input.entry === undefined ? {} : { entry: input.entry }),
                                requestId: input.requestId,
                            }),
                        };
                    }

                    const others: Requeue[] = [];
                    const stay = new Set<SubmissionId>();

                    for (const other of items) {
                        // Writes stay in the queue by themselves; the reports go back to their courier when withdrawn.
                        if (
                            other.id === item?.id ||
                            other.mode === "write" ||
                            other.id === batch?.id
                        ) {
                            continue;
                        }

                        const first = (await tx.submission(other.id))?.requestId;

                        stay.add(other.id);

                        if (first === undefined || !canRequeue(id, first, this.#canSteer)) {
                            continue;
                        }

                        others.push({
                            content: copyJson(other.content) as UserInput,
                            mode: other.mode,
                            // The person is in the request id: the new one keeps it, for who wrote it and whose work it is.
                            requestId: `${first.replace(/(~\d+)+$/, "")}~${other.id}`,
                            ...(other.entry === undefined
                                ? {}
                                : { entry: copyJson(other.entry) as InputEntry }),
                            ...(other.onAbort === "keep" ? { keep: true as const } : {}),
                        });
                    }

                    const content =
                        "content" in input ? input.content : (copyJson(item!.content) as UserInput);
                    const entry = "content" in input ? input.entry : item?.entry;
                    const run = live.run === undefined ? undefined : Number(live.run.taskId);

                    // Taken out of the queue here, so the stop's withdrawal cannot reach them: the task puts them back.
                    for (let at = items.length - 1; at >= 0; at--) {
                        const queued = items[at]!.id;

                        if (queued === item?.id || stay.has(queued)) {
                            items.splice(at, 1);
                        }
                    }

                    if (run !== undefined) {
                        await this.#markStopped(tx, id);

                        // Its lead hears that it works on the new message, not that it was stopped.
                        if (app.sessionMeta(id) !== undefined) {
                            const who = app.config.userById(
                                requestPerson(input.requestId)?.userId ?? "",
                            )?.name;

                            (await tx.doc(RunFailureDoc, id)).stop = {
                                by: "interrupt",
                                ...(who === undefined ? {} : { who }),
                                at: app.now(),
                            };
                        }
                    }

                    check();
                    await app.requireWorktreeNotReleasedInTx(tx, id);

                    if (item !== undefined) {
                        tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
                    }

                    for (const taken of stay) {
                        tx.settleSubmission(taken, {
                            status: "unanswered",
                            reason: "aborted",
                        });
                    }

                    const task = await tx.createTask(
                        this.#interruptTask,
                        {
                            content,
                            requestId: input.requestId,
                            ...(entry === undefined
                                ? {}
                                : { entry: copyJson(entry) as InputEntry }),
                            ...(run === undefined ? {} : { run }),
                            others,
                        },
                        {
                            ownership: { kind: "conversation" },
                            background: true,
                            conversationId: id,
                        },
                    );

                    interrupts.pending[input.requestId] = Number(task);

                    return { task, started: true };
                }, admissionContext),
            admissionContext,
        );
    }
}

/** Where a linked session's report ends its own words, before the report it carries (`LinkedSessions.#deliver`). */
const REPORT_FENCE = "\n<linked-session-message>";

/** The words of a late report's label (`lateReport`), which the transcript card reads too. */
const LATE = " Held report, delivered late (held at ";

/**
 * A held report, sent late: it says so, with when it was held, before the report it carries. Something newer from the
 * same session may have come in since. Its request id is as it was, and its first words too, so its key and its card
 * stay the same. Content without the fence goes as it was. A report held again after it was sent keeps its first label:
 * the time it was first held is when the lead first missed it.
 */
export function lateReport(content: JsonValue, heldAt: number): JsonValue {
    const note = `${LATE}${new Date(heldAt).toISOString().slice(0, 16).replace("T", " ")} UTC).`;

    const label = (text: string) => {
        const at = text.indexOf(REPORT_FENCE);

        return at === -1 || text.slice(0, at).includes(LATE)
            ? text
            : `${text.slice(0, at)}${note}${text.slice(at)}`;
    };

    if (typeof content === "string") {
        return label(content);
    }

    if (!Array.isArray(content)) {
        return content;
    }

    let done = false;

    return content.map((part) => {
        const text = (part as { type?: unknown; text?: unknown } | null) ?? {};

        if (done || text.type !== "text" || typeof text.text !== "string") {
            return part;
        }

        // The first part with the fence is the report's: labelled once, already or now.
        done = text.text.includes(REPORT_FENCE);

        return done ? { ...(part as object), text: label(text.text) } : part;
    }) as JsonValue;
}
