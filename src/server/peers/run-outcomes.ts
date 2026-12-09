/**
 * Durable B-side per-link terminal run-outcome journal, cost attribution watermarks, durable
 * cursors, and bounded agent long-polling for M4/P2 Slice 3 (§F, rules 34, 41, 43, 45, 46, 50).
 *
 * Security & durability invariants:
 * - Persists terminal run outcomes per link inside `PeerRunOutcomesDoc` (`pocket.sqlite`) with
 *   strict per-link retention bounds (7 days and newest 500 entries per link) and a persisted
 *   monotone clock watermark so backward clock jumps never corrupt ordering or retention.
 * - Strictly scoped to `peerOrigin.linkId === linkId` ordinary sessions (never PiP, workspace,
 *   other links, or unrelated ordinary sessions even on Drive).
 * - Never captures or emits raw tool outputs, tool arguments, thinking blocks, host paths, or
 *   raw provider error strings: captures ONLY assistant `text` blocks (<=6000 chars), safe generic
 *   failure messages, safe closed `stopBy` actor enums, verifiable `submissionIds`, and finite
 *   non-negative USD spend.
 * - Re-redacts stored `finalText` through current `HiddenValues` at read time before encoding.
 * - Detects cursor gaps (epoch change, evicted/expired sequences, future sequences) deterministically
 *   and sets `reset: true` so A's follower produces one truthful state fallback report.
 * - Immediately aborts open agent long-polls on revoke, narrow, disable, fault, or shutdown.
 */
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AssistantEntry,
    type ConversationId,
    type Cursor,
    type EntryId,
    type Storage,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import {
    type PeerDurableRunOutcome,
    type PeerLinkRunOutcomeJournal,
    PeerRunOutcomesDoc,
    type PeerRunStopBy,
    RunFailureDoc,
    SessionsDoc,
} from "../docs.ts";
import { requestPerson } from "../requests.ts";
import {
    assertPeerScope,
    createPeerPrincipal,
    isForbiddenPeerWorkspace,
    isOwnBoundPeerSandbox,
    type PeerPrincipal,
} from "./fence.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    decodeBase64Url,
    DEFAULT_PEER_EVENTS_PAGE,
    encodeBase64Url,
    isLowerHex32,
    isPlainRecord,
    MAX_EVENT_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_EVENTS_PAGE,
    MAX_RESPONSE_BYTES,
    MAX_SPEND_USD_LIMIT,
    parseBoundedJson,
    PeerProtocolError,
} from "./limits.ts";
import {
    GENERIC_PEER_RUN_FAILURE,
    type PeerEventsResponse,
    type PeerSessionSpendPoint,
    type PeerStateEvent,
    sanitizePeerPlainText,
} from "./projection.ts";

const context = BACKGROUND_CONTEXT;

/** Default retention bounds per link (§F, rule 46): 7 days and newest 500 entries. */
export const PEER_RUN_OUTCOME_RETENTION_MS = 7 * 24 * 3_600_000;
export const PEER_RUN_OUTCOME_MAX_PER_LINK = 500;

/** Hard cap on final assistant text carried in a durable peer run-end report (§F, rule 43). */
export const MAX_PEER_OUTCOME_FINAL_TEXT_CHARS = 6_000;
const MAX_PEER_OUTCOME_FINAL_TEXT_BYTES = 24 * 1024;
const MAX_RECORDED_RUN_ANCHORS = 1_000;
const MAX_SESSION_SPEND_POINTS = 100;

/** Bounded agent long-poll concurrency separate from P1 human UI pollers. */
export const MAX_PEER_AGENT_POLLERS_PER_LINK = 8;
export const MAX_PEER_AGENT_POLLERS_GLOBAL = 32;

const DURABLE_CURSOR_KEYS = new Set(["v", "e", "l", "s"]);
const EPOCH_RE = /^[a-f0-9]{24}$/;
const STOP_BY_VALUES = new Set<PeerRunStopBy>([
    "person",
    "lead",
    "spend",
    "interrupt",
    "access",
    "deadline",
    "unknown",
]);

export interface PeerRunOutcomesOptions {
    readonly retentionMs?: number;
    readonly maxPerLink?: number;
    readonly clock?: Clock;
}

export interface RecordPeerRunEndedInput {
    readonly sessionId: number;
    readonly linkId: string;
    readonly outcome: "done" | "failed" | "aborted";
    readonly submissionIds: readonly string[];
    readonly answerEntryId?: number;
    readonly lastInputEntryId?: number;
    readonly stopBy?: PeerRunStopBy;
    readonly isPeerAttributed: boolean;
}

interface ActiveAgentPoller {
    readonly linkId: string;
    readonly spendSnapshot: ReadonlyMap<number, number>;
    wake(reason: "event" | "spend" | "timeout" | "abort"): void;
}

function roundUsd(value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
        return 0;
    }

    return Math.min(MAX_SPEND_USD_LIMIT, Math.round(value * 1_000_000) / 1_000_000);
}

function normalizeStopBy(raw: unknown): PeerRunStopBy {
    return typeof raw === "string" && STOP_BY_VALUES.has(raw as PeerRunStopBy)
        ? (raw as PeerRunStopBy)
        : "unknown";
}

function truncateCodePoints(
    raw: string,
    maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
    const chars = [...raw];

    if (chars.length <= maxChars) {
        return { text: raw, truncated: false };
    }

    return { text: chars.slice(0, maxChars).join(""), truncated: true };
}

function extractAssistantTextOnly(content: unknown): string {
    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];

    for (const part of content as { type?: unknown; text?: unknown }[]) {
        if (
            part !== null &&
            typeof part === "object" &&
            part.type === "text" &&
            typeof part.text === "string" &&
            part.text !== ""
        ) {
            parts.push(part.text);
        }
    }

    return parts.join("\n").trim();
}

function newLinkJournal(): PeerLinkRunOutcomeJournal {
    return {
        epoch: randomBytes(12).toString("hex"),
        nextSeq: 0,
        prunedThroughSeq: 0,
        items: [],
        sessionSpend: {},
        legacySessionSpendBase: {},
        recordedRuns: [],
    };
}

