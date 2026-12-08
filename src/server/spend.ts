/**
 * What Pi costs, and limits on it. A conversation's spend is its `pi.usage` total; a session's is its own and its
 * subagents'. Spend is also counted per person: work goes to whoever asked for it, the person Pi works for there when
 * the work's usage is committed. The owner can limit a session or a person. Past a limit, new messages are refused,
 * and a run that crosses it is stopped; the model request that crossed it still counts.
 */
import { copyJson } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
    type ConversationId,
    InboxDoc,
    LiveDoc,
    type SubmissionId,
    type TaskId,
    type Tx,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import {
    PeerQueueDoc,
    PeerWorkerProxiesDoc,
    RunFailureDoc,
    SessionsDoc,
    SpendDoc,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import {
    isForbiddenPeerWorkspace,
    isPeerPrincipalId,
    PEER_PRINCIPAL_PREFIX,
} from "./peers/fence.ts";
import { peerDisplayName } from "./peers/mutations.ts";
import { usageCost } from "./projection.ts";
import { requestPerson } from "./requests.ts";

const context = BACKGROUND_CONTEXT;

/** Spend stored for people a little after it happens: a run commits its usage with every response. */
const COUNT_AFTER_MS = 250;

export const dollars = (amount: number) => `$${amount.toFixed(2)}`;

type SessionSpend = { id: number; title: string; spent: number };

export type SpendSummary = {
    /** Everything Pi spent on this server; only the owner sees it. */
    total?: number;
    sessions: (SessionSpend & { budget?: number })[];
    teams: { lead: number; spent: number; members: SessionSpend[] }[];
    /** Everyone for the owner; others see themselves. */
    people: { id: string; name: string; spent: number; budget?: number }[];
};

export class Spend {
    readonly #app: PocketApp;
    /** Each conversation's spend so far. */
    readonly #costs = new Map<ConversationId, number>();
    /** Attributed remote peer worker spend per A source conversation (monotonically non-decreasing). */
    readonly #remoteWorkerCosts = new Map<ConversationId, number>();
    /** Spend added to people but not stored yet, per conversation and person. */
    readonly #owed = new Map<ConversationId, Map<string, number>>();
    /** Spend batch currently being flushed to `SpendDoc` so effective totals have no gap or double count. */
    #flushing:
        | {
              totals: Map<string, number>;
              peerSessions: Map<string, Map<number, number>>;
              stage: "queued" | "committing";
          }
        | undefined;
    #counting: Promise<void> | undefined;
    /** What `SpendDoc` says each person spent, as of the last count. */
    #people: Record<string, number> = {};
    /** What `SpendDoc` says each peer link spent per own-origin root session, as of the last count. */
    #peerSessions: Record<string, Record<string, number>> = {};
    /** Active target-specific stops per conversation, keyed by captured run task id. */
    readonly #stopping = new Map<ConversationId, { task: TaskId; done: Promise<void> }>();
    /** Runs already announced as stopped for a spend limit, until the run ends. */
    readonly #notified = new Set<ConversationId>();
    #timer: NodeJS.Timeout | undefined;
    /** Told when the owner changes a limit: work held back by one may go now. */
    readonly #limits = new Set<() => void>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * Start from what is stored: every conversation's spend, then count what a crash left uncounted. That goes to whoever
     * Pi works for there now, as whom it was for is not stored.
     */
    async load(ids: readonly ConversationId[]): Promise<void> {
        const harness = this.#app.harness;

        for (const id of ids) {
            this.#costs.set(id, usageCost(await harness.snapshot(UsageDoc, id, context)));
            const proxies = await harness.snapshot(PeerWorkerProxiesDoc, id, context);

            this.#setRemoteWorkerCost(id, proxies ?? null);
        }

        if ((await harness.snapshot(SpendDoc, context)) === undefined) {
            // The first start that counts spend per person: what was spent before is nobody's, rather than all of it
            // going to whoever wrote last in each conversation.
            await harness.commit(async (tx) => {
                const doc = await tx.doc(SpendDoc);

                for (const [id, cost] of this.#costs) {
                    doc.counted[String(id)] = cost;
                }
            }, context);
        }

        const stored = await harness.snapshot(SpendDoc, context);

        this.#people = { ...stored?.people };
        this.#peerSessions = this.#clonePeerSessions(stored?.peerSessions);

        for (const id of ids) {
            const added = (this.#costs.get(id) ?? 0) - (stored?.counted[String(id)] ?? 0);

            if (added > 0) {
                this.#owe(id, this.payer(id), added);
            }
        }

        await this.#count();
        const counted = await harness.snapshot(SpendDoc, context);

        this.#people = { ...counted?.people };
        this.#peerSessions = this.#clonePeerSessions(counted?.peerSessions);
        this.#stopOverLimit();

        // Startup runs with the harness paused: drop queued inputs whose payer/session is already at or above cap.
        for (const id of ids) {
            const inbox = await harness.snapshot(InboxDoc, id, context);
            const peerQueue = await harness.snapshot(PeerQueueDoc, id, context);
            const hasInbox = inbox !== undefined && inbox.items.length > 0;
            const hasPeerQueue = peerQueue !== undefined && peerQueue.items.length > 0;

            if (hasInbox || hasPeerQueue) {
                await harness.commit(
                    (tx) => this.#pruneOverLimitInboxInTx(tx, id, hasInbox, hasPeerQueue),
                    context,
                );
            }
        }
    }

    /** Add spend in a conversation to a person, to be stored with the next count. */
    #owe(id: ConversationId, payer: string, added: number): void {
        const owed = this.#owed.get(id) ?? new Map<string, number>();

        owed.set(payer, (owed.get(payer) ?? 0) + added);
        this.#owed.set(id, owed);
    }

    /** Whether `id` currently has accrued usage waiting to flush to `SpendDoc`. */
    hasOwed(id: ConversationId): boolean {
        return this.#owed.has(id);
    }

    /** Flush accrued usage into `SpendDoc` immediately (serialized across overlapping calls). */
    flush(): Promise<void> {
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }

        return this.#count();
    }

    /**
     * A conversation's usage changed: called from the commit listener, when whom Pi works for is who asked for this
     * work. Storing it waits for a moment.
     */
    usageChanged(id: ConversationId, usage: UsageState | null, alreadyPaid = false): void {
        const cost = usageCost(usage ?? undefined);
        // An auxiliary request pays all its usage in this commit. Do not infer another debt from rounded totals.
        const added = alreadyPaid ? 0 : cost - (this.#costs.get(id) ?? 0);

        this.#costs.set(id, cost);

        if (added > 0) {
            const payer = this.payer(id);

            this.#owe(id, payer, added);

            if (isPeerPrincipalId(payer)) {
                const target = this.#peerOriginRootLinkForPayer(id, payer);

                if (target !== undefined) {
                    this.#app
                        .peerRunOutcomes()
                        ?.recordLivePeerUsage(target.root, target.linkId, added);
                }
            }
        }

        this.#timer ??= setTimeout(() => {
            this.#timer = undefined;
            void this.#count().catch((error: unknown) =>
                this.#app.log(`spend not counted: ${describe(error)}`),
            );
        }, COUNT_AFTER_MS);
    }

    /** Follow stored spend, including auxiliary requests that pay their captured person atomically. */
    countedChanged(stored: {
        people: Record<string, number>;
        peerSessions?: Record<string, Record<string, number>>;
    }): void {
        this.#people = { ...stored.people };
        this.#peerSessions = this.#clonePeerSessions(stored.peerSessions);

        // Pi Durable publishes `SpendDoc` commits in line order and blocks later `SpendDoc` reads/writes until
        // publication, so once `#flushAll` marks `stage = "committing"`, this publication is that exact flush batch.
        if (this.#flushing?.stage === "committing") {
            this.#flushing = undefined;
        }
    }

    /** Record an auxiliary model request with its captured payer, even if another run has started since. */
    async recordModelUsage(
        id: ConversationId,
        payer: string,
        message: AssistantMessage,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const models = (await tx.doc(UsageDoc, id)).models as Record<string, Usage>;
            const key = `${message.provider}/${message.model}`;
            const usage = message.usage;
            const total = Object.hasOwn(models, key) ? models[key] : undefined;

            if (total === undefined) {
                // The provider/model key contains a slash, so it cannot be a prototype setter.
                models[key] = copyJson(usage, {
                    omitUndefinedProperties: true,
                }) as unknown as Usage;
            } else {
                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "totalTokens",
                ] as const) {
                    total[field] += usage[field];
                }

                for (const field of ["cacheWrite1h", "reasoning"] as const) {
                    if (usage[field] !== undefined) {
                        total[field] = (total[field] ?? 0) + usage[field];
                    }
                }

                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "total",
                ] as const) {
                    total.cost[field] += usage.cost[field];
                }
            }

            // Atomic with usage: a restart cannot lose the payer or charge this request twice.
            const spend = await tx.doc(SpendDoc);

            spend.counted[String(id)] = (spend.counted[String(id)] ?? 0) + usage.cost.total;
            spend.people[payer] = (spend.people[payer] ?? 0) + usage.cost.total;
            this.#creditPeerSessionInTx(spend, id, payer, usage.cost.total);
        }, context);

        if (message.usage.cost.total > 0 && isPeerPrincipalId(payer)) {
            const target = this.#peerOriginRootLinkForPayer(id, payer);

            if (target !== undefined) {
                this.#app
                    .peerRunOutcomes()
                    ?.recordLivePeerUsage(target.root, target.linkId, message.usage.cost.total);
            }
        }

        this.#stopOverLimit();
    }

    /** Who pays for a conversation's work: whoever asked for it, else whoever started the session, else the owner. */
    payer(id: ConversationId): string {
        const app = this.#app;

        return (
            app.attribution.requesterOf(id) ??
            app.sessionMeta(app.rootOf(id))?.createdBy ??
            app.config.users.find((user) => user.role === "owner")!.id
        );
    }

    /** Store the spend added to people, then stop work that went past a limit. */
    async #count(): Promise<void> {
        if (this.#counting !== undefined) {
            await this.#counting;

            if (this.#owed.size === 0) {
                return;
            }
        }

        const run = this.#flushAll();

        this.#counting = run;

        try {
            await run;
        } finally {
            if (this.#counting === run) {
                this.#counting = undefined;
            }
        }
    }

    async #flushAll(): Promise<void> {
        let flushedAny = false;

        while (this.#owed.size > 0) {
            const owed = [...this.#owed];
            const totals = new Map<string, number>();
            const peerSessions = new Map<string, Map<number, number>>();

            for (const [id, payers] of owed) {
                for (const [payer, added] of payers) {
                    totals.set(payer, (totals.get(payer) ?? 0) + added);

                    const target = this.#peerOriginRootLinkForPayer(id, payer);

                    if (target !== undefined && Number.isFinite(added) && added > 0) {
                        let bySession = peerSessions.get(target.linkId);

                        if (bySession === undefined) {
                            bySession = new Map<number, number>();
                            peerSessions.set(target.linkId, bySession);
                        }

                        bySession.set(target.root, (bySession.get(target.root) ?? 0) + added);
                    }
                }
            }

            this.#owed.clear();
            const batch: {
                totals: Map<string, number>;
                peerSessions: Map<string, Map<number, number>>;
                stage: "queued" | "committing";
            } = {
                totals,
                peerSessions,
                stage: "queued",
            };

            this.#flushing = batch;
            let writtenPeople: Record<string, number> | undefined;
            let writtenPeerSessions: Record<string, Record<string, number>> | undefined;

            try {
                await this.#app.harness.commit(async (tx) => {
                    const doc = await tx.doc(SpendDoc);

                    for (const [id, payers] of owed) {
                        for (const [payer, added] of payers) {
                            doc.counted[String(id)] = (doc.counted[String(id)] ?? 0) + added;
                            doc.people[payer] = (doc.people[payer] ?? 0) + added;
                            this.#creditPeerSessionInTx(doc, id, payer, added);
                        }
                    }

                    writtenPeople = { ...doc.people };
                    writtenPeerSessions = this.#clonePeerSessions(doc.peerSessions);
                    batch.stage = "committing";
                }, context);
            } catch (error) {
                if (this.#flushing === batch) {
                    this.#flushing = undefined;
                }

                // Still owed: the next count stores it.
                for (const [id, payers] of owed) {
                    for (const [payer, added] of payers) {
                        this.#owe(id, payer, added);
                    }
                }

                throw error;
            }

            // During `load()` (before `observeCommits` attaches), `countedChanged` will not fire: settle here.
            if (this.#flushing === batch) {
                if (writtenPeople !== undefined) {
                    this.#people = writtenPeople;
                }

                if (writtenPeerSessions !== undefined) {
                    this.#peerSessions = writtenPeerSessions;
                }

                this.#flushing = undefined;
            }

            flushedAny = true;
        }

        if (flushedAny) {
            this.#stopOverLimit();
        }
    }

    /** What one conversation spent, its subagents not counted: a subagent's own cost. */
    conversationSpent(id: ConversationId): number {
        return this.#costs.get(id) ?? 0;
    }

    /** What a session spent: itself and its subagents. */
    sessionSpent(root: ConversationId): number {
        let spent = 0;

        for (const [id, cost] of this.#costs) {
            if (this.#app.rootOf(id) === root) {
                spent += cost;
            }
        }

        return spent;
    }

    /**
     * The session at the top of a linked family (`linked-sessions.ts`): the one that started this one, and so on up. A
     * session no link started is its own.
     */
    teamRoot(root: ConversationId): ConversationId {
        const seen = new Set<ConversationId>([root]);
        let at = root;

        for (;;) {
            const from = this.#app.sessionMeta(at)?.linkedFrom?.id as ConversationId | undefined;

            if (from === undefined || seen.has(from)) {
                return at;
            }

            seen.add(from);
            at = from;
        }
    }

    /** Follow durable attributed remote worker spend on `PeerWorkerProxiesDoc` commits. */
    remoteSpendChanged(
        id: ConversationId,
        doc: { items?: Readonly<Record<string, { countedSpendUsd?: number }>> } | null,
    ): void {
        if (this.#setRemoteWorkerCost(id, doc)) {
            this.#stopOverLimit();
        }
    }

    #setRemoteWorkerCost(
        id: ConversationId,
        doc: { items?: Readonly<Record<string, { countedSpendUsd?: number }>> } | null,
    ): boolean {
        let total = 0;

        if (doc?.items !== undefined) {
            for (const proxy of Object.values(doc.items)) {
                const amount = proxy.countedSpendUsd;

                if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
                    total += amount;
                }
            }
        }

        const prev = this.#remoteWorkerCosts.get(id) ?? 0;
        // Remote worker spend is monotonically non-decreasing (never negative refunds).
        const next = Math.max(prev, total);

        if (next > 0) {
            this.#remoteWorkerCosts.set(id, next);
        } else {
            this.#remoteWorkerCosts.delete(id);
        }

        return next > prev;
    }

    /** What a linked family spent: its top session and every session linked under it, subagents and remote workers included. */
    #teamSpent(top: ConversationId): number {
        let spent = 0;

        for (const [id, cost] of this.#costs) {
            if (this.teamRoot(this.#app.rootOf(id)) === top) {
                spent += cost;
            }
        }

        for (const [sourceId, remoteCost] of this.#remoteWorkerCosts) {
            if (remoteCost > 0 && this.teamRoot(this.#app.rootOf(sourceId)) === top) {
                spent += remoteCost;
            }
        }

        return spent;
    }

    /**
     * What counts against a session's own limit, to show beside it: itself and its subagents, and, for a session that
     * started linked sessions, theirs too, as `#reached` counts it.
     */
    budgetSpent(root: ConversationId): number {
        return this.teamRoot(root) === root ? this.#teamSpent(root) : this.sessionSpent(root);
    }

    personSpent(userId: string): number {
        return this.#people[userId] ?? 0;
    }

    /** Accrued usage not yet stored in `SpendDoc`, plus any flush batch not yet reflected in the caller's base total. */
    uncountedPersonSpent(userId: string, includeCommitting = true): number {
        let extra = 0;

        for (const payers of this.#owed.values()) {
            extra += payers.get(userId) ?? 0;
        }

        if (
            this.#flushing !== undefined &&
            (includeCommitting || this.#flushing.stage === "queued")
        ) {
            extra += this.#flushing.totals.get(userId) ?? 0;
        }

        return extra;
    }

    /**
     * Effective B-observed spend for `userId` (including `peer:<linkId>`): durable counted spend plus accrued
     * unflushed and in-flight flushing usage, with no gap or double count on transition.
     */
    effectivePersonSpent(userId: string): number {
        return (this.#people[userId] ?? 0) + this.uncountedPersonSpent(userId, true);
    }

    /** Exact durable + unflushed peer-paid USD spend for one own-origin root session on `linkId`. */
    effectivePeerSessionSpent(linkId: string, rootSessionId: number): number {
        const durableByLink = Object.hasOwn(this.#peerSessions, linkId)
            ? this.#peerSessions[linkId]
            : undefined;
        const sidKey = String(rootSessionId);
        let total =
            durableByLink !== undefined && Object.hasOwn(durableByLink, sidKey)
                ? durableByLink[sidKey]!
                : 0;
        const principalId = `${PEER_PRINCIPAL_PREFIX}${linkId}`;

        for (const [id, payers] of this.#owed) {
            const added = payers.get(principalId) ?? 0;

            if (added > 0) {
                const target = this.#peerOriginRootLinkForPayer(id, principalId);

                if (target !== undefined && target.root === rootSessionId) {
                    total += added;
                }
            }
        }

        if (this.#flushing !== undefined) {
            total += this.#flushing.peerSessions.get(linkId)?.get(rootSessionId) ?? 0;
        }

        return Number.isFinite(total) && total > 0 ? total : 0;
    }

    /** Exact durable + unflushed peer-paid USD spend across all links and own-origin root sessions. */
    allEffectivePeerSessions(): Map<string, Map<number, number>> {
        const out = new Map<string, Map<number, number>>();

        const add = (linkId: string, sessionId: number, amount: number) => {
            if (!Number.isFinite(amount) || amount <= 0) {
                return;
            }

            let bySession = out.get(linkId);

            if (bySession === undefined) {
                bySession = new Map<number, number>();
                out.set(linkId, bySession);
            }

            bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + amount);
        };

        for (const [linkId, sessions] of Object.entries(this.#peerSessions)) {
            for (const [sidKey, amount] of Object.entries(sessions)) {
                const sid = Number(sidKey);

                if (Number.isSafeInteger(sid) && sid > 0) {
                    add(linkId, sid, amount);
                }
            }
        }

        for (const [id, payers] of this.#owed) {
            for (const [payer, added] of payers) {
                const target = this.#peerOriginRootLinkForPayer(id, payer);

                if (target !== undefined) {
                    add(target.linkId, target.root, added);
                }
            }
        }

        if (this.#flushing !== undefined) {
            for (const [linkId, sessions] of this.#flushing.peerSessions) {
                for (const [sid, added] of sessions) {
                    add(linkId, sid, added);
                }
            }
        }

        return out;
    }

    #clonePeerSessions(
        source: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
    ): Record<string, Record<string, number>> {
        const out: Record<string, Record<string, number>> = {};

        if (source === undefined) {
            return out;
        }

        for (const [linkId, sessions] of Object.entries(source)) {
            if (sessions !== null && typeof sessions === "object") {
                out[linkId] = { ...sessions };
            }
        }

        return out;
    }

    #peerOriginRootLinkForPayer(
        id: ConversationId,
        payer: string,
    ): { readonly linkId: string; readonly root: number } | undefined {
        if (!isPeerPrincipalId(payer)) {
            return undefined;
        }

        const linkId = payer.slice(PEER_PRINCIPAL_PREFIX.length);
        const root = this.#app.rootOf(id);
        const subject = this.#app.peerSessionSubject(root);

        if (
            subject.isPip ||
            isForbiddenPeerWorkspace(subject, linkId) ||
            subject.isSubagentOrInternal ||
            subject.peerOrigin?.linkId !== linkId
        ) {
            return undefined;
        }

        const rootNum = Number(root);

        return Number.isSafeInteger(rootNum) && rootNum > 0 ? { linkId, root: rootNum } : undefined;
    }

    #creditPeerSessionInTx(
        doc: { peerSessions?: Record<string, Record<string, number>> },
        id: ConversationId,
        payer: string,
        added: number,
    ): void {
        if (!Number.isFinite(added) || added <= 0) {
            return;
        }

        const target = this.#peerOriginRootLinkForPayer(id, payer);

        if (target === undefined) {
            return;
        }

        doc.peerSessions ??= {};

        if (!Object.hasOwn(doc.peerSessions, target.linkId)) {
            doc.peerSessions[target.linkId] = {};
        }

        const bySession = doc.peerSessions[target.linkId]!;
        const sidKey = String(target.root);
        const prev = Object.hasOwn(bySession, sidKey) ? bySession[sidKey]! : 0;

        bySession[sidKey] = prev + added;
    }

    /**
     * Effective B-observed spend for `userId` evaluated inside a Pi Durable transaction that read `spendDoc`:
     * includes durable `spendDoc.people[userId]` plus accrued `#owed` and any queued-but-not-yet-written flush batch.
     */
    effectivePersonSpentInTx(
        spendDoc: { readonly people: Readonly<Record<string, number>> },
        userId: string,
    ): number {
        const durable = Object.hasOwn(spendDoc.people, userId) ? spendDoc.people[userId]! : 0;

        return durable + this.uncountedPersonSpent(userId, false);
    }

    /** The limit work in a conversation reached when `userId` pays for it: the session's, team's, or theirs. */
    #reached(
        id: ConversationId,
        userId: string,
    ): { budget: number; person?: User; peer?: string; team?: true } | undefined {
        const app = this.#app;
        const root = app.rootOf(id);
        const budget = app.sessionMeta(root)?.budget;

        if (budget !== undefined && this.sessionSpent(root) >= budget) {
            return { budget };
        }

        // The budget of the session that started a team covers it all: what its linked sessions spend counts too.
        const top = this.teamRoot(root);
        const team = app.sessionMeta(top)?.budget;

        if (team !== undefined && this.#teamSpent(top) >= team) {
            return top === root ? { budget: team } : { budget: team, team: true };
        }

        if (isPeerPrincipalId(userId)) {
            const service = app.peerService();

            if (service !== undefined && !service.storageFaulted) {
                const linkId = userId.slice(PEER_PRINCIPAL_PREFIX.length);
                const link = service.getIncomingLink(linkId);

                if (link !== undefined && link.ceiling.maxSpendUsd !== null) {
                    const spent = this.effectivePersonSpent(userId);

                    if (!Number.isFinite(spent) || spent < 0 || spent >= link.ceiling.maxSpendUsd) {
                        return {
                            budget: link.ceiling.maxSpendUsd,
                            peer: peerDisplayName({ linkId: link.linkId, peerName: link.peerName }),
                        };
                    }
                }
            }

            return undefined;
        }

        const person = app.config.userById(userId);
        const limit = person === undefined || person.role === "owner" ? undefined : person.budget;

        if (limit !== undefined && this.effectivePersonSpent(userId) >= limit) {
            return { budget: limit, person };
        }

        return undefined;
    }

    /** Each root session's total spend (itself plus its subagents) computed in one O(M) pass. */
    spentBySession(): Map<ConversationId, number> {
        const totals = new Map<ConversationId, number>();

        for (const [id, cost] of this.#costs) {
            const root = this.#app.rootOf(id);

            totals.set(root, (totals.get(root) ?? 0) + cost);
        }

        return totals;
    }

    /** Throw unless this person may start more work in this session. */
    check(user: User, id: ConversationId): void {
        const reached = this.#reached(id, user.id);

        if (reached === undefined) {
            return;
        }

        const whose =
            reached.person !== undefined
                ? "You reached your"
                : reached.team
                  ? "The session that started this one reached its"
                  : "This session reached its";

        throw new HttpError(
            409,
            `${whose} ${dollars(reached.budget)} spend limit. The owner can raise it.`,
        );
    }

    /**
     * Why work Pi starts with nobody asking (a scheduled message, the next round toward a goal) may not start: a limit
     * the session or its payer reached. `userId` pays when given, else whoever asked last.
     */
    heldBack(id: ConversationId, userId = this.payer(id)): string | undefined {
        const reached = this.#reached(id, userId);

        if (reached === undefined) {
            return undefined;
        }

        return reached.peer !== undefined
            ? `${reached.peer} reached its ${dollars(reached.budget)} spend limit`
            : reached.person !== undefined
              ? `${reached.person.name} reached their ${dollars(reached.budget)} spend limit`
              : reached.team
                ? `the session that started this one reached its ${dollars(reached.budget)} spend limit`
                : `this session reached its ${dollars(reached.budget)} spend limit`;
    }

    /** Call `listener` whenever the owner changes a session's or a person's limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void {
        this.#limits.add(listener);

        return () => this.#limits.delete(listener);
    }

    #limitsChanged(): void {
        for (const listener of this.#limits) {
            listener();
        }
    }

    /** A conversation's run ended: a new one there is stopped again if it goes past a limit. */
    runEnded(id: ConversationId): void {
        this.#stopping.delete(id);
        this.#notified.delete(id);
    }

    /** Re-check every busy run against current effective spend limits without waiting for deferred flush. */
    checkOverLimit(): void {
        this.#stopOverLimit();
    }

    /** Remove only queued inputs whose own payer (or session/team) is currently over a spend limit. */
    async #pruneOverLimitInboxInTx(
        tx: Tx,
        id: ConversationId,
        checkInbox = true,
        checkPeerQueue = false,
    ): Promise<void> {
        const inbox = checkInbox ? await tx.doc(InboxDoc, id) : undefined;
        const peerQueue = checkPeerQueue ? await tx.doc(PeerQueueDoc, id) : undefined;
        const removedInbox = new Set<SubmissionId>();
        const removedPeer = new Set<number>();

        if (inbox !== undefined) {
            for (const item of inbox.items) {
                if (item.mode === "write" || item.onAbort === "keep") {
                    continue;
                }

                const reqId = (await tx.submission(item.id))?.requestId;
                const itemPayer = requestPerson(reqId)?.userId ?? this.payer(id);

                if (this.heldBack(id, itemPayer) !== undefined) {
                    removedInbox.add(item.id);
                }
            }
        }

        if (peerQueue !== undefined) {
            for (const item of peerQueue.items) {
                if (this.heldBack(id, item.principalId) !== undefined) {
                    removedPeer.add(item.submissionId);
                }
            }
        }

        if (removedInbox.size > 0 && inbox !== undefined) {
            inbox.items = inbox.items.filter((item) => !removedInbox.has(item.id));

            for (const item of removedInbox) {
                tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
            }
        }

        if (removedPeer.size > 0 && peerQueue !== undefined) {
            peerQueue.items = peerQueue.items.filter((item) => !removedPeer.has(item.submissionId));

            for (const subId of removedPeer) {
                tx.settleSubmission(subId as unknown as SubmissionId, {
                    status: "unanswered",
                    reason: "aborted",
                });
            }
        }
    }

    /**
     * Stop ONLY the captured run task `task` in `id` for spend limit `why`, and prune over-limit queued inputs
     * without affecting a later run or another payer's queued inputs.
     */
    stopOverLimitTask(id: ConversationId, task: TaskId, why: string): Promise<void> {
        const existing = this.#stopping.get(id);

        if (existing?.task === task) {
            return existing.done;
        }

        const app = this.#app;

        if (!this.#notified.has(id)) {
            this.#notified.add(id);
            app.notice("warning", `Pi stopped: ${why}.`, id);
        }

        const entry: { task: TaskId; done: Promise<void> } = {
            task,
            done: Promise.resolve(),
        };

        entry.done = app.harness
            .commit(async (tx) => {
                const live = await tx.doc(LiveDoc, id);

                if (
                    live.run !== undefined &&
                    live.run.taskId === task &&
                    app.sessionMeta(id) !== undefined
                ) {
                    (await tx.doc(RunFailureDoc, id)).stop = {
                        by: "spend",
                        note: why,
                        at: app.now(),
                    };
                }

                await this.#pruneOverLimitInboxInTx(tx, id, true, app.hasPeerQueued?.(id) === true);
            }, context)
            .then(() => app.harness.abortTask(task, context))
            .then(() => {
                void app.promoteSurvivingInbox?.(id, task);
            })
            .catch((error: unknown) => {
                if (this.#stopping.get(id) === entry) {
                    this.#stopping.delete(id);
                }

                this.#notified.delete(id);
                app.log(`could not stop ${String(id)}: ${describe(error)}`);
            });

        this.#stopping.set(id, entry);

        return entry.done;
    }

    /** Stop every run that goes on past its session's limit or its payer's, using its captured run task id. */
    #stopOverLimit(): void {
        const app = this.#app;
        const stoppedIds = new Set<ConversationId>();

        for (const [id, task] of app.busyRuns()) {
            if (this.#stopping.get(id)?.task === task) {
                stoppedIds.add(id);
                continue;
            }

            const why = this.heldBack(id);

            if (why === undefined) {
                continue;
            }

            stoppedIds.add(id);
            void this.stopOverLimitTask(id, task, why);
        }

        // Also prune over-limit items sitting in PeerQueueDoc without disturbing unrelated active local runs.
        for (const id of app.peerQueuedConversations?.() ?? []) {
            if (stoppedIds.has(id)) {
                continue;
            }

            void app.harness
                .commit((tx) => this.#pruneOverLimitInboxInTx(tx, id, false, true), context)
                .catch((error: unknown) =>
                    app.log(`could not prune peer queue ${String(id)}: ${describe(error)}`),
                );
        }

        // Promptly request exact-controlled-run Stop for active remote workers whose lead/team crossed budget.
        void app.peerAgentSessions?.stopOverBudgetWorkers().catch(() => {});
    }

    /** The owner limits what Pi may spend in a session (`null`: no limit). */
    async setSessionBudget(user: User, id: ConversationId, budget: unknown): Promise<void> {
        requireOwner(user);
        const amount = budgetOf(budget);

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                throw new HttpError(404, "Not a session");
            }

            if (amount === undefined) {
                delete meta.budget;
            } else {
                meta.budget = amount;
            }
        }, context);
        this.#limitsChanged();
        this.#stopOverLimit();
        await this.#app.collab.activity(
            id,
            user,
            amount === undefined
                ? "removed the spend limit"
                : `set a spend limit of ${dollars(amount)}`,
        );
    }

    /** The owner limits what Pi may spend for a person (`null`: no limit). */
    setPersonBudget(user: User, userId: string, budget: unknown): void {
        requireOwner(user);
        const person = this.#app.config.userById(userId);

        if (person === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (person.role === "owner") {
            throw new HttpError(400, "The owner has no spend limit");
        }

        const amount = budgetOf(budget);

        this.#app.config.updateUser(userId, { budget: amount });
        this.#limitsChanged();
        this.#stopOverLimit();
    }

    /** Spend as this person may see it: the owner sees everything, others their own sessions and themselves. */
    summary(user: User): SpendSummary {
        const app = this.#app;
        const owner = user.role === "owner";
        // Each session's spend, its subagents' with it, in one pass over every conversation.
        const byRoot = new Map<ConversationId, number>();

        for (const [id, cost] of this.#costs) {
            const root = app.rootOf(id);

            byRoot.set(root, (byRoot.get(root) ?? 0) + cost);
        }

        const visible = app.sessions(user);
        const individual = new Map(
            visible.map(({ id, title }) => [
                id,
                {
                    id,
                    title: title ?? "New session",
                    spent: byRoot.get(id as unknown as ConversationId) ?? 0,
                },
            ]),
        );
        const groups = new Map<number, SpendSummary["teams"][number]>();

        // Agent Teams has one lead and direct linked sessions. Use the visible links, not the budget rollup.
        for (const { id, linkedFrom } of visible) {
            const lead = linkedFrom && individual.get(linkedFrom.id);

            if (!lead || lead.id === id) {
                continue;
            }

            const member = individual.get(id)!;
            const group = groups.get(lead.id) ?? {
                lead: lead.id,
                spent: lead.spent,
                members: [lead],
            };

            group.members.push(member);
            group.spent += member.spent;
            groups.set(lead.id, group);
        }

        const sessions = visible.map(({ id, budget }) => {
            const own = individual.get(id)!;
            const spent =
                budget === undefined
                    ? own.spent
                    : user.sessions !== undefined
                      ? (groups.get(id)?.spent ?? own.spent)
                      : this.budgetSpent(id as unknown as ConversationId);

            return { ...own, spent, ...(budget === undefined ? {} : { budget }) };
        });
        // PiP is out of the session list, not out of the spending: its person sees what it cost.
        const pip = app.pip.idOf(user.id);

        if (pip !== undefined) {
            // With its limit, like any session's: the owner sees it, and can clear it.
            const budget = app.sessionMeta(pip)?.budget;

            sessions.push({
                id: Number(pip),
                title: "PiP",
                spent: this.budgetSpent(pip),
                ...(budget === undefined ? {} : { budget }),
            });
        }

        const people = app.config.users
            .filter((person) => owner || person.id === user.id)
            .map((person) => ({
                id: person.id,
                name: person.name,
                spent: this.personSpent(person.id),
                ...(person.budget === undefined ? {} : { budget: person.budget }),
            }));
        const total = [...this.#costs.values()].reduce((sum, cost) => sum + cost, 0);

        return {
            ...(owner ? { total } : {}),
            sessions: sessions.sort((a, b) => b.spent - a.spent),
            teams: [...groups.values()].sort((a, b) => b.spent - a.spent),
            people: people.sort((a, b) => b.spent - a.spent),
        };
    }

    close(): void {
        clearTimeout(this.#timer);
        this.#limits.clear();
    }
}

function requireOwner(user: User): void {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }
}

/** A limit from a request: dollars, or null for none. */
function budgetOf(value: unknown): number | undefined {
    if (value === null) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
        throw new HttpError(400, "budget must be an amount in dollars, or null for none");
    }

    return Math.round(value * 100) / 100;
}
