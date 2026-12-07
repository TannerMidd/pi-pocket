/**
 * Assistant mode's turns (`docs/design/assistant-turns.md`): one request of a person's own words to their PiP, and
 * PiP's answer to it, as the server knows them. A turn's id is its submission's id; everything about it comes from
 * Pi Durable's records (the submission, `pi.live`, and the entries), read in one commit, never from a guess.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type EntryId,
    type EntryRecord,
    InboxDoc,
    LiveDoc,
    type LiveState,
    type Observation,
    type SubmissionId,
    type SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { STAMPED_INPUT, UPLOAD_INPUT } from "./entry-format.ts";
import { HttpError } from "./errors.ts";
import { type ClientBlock, type ClientEntry, projectEntry, projectLive } from "./projection.ts";
import { ownRequest } from "./requests.ts";
import { fingerprint } from "../../web/text-hash.js";

const context = BACKGROUND_CONTEXT;

type TurnState = "queued" | "working" | "done" | "stopped" | "failed";

export type TurnSnapshot = {
    turn: number;
    pip: number;
    state: TurnState;
    /** Projected `pi.assistant` entries of the turn, from index `have` of the read. */
    rows: ClientEntry[];
    /** How many rows the turn has. */
    count: number;
    /** The live answer of this turn's run, while it streams. */
    partial?: ClientBlock[];
    approvals: { id: string; tool: string }[];
    error?: string;
    /** Markdown: what assistant mode says at once while PiP works (`ack`), and what it says at the end (`rest`). */
    speech: { ack?: string; rest?: string };
    /** The time to mark PiP's answers seen up to: PiP became idle when this turn's run ended. */
    seenAt?: number;
    /** A fingerprint of the whole turn, whatever `have` was. */
    v: string;
};

/** What a browser gives as a request id: kept whole by `clientKey`, so a Retry finds the same request. */
const REQUEST_ID = /^[A-Za-z0-9_-]{8,60}$/;
/** How long a read waits for a change before it answers the same turn again. */
const HOLD_MS = 25_000;
/** Turns whose scan is kept (`TurnScan`), the newest read last. */
const CACHE_TURNS = 50;
/** Entries read in one page of a scan. */
const PAGE = 200;
/** For how long after a visible poll ends the person still counts as following their PiP. */
const FOLLOW_GRACE_MS = 5000;
/** Entries that start a run or end the context: a scan of a turn read after a later run began stops there. */
const RUN_STARTS = new Set(["pi.user", UPLOAD_INPUT, STAMPED_INPUT, "pi.reset"]);
/** The longest failure detail shown. */
const DETAIL = 300;

/** The request id stored for an assistant request: the person's own message, apart from other ids (`note-`, the box). */
export const turnRequest = (userId: string, requestId: string) =>
    ownRequest(userId, `a-${requestId}`);

/** A sentence for a turn that ended without an answer, for every reason Pi Durable gives. */
export function turnFailureText(reason: string, detail: unknown): string {
    const text =
        typeof detail === "string" && detail.trim() !== ""
            ? detail.replace(/\s+/g, " ").trim().slice(0, DETAIL)
            : undefined;

    switch (reason) {
        case "model_error":
            return text ?? "The model request failed.";
        case "faulted":
            return text ?? "PiP's work broke off.";
        case "interrupted":
            return text ?? "The server stopped while PiP was answering.";
        case "restart_limit":
            return text ?? "PiP's work was cut off too often.";
        case "no_model":
            return "PiP has no model it can use.";
        case "turn_limit":
            return "PiP reached its limit of tool rounds.";
        case "orphaned":
            return "PiP's work could not go on after an update.";
        case "nothing_to_answer":
            return "PiP had nothing to answer.";
        case "run_failed":
            return "PiP's earlier work failed before it took this.";
        case "stale":
            return "PiP did not take this message.";
        case "reset":
            return "PiP started a new context.";
        default:
            return `PiP did not answer (${reason}).`;
    }
}

