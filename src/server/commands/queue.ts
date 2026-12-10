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
import type { StampPlan } from "../delegation-service.ts";
import {
    HeldDoc,
    type HeldMessage,
    InterruptsDoc,
    PeerQueueDoc,
    RunFailureDoc,
    SubagentsDoc,
} from "../docs.ts";
import { describe, HttpError } from "../errors.ts";
import { isPeerPrincipalId, PEER_PRINCIPAL_PREFIX } from "../peers/fence.ts";
import { isPeerRunInTx, pruneInvalidPeerQueues } from "../peers/queue.ts";
import { ownRequest, requestPerson } from "../requests.ts";
import { canRequeue, type CanSteer, type Interrupt, type Requeue } from "../resend.ts";
import {
    type Attachment,
    isModelOnlyUpload,
    requireSshModelImagesTx,
} from "../upload-references.ts";
import { editableInput } from "./message-prep.ts";

const context = BACKGROUND_CONTEXT;

export class RunQueue {
    readonly #app: PocketApp;
    readonly #canSteer: CanSteer;
    readonly #interruptTask: Task<Interrupt, { phase: "send" }, null, object>;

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
        app.requireSteerIn(id, user);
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
        void conversation
            .abort(context)
            .catch((error: unknown) => app.notice("error", `Abort failed: ${describe(error)}`, id));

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
    async pruneQueued(
        ids: Iterable<ConversationId>,
        personId?: string,
        options?: { readonly live?: boolean },
    ): Promise<void> {
        if (personId !== undefined) {
            if (isPeerPrincipalId(personId)) {
                const targetIds = [...ids];

                await Promise.all([
                    pruneInvalidPeerQueues(this.#app, {
                        linkId: personId.slice(PEER_PRINCIPAL_PREFIX.length),
                        conversationIds: targetIds,
                    }),
                    ...targetIds.map((id) =>
                        this.#canSteer(id, personId)
                            ? undefined
                            : this.#pruneQueue(id, personId, true, true, false),
                    ),
                ]);

                return;
            }

            // Join the mutation line synchronously, before a later boundary can select the queued inputs.
            await Promise.all(
                Array.from(ids, (id) =>
                    this.#canSteer(id, personId)
                        ? undefined
                        : this.#pruneQueue(id, personId, true, true, false),
                ),
            );

            return;
        }

        // Live boundary revocation (e.g. turning off per-machine guest steering) must join the
        // mutation line synchronously so a racing boundary cannot admit queued guest inputs.
        if (options?.live === true) {
            await Promise.all(
                Array.from(ids, (id) =>
                    this.#pruneQueue(
                        id,
                        undefined,
                        true,
                        true,
                        this.#app.hasPeerQueued?.(id) === true,
                    ),
                ),
            );

