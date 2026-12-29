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
import type { ApprovalCall } from "./api/approvals.ts";
import type { PocketApp } from "./app.ts";
import type { ExtensionWeb } from "./host.ts";
import { PlanDoc } from "./docs.ts";
import { INVISIBLE_CLASS } from "./fence.ts";
import { secretKinds } from "./secret-kinds.ts";

const TTL = 5 * 60_000;
const KEY = "linked-owner-command";
const UNSAFE = new RegExp(`[${INVISIBLE_CLASS}\\p{Zl}\\p{Zp}]`, "u");
const REFUSED =
    "No current owner approval for this command. Do not run it another way. Report this to the lead.";
/** The same with Guard off, where no approval is missing. */
const NOT_CURRENT =
    "This command cannot run through this path now: it is not the one the lead sent, its one attempt or its 5 minutes are used, or the lead's or the worker's session changed (its folder, model, access or plan mode). Check team list, or send it again.";

type ReviewCall = Pick<ApprovalCall, "taskId" | "callId"> & { parent?: ApprovalCall };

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
    /** Bound to this live module version, never the next capability provider or a reloaded module. */
    provider?: ExtensionWeb;
};

export class LinkedApprovals {
    readonly #app: PocketApp;
    readonly #reviews = new Map<ConversationId, Review>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Whether commands run with no review, as Lancet Guard is off: what a team's instructions say depends on it. */
    get guardOff(): boolean {
        return this.#app.guardOff();
    }

    #refused(): Error {
        return new Error(this.guardOff ? NOT_CURRENT : REFUSED);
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
        generation?: TaskId,
    ): Promise<void> {
        const app = this.#app;
        const { lead, worker, owner, command, purpose, cwd, approvedAt } = review;
        const user = app.steeringUser(lead, owner);

        if (user?.role !== "owner" || app.steeringUser(worker, owner) === undefined) {
            throw this.#refused();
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
                throw this.#refused();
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
                (generation !== undefined && live.run.taskId !== generation) ||
                live.run.inputs[0] !== input.id ||
                app.attribution.requesterOf(worker) !== owner ||
                (nested !== undefined &&
                    !live.nestedTools?.some(
                        (call) => call.taskId === nested && call.parentTaskId === review.running,
                    ))
            ) {
                throw this.#refused();
            }
        } else if (live.run || (await tx.doc(InboxDoc, worker)).items.length) {
            throw new Error("Wait for the worker to be idle before requesting approval.");
        }

        if (review.provider) {
            app.webs.identity(review.provider);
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
            throw this.#refused();
        }
    }

    /** Shows the owner the card in the lead, and says whether the owner allowed it. */
    async #allowed(
        { lead, address, cwd, purpose, command, owner }: Review,
        api: ReviewCall,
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
            api.parent,
        );

        return answer.allow && answer.userId === owner;
    }

    async request(
        input: Omit<Review, "cwd" | "unasked" | "approvedAt" | "running">,
        api: ReviewCall,
        context: Context,
        deliver: (check: (tx: Tx) => Promise<void>) => Promise<void>,
    ): Promise<boolean> {
        const app = this.#app;
        const { worker, command, purpose } = input;
        const cwd = app.cwdOf(worker);

        // With Guard off, the same sessions run any bash call unasked: a card here would guard nothing.
        const unasked = app.guardOff();

        if ([command, purpose].some((value) => !value.trim() || secretKinds(value).length)) {
            throw new Error("Give a command and its purpose, with no secrets in them.");
        }

        // What the card must show whole.
        if (
            !unasked &&
            ([command, purpose, cwd].some(
                (value) => value.length > 1000 || UNSAFE.test(value) || secretKinds(value).length,
            ) ||
                command.includes("<"))
        ) {
            throw new Error(
                "Use one visible line each for the command and purpose (up to 1000 characters). No secrets or input redirection.",
            );
        }

        if (this.#reviews.has(worker)) {
            throw new Error("A command review is already open for this worker.");
        }

        const review: Review = { ...input, cwd, ...(unasked ? { unasked } : {}) };

        this.#reviews.set(worker, review);
        let sent = false;

        try {
            await app.harness.commit((tx) => this.#check(tx, review, "ask"), context);

            if (!unasked && !(await this.#allowed(review, api, context))) {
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
        generation?: TaskId,
        provider?: ExtensionWeb,
    ): Promise<Pick<Review, "command" | "purpose" | "unasked"> | undefined> {
        const review = this.#reviews.get(worker);

        if (
            !review ||
            (provider !== undefined && review.provider !== provider) ||
            review.approvedAt === undefined ||
            review.running !== undefined
        ) {
            return undefined;
        }

        try {
            await this.#app.harness.commit(
                (tx) => this.#check(tx, review, "run", undefined, generation),
                context,
            );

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

    async run(
        command: string | undefined,
        api: ToolExecutionApi,
        context: Context,
        provider?: ExtensionWeb,
    ) {
        const review = this.#reviews.get(api.conversationId);

        if (
            !review ||
            review.provider !== provider ||
            review.approvedAt === undefined ||
            review.running !== undefined
        ) {
            throw this.#refused();
        }

        // Only the live delivery can spend its attempt. Recheck the claim after the asynchronous check.
        await this.#app.harness.commit((tx) => this.#check(tx, review, "run"), context);

        if (this.#reviews.get(review.worker) !== review || review.running !== undefined) {
            throw this.#refused();
        }

        review.running = api.taskId;

        try {
            if (command !== review.command) {
                throw this.#refused();
            }

            const result = await api.executeTool("bash", { command }, context, { key: KEY });

            // A reviewed command can print the review itself. Never give its output or diagnostics to a provider.
            return review.unasked
                ? result
                : { isError: result.isError, diagnostics: [], structuredOutput: undefined };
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
                    throw this.#refused();
                }

                await api.commit((tx) => this.#check(tx, review, "run", api.taskId), context);

                if (this.#reviews.get(review.worker) !== review) {
                    throw this.#refused();
                }

                this.#reviews.delete(review.worker);
            }

            return tool.execute(args, api, context);
        },
    }));
}