/** A turn's state, and its error, from its submission; `stranded` is a queued turn with no run to place it. */
export function turnState(
    record: SubmissionRecord,
    live: LiveState | undefined,
): { state: TurnState | "stranded"; error?: string } {
    switch (record.status) {
        case "queued":
            return { state: live?.run === undefined ? "stranded" : "queued" };
        case "placed":
            return { state: "working" };
        case "done":
            return { state: "done" };
        default:
            if (record.reason === "aborted") {
                return { state: "stopped" };
            }

            if (record.reason === "reset") {
                return { state: "stopped", error: turnFailureText("reset", record.detail) };
            }

            return { state: "failed", error: turnFailureText(record.reason, record.detail) };
    }
}

/** Where a turn's entries end, read in order after its own entry: the last one, and where to stop before. */
export function turnRange(
    record: SubmissionRecord,
    live: LiveState | undefined,
): { from: EntryId; to?: EntryId; stopAt?: ReadonlySet<string> } | undefined {
    if (record.type !== "input" || record.entry === undefined) {
        return undefined;
    }

    if (record.status === "done") {
        return { from: record.entry, to: record.answer };
    }

    if (record.status === "placed") {
        return { from: record.entry };
    }

    // Ended without an answer: exact while the failure on record is this run's and no run has started since.
    const exact = live?.run === undefined && (live?.runFailure?.inputs ?? []).includes(record.id);

    return exact ? { from: record.entry } : { from: record.entry, stopAt: RUN_STARTS };
}

/** Words worth saying: as `says` in `web/turns.js`. */
const says = (block: ClientBlock) => block.type === "text" && block.text.trim() !== "";

const textOf = (blocks: readonly ClientBlock[]) =>
    blocks.flatMap((block) => (says(block) ? [(block as { text: string }).text] : [])).join("\n\n");

/**
 * What assistant mode says, as Markdown: `ack`, the words before the first tool call of the turn's first message with
 * words, once that call has begun; and at the end, `rest`, the words after them. An attempt that was cut off or failed
 * (and that Pi Durable tried again) is skipped.
 */
export function turnSpeech(
    rows: readonly ClientEntry[],
    partial: readonly ClientBlock[] | undefined,
    state: TurnState,
): { ack?: string; rest?: string } {
    const kept = rows.flatMap((row) =>
        row.kind === "assistant" && row.stopReason !== "aborted" && row.stopReason !== "error"
            ? [row.blocks]
            : [],
    );
    const messages = partial === undefined ? kept : [...kept, partial];
    const first = messages.findIndex((blocks) => blocks.some(says));
    let ackMessage = -1;
    let ackEnd = 0;
    let ack: string | undefined;

    if (first !== -1) {
        const blocks = messages[first]!;
        const words = blocks.findIndex(says);
        const call = blocks.findIndex((block, index) => index > words && block.type === "toolCall");

        if (call !== -1) {
            ackMessage = first;
            ackEnd = call;
            ack = textOf(blocks.slice(0, call));
        }
    }

    if (state !== "done") {
        return ack === undefined ? {} : { ack };
    }

    const rest = kept
        .map((blocks, index) =>
            index < ackMessage ? "" : textOf(index === ackMessage ? blocks.slice(ackEnd) : blocks),
        )
        .filter((part) => part.trim() !== "")
        .join("\n\n");

    return { ...(ack === undefined ? {} : { ack }), rest };
}

/** What a turn shows of `pi.live`: its run's inputs and the partial answer. A tool's running output is not in it. */
export function turnLiveKey(live: LiveState | undefined): string {
    return JSON.stringify([live?.run?.inputs ?? null, live?.generation?.message ?? null]);
}

/** The read of one turn, before it is cut to what a browser has. */
type Read = { snapshot: Omit<TurnSnapshot, "rows" | "count"> & { rows: ClientEntry[] } };

/**
 * What reads of one turn have scanned so far: entries are only ever appended while the server runs (a compaction or a
 * reset adds an entry; a purge deletes only removed sessions, and only at startup), so each read scans only the entries
 * after `scannedTo`. `rows` are the projected `pi.assistant` entries after the turn's own entry, up to `scannedTo`;
 * `runStart` is the first entry after it that can start a run or end the context.
 */