function pruneLinkJournalInPlace(
    journal: PeerLinkRunOutcomeJournal,
    effectiveNow: number,
    retentionMs: number,
    maxPerLink: number,
): boolean {
    const cutoff = effectiveNow - retentionMs;
    let changed = false;

    if (journal.items.length > 0) {
        const kept: PeerDurableRunOutcome[] = [];

        for (const item of journal.items) {
            if (item.at < cutoff) {
                if (item.seq > journal.prunedThroughSeq) {
                    journal.prunedThroughSeq = item.seq;
                }

                changed = true;
            } else {
                kept.push(item);
            }
        }

        if (kept.length > maxPerLink) {
            const dropCount = kept.length - maxPerLink;

            for (let index = 0; index < dropCount; index += 1) {
                const dropped = kept[index]!;

                if (dropped.seq > journal.prunedThroughSeq) {
                    journal.prunedThroughSeq = dropped.seq;
                }
            }

            kept.splice(0, dropCount);
            changed = true;
        }

        if (changed) {
            journal.items = kept;
        }
    }

    if (journal.recordedRuns.length > MAX_RECORDED_RUN_ANCHORS) {
        journal.recordedRuns.splice(0, journal.recordedRuns.length - MAX_RECORDED_RUN_ANCHORS);
        changed = true;
    }

    return changed;
}

/**
 * Durable B-side run-outcomes journal and agent long-poll coordinator backed by `PeerRunOutcomesDoc`.
 */
export class PeerRunOutcomesJournal {
    readonly #app: PocketApp;
    readonly #retentionMs: number;
    readonly #maxPerLink: number;
    readonly #clock: Clock;
    readonly #pollers = new Set<ActiveAgentPoller>();
    readonly #pollersByLink = new Map<string, number>();
    /** Monotonic in-memory peer-attributed spend per `(linkId, sessionId)` synced from `Spend` + DB. */
    readonly #livePeerSpend = new Map<string, Map<number, number>>();
    /** Persisted pre-upgrade peer-paid baseline per `(linkId, sessionId)` (0 for new-format sessions). */
    readonly #legacySpendBase = new Map<string, Map<number, number>>();
    /** Monotonic spend-page delivery sequence per link for non-starving fair selection/paging. */
    readonly #spendDeliverySeq = new Map<string, number>();
    /** Last delivered spend and delivery sequence per `(linkId, sessionId)` for non-starving paging. */
    readonly #deliveredSpend = new Map<
        string,
        Map<number, { readonly spend: number; readonly seq: number }>
    >();
    /** Sessions with fresh live peer spend awaiting delivery in an agent events response. */
    readonly #pendingLiveSpend = new Map<string, Map<number, number>>();
    /** Monotonic per-link event version incremented on each committed terminal run outcome. */
    readonly #linkEventVersion = new Map<string, number>();
    readonly #inFlightWrites = new Set<Promise<void>>();
    #disposed = false;

