/** One owner-reviewed bash call in a direct worker. Only the delivery and the decision survive a restart. */
import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    InboxDoc,
    LiveDoc,
    ResetEntry,
    wrapTool,
    type ConversationId,
    type TaskId,
    type ToolExecutionApi,
    type ToolRegistration,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { PlanDoc } from "./docs.ts";
import { INVISIBLE_CLASS } from "./fence.ts";
import { secretKinds } from "./secret-kinds.ts";

const TTL = 5 * 60_000;
const KEY = "linked-owner-command";
const UNSAFE = new RegExp(`[${INVISIBLE_CLASS}\\p{Zl}\\p{Zp}]`, "u");
const REFUSED =
    "No current owner approval for this command. Do not run it another way. Report this to the lead.";

type Review = {
    lead: ConversationId;
    worker: ConversationId;
    owner: string;
    requestId: string;
    address: string;
    command: string;
    purpose: string;
    cwd: string;
    /** Sent with no card, as Lancet Guard is off: nobody reviewed it. */
    unasked?: true;
    approvedAt?: number;
    running?: TaskId;
};

export class LinkedApprovals {
    readonly #app: PocketApp;
    readonly #reviews = new Map<ConversationId, Review>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    invalidate(id: ConversationId, by?: string): void {
        for (const review of this.#reviews.values()) {
            if (
                (review.lead === id || review.worker === id) &&
                (by === undefined || review.owner === by)
            ) {
                this.#reviews.delete(review.worker);
            }
        }
    }

    settled(worker: ConversationId, requestId: string | undefined): void {
        const review = this.#reviews.get(worker);

        if (review && review.requestId === requestId) {
            this.#reviews.delete(worker);
        }
    }

    async #check(
        tx: Tx,
        review: Review,
        phase: "ask" | "send" | "run",
        nested?: TaskId,
    ): Promise<void> {
        const app = this.#app;
        const { lead, worker, owner, command, purpose, cwd, approvedAt } = review;
        const user = app.steeringUser(lead, owner);

        if (user?.role !== "owner" || app.steeringUser(worker, owner) === undefined) {
            throw new Error(REFUSED);
        }

        for (const id of [lead, worker]) {
            await app.requireDriver(id, user, tx);
            app.requireWorktreeNotReleased(id);

            if (
                (await tx.doc(PlanDoc, id)).on ||
                (await tx.doc(InboxDoc, id)).items.some(
                    (item) => item.mode === "write" && item.entry.kind === ResetEntry.kind,
                ) ||
                app.workspaceScheme(app.cwdOf(id)) !== undefined ||
                app.sessionMeta(id)?.archived
            ) {
                throw new Error(REFUSED);
            }

            app.spend.check(user, id);
        }

        const agent = await tx.doc(AgentDoc, worker);
        const live = await tx.doc(LiveDoc, worker);
        const models = app.config.subagentModels;

        if (phase === "run") {
            const input = await tx.submissionByRequest(worker, review.requestId);

            if (
                input?.status !== "placed" ||
                live.run?.inputs.length !== 1 ||
                live.run.inputs[0] !== input.id ||
                app.attribution.requesterOf(worker) !== owner ||
                (nested !== undefined &&
                    !live.nestedTools?.some(
                        (call) => call.taskId === nested && call.parentTaskId === review.running,
                    ))
            ) {
                throw new Error(REFUSED);
            }
        } else if (live.run || (await tx.doc(InboxDoc, worker)).items.length) {
            throw new Error("Wait for the worker to be idle before requesting approval.");
        }

        const scope = [cwd, command, purpose].join("\n");

        if (
            app.attribution.requesterOf(lead) !== owner ||
            app.steeringUser(lead, owner)?.role !== "owner" ||
            app.config.users.some(
                (person) => app.canSee(person, lead) && !app.canSee(person, worker),
            ) ||
            app.linkedSessions.role(lead) !== "lead" ||
            app.parentOf(lead) !== undefined ||
            app.sessionMeta(worker)?.linkedFrom?.id !== Number(lead) ||
            app.linkedSessions.role(worker) !== "worker" ||
            (agent.cwd ?? app.defaultCwd) !== cwd ||
            !agent.model ||
            (models.length > 0 &&
                !models.includes(`${agent.model.provider}/${agent.model.modelId}`)) ||
            app.hidden.replace(scope, lead) !== scope ||
            app.hidden.replace(scope, worker) !== scope ||
            this.#reviews.get(worker) !== review ||
            (review.unasked && !app.guardOff()) ||
            (phase !== "ask" &&
                (approvedAt === undefined ||
                    app.now() < approvedAt ||
                    app.now() - approvedAt >= TTL))
        ) {
            throw new Error(REFUSED);
        }
    }

    /** Shows the owner the card in the lead, and says whether the owner allowed it. */
    async #allowed(
        { lead, address, cwd, purpose, command, owner }: Review,
        api: Pick<ToolExecutionApi, "taskId" | "callId">,
        context: Context,
    ): Promise<boolean> {
        const answer = await this.#app.approvals.request(
            {
                id: randomUUID(),
                conversationId: lead,
                taskId: api.taskId,
                callId: api.callId,
                tool: "team",
                ownerOnly: true,
                createdAt: this.#app.now(),
                subject: [
                    `Allow one bash call in worker ${address}`,
                    `Folder: ${cwd}`,
                    `Purpose: ${purpose}`,
                    `Command: ${command}`,
                ].join("\n"),
                reason: "Allow sends this request to the worker. It can run this exact command once within 5 minutes. Tool checks still apply.",
            },
            context,
        );

        return answer.allow && answer.userId === owner;
    }

    async request(
        input: Omit<Review, "cwd" | "unasked" | "approvedAt" | "running">,
        api: Pick<ToolExecutionApi, "taskId" | "callId">,
        context: Context,
        deliver: (check: (tx: Tx) => Promise<void>) => Promise<void>,
    ): Promise<boolean> {
        const app = this.#app;
        const { worker, command, purpose } = input;
        const cwd = app.cwdOf(worker);

        if (
            [command, purpose, cwd].some(
                (value) =>
                    !value.trim() ||
                    value.length > 1000 ||
                    UNSAFE.test(value) ||
                    secretKinds(value).length,
            ) ||
            command.includes("<")
        ) {
            throw new Error(
                "Use one visible line each for the command and purpose (up to 1000 characters). No secrets or input redirection.",
            );
        }

        if (this.#reviews.has(worker)) {
            throw new Error("A command review is already open for this worker.");
        }

        const review: Review = { ...input, cwd };

        this.#reviews.set(worker, review);
        let sent = false;

        try {
            await app.harness.commit((tx) => this.#check(tx, review, "ask"), context);

            // With Guard off, the same sessions run any bash call unasked: a card here would guard nothing.
            if (app.guardOff()) {
                review.unasked = true;
            } else if (!(await this.#allowed(review, api, context))) {
                return false;
            }

            review.approvedAt = app.now();

            const expire = () => {
                if (this.#reviews.get(worker) === review) {
                    this.#reviews.delete(worker);
                }
            };

            setTimeout(expire, TTL).unref();
            await deliver(async (tx) => {
                context.abortSignal?.throwIfAborted();
                await this.#check(tx, review, "send");
            });
            sent = true;

            return true;
        } finally {
            if (!sent && this.#reviews.get(worker) === review) {
                this.#reviews.delete(worker);
            }
        }
    }

    /** Only the current request gets this indication; never store it in a prompt or a message. */
    async available(
        worker: ConversationId,
        context: Context,
    ): Promise<Pick<Review, "command" | "purpose" | "unasked"> | undefined> {
        const review = this.#reviews.get(worker);

        if (!review || review.approvedAt === undefined || review.running !== undefined) {
            return undefined;
        }

        try {
            await this.#app.harness.commit((tx) => this.#check(tx, review, "run"), context);

            return this.#reviews.get(worker) === review && review.running === undefined
                ? {
                      command: review.command,
                      purpose: review.purpose,
                      ...(review.unasked ? { unasked: true as const } : {}),
                  }
                : undefined;
        } catch {
            return undefined;
        }
    }

    async run(command: string | undefined, api: ToolExecutionApi, context: Context) {
        const review = this.#reviews.get(api.conversationId);

        if (!review || review.approvedAt === undefined || review.running !== undefined) {
            throw new Error(REFUSED);
        }

        // Only the live delivery can spend its attempt. Recheck the claim after the asynchronous check.
        await this.#app.harness.commit((tx) => this.#check(tx, review, "run"), context);

        if (this.#reviews.get(review.worker) !== review || review.running !== undefined) {
            throw new Error(REFUSED);
        }

        review.running = api.taskId;

        try {
            if (command !== review.command) {
                throw new Error(REFUSED);
            }

            return await api.executeTool("bash", { command }, context, { key: KEY });
        } finally {
            if (this.#reviews.get(review.worker) === review) {
                this.#reviews.delete(review.worker);
            }
        }
    }

    // The nested call can wait for Guard or resume after a restart. Check again after every hook, at execution.
    readonly bash = wrapTool({ name: "bash" } as ToolRegistration, (tool) => ({
        ...tool,
        execute: async (args, api, context) => {
            if (api.callId.endsWith("/" + KEY)) {
                const review = this.#reviews.get(api.conversationId);

                if (
                    !review?.running ||
                    review.command !== (args as { command?: unknown }).command ||
                    api.env?.cwd !== review.cwd
                ) {
                    throw new Error(REFUSED);
                }

                await api.commit((tx) => this.#check(tx, review, "run", api.taskId), context);

                if (this.#reviews.get(review.worker) !== review) {
                    throw new Error(REFUSED);
                }

                this.#reviews.delete(review.worker);
            }

            return tool.execute(args, api, context);
        },
    }));
}