type TurnScan = { from: number; scannedTo: number; rows: ClientEntry[]; runStart?: number };

/** A poll that waits for a change of PiP's conversation. */
type Waiter = () => void;

export class AssistantTurns {
    readonly #app: PocketApp;
    /** Asks on their way, by PiP and request id: a second one with the same id gets the first one's answer. */
    readonly #asking = new Map<string, Promise<TurnSnapshot>>();
    readonly #scans = new Map<number, TurnScan>();
    readonly #waiters = new Map<ConversationId, Set<Waiter>>();
    /** One observer of `pi.live` for each PiP conversation that polls wait on: partials are not stored commits. */
    readonly #live = new Map<ConversationId, Promise<Observation<LiveState> | undefined>>();
    /** Visible polls of each person on each PiP: how many are open, and when the last one ended. */
    readonly #following = new Map<string, { openVisible: number; lastVisibleAt: number }>();
    #closed = false;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Send a person's words to their PiP as a turn, once for each request id; the turn's first snapshot. */
    async ask(user: User, text: unknown, requestId: unknown): Promise<TurnSnapshot> {
        if (typeof text !== "string" || text.trim() === "") {
            throw new HttpError(400, "text is required");
        }

        if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
            throw new HttpError(400, "requestId must be 8 to 60 letters, digits, - or _");
        }

        const pipId = await this.#app.pip.ensure(user);
        const key = `${String(pipId)}:${user.id}:${requestId}`;
        let pending = this.#asking.get(key);