            return;
        }

        // Startup runs with the harness paused. Do not create inbox, held, or peer queue documents for empty sessions.
        for (const id of ids) {
            const inbox = (await this.#app.harness.snapshot(InboxDoc, id, context))?.items.length;
            const held = (await this.#app.harness.snapshot(HeldDoc, id, context))?.items.length;
            const peerQueue =
                this.#app.hasPeerQueued?.(id) === true
                    ? (await this.#app.harness.snapshot(PeerQueueDoc, id, context))?.items.length
                    : 0;

            if (inbox || held || peerQueue) {
                await this.#pruneQueue(
                    id,
                    undefined,
                    Boolean(inbox),
                    Boolean(held),
                    Boolean(peerQueue),
                );
            }
        }
    }

    async #pruneQueue(
        id: ConversationId,
        personId: string | undefined,
        hasInbox: boolean,
        hasHeld: boolean,
        hasPeerQueue = false,
    ): Promise<void> {
        const drop = (requestId: string | undefined) =>
            personId === undefined
                ? !canRequeue(id, requestId, this.#canSteer)
                : requestPerson(requestId)?.userId === personId;

        await this.#app.harness.commit(async (tx) => {
            if (hasHeld) {
                const held = await tx.doc(HeldDoc, id);

                for (let at = held.items.length - 1; at >= 0; at--) {
                    const item = held.items[at]!;

                    if (drop(item.requestId)) {
                        await this.#app.delegation?.dropEntryRefInTx(tx, id, item.entry);
                        held.items.splice(at, 1);
                    }
                }
            }

            if (hasInbox) {
                const inbox = await tx.doc(InboxDoc, id);
                const removed = new Set<SubmissionId>();
                const droppedEntries: unknown[] = [];

                for (const item of inbox.items) {
                    if (item.mode !== "write" && drop((await tx.submission(item.id))?.requestId)) {
                        removed.add(item.id);
                        droppedEntries.push(item.entry);
                    }
                }

                if (removed.size > 0) {
                    inbox.items = inbox.items.filter((item) => !removed.has(item.id));

                    for (const entry of droppedEntries) {
                        await this.#app.delegation?.dropEntryRefInTx(tx, id, entry);
                    }

                    for (const item of removed) {
                        tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
                    }
                }
            }

            if (hasPeerQueue) {
                const peerQueue = await tx.doc(PeerQueueDoc, id);
                const removedPeer = new Set<number>();

                for (const item of peerQueue.items) {
                    if (drop(item.requestId)) {
                        removedPeer.add(item.submissionId);
                    }
                }

                if (removedPeer.size > 0) {
                    peerQueue.items = peerQueue.items.filter(
                        (item) => !removedPeer.has(item.submissionId),
                    );

                    for (const subId of removedPeer) {
                        tx.settleSubmission(subId as unknown as SubmissionId, {
                            status: "unanswered",
                            reason: "aborted",
                        });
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
            const heldIds: number[] = [];
            const droppedEntries: unknown[] = [];
            const adding: HeldMessage[] = [];
            let withdrawn = 0;
            const peerQueue =
                app.hasPeerQueued?.(id) === true ? await tx.doc(PeerQueueDoc, id) : undefined;

            if (peerQueue !== undefined && peerQueue.items.length > 0) {
                for (const queuedPeer of peerQueue.items) {
                    taken.add(queuedPeer.submissionId as unknown as SubmissionId);
                    withdrawn += 1;
                }

                peerQueue.items = [];
            }

            for (const item of items) {
                if (item.mode === "write" || item.id === batch?.id) {
                    continue;
                }

                const first = (await tx.submission(item.id))?.requestId;
                const person = requestPerson(first);

                taken.add(item.id);

                if (agentsOut && person?.wrote !== true) {
                    withdrawn += 1;
                    droppedEntries.push(item.entry);
                    continue;
                }

                if (
                    first === undefined ||
                    person?.peer === true ||
                    !canRequeue(id, first, this.#canSteer)
                ) {
                    droppedEntries.push(item.entry);
                    continue;
                }

                heldIds.push(Number(item.id));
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

            for (const heldId of heldIds) {
                await app.delegation?.markRequeuingInTx(tx, id, heldId);
            }

            for (const entry of droppedEntries) {
                await app.delegation?.dropEntryRefInTx(tx, id, entry);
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
        app.requireSteerIn(id, user);
        await app.requireDriver(id, user);

        if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
            throw new HttpError(409, "PiP is turned off in Extensions.");
        }

        app.spend.check(user, id);
        const conversation = await app.conversation(id);
        const held = (await app.harness.snapshot(HeldDoc, id, context))?.items ?? [];
        const expectedCwd = held.some((item) => isModelOnlyUpload(item.entry))
            ? app.cwdOf(id)
            : undefined;
        let sent = 0;

        for (const { key } of held) {
            // Each goes in the commit that takes it from the list: one withdrawn meanwhile is not there to send.
            const went = await app.harness.commit(async (tx) => {
                const doc = await tx.doc(HeldDoc, id);
                const item = doc.items.find((each) => each.key === key);

                if (item === undefined) {
                    return false;
                }

                app.spend.check(this.requireRequester(id, user.id), id);
                const itemPerson = requestPerson(item.requestId);
                const allowed =
                    canRequeue(id, item.requestId, this.#canSteer) &&
                    (itemPerson?.peer !== true ||
                        app.spend.heldBack(id, itemPerson.userId) === undefined);

                if (allowed) {
                    if (isModelOnlyUpload(item.entry)) {
                        await requireSshModelImagesTx(app, tx, id, {
                            expectedCwd,
                            unsupportedModelMessage:
                                "The current model does not accept images. Switch to an image-capable model or remove the attached images.",
                        });
                    }

                    const mode =
                        item.mode === "steer" &&
                        (await isPeerRunInTx(tx, (await tx.doc(LiveDoc, id)).run))
                            ? ("followUp" as const)
                            : item.mode;

                    const draft = {
                        type: "input" as const,
                        content: item.content as unknown as UserInput,
                        whenBusy: mode,
                        requestId: item.requestId,
                        ...(item.entry === undefined
                            ? {}
                            : { entry: item.entry as unknown as InputEntry }),
                    };

                    if (app.delegation !== undefined) {
                        await app.delegation.rebindInTx(tx, conversation, draft);
                    } else {
                        await conversation.admit(tx, draft);
                    }
                } else {
                    await app.delegation?.dropEntryRefInTx(tx, id, item.entry);
                }

                doc.items = doc.items.filter((each) => each.key !== key);

                return allowed;
            }, context);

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
        app.requireSteerIn(id, user);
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
        app.requireSteerIn(id, user);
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
            const index = doc.items.findIndex((item) => item.key === key);

            if (index < 0) {
                return false;
            }

            const [removed] = doc.items.splice(index, 1);

            await this.#app.delegation?.dropEntryRefInTx(tx, id, removed?.entry);

            return true;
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
        app.requireSteerIn(id, user);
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
        app.requireSteerIn(id, user);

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
        app.requireSteerIn(id, user);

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
                if (
                    mode === "steer" &&
                    (await isPeerRunInTx(tx, (await tx.doc(LiveDoc, id)).run))
                ) {
                    throw new HttpError(
                        409,
                        "Cannot steer an active peer turn; stop or interrupt it instead.",
                    );
                }

                const item = (await tx.doc(InboxDoc, id)).items.find(
                    (entry) => Number(entry.id) === submissionId,
                );

                if (item === undefined || item.mode === "write") {
                    return false;
                }

                this.requireRequester(id, user.id);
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
            | { content: UserInput; entry?: InputEntry; stampPlan?: StampPlan }
            | { submissionId: number }
        ),
        admissionContext: Context = context,
        expectedCwd?: string,
    ): Promise<{ submissionId: SubmissionId } | { task: TaskId; started: boolean }> {
        const app = this.#app;
        const conversation = await app.conversation(id);

        const check = () => {
            admissionContext.abortSignal?.throwIfAborted();
            app.spend.check(this.requireRequester(id, requestPerson(input.requestId)?.userId), id);
        };

        return app.harness.commit(async (tx) => {
            const known = await tx.submissionByRequest(id, input.requestId);
            const interrupts = await tx.doc(InterruptsDoc, id);
            const pending = interrupts.pending[input.requestId];

            // The task is the receipt until the actual submission exists. Two concurrent POSTs, and a retry after
            // a restart between stop and send, find that same handoff rather than stopping a newer run.
            if (known !== undefined) {
                return { submissionId: known.id };
            }

            if (pending !== undefined) {
                return { task: pending as unknown as TaskId, started: false };
            }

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
            const interruptingEntry = "content" in input ? input.entry : item?.entry;

            if (isModelOnlyUpload(interruptingEntry)) {
                await requireSshModelImagesTx(app, tx, id, {
                    expectedCwd,
                    unsupportedModelMessage:
                        "The current model does not accept images. Switch to an image-capable model or remove the attached images.",
                });
            }

            if (live.run === undefined && "content" in input) {
                check();

                const draft = {
                    type: "input" as const,
                    content: input.content,
                    ...(input.entry === undefined ? {} : { entry: input.entry }),
                    requestId: input.requestId,
                };
                const admitted =
                    input.stampPlan !== undefined && app.delegation !== undefined
                        ? await app.delegation.admitInTx(tx, conversation, draft, input.stampPlan)
                        : { submissionId: await conversation.admit(tx, draft) };

                return { submissionId: admitted.submissionId };
            }

            const others: Requeue[] = [];
            const stay = new Set<SubmissionId>();
            const requeuedIds: number[] = [];
            const droppedEntries: unknown[] = [];

            for (const other of items) {
                // Writes stay in the queue by themselves; the reports go back to their courier when withdrawn.
                if (other.id === item?.id || other.mode === "write" || other.id === batch?.id) {
                    continue;
                }

                const first = (await tx.submission(other.id))?.requestId;
                const person = requestPerson(first);

                stay.add(other.id);

                if (
                    first === undefined ||
                    person?.peer === true ||
                    !canRequeue(id, first, this.#canSteer)
                ) {
                    droppedEntries.push(other.entry);
                    continue;
                }

                requeuedIds.push(Number(other.id));
                others.push({
                    content: copyJson(other.content) as UserInput,
                    mode: other.mode,
                    // The person is in the request id: the new one keeps it, for who wrote it and whose work it is.
                    requestId: `${first.replace(/(~\d+)+$/, "")}~${other.id}`,
                    ...(other.entry === undefined
                        ? {}
                        : { entry: copyJson(other.entry) as InputEntry }),
                });
            }

            const content =
                "content" in input ? input.content : (copyJson(item!.content) as UserInput);
            const entry = "content" in input ? input.entry : item?.entry;
            const stampPlan = "content" in input ? input.stampPlan : undefined;
            const run = live.run === undefined ? undefined : Number(live.run.taskId);
            const imageCwd =
                isModelOnlyUpload(entry) || others.some((other) => isModelOnlyUpload(other.entry))
                    ? (expectedCwd ?? app.cwdOf(id))
                    : undefined;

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

            if (item !== undefined) {
                await app.delegation?.markRequeuingInTx(tx, id, Number(item.id));
                tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
            }

            for (const requeuedId of requeuedIds) {
                await app.delegation?.markRequeuingInTx(tx, id, requeuedId);
            }

            for (const droppedEntry of droppedEntries) {
                await app.delegation?.dropEntryRefInTx(tx, id, droppedEntry);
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
                    ...(entry === undefined ? {} : { entry: copyJson(entry) as InputEntry }),
                    ...(stampPlan === undefined ? {} : { stampPlan }),
                    ...(run === undefined ? {} : { run }),
                    ...(imageCwd === undefined ? {} : { expectedCwd: imageCwd }),
                    ...(item === undefined || !isModelOnlyUpload(item.entry)
                        ? {}
                        : { queuedMode: item.mode }),
                    others,
                },
                { ownership: { kind: "conversation" }, background: true, conversationId: id },
            );

            interrupts.pending[input.requestId] = Number(task);

            return { task, started: true };
        }, admissionContext);
    }
}