    constructor(app: PocketApp, options: PeerRunOutcomesOptions = {}) {
        this.#app = app;
        this.#retentionMs = Math.max(1_000, options.retentionMs ?? PEER_RUN_OUTCOME_RETENTION_MS);
        this.#maxPerLink = Math.min(
            Math.max(1, options.maxPerLink ?? PEER_RUN_OUTCOME_MAX_PER_LINK),
            PEER_RUN_OUTCOME_MAX_PER_LINK,
        );
        this.#clock = options.clock ?? { now: () => app.now() };
    }

    /** Current number of open agent event pollers (diagnostic/test helper). */
    openPollerCount(linkId?: string): number {
        if (linkId === undefined) {
            return this.#pollers.size;
        }

        return this.#pollersByLink.get(linkId) ?? 0;
    }

    /** Wait for any pending background journal writes to settle (used on graceful close/tests). */
    async flushPendingWrites(): Promise<void> {
        while (this.#inFlightWrites.size > 0) {
            await Promise.allSettled([...this.#inFlightWrites]);
        }
    }

    /** Abort all open agent pollers for one link (revoke, narrow, expiry). */
    abortLinkPollers(linkId: string): void {
        for (const poller of [...this.#pollers]) {
            if (poller.linkId === linkId) {
                poller.wake("abort");
            }
        }
    }

    /** Abort every open agent poller across all links (disable, fault, shutdown). */
    abortAllPollers(): void {
        for (const poller of [...this.#pollers]) {
            poller.wake("abort");
        }
    }

    /** Stop all open pollers without deleting durable SQLite data (called on disable/close). */
    dispose(): void {
        this.#disposed = true;
        this.abortAllPollers();
        this.#livePeerSpend.clear();
        this.#legacySpendBase.clear();
        this.#spendDeliverySeq.clear();
        this.#deliveredSpend.clear();
        this.#pendingLiveSpend.clear();
        this.#linkEventVersion.clear();
    }

    /**
     * Permanently retire a revoked/expired incoming link's journal state and abort its pollers.
     */
    async retireLink(linkId: string): Promise<void> {
        this.abortLinkPollers(linkId);
        this.#livePeerSpend.delete(linkId);
        this.#legacySpendBase.delete(linkId);
        this.#spendDeliverySeq.delete(linkId);
        this.#deliveredSpend.delete(linkId);
        this.#pendingLiveSpend.delete(linkId);
        this.#linkEventVersion.delete(linkId);

        if (!isLowerHex32(linkId)) {
            return;
        }

        await this.#app.harness
            .commit(async (tx) => {
                const doc = await tx.doc(PeerRunOutcomesDoc);

                if (Object.hasOwn(doc.links, linkId)) {
                    delete doc.links[linkId];
                }
            }, context)
            .catch(() => {});
    }

    /**
     * Load persisted peer session spend watermarks at startup (for both busy and idle own-origin
     * sessions, strictly excluding local/other-payer costs) and recover any terminal outcomes that
     * completed just before a crash before the journal write committed.
     */
    async loadAndRecover(storage?: Storage): Promise<void> {
        const snapshot = await this.#app.harness.snapshot(PeerRunOutcomesDoc, context);
        const legacyBackfill = new Map<string, Map<string, number>>();
        const journalSpendByLink = new Map<string, Map<number, number>>();

        if (snapshot !== undefined) {
            for (const [linkId, journal] of Object.entries(snapshot.links)) {
                const storedBase = journal.legacySessionSpendBase;
                const bySessionSpend = new Map<number, number>();

                for (const [sidKey, spent] of Object.entries(journal.sessionSpend)) {
                    const num = Number(sidKey);

                    if (
                        !Number.isSafeInteger(num) ||
                        num <= 0 ||
                        !Number.isFinite(spent) ||
                        spent < 0
                    ) {
                        continue;
                    }

                    const cleanStored = roundUsd(spent);

                    if (cleanStored > 0) {
                        bySessionSpend.set(num, cleanStored);
                    }

                    if (storedBase !== undefined && Object.hasOwn(storedBase, sidKey)) {
                        this.#setLegacyBase(linkId, num, roundUsd(storedBase[sidKey]!));
                    } else if (cleanStored > 0) {
                        // Pre-upgrade DB sessionSpend recorded before atomic SpendDoc.peerSessions
                        // existed: preserve its exact peer-paid balance as the durable legacy base
                        // without guessing any payer from mixed-payer SpendDoc.counted.
                        this.#setLegacyBase(linkId, num, cleanStored);

                        let linkBackfill = legacyBackfill.get(linkId);

                        if (linkBackfill === undefined) {
                            linkBackfill = new Map<string, number>();
                            legacyBackfill.set(linkId, linkBackfill);
                        }

                        linkBackfill.set(sidKey, cleanStored);
                    }
                }

                if (storedBase !== undefined) {
                    for (const [sidKey, base] of Object.entries(storedBase)) {
                        const num = Number(sidKey);

                        if (
                            Number.isSafeInteger(num) &&
                            num > 0 &&
                            Number.isFinite(base) &&
                            base >= 0
                        ) {
                            this.#setLegacyBase(linkId, num, roundUsd(base));
                        }
                    }
                }

                if (bySessionSpend.size > 0) {
                    journalSpendByLink.set(linkId, bySessionSpend);
                }
            }
        }

        if (legacyBackfill.size > 0) {
            await this.#app.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerRunOutcomesDoc);

                for (const [linkId, entries] of legacyBackfill) {
                    const journal = Object.hasOwn(doc.links, linkId)
                        ? doc.links[linkId]
                        : undefined;

                    if (journal === undefined) {
                        continue;
                    }

                    journal.legacySessionSpendBase ??= {};

                    for (const [sidKey, base] of entries) {
                        if (!Object.hasOwn(journal.legacySessionSpendBase, sidKey)) {
                            journal.legacySessionSpendBase[sidKey] = base;
                        }
                    }
                }
            }, context);
        }

        // Rebuild exact durable link/session peer-paid cumulative USD for BOTH busy and idle
        // own-origin sessions from `legacyBase + SpendDoc.peerSessions` (never from mixed-payer
        // `sessionSpent`).
        const effectivePeerSessions = this.#app.spend.allEffectivePeerSessions();
        const allLinkIds = new Set<string>([
            ...journalSpendByLink.keys(),
            ...this.#legacySpendBase.keys(),
            ...effectivePeerSessions.keys(),
        ]);

        for (const linkId of allLinkIds) {
            const sessionIds = new Set<number>();

            for (const sid of journalSpendByLink.get(linkId)?.keys() ?? []) {
                sessionIds.add(sid);
            }

            for (const sid of this.#legacySpendBase.get(linkId)?.keys() ?? []) {
                sessionIds.add(sid);
            }

            for (const sid of effectivePeerSessions.get(linkId)?.keys() ?? []) {
                sessionIds.add(sid);
            }

            for (const sid of sessionIds) {
                if (!this.#isEligibleOwnOriginSession(linkId, sid)) {
                    continue;
                }

                const storedJournalSpend = journalSpendByLink.get(linkId)?.get(sid) ?? 0;
                const legacyBase = this.#legacySpendBase.get(linkId)?.get(sid) ?? 0;
                const effectiveFromSpend = effectivePeerSessions.get(linkId)?.get(sid) ?? 0;
                const exactTotal = Math.max(
                    storedJournalSpend,
                    roundUsd(legacyBase + effectiveFromSpend),
                );

                if (exactTotal <= 0) {
                    continue;
                }

                this.#setLiveSpend(linkId, sid, exactTotal);

                // If a controlled run resumed across restart with mid-run peer spend already accrued
                // beyond the last settled journal entry, mark it pending so A followers receive it
                // immediately on their first post-restart poll.
                if (
                    this.#app.isBusy(sid as unknown as ConversationId) &&
                    exactTotal > storedJournalSpend
                ) {
                    this.#markPendingLiveSpend(linkId, sid, exactTotal);
                }
            }
        }

        if (storage === undefined) {
            return;
        }

        // Recover any peerOrigin session whose newest settled peer submission was not yet journaled.
        const sessions = this.#app.sessionCatalogue();

        for (const [sidStr, meta] of Object.entries(sessions)) {
            if (meta.peerOrigin === undefined || meta.pip !== undefined) {
                continue;
            }

            const sessionId = Number(sidStr);

            if (!Number.isSafeInteger(sessionId) || sessionId < 1) {
                continue;
            }

            const cid = sessionId as unknown as ConversationId;
            const subject = this.#app.peerSessionSubject(cid);

            if (
                !subject.exists ||
                subject.removed ||
                isForbiddenPeerWorkspace(subject, meta.peerOrigin.linkId) ||
                this.#app.isBusy(cid)
            ) {
                continue;
            }

            const linkId = meta.peerOrigin.linkId;
            const liveLink = this.#app.peerService()?.getIncomingLink(linkId);

            if (liveLink === undefined) {
                continue;
            }

            if (
                !this.#isEligibleOwnOriginSession(linkId, sessionId, createPeerPrincipal(liveLink))
            ) {
                continue;
            }

            await this.#recoverIdleSessionOutcome(storage, cid, sessionId, linkId);
        }
    }

    async #recoverIdleSessionOutcome(
        storage: Storage,
        cid: ConversationId,
        sessionId: number,
        linkId: string,
    ): Promise<void> {
        let cursor: Cursor | undefined;
        let newestSettled:
            | {
                  readonly id: number;
                  readonly status: "done" | "unanswered";
                  readonly reason?: string;
                  readonly entry?: number;
                  readonly answer?: number;
                  readonly isPeer: boolean;
              }
            | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: cid },
                256,
                cursor,
                context,
            );

            for (const record of page.items) {
                if (
                    record.type !== "input" ||
                    (record.status !== "done" && record.status !== "unanswered")
                ) {
                    continue;
                }

                const person = requestPerson(record.requestId);
                const subId = Number(record.id);

                if (newestSettled === undefined || subId > newestSettled.id) {
                    newestSettled = {
                        id: subId,
                        status: record.status,
                        reason: record.status === "unanswered" ? record.reason : undefined,
                        entry: record.entry === undefined ? undefined : Number(record.entry),
                        answer: record.status === "done" ? Number(record.answer) : undefined,
                        isPeer: person?.peer === true && person.linkId === linkId,
                    };
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        if (newestSettled === undefined || !newestSettled.isPeer) {
            return;
        }

        const runFailure = await this.#app.harness.snapshot(RunFailureDoc, cid, context);
        const outcome: "done" | "failed" | "aborted" =
            newestSettled.status === "done"
                ? "done"
                : newestSettled.reason === "aborted"
                  ? "aborted"
                  : "failed";

        await this.recordRunEnded({
            sessionId,
            linkId,
            outcome,
            submissionIds: [String(newestSettled.id)],
            ...(newestSettled.answer === undefined ? {} : { answerEntryId: newestSettled.answer }),
            ...(newestSettled.entry === undefined ? {} : { lastInputEntryId: newestSettled.entry }),
            ...(outcome === "aborted" ? { stopBy: normalizeStopBy(runFailure?.stop?.by) } : {}),
            isPeerAttributed: true,
        });
    }

    /**
     * Synchronously record positive peer-attributed spend delta during an active run and wake
     * open agent pollers on that link so A can detect budget overruns mid-run.
     */
    recordLivePeerUsage(sessionId: number, linkId: string, addedUsd: number): void {
        if (this.#disposed || !Number.isFinite(addedUsd) || addedUsd <= 0) {
            return;
        }

        if (!this.#isEligibleOwnOriginSession(linkId, sessionId)) {
            return;
        }

        const prev = this.livePeerSessionSpend(linkId, sessionId);
        const legacyBase = this.#legacySpendBase.get(linkId)?.get(sessionId) ?? 0;
        const effectiveFromSpend = this.#app.spend.effectivePeerSessionSpent(linkId, sessionId);
        const next =
            effectiveFromSpend > 0
                ? Math.max(prev, roundUsd(legacyBase + effectiveFromSpend))
                : roundUsd(prev + addedUsd);

        if (next <= prev) {
            return;
        }

        this.#setLiveSpend(linkId, sessionId, next);
        this.#markPendingLiveSpend(linkId, sessionId, next);

        for (const poller of [...this.#pollers]) {
            if (poller.linkId !== linkId) {
                continue;
            }

            const seen = poller.spendSnapshot.get(sessionId) ?? 0;

            if (next > seen) {
                poller.wake("spend");
            }
        }
    }

    /** Current monotonic peer-attributed USD spend for `(linkId, sessionId)`. */
    livePeerSessionSpend(linkId: string, sessionId: number): number {
        return this.#livePeerSpend.get(linkId)?.get(sessionId) ?? 0;
    }

    #isEligibleOwnOriginSession(
        linkId: string,
        sessionId: number,
        principal?: PeerPrincipal,
    ): boolean {
        const subject = this.#app.peerSessionSubject(sessionId as unknown as ConversationId);

        if (
            subject.isPip ||
            isForbiddenPeerWorkspace(subject, linkId) ||
            subject.isSubagentOrInternal ||
            (subject.exists && !subject.removed && subject.peerOrigin?.linkId !== linkId)
        ) {
            return false;
        }

        const effectivePrincipal =
            principal ??
            (() => {
                const liveLink = this.#app.peerService()?.getIncomingLink(linkId);

                return liveLink === undefined ? undefined : createPeerPrincipal(liveLink);
            })();

        if (effectivePrincipal?.ceiling.sandboxOnly === true) {
            if (!subject.exists || subject.removed || !isOwnBoundPeerSandbox(linkId, subject)) {
                return false;
            }
        }

        return true;
    }

    #setLegacyBase(linkId: string, sessionId: number, amount: number): void {
        const clean = roundUsd(amount);
        let bySession = this.#legacySpendBase.get(linkId);

        if (bySession === undefined) {
            bySession = new Map<number, number>();
            this.#legacySpendBase.set(linkId, bySession);
        }

        if (!bySession.has(sessionId)) {
            bySession.set(sessionId, clean);
        }
    }

    #markPendingLiveSpend(linkId: string, sessionId: number, amount: number): void {
        const clean = roundUsd(amount);

        if (clean <= 0) {
            return;
        }

        const delivered = this.#deliveredSpend.get(linkId)?.get(sessionId)?.spend ?? 0;

        if (clean <= delivered) {
            return;
        }

        let bySession = this.#pendingLiveSpend.get(linkId);

        if (bySession === undefined) {
            bySession = new Map<number, number>();
            this.#pendingLiveSpend.set(linkId, bySession);
        }

        const prev = bySession.get(sessionId) ?? 0;

        if (clean > prev) {
            bySession.set(sessionId, clean);
        }
    }

    #setLiveSpend(linkId: string, sessionId: number, amount: number): void {
        const clean = roundUsd(amount);
        let bySession = this.#livePeerSpend.get(linkId);

        if (bySession === undefined) {
            bySession = new Map<number, number>();
            this.#livePeerSpend.set(linkId, bySession);
        }

        const prev = bySession.get(sessionId) ?? 0;

        if (clean > prev) {
            bySession.set(sessionId, clean);
        }
    }

    /** Fire-and-forget wrapper tracked by `#inFlightWrites` for commit-listener callers. */
    scheduleRecordRunEnded(input: RecordPeerRunEndedInput): void {
        if (this.#disposed) {
            return;
        }

        const task: Promise<void> = this.recordRunEnded(input).then(
            () => {},
            () => {},
        );

        this.#inFlightWrites.add(task);
        void task.finally(() => {
            this.#inFlightWrites.delete(task);
        });
    }

    /** Durably persist one terminal run outcome into `PeerRunOutcomesDoc` and wake link pollers. */
    async recordRunEnded(
        input: RecordPeerRunEndedInput,
    ): Promise<PeerDurableRunOutcome | undefined> {
        if (this.#disposed || !isLowerHex32(input.linkId)) {
            return undefined;
        }

        if (!this.#isEligibleOwnOriginSession(input.linkId, input.sessionId)) {
            return undefined;
        }

        const recorded = await this.#app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(input.sessionId)];

            if (
                meta !== undefined &&
                (meta.pip !== undefined || meta.peerOrigin?.linkId !== input.linkId)
            ) {
                return undefined;
            }

            let rawFinalText: string | undefined;

            if (input.outcome === "done" && input.answerEntryId !== undefined) {
                const entry = await tx.entry(
                    AssistantEntry,
                    input.answerEntryId as unknown as EntryId,
                );
                const message = entry?.model?.[0] as { content?: unknown } | undefined;

                if (message !== undefined) {
                    rawFinalText = extractAssistantTextOnly(message.content);
                }
            }

            const doc = await tx.doc(PeerRunOutcomesDoc);
            const rawNow = this.#clock.now();
            const effectiveNow = Math.max(doc.monotoneNowMs, Number.isFinite(rawNow) ? rawNow : 0);

            doc.monotoneNowMs = effectiveNow;

            let journal = Object.hasOwn(doc.links, input.linkId)
                ? doc.links[input.linkId]
                : undefined;

            if (journal === undefined) {
                doc.links[input.linkId] = newLinkJournal();
                journal = doc.links[input.linkId]!;
            }

            pruneLinkJournalInPlace(journal, effectiveNow, this.#retentionMs, this.#maxPerLink);

            const entryId = input.answerEntryId ?? input.lastInputEntryId ?? null;
            const anchorKey = `${String(input.sessionId)}:${String(entryId ?? "none")}:${input.submissionIds.join(",")}:${input.outcome}`;

            if (journal.recordedRuns.includes(anchorKey)) {
                return undefined;
            }

            const sidKey = String(input.sessionId);
            const prevStoredSpend = roundUsd(
                Object.hasOwn(journal.sessionSpend, sidKey) ? journal.sessionSpend[sidKey]! : 0,
            );

            journal.legacySessionSpendBase ??= {};

            let legacyBase: number;

            if (Object.hasOwn(journal.legacySessionSpendBase, sidKey)) {
                legacyBase = roundUsd(journal.legacySessionSpendBase[sidKey]!);
            } else if (prevStoredSpend > 0) {
                legacyBase = prevStoredSpend;
                journal.legacySessionSpendBase[sidKey] = legacyBase;
            } else {
                legacyBase = 0;
                journal.legacySessionSpendBase[sidKey] = 0;
            }

            this.#setLegacyBase(input.linkId, input.sessionId, legacyBase);

            const effectiveFromSpend = this.#app.spend.effectivePeerSessionSpent(
                input.linkId,
                input.sessionId,
            );
            const exactFromSpend = roundUsd(legacyBase + effectiveFromSpend);
            const liveTracked = this.livePeerSessionSpend(input.linkId, input.sessionId);
            const nextSessionSpend = input.isPeerAttributed
                ? Math.max(prevStoredSpend, exactFromSpend, liveTracked)
                : prevStoredSpend;
            const runCostUsd = input.isPeerAttributed
                ? roundUsd(Math.max(0, nextSessionSpend - prevStoredSpend))
                : 0;

            journal.sessionSpend[sidKey] = nextSessionSpend;
            this.#setLiveSpend(input.linkId, input.sessionId, nextSessionSpend);

            let finalText: string | undefined;
            let finalTextTruncated: boolean | undefined;

            if (input.outcome === "done" && rawFinalText !== undefined && rawFinalText !== "") {
                const sanitized = sanitizePeerPlainText(
                    rawFinalText,
                    MAX_PEER_OUTCOME_FINAL_TEXT_BYTES,
                    (text) => this.#app.hidden.replace(text, input.sessionId),
                );
                const bounded = truncateCodePoints(
                    sanitized.text,
                    MAX_PEER_OUTCOME_FINAL_TEXT_CHARS,
                );

                finalText = bounded.text;

                if (sanitized.truncated || bounded.truncated) {
                    finalTextTruncated = true;
                }
            }

            journal.nextSeq += 1;
            const item: PeerDurableRunOutcome = {
                seq: journal.nextSeq,
                sessionId: input.sessionId,
                at: effectiveNow,
                outcome: input.outcome,
                entryId,
                submissionIds: [...input.submissionIds],
                ...(input.outcome === "aborted" ? { stopBy: normalizeStopBy(input.stopBy) } : {}),
                ...(finalText === undefined ? {} : { finalText }),
                ...(finalTextTruncated === true ? { finalTextTruncated: true } : {}),
                runCostUsd,
                sessionSpendUsd: nextSessionSpend,
            };

            journal.items.push(item);
            journal.recordedRuns.push(anchorKey);
            pruneLinkJournalInPlace(journal, effectiveNow, this.#retentionMs, this.#maxPerLink);

            return item;
        }, context);

        if (recorded !== undefined) {
            this.#linkEventVersion.set(
                input.linkId,
                (this.#linkEventVersion.get(input.linkId) ?? 0) + 1,
            );

            for (const poller of [...this.#pollers]) {
                if (poller.linkId === input.linkId) {
                    poller.wake("event");
                }
            }
        }

        return recorded;
    }

    /** Encode a durable v2 link-scoped cursor (`{ v: 2, e, l, s }`). */
    encodeCursor(epoch: string, linkId: string, seq: number): string {
        const raw = Buffer.from(JSON.stringify({ v: 2, e: epoch, l: linkId, s: seq }), "utf8");

        return encodeBase64Url(raw);
    }

    #parseCursor(
        raw: string,
        expectedLinkId: string,
    ): { readonly epoch: string; readonly seq: number } {
        if (raw.length > MAX_PEER_CURSOR_LENGTH) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is too long.");
        }

        const bytes = decodeBase64Url(raw, "Event cursor", {
            minBytes: 8,
            maxBytes: MAX_PEER_CURSOR_LENGTH,
        });
        const parsed = parseBoundedJson(bytes, MAX_PEER_CURSOR_LENGTH, "Event cursor");

        if (!isPlainRecord(parsed)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is invalid.");
        }

        assertAllowedKeys(parsed, DURABLE_CURSOR_KEYS, "Event cursor");

        if (
            parsed.v !== 2 ||
            typeof parsed.e !== "string" ||
            !EPOCH_RE.test(parsed.e) ||
            !isLowerHex32(parsed.l) ||
            parsed.l !== expectedLinkId
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor does not match link.");
        }

        const seq = assertSafeNonNegativeInt(parsed.s, "Event cursor sequence");

        return { epoch: parsed.e, seq };
    }

    /**
     * Read durable own-origin terminal run outcomes and live attributed spend for `principal`
     * (`role === "agent"`). Enforces strict own-origin fencing, current `HiddenValues` redaction,
     * monotone clock retention, and cursor gap detection (`reset: true`).
     */
    async readAgentEvents(
        principal: PeerPrincipal,
        options: {
            readonly cursor?: string;
            readonly limit?: number;
            readonly maxResponseBytes?: number;
        } = {},
    ): Promise<PeerEventsResponse> {
        const { response } = await this.#readAgentEventsInternal(principal, options);

        return response;
    }

    async #readAgentEventsInternal(
        principal: PeerPrincipal,
        options: {
            readonly cursor?: string;
            readonly limit?: number;
            readonly maxResponseBytes?: number;
        } = {},
    ): Promise<{
        readonly response: PeerEventsResponse;
        readonly deliveredPendingLive: boolean;
    }> {
        assertPeerScope(principal, "list");

        if (principal.ceiling.allowAgents !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Peer ceiling does not allow agent access on this link.",
            );
        }

        const limit = Math.min(
            Math.max(
                1,
                assertSafeNonNegativeInt(options.limit ?? DEFAULT_PEER_EVENTS_PAGE, "limit"),
            ),
            MAX_PEER_EVENTS_PAGE,
        );
        const maxBytes = Math.min(
            options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
            MAX_RESPONSE_BYTES,
        );
        const parsedCursor =
            options.cursor !== undefined && options.cursor !== ""
                ? this.#parseCursor(options.cursor, principal.linkId)
                : undefined;

        // Ensure link has a persisted epoch and prune expired/excess entries under monotone time.
        const snapshot = await this.#ensureAndPruneLinkJournal(principal.linkId);
        let afterSeq = snapshot.prunedThroughSeq;
        let reset = false;

        if (parsedCursor !== undefined) {
            if (
                parsedCursor.epoch !== snapshot.epoch ||
                parsedCursor.seq < snapshot.prunedThroughSeq ||
                parsedCursor.seq > snapshot.nextSeq
            ) {
                reset = true;
                afterSeq = snapshot.prunedThroughSeq;
            } else {
                afterSeq = parsedCursor.seq;
            }
        } else if (snapshot.prunedThroughSeq > 0) {
            reset = true;
            afterSeq = snapshot.prunedThroughSeq;
        }

        const out: PeerStateEvent[] = [];
        let lastSeq = afterSeq;
        let hasMore = false;
        let approxBytes = 256;

        for (const item of snapshot.items) {
            if (item.seq <= afterSeq) {
                continue;
            }

            // Re-check live session fence: never emit workspace/PiP/foreign-origin/pre-narrowing host events.
            if (!this.#isEligibleOwnOriginSession(principal.linkId, item.sessionId, principal)) {
                lastSeq = item.seq;
                continue;
            }

            const projected = this.#projectOutcome(item);
            const itemBytes = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;

            if (itemBytes > MAX_EVENT_BYTES) {
                lastSeq = item.seq;
                continue;
            }

            if (out.length >= limit || approxBytes + itemBytes > maxBytes) {
                hasMore = true;
                break;
            }

            approxBytes += itemBytes;
            out.push(projected);
            lastSeq = item.seq;
        }

        if (!hasMore) {
            lastSeq = Math.max(lastSeq, snapshot.nextSeq);
        }

        const { points: sessionSpend, deliveredPendingLive } = this.#collectSessionSpendPoints(
            principal,
            snapshot,
            Math.max(0, maxBytes - approxBytes),
        );

        return {
            response: Object.freeze({
                events: Object.freeze(out),
                nextCursor: this.encodeCursor(snapshot.epoch, principal.linkId, lastSeq),
                hasMore,
                reset,
                ...(sessionSpend.length === 0 ? {} : { sessionSpend: Object.freeze(sessionSpend) }),
            }),
            deliveredPendingLive,
        };
    }

    /**
     * Bounded long-poll for agent followers (`<= MAX_PEER_EVENT_POLL_WAIT_MS` = 45s): returns
     * immediately on matching durable outcomes, pending live spend updates, or cursor gap
     * (`reset: true`), or wakes early on new terminal outcome, mid-run spend increase, timeout,
     * or link revoke/narrow/disable/abort.
     */
    async waitForAgentEvents(
        principal: PeerPrincipal,
        options: {
            readonly cursor?: string;
            readonly limit?: number;
            readonly maxResponseBytes?: number;
            readonly waitMs: number;
            readonly signal?: AbortSignal;
        },
    ): Promise<PeerEventsResponse> {
        const spendBefore = this.#snapshotLiveSpend(principal.linkId);
        const eventVersionBefore = this.#linkEventVersion.get(principal.linkId) ?? 0;
        const { response: initial, deliveredPendingLive } = await this.#readAgentEventsInternal(
            principal,
            options,
        );
        const waitMs = Math.min(
            assertSafeNonNegativeInt(options.waitMs, "waitMs", MAX_PEER_EVENT_POLL_WAIT_MS),
            MAX_PEER_EVENT_POLL_WAIT_MS,
        );

        if (initial.events.length > 0 || initial.reset || waitMs === 0 || deliveredPendingLive) {
            return initial;
        }

        if (this.#disposed || options.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 409, "Peer event poll was aborted.");
        }

        const perLink = this.#pollersByLink.get(principal.linkId) ?? 0;

        if (
            this.#pollers.size >= MAX_PEER_AGENT_POLLERS_GLOBAL ||
            perLink >= MAX_PEER_AGENT_POLLERS_PER_LINK
        ) {
            throw new PeerProtocolError("RATE_LIMITED", 503, "Too many open peer event polls.");
        }

        const outcome = await new Promise<"event" | "spend" | "timeout" | "abort">((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout | undefined;

            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }

                options.signal?.removeEventListener("abort", onAbort);
                this.#pollers.delete(poller);
                const count = (this.#pollersByLink.get(principal.linkId) ?? 1) - 1;

                if (count > 0) {
                    this.#pollersByLink.set(principal.linkId, count);
                } else {
                    this.#pollersByLink.delete(principal.linkId);
                }
            };

            const finish = (reason: "event" | "spend" | "timeout" | "abort") => {
                if (settled) {
                    return;
                }

                settled = true;
                cleanup();
                resolve(reason);
            };

            const onAbort = () => finish("abort");
            const poller: ActiveAgentPoller = {
                linkId: principal.linkId,
                spendSnapshot: spendBefore,
                wake: finish,
            };

            this.#pollers.add(poller);
            this.#pollersByLink.set(principal.linkId, perLink + 1);
            options.signal?.addEventListener("abort", onAbort, { once: true });

            if (options.signal?.aborted || this.#disposed) {
                finish("abort");

                return;
            }

            // Re-check run-end events, pending spend, and live spend immediately after registering
            // poller to close the await window.
            if ((this.#linkEventVersion.get(principal.linkId) ?? 0) !== eventVersionBefore) {
                finish("event");

                return;
            }

            if ((this.#pendingLiveSpend.get(principal.linkId)?.size ?? 0) > 0) {
                finish("spend");

                return;
            }

            const spendNow = this.#livePeerSpend.get(principal.linkId);

            if (spendNow !== undefined) {
                for (const [sid, amount] of spendNow) {
                    if (amount > (spendBefore.get(sid) ?? 0)) {
                        finish("spend");

                        return;
                    }
                }
            }

            timer = setTimeout(() => finish("timeout"), waitMs);
            timer.unref?.();
        });

        if (outcome === "abort" || this.#disposed || options.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 409, "Peer event poll was aborted.");
        }

        return this.readAgentEvents(principal, options);
    }

    async #ensureAndPruneLinkJournal(linkId: string): Promise<PeerLinkRunOutcomeJournal> {
        const rawNow = this.#clock.now();
        const existing = await this.#app.harness.snapshot(PeerRunOutcomesDoc, context);
        const existingLink =
            existing !== undefined && Object.hasOwn(existing.links, linkId)
                ? existing.links[linkId]
                : undefined;
        const effectiveNow = Math.max(
            existing?.monotoneNowMs ?? 0,
            Number.isFinite(rawNow) ? rawNow : 0,
        );
        const needsPrune =
            existingLink === undefined ||
            existingLink.items.length > this.#maxPerLink ||
            existingLink.items.some((item) => item.at < effectiveNow - this.#retentionMs);

        if (!needsPrune && existingLink !== undefined) {
            return existingLink;
        }

        let result: PeerLinkRunOutcomeJournal = newLinkJournal();

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerRunOutcomesDoc);
            const commitNow = Math.max(
                doc.monotoneNowMs,
                Number.isFinite(this.#clock.now()) ? this.#clock.now() : 0,
            );

            doc.monotoneNowMs = commitNow;

            let journal = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;

            if (journal === undefined) {
                doc.links[linkId] = newLinkJournal();
                journal = doc.links[linkId]!;
            }

            pruneLinkJournalInPlace(journal, commitNow, this.#retentionMs, this.#maxPerLink);
            result = {
                epoch: journal.epoch,
                nextSeq: journal.nextSeq,
                prunedThroughSeq: journal.prunedThroughSeq,
                items: journal.items.map((item) => ({
                    ...item,
                    submissionIds: [...item.submissionIds],
                })),
                sessionSpend: { ...journal.sessionSpend },
                ...(journal.legacySessionSpendBase === undefined
                    ? {}
                    : { legacySessionSpendBase: { ...journal.legacySessionSpendBase } }),
                recordedRuns: [...journal.recordedRuns],
            };
        }, context);

        return result;
    }

    #projectOutcome(item: PeerDurableRunOutcome): PeerStateEvent {
        let finalText: string | undefined;
        let finalTextTruncated = item.finalTextTruncated === true;

        if (item.outcome === "done" && item.finalText !== undefined && item.finalText !== "") {
            // Re-redact against CURRENT HiddenValues at read time (rule 34 & 43).
            const sanitized = sanitizePeerPlainText(
                item.finalText,
                MAX_PEER_OUTCOME_FINAL_TEXT_BYTES,
                (text) => this.#app.hidden.replace(text, item.sessionId),
            );
            const bounded = truncateCodePoints(sanitized.text, MAX_PEER_OUTCOME_FINAL_TEXT_CHARS);

            finalText = bounded.text;
            finalTextTruncated = finalTextTruncated || sanitized.truncated || bounded.truncated;
        }

        return Object.freeze({
            seq: item.seq,
            type: "run.ended" as const,
            sessionId: item.sessionId,
            at: item.at,
            outcome: item.outcome,
            ...(item.outcome === "failed" ? { failure: GENERIC_PEER_RUN_FAILURE } : {}),
            entryId: item.entryId,
            submissionIds: Object.freeze([...item.submissionIds]),
            ...(item.stopBy === undefined ? {} : { stopBy: item.stopBy }),
            ...(finalText === undefined ? {} : { finalText }),
            ...(finalTextTruncated ? { finalTextTruncated: true } : {}),
            runCostUsd: roundUsd(item.runCostUsd),
            sessionSpendUsd: roundUsd(item.sessionSpendUsd),
        });
    }

    #snapshotLiveSpend(linkId: string): Map<number, number> {
        const bySession = this.#livePeerSpend.get(linkId);

        return bySession === undefined ? new Map<number, number>() : new Map(bySession);
    }

    #isActiveSession(sessionId: number): boolean {
        const cid = sessionId as unknown as ConversationId;

        return this.#app.isBusy(cid) || this.#app.hasPeerQueued(cid);
    }

    #collectSessionSpendPoints(
        principal: PeerPrincipal,
        journal: PeerLinkRunOutcomeJournal,
        remainingBytes: number,
    ): { readonly points: PeerSessionSpendPoint[]; readonly deliveredPendingLive: boolean } {
        const linkId = principal.linkId;
        const merged = new Map<number, number>();

        const mergeSpend = (sid: number, spent: number) => {
            if (!Number.isSafeInteger(sid) || sid <= 0 || !Number.isFinite(spent) || spent <= 0) {
                return;
            }

            const clean = roundUsd(spent);

            if (clean > (merged.get(sid) ?? 0)) {
                merged.set(sid, clean);
            }
        };

        for (const [sidStr, spent] of Object.entries(journal.sessionSpend)) {
            mergeSpend(Number(sidStr), spent);
        }

        const live = this.#livePeerSpend.get(linkId);

        if (live !== undefined) {
            for (const [sid, spent] of live) {
                mergeSpend(sid, spent);
            }
        }

        const effectiveForLink = this.#app.spend.allEffectivePeerSessions().get(linkId);

        if (effectiveForLink !== undefined) {
            for (const [sid, effectiveSpend] of effectiveForLink) {
                const legacyBase = this.#legacySpendBase.get(linkId)?.get(sid) ?? 0;

                mergeSpend(sid, legacyBase + effectiveSpend);
            }
        }

        if (merged.size === 0) {
            return { points: [], deliveredPendingLive: false };
        }

        const deliveredMap = this.#deliveredSpend.get(linkId);
        const pendingMap = this.#pendingLiveSpend.get(linkId);
        const candidates: {
            readonly sessionId: number;
            readonly spendUsd: number;
            readonly tier: number;
            readonly lastSeq: number;
            readonly hasPendingLive: boolean;
        }[] = [];

        for (const [sessionId, spendUsd] of merged) {
            if (!this.#isEligibleOwnOriginSession(linkId, sessionId, principal)) {
                continue;
            }

            const delivered = deliveredMap?.get(sessionId);
            const deliveredSpend = delivered?.spend ?? 0;
            const lastSeq = delivered?.seq ?? 0;
            const pendingAmount = pendingMap?.get(sessionId) ?? 0;
            const hasPendingLive = pendingAmount > deliveredSpend;
            const hasUndelivered = hasPendingLive || spendUsd > deliveredSpend;
            const isActive = this.#isActiveSession(sessionId);

            // Non-starving priority order:
            // 0: active workers with undelivered spend updates
            // 1: inactive workers with undelivered spend updates
            // 2: active workers already delivered at current spend (fair rotation)
            // 3: historical idle sessions already delivered
            const tier = isActive ? (hasUndelivered ? 0 : 2) : hasUndelivered ? 1 : 3;

            candidates.push({
                sessionId,
                spendUsd,
                tier,
                lastSeq,
                hasPendingLive,
            });
        }

        if (candidates.length === 0) {
            return { points: [], deliveredPendingLive: false };
        }

        candidates.sort((a, b) => {
            if (a.tier !== b.tier) {
                return a.tier - b.tier;
            }

            if (a.lastSeq !== b.lastSeq) {
                return a.lastSeq - b.lastSeq;
            }

            return a.sessionId - b.sessionId;
        });

        const deliverySeq = (this.#spendDeliverySeq.get(linkId) ?? 0) + 1;
        let nextDeliveredMap = deliveredMap;

        if (nextDeliveredMap === undefined) {
            nextDeliveredMap = new Map();
            this.#deliveredSpend.set(linkId, nextDeliveredMap);
        }

        const points: PeerSessionSpendPoint[] = [];
        let spendBytes = 24;
        let deliveredPendingLive = false;

        for (const candidate of candidates) {
            if (points.length >= MAX_SESSION_SPEND_POINTS) {
                break;
            }

            const point = Object.freeze({
                sessionId: candidate.sessionId,
                spendUsd: candidate.spendUsd,
            });
            const pointBytes = Buffer.byteLength(JSON.stringify(point), "utf8") + 1;

            if (points.length > 0 && spendBytes + pointBytes > remainingBytes) {
                break;
            }

            spendBytes += pointBytes;
            points.push(point);
            nextDeliveredMap.set(candidate.sessionId, {
                spend: candidate.spendUsd,
                seq: deliverySeq,
            });

            if (candidate.hasPendingLive) {
                deliveredPendingLive = true;
            }

            if (
                pendingMap !== undefined &&
                (pendingMap.get(candidate.sessionId) ?? 0) <= candidate.spendUsd
            ) {
                pendingMap.delete(candidate.sessionId);
            }
        }

        if (points.length > 0) {
            this.#spendDeliverySeq.set(linkId, deliverySeq);
        }

        if (pendingMap !== undefined && pendingMap.size === 0) {
            this.#pendingLiveSpend.delete(linkId);
        }

        return { points, deliveredPendingLive };
    }
}