        if (pending === undefined) {
            pending = this.#ask(user, pipId, text, requestId).finally(() =>
                this.#asking.delete(key),
            );
            this.#asking.set(key, pending);
        }

        return pending;
    }

    async #ask(
        user: User,
        pipId: ConversationId,
        text: string,
        requestId: string,
    ): Promise<TurnSnapshot> {
        const app = this.#app;
        const known = await app.harness.commit(
            (tx) => tx.submissionByRequest(pipId, turnRequest(user.id, requestId)),
            context,
        );

        if (known !== undefined && known.type !== "input") {
            throw new HttpError(409, "This request id belongs to something else.");
        }

        const turn =
            known?.id ??
            (
                await app.commands.submit(pipId, user, {
                    text,
                    requestId: `a-${requestId}`,
                    mode: "steer",
                })
            ).submissionId;

        return this.read(user, Number(turn), 0);
    }

    /** The PiP conversation a turn of this person must be in; 403 and 404 as the routes answer. */
    #pipOf(user: User): ConversationId {
        if (user.role !== "owner") {
            throw new HttpError(403, "PiP is the owner's for now.");
        }

        const id = this.#app.pip.idOf(user.id);

        if (id === undefined) {
            throw new HttpError(404, "No such turn");
        }

        return id;
    }

    /** The turn now, with its rows from index `have`. */
    async read(user: User, turn: number, have: number): Promise<TurnSnapshot> {
        const pipId = this.#pipOf(user);

        if (!Number.isSafeInteger(turn) || turn <= 0) {
            throw new HttpError(404, "No such turn");
        }

        let read = await this.#read(user, pipId, turn);

        // Stranded in the queue behind a run that failed: withdrawn, so it reads as failed from now on.
        if (read === "stranded") {
            await this.#withdrawStranded(pipId, turn);
            read = await this.#read(user, pipId, turn);
        }

        if (read === "stranded") {
            throw new HttpError(409, "PiP's queue changed. Try again.");
        }

        const { snapshot } = read;
        const from = Math.min(Math.max(0, Math.floor(have)), snapshot.rows.length);

        return {
            ...snapshot,
            rows: have > snapshot.rows.length ? [] : snapshot.rows.slice(from),
            count: snapshot.rows.length,
        };
    }

    /** One read of a turn, in one commit that writes nothing: the submission, `pi.live`, and the entries agree. */
    async #read(user: User, pipId: ConversationId, turn: number): Promise<Read | "stranded"> {
        const app = this.#app;
        const known = this.#scans.get(turn);
        const found = await app.harness.commit(async (tx) => {
            const record = await tx.submission(turn as unknown as SubmissionId);

            if (
                record === undefined ||
                record.type !== "input" ||
                record.conversationId !== pipId ||
                record.requestId?.startsWith(turnRequest(user.id, "")) !== true
            ) {
                return undefined;
            }

            // A copy: the draft does not outlive the commit. Nothing changes it, so the commit writes nothing.
            const live = JSON.parse(JSON.stringify(await tx.doc(LiveDoc, pipId))) as LiveState;
            const range = turnRange(record, live);
            const fresh: EntryRecord[] = [];
            let scannedTo = known?.from === Number(range?.from) ? known.scannedTo : undefined;
            let runStart = scannedTo === undefined ? undefined : known?.runStart;

            // Only what this turn's reads have not scanned yet; a later reader needs nothing past the next run's start.
            const start = Math.max(Number(range?.from ?? 0), scannedTo ?? 0) + 1;
            // Nothing to scan: a later reader past the next run's start, or a done turn read up to its answer.
            const skip =
                range === undefined ||
                (range.stopAt !== undefined && runStart !== undefined) ||
                (range.to !== undefined && start > Number(range.to));

            if (range !== undefined && !skip) {
                let cursor: Parameters<typeof tx.scanEntries>[2];

                scan: do {
                    const page = await tx.scanEntries(
                        {
                            conversationId: pipId,
                            minEntryId: start as unknown as EntryId,
                            ...(range.to === undefined ? {} : { maxEntryId: range.to }),
                            order: "ascending",
                        },
                        PAGE,
                        cursor,
                    );

                    for (const entry of page.items) {
                        const id = Number(entry.id);

                        scannedTo = id;

                        if (RUN_STARTS.has(entry.kind)) {
                            runStart ??= id;

                            if (range.stopAt !== undefined) {
                                break scan;
                            }
                        }

                        if (entry.kind === "pi.assistant") {
                            fresh.push(entry);
                        }
                    }

                    cursor = page.next;
                } while (cursor !== undefined);
            }

            return { record, live, range, fresh, scannedTo, runStart };
        }, context);

        if (found === undefined) {
            throw new HttpError(404, "No such turn");
        }

        const { record, live, range } = found;
        const { state, error } = turnState(record, live);

        if (state === "stranded") {
            return "stranded";
        }

        const scan =
            range === undefined ? undefined : this.#remember(turn, range.from, known, found);
        const answer = record.status === "done" ? Number(record.answer) : Infinity;
        const runStart = range?.stopAt === undefined ? Infinity : (scan?.runStart ?? Infinity);
        // What this read saw: a read that finished later may have added rows past it, for a later state.
        const seen = found.scannedTo ?? Number(range?.from ?? 0);
        const rows = (scan?.rows ?? []).filter(
            (row) => row.id <= answer && row.id < runStart && row.id <= seen,
        );
        const ours = live?.run?.inputs.includes(record.id) === true;
        const partial = ours ? projectLive(live).generation?.message?.blocks : undefined;
        const approvals = ours
            ? app.approvals
                  .forConversation(pipId)
                  .map((approval) => ({ id: approval.id, tool: approval.tool }))
            : [];
        const ended = app.endedBy(pipId);
        const terminal = state === "done" || state === "stopped" || state === "failed";
        const seenAt =
            terminal && ended !== undefined && ended.settled.has(turn) ? ended.at : undefined;
        const whole = {
            turn,
            pip: Number(pipId),
            state,
            rows,
            ...(partial === undefined ? {} : { partial }),
            approvals,
            ...(error === undefined ? {} : { error }),
            speech: turnSpeech(rows, partial, state),
            ...(seenAt === undefined ? {} : { seenAt }),
        };

        return { snapshot: { ...whole, v: fingerprint(JSON.stringify(whole)) } };
    }

    /**
     * Add what a read scanned to its turn's scan. Two reads at once can scan the same entries: only those past what the
     * scan has are added, so each row comes once, in order.
     */
    #remember(
        turn: number,
        from: EntryId,
        known: TurnScan | undefined,
        found: { fresh: EntryRecord[]; scannedTo?: number; runStart?: number },
    ): TurnScan {
        // The scan this read started from, if it went from the map meanwhile (more turns read, or closing): this read
        // scanned only past it, so its rows are kept.
        let scan = this.#scans.get(turn) ?? (known?.from === Number(from) ? known : undefined);

        if (scan === undefined || scan.from !== Number(from)) {
            scan = { from: Number(from), scannedTo: Number(from), rows: [] };
        }

        for (const entry of found.fresh) {
            const row = Number(entry.id) > scan.scannedTo ? projectEntry(entry) : undefined;

            if (row !== undefined) {
                scan.rows.push(row);
            }
        }

        scan.scannedTo = Math.max(scan.scannedTo, found.scannedTo ?? 0);
        // The earliest, whichever read finished first.
        scan.runStart =
            scan.runStart === undefined || found.runStart === undefined
                ? (scan.runStart ?? found.runStart)
                : Math.min(scan.runStart, found.runStart);

        if (this.#closed) {
            return scan;
        }

        // The newest read last; the oldest goes past the bound.
        this.#scans.delete(turn);
        this.#scans.set(turn, scan);

        if (this.#scans.size > CACHE_TURNS) {
            this.#scans.delete(this.#scans.keys().next().value!);
        }

        return scan;
    }

    /**
     * Withdraw a turn a failed run left queued, in one commit that checks again: still queued, and still no run. It
     * settles `run_failed`, so every later read says why (`RunQueue`'s withdraw removes the inbox item the same way).
     */
    async #withdrawStranded(pipId: ConversationId, turn: number): Promise<void> {
        const id = turn as unknown as SubmissionId;

        await this.#app.harness.commit(async (tx) => {
            const record = await tx.submission(id);
            const inbox = await tx.doc(InboxDoc, pipId);
            const live = await tx.doc(LiveDoc, pipId);

            if (record?.status !== "queued" || live.run !== undefined) {
                return;
            }

            inbox.items = inbox.items.filter((item) => item.id !== id);
            tx.settleSubmission(id, { status: "unanswered", reason: "run_failed" });
        }, context);
    }

    /**
     * The turn once it differs from `v`, or after `HOLD_MS` as it is; at once when `v` is not the turn's. `signal` ends
     * the wait when the browser goes away. A visible poll counts as following PiP while it waits (`following`).
     */
    async wait(
        user: User,
        turn: number,
        have: number,
        v: string,
        visible: boolean,
        signal: AbortSignal,
    ): Promise<TurnSnapshot> {
        const pipId = this.#pipOf(user);
        const key = `${user.id}:${String(pipId)}`;
        let read = false;

        if (visible) {
            const follow = this.#following.get(key) ?? { openVisible: 0, lastVisibleAt: 0 };

            follow.openVisible++;
            this.#following.set(key, follow);
        }

        try {
            const snapshot = await this.#wait(user, pipId, turn, have, v, signal);

            read = true;

            return snapshot;
        } finally {
            if (visible) {
                const follow = this.#following.get(key)!;

                follow.openVisible--;

                // A turn that is not there (404) is not one the person follows.
                if (read) {
                    follow.lastVisibleAt = Date.now();
                }
            }
        }
    }

    async #wait(
        user: User,
        pipId: ConversationId,
        turn: number,
        have: number,
        v: string,
        signal: AbortSignal,
    ): Promise<TurnSnapshot> {
        const until = Date.now() + HOLD_MS;
        let stop!: () => void;
        // One listener for the whole wait, however often it wakes.
        const stopped = new Promise<void>((resolve) => {
            stop = resolve;
        });

        signal.addEventListener("abort", stop, { once: true });

        try {
            for (;;) {
                let wake!: Waiter;
                const changed = new Promise<void>((resolve) => {
                    wake = resolve;
                });
                const waiters = this.#waiters.get(pipId) ?? new Set<Waiter>();

                // Listening before the read: a change during it wakes the wait below at once.
                waiters.add(wake);
                this.#waiters.set(pipId, waiters);
                this.#watchLive(pipId);

                try {
                    const snapshot = await this.read(user, turn, have);
                    const left = until - Date.now();

                    if (snapshot.v !== v || this.#closed || signal.aborted || left <= 0) {
                        return snapshot;
                    }

                    let timer: NodeJS.Timeout | undefined;
                    const timeout = new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, left);
                        timer.unref();
                    });

                    await Promise.race([changed, timeout, stopped]);
                    clearTimeout(timer);

                    // Gone, closing, or held long enough: the turn as it was read. A closing server starts no commit.
                    if (signal.aborted || this.#closed || Date.now() >= until) {
                        return snapshot;
                    }
                } finally {
                    waiters.delete(wake);

                    if (waiters.size === 0) {
                        this.#waiters.delete(pipId);
                        this.#unwatchLive(pipId);
                    }
                }
            }
        } finally {
            signal.removeEventListener("abort", stop);
        }
    }

    /** Wake the polls waiting on a PiP conversation: `app.ts` calls this after each stored commit that touched it. */
    notify(pipId: ConversationId): void {
        for (const wake of this.#waiters.get(pipId) ?? []) {
            wake();
        }
    }

    /**
     * Observe PiP's `pi.live` while polls wait: a partial reaches observers before it is stored. Once per PiP. It wakes
     * the polls only when what a turn shows of it changes (`turnLiveKey`): not for a tool's running output.
     */
    #watchLive(pipId: ConversationId): void {
        if (this.#live.has(pipId) || this.#closed) {
            return;
        }

        let last = "";
        // Set below; an observer's end can come before the attach settles.
        let attaching: Promise<Observation<LiveState> | undefined> | undefined;

        const forget = () => {
            if (attaching !== undefined && this.#live.get(pipId) === attaching) {
                this.#live.delete(pipId);
            }
        };

        attaching = this.#app.harness
            .observeDoc(
                LiveDoc,
                pipId,
                {
                    // The end of a run wakes the polls from `app.ts`, after it recorded what the run settled.
                    advance: (call) => {
                        if (call.kind !== "value") {
                            return;
                        }

                        const key = turnLiveKey(call.value);

                        if (key !== last) {
                            last = key;

                            if (call.value.run !== undefined) {
                                this.notify(pipId);
                            }
                        }
                    },
                    end: forget,
                },
                context,
            )
            .then(
                (observation) => {
                    // Every poll left while it attached.
                    if (this.#live.get(pipId) !== attaching || !this.#waiters.has(pipId)) {
                        observation?.detach();
                        forget();
                    }

                    return observation;
                },
                () => {
                    forget();

                    return undefined;
                },
            );

        this.#live.set(pipId, attaching);
    }

    #unwatchLive(pipId: ConversationId): void {
        const attaching = this.#live.get(pipId);

        if (attaching === undefined) {
            return;
        }

        this.#live.delete(pipId);
        void attaching.then((observation) => observation?.detach());
    }

    /** Whether this person follows a turn of this PiP in a visible page now, or did a moment ago. */
    following(userId: string, pipId: ConversationId): boolean {
        const follow = this.#following.get(`${userId}:${String(pipId)}`);

        return (
            follow !== undefined &&
            (follow.openVisible > 0 || Date.now() - follow.lastVisibleAt < FOLLOW_GRACE_MS)
        );
    }

    /** Answer every waiting poll and stop observing: the server closes. */
    close(): void {
        this.#closed = true;

        for (const pipId of [...this.#waiters.keys()]) {
            this.notify(pipId);
        }

        for (const pipId of [...this.#live.keys()]) {
            this.#unwatchLive(pipId);
        }

        this.#scans.clear();
    }
}
