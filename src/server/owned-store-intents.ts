/**
 * The intent journal of owned stores (Tier B): one operation that changes both a module's store (`store.sqlite`) and
 * Pi Durable (`pocket.sqlite`), two SQLite files with no shared commit (spike item 4). The module declares the Durable
 * change as a closed, host-declared op (`DurableIntentOp`), never as code: recovery runs no module code at all.
 *
 * `withDurable`, serialized per store by a FIFO queue from step 1 through step 2:
 * 1. One Chord transaction: the module's rows and the intent row `{ op, opSeq, payload }` (`_pocket_intents`).
 * 2. One Durable commit, idempotent by op: the op is applied once and recorded in `pocket.store-op-ledger.<module>`.
 *    2.5. The barrier (`DurableBarrier`): Pocket's Durable connection runs `synchronous = NORMAL`, so a commit is not
 *    on disk until a checkpoint. Step 3 waits until a `wal_checkpoint(PASSIVE)` that started after the commit copied
 *    every WAL frame into the database file (`log == checkpointed`): SQLite syncs the WAL before it copies and the
 *    database file after a complete checkpoint.
 * 3. One Chord transaction: the intent row goes, and `_pocket_applied_ops` records the op (it travels in snapshots).
 * 4. At open and after a restore, before anything else reaches the store: each intent left is decided by the 4-case
 *    rule (`reconcile`) and never applied twice. An intent goes only after the barrier of step 2.5, also when Durable
 *    had its op already (Case 1): that commit can still be only in the WAL.
 *
 * An op whose step 2 the executor refuses for good (`RefusedForGood`, as a row that is gone) is quarantined, at once
 * or at the next open, and the store stays open. One whose step 2 fails otherwise keeps its intent, and holds the ops
 * after it: the next op applies it first, so that Durable takes the ops in their order. The owner sees the quarantined
 * and the waiting intents, and can try a quarantined one again (through the 4-case rule, so never twice) or discard
 * either (`IntentJournal.settleQuarantined`): an executor that fails for good with a plain error holds the store only
 * until the owner discards its intent.
 */
import {
    defineTable,
    int,
    json,
    query,
    str,
    unknown,
    type TableOf,
    type Tx,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { Worker } from "node:worker_threads";
import type { Harness } from "@earendil-works/pi-durable";
import type { DurableIntentOp } from "./api/owned-store.ts";
import { describe, HttpError } from "./errors.ts";
import {
    dropLedgerPins,
    ledgerEntry,
    recordLedgerOp,
    registerLedgerPins,
    storeMirrorDoc,
    storeOpLedgerDoc,
    type StoreOpLedgerState,
    useJobKey,
} from "./owned-store-docs.ts";

const context = BACKGROUND_CONTEXT;

/** Table names that only the host declares in a store. */
export const RESERVED_TABLE_PREFIX = "_pocket_";

/** The intents a store holds until Durable has them on disk. Stored data: never edit version 1. */
export const IntentsTable = defineTable("_pocket_intents", {
    version: 1,
    columns: {
        op: str(),
        opSeq: int(),
        at: int(),
        opKind: str(),
        payload: json(unknown(), { version: 1 }),
    },
    key: ["op"],
    indexes: { by_seq: ["opSeq", "op"] },
});

/** The ops this store saw through step 3: written with the intent's removal, so snapshots carry them. */
export const AppliedOpsTable = defineTable("_pocket_applied_ops", {
    version: 1,
    columns: { op: str(), opSeq: int(), appliedAt: int(), durableSeq: int() },
    key: ["op"],
    indexes: { by_seq: ["opSeq", "op"] },
});

/** Intents a restore found too old to decide: kept for the owner, never applied. */
export const QuarantinedIntentsTable = defineTable("_pocket_quarantined_intents", {
    version: 1,
    columns: {
        op: str(),
        opSeq: int(),
        reason: str(),
        quarantinedAt: int(),
        payload: json(unknown(), { version: 1 }),
    },
    key: ["op"],
});

export const RESERVED_TABLES = [IntentsTable, AppliedOpsTable, QuarantinedIntentsTable] as const;

export interface IntentRow {
    readonly op: string;
    readonly opSeq: number;
    readonly at: number;
    readonly opKind: string;
    readonly payload: DurableIntentOp;
}

/** The reserved tables of a store's current Chord object. */
export interface ReservedTables {
    readonly intents: TableOf<typeof IntentsTable>;
    readonly applied: TableOf<typeof AppliedOpsTable>;
    readonly quarantined: TableOf<typeof QuarantinedIntentsTable>;
}

/** What the journal needs of the store it belongs to (`OwnedStoreRegistry`). */
export interface JournalAccess {
    readonly module: string;
    /** One Chord transaction over the reserved tables of the store's current object. */
    reservedTx<T>(work: (tx: Tx, tables: ReservedTables) => Promise<T>): Promise<T>;
    /** The reserved tables of the current object, for reads. */
    reserved(): ReservedTables;
    /** A shared turn of the store's gate (`StoreGate`): no migration, restore or reopen runs beside `work`. */
    shared<T>(work: () => Promise<T>): Promise<T>;
    /** Whether an exclusive turn of the gate runs now (a migration's snapshot): step 3 waits for its end. */
    exclusive(): boolean;
}

/** What the journal needs of Pi Durable. */
export interface DurableSide {
    /** The harness, once it is open (a store can open before it does, while modules load at start). */
    harness(): Promise<Harness>;
}

export type DurableTx = Parameters<Parameters<Harness["commit"]>[0]>[0];

/** How the host applies one kind of `DurableIntentOp`. Host code only: no module code runs here. */
export interface DurableIntentExecutor {
    /** A check of the op alone, before step 1. Throw an `HttpError` (400) to refuse it. */
    check(module: string, op: DurableIntentOp): void;
    /** A check against Durable before step 1 (inside the store's queue), as a size limit. */
    precheck?(harness: Harness, module: string, op: DurableIntentOp): Promise<void>;
    /** Applies the op inside the ledger's commit (step 2). It must not throw for an op that passed its checks. */
    apply(tx: DurableTx, module: string, op: DurableIntentOp): Promise<void>;
    /** After the commit of `apply` settled: drop caches, tell live watches. A throw is only logged. */
    committed?(module: string, op: DurableIntentOp): void;
}

/** The executors by op kind. `kv.patch` is built in; the knots and records tracks add theirs. */
export class IntentOps {
    readonly #executors = new Map<string, DurableIntentExecutor>([["kv.patch", kvPatch]]);

    register(kind: DurableIntentOp["kind"], executor: DurableIntentExecutor): () => void {
        this.#executors.set(kind, executor);

        return () => {
            if (this.#executors.get(kind) === executor) {
                this.#executors.delete(kind);
            }
        };
    }

    get(kind: string): DurableIntentExecutor | undefined {
        return this.#executors.get(kind);
    }

    require(kind: string): DurableIntentExecutor {
        const executor = this.get(kind);

        if (executor === undefined) {
            throw new HttpError(501, `Pi Pocket cannot apply ${kind} intents here yet.`);
        }

        return executor;
    }
}

const OP_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const NAMESPACE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_OP_BYTES = 256 * 1024;
const MAX_MIRROR_BYTES = 1024 * 1024;

const bad = (message: string) => new HttpError(400, message);
/** A turn of the event loop for the I/O, timers and requests that wait. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** `kv.patch`: keys in the module's `pocket.store-mirror.<module>` document; `null` deletes a key. */
const kvPatch: DurableIntentExecutor = {
    check(_module, op) {
        if (op.kind !== "kv.patch") {
            throw bad("Not a kv.patch op.");
        }

        if (typeof op.namespace !== "string" || !NAMESPACE.test(op.namespace)) {
            throw bad("A kv.patch namespace has 1 to 64 letters, digits, '.', '_' or '-'.");
        }

        const keys = Object.keys(op.patch ?? {});

        if (typeof op.patch !== "object" || op.patch === null || keys.length > 256) {
            throw bad("A kv.patch changes 1 to 256 keys.");
        }

        if (keys.some((key) => key.length === 0 || key.length > 200)) {
            throw bad("A kv.patch key has 1 to 200 characters.");
        }
    },
    async precheck(harness, module, op) {
        if (op.kind !== "kv.patch") {
            return;
        }

        const mirror = await harness.snapshot(storeMirrorDoc(module), context);
        const next = { ...mirror?.namespaces };

        next[op.namespace] = { ...next[op.namespace], ...op.patch };

        if (Buffer.byteLength(JSON.stringify(next)) > MAX_MIRROR_BYTES) {
            throw new HttpError(507, "The module's Durable mirror is full (1 MiB).");
        }
    },
    async apply(tx, module, op) {
        if (op.kind !== "kv.patch") {
            return;
        }

        const mirror = await tx.doc(storeMirrorDoc(module));

        mirror.namespaces[op.namespace] ??= {};

        // The draft's own object: the one just assigned is a plain copy.
        const keys = mirror.namespaces[op.namespace]!;

        for (const [key, value] of Object.entries(op.patch)) {
            if (value === null) {
                delete keys[key];
            } else {
                keys[key] = value;
            }
        }

        if (Object.keys(keys).length === 0) {
            delete mirror.namespaces[op.namespace];
        }
    },
};

/** Checks an op id and a Durable op before step 1. */
export function checkIntent(
    ops: IntentOps,
    module: string,
    op: string,
    durableOp: DurableIntentOp,
): DurableIntentExecutor {
    if (typeof op !== "string" || !OP_ID.test(op)) {
        throw bad("An op id has 1 to 200 letters, digits, '.', '_', ':' or '-'.");
    }

    let size: number;

    try {
        size = Buffer.byteLength(JSON.stringify(durableOp) ?? "");
    } catch {
        throw bad("A Durable op must be JSON.");
    }

    if (size === 0 || size > MAX_OP_BYTES) {
        throw bad("A Durable op is JSON of 256 KiB at most.");
    }

    const executor = ops.require(String((durableOp as { kind?: unknown }).kind));

    executor.check(module, durableOp);

    return executor;
}

type Waiter = { readonly ticket: number; readonly resolve: (reached: boolean) => void };

type CheckpointResult =
    | {
          readonly busy: number;
          readonly log: number;
          readonly checkpointed: number;
          readonly error?: undefined;
      }
    | { readonly error: string };

/**
 * Proves that Durable commits reached the disk: a coalesced `PRAGMA wal_checkpoint(PASSIVE)` on `pocket.sqlite`.
 * `ticket()` right after a Durable commit resolved; `wait(ticket)` resolves once a checkpoint that started after it
 * left no WAL frame behind (true), or the barrier closed (false). A checkpoint that a reader holds back proves nothing,
 * and is tried again later: the intent waits meanwhile, which is safe.
 */
export class DurableBarrier {
    readonly #db: () => SqliteExecutor | undefined;
    readonly #path: (() => string | undefined) | undefined;
    #worker: Worker | undefined;
    #asked = 0;
    readonly #answers = new Map<number, (result: CheckpointResult) => void>();
    readonly #delayMs: number;
    readonly #log: (line: string) => void;
    #committed = 0;
    #checkpointed = 0;
    #timer: NodeJS.Timeout | undefined;
    #running: Promise<void> | undefined;
    #again = false;
    #closed = false;
    #waiters: Waiter[] = [];

    /**
     * `options.path`: the file of the Durable database. With it, the checkpoint runs on a thread of its own, with its
     * own connection, off the event loop (F bug 5); without it, on `db` as in beta 4.
     */
    constructor(
        db: () => SqliteExecutor | undefined,
        options: {
            readonly delayMs?: number;
            readonly log?: (line: string) => void;
            readonly path?: () => string | undefined;
        } = {},
    ) {
        this.#db = db;
        this.#path = options.path;
        this.#delayMs = options.delayMs ?? 1000;
        this.#log = options.log ?? (() => {});
    }

    /** The commits that a checkpoint proved on disk, counted as `ticket` counts them. */
    get checkpointed(): number {
        return this.#checkpointed;
    }

    /** Call once a Durable commit resolved: the ticket to wait for. */
    ticket(): number {
        return ++this.#committed;
    }

    wait(ticket: number, immediate = false): Promise<boolean> {
        if (ticket <= this.#checkpointed) {
            return Promise.resolve(true);
        }

        if (this.#closed) {
            return Promise.resolve(false);
        }

        const reached = new Promise<boolean>((resolve) => this.#waiters.push({ ticket, resolve }));

        if (immediate) {
            this.flush();
        } else {
            this.#schedule(this.#delayMs);
        }

        return reached;
    }

    /** Checkpoint now (a snapshot drains, the server stops). */
    flush(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;

        if (this.#running !== undefined) {
            this.#again = true;

            return;
        }

        this.#running = this.#checkpoint().finally(() => {
            this.#running = undefined;

            if (this.#again) {
                this.#again = false;
                this.flush();
            }
        });
    }

    /** One last checkpoint; waiters still unproven then resolve false. */
    async close(): Promise<void> {
        this.flush();
        await this.#running;
        this.#closed = true;
        clearTimeout(this.#timer);
        void this.#worker?.terminate();
        this.#worker = undefined;

        for (const answer of this.#answers.values()) {
            answer({ error: "closed" });
        }

        this.#answers.clear();

        for (const waiter of this.#waiters.splice(0)) {
            waiter.resolve(false);
        }
    }

    #schedule(delayMs: number): void {
        if (this.#timer === undefined && !this.#closed) {
            this.#timer = setTimeout(() => {
                this.#timer = undefined;
                this.flush();
            }, delayMs);
            this.#timer.unref?.();
        }
    }

    /** A checkpoint on the barrier's own thread: every commit that resolved before it is in the WAL it copies. */
    #offThread(path: string): Promise<CheckpointResult> {
        if (this.#worker === undefined) {
            const worker = new Worker(
                new URL("./owned-store-checkpoint-worker.ts", import.meta.url),
            );

            worker.unref();
            worker.on("message", (message: CheckpointResult & { id: number }) => {
                this.#answers.get(message.id)?.(message);
                this.#answers.delete(message.id);
            });
            worker.on("error", (error) => {
                this.#log(`The Durable checkpoint thread failed: ${describe(error)}`);
                this.#worker = undefined;

                for (const answer of this.#answers.values()) {
                    answer({ error: describe(error) });
                }

                this.#answers.clear();
            });
            this.#worker = worker;
        }

        const id = ++this.#asked;
        const worker = this.#worker;

        return new Promise((resolve) => {
            this.#answers.set(id, resolve);
            worker.postMessage({ id, path });
        });
    }

    async #checkpoint(): Promise<void> {
        const db = this.#db();
        const path = this.#path?.();

        if ((db === undefined && path === undefined) || this.#waiters.length === 0) {
            return;
        }

        // Every commit counted before this line resolved before the checkpoint is queued (on the same connection, or
        // on the thread's, which reads the WAL as it is now).
        const target = this.#committed;
        let proved = false;

        try {
            const result =
                path !== undefined
                    ? await this.#offThread(path)
                    : await db!.get<{ busy: number; log: number; checkpointed: number }>(
                          "PRAGMA wal_checkpoint(PASSIVE)",
                      );

            if (result !== undefined && "error" in result && result.error !== undefined) {
                throw new Error(result.error);
            }

            proved =
                result !== undefined &&
                Number((result as { log: number }).log) ===
                    Number((result as { checkpointed: number }).checkpointed);
        } catch (error) {
            this.#log(`The Durable checkpoint failed: ${describe(error)}`);
        }

        if (proved) {
            this.#checkpointed = Math.max(this.#checkpointed, target);
        }

        const waiting: Waiter[] = [];

        for (const waiter of this.#waiters) {
            if (waiter.ticket <= this.#checkpointed) {
                waiter.resolve(true);
            } else {
                waiting.push(waiter);
            }
        }

        this.#waiters = waiting;

        if (waiting.length > 0) {
            this.#schedule(this.#delayMs);
        }
    }
}

/** What reconciling a store's intents did (the restore report's lists). */
export interface ReconcileReport {
    readonly rolledForwardOps: string[];
    readonly alreadyAppliedOps: string[];
    readonly skippedAgedOutOps: string[];
    /** Intents whose Durable change the executor refused for good: quarantined, never applied. None: left out. */
    refusedOps?: string[];
    /** An intent whose op kind has no executor here: it and the ones after it wait. */
    blocked?: string;
    /** An intent whose Durable change failed for now: it and the ones after it wait for the next op or open. */
    waiting?: string;
}

/**
 * Whether the executor refused an op for good, so that no retry can apply it: only what it marks so (`RefusedForGood`,
 * or an `HttpError` with `permanent: true`), as a row that is gone. Anything else waits, a 4xx too: a feature that is
 * off now (`recordsV2`), storage, a stop.
 */
export function refusedForGood(error: unknown): boolean {
    return error instanceof HttpError && (error as { permanent?: unknown }).permanent === true;
}

/** Points where a test can hold the protocol (`OwnedStores.pauseAt`). */
export type JournalPause = "after-step-1" | "after-step-2" | "before-step-3" | "snapshot-captured";

/**
 * What a pause sees. `durableSeq` and `checkpointedSeq` (at `before-step-3`) count Durable commits as the barrier does,
 * in this process: the op's ticket, and the highest ticket a checkpoint proved on disk.
 */
export interface StorePause {
    readonly module: string;
    readonly op?: string;
    readonly opSeq?: number;
    readonly durableSeq?: number;
    readonly checkpointedSeq?: number;
    readonly snapshotId?: string;
}

/** Runs the pauses of a point; the protocol waits until they settle. */
export type PauseRunner = (point: JournalPause, at: StorePause) => Promise<void>;

/**
 * The 4-case rule of a restore or an open (depth design §1(b)), for one intent left in a store: 1, Durable's ledger has
 * the op (applied: never again); 2, the store recorded it in `_pocket_applied_ops` (step 3 ran); 3, neither, and its
 * `opSeq` is above every op ever dropped from the ledger's window (never applied: roll forward once); 4, neither, and
 * not above it (it may have been applied and dropped: quarantine, never apply).
 */
export function restoreCase(input: {
    readonly inLedger: boolean;
    readonly applied: boolean;
    readonly opSeq: number;
    readonly evictedThroughOpSeq: number;
}): 1 | 2 | 3 | 4 {
    if (input.inLedger) {
        return 1;
    }

    if (input.applied) {
        return 2;
    }

    return input.opSeq > input.evictedThroughOpSeq ? 3 : 4;
}

/** 1 operation of a group (`IntentJournal.runGroup`): its op id, and its host intents (`<op>`, `<op>.1`, ...). */
export interface JournalItem {
    readonly op: string;
    readonly intents: readonly DurableIntentOp[];
}

/** What step 1 of 1 item writes beside its rows: its intents, or (with none) its op as applied. */
export interface JournalRows {
    /** The item's index in the group. */
    readonly item: number;
    readonly intents: readonly IntentRow[];
    readonly applied?: {
        readonly op: string;
        readonly opSeq: number;
        readonly appliedAt: number;
        readonly durableSeq: number;
    };
}

/**
 * What became of 1 item: `applied`; `waiting` (rows saved, its Durable change waits); `set-aside` (rows saved, its
 * Durable change refused for good and quarantined); `refused` (nothing saved).
 */
export type JournalOutcome<T> =
    | { readonly outcome: "applied"; readonly value: T }
    | { readonly outcome: "waiting" | "set-aside"; readonly value: T; readonly error: unknown }
    | { readonly outcome: "refused"; readonly error: unknown };

type Step2Result =
    | { readonly status: "applied"; readonly durableSeq: number }
    | { readonly status: "waiting" }
    | { readonly status: "set-aside"; readonly error: unknown };

/** The op id of intent `index` of an item: the item's own for the first, then `<op>.<index>`. */
export const opOf = (op: string, index: number) => (index === 0 ? op : `${op}.${index}`);

function checkOpId(op: string): void {
    if (typeof op !== "string" || !OP_ID.test(op)) {
        throw bad("An op id has 1 to 200 letters, digits, '.', '_', ':' or '-'.");
    }
}

const usedOp = (op: string, module: string) =>
    new HttpError(
        409,
        `${op} is the id of an earlier op of ${module}: give each operation its own id. Nothing was saved.`,
    );

async function settle<T>(work: Promise<T>): Promise<PromiseSettledResult<T>> {
    try {
        return { status: "fulfilled", value: await work };
    } catch (reason) {
        return { status: "rejected", reason };
    }
}

/** A FIFO of async turns: each starts after the one before settled. */
class Queue {
    #tail: Promise<unknown> = Promise.resolve();

    turn<T>(work: () => Promise<T>): Promise<T> {
        const run = this.#tail.then(work, work);

        this.#tail = run.catch(() => {});

        return run;
    }
}

/** The intent journal of one store. */
export class IntentJournal {
    readonly #access: JournalAccess;
    readonly #durable: DurableSide;
    readonly #barrier: DurableBarrier;
    readonly #ops: IntentOps;
    readonly #log: (line: string) => void;
    readonly #pause: PauseRunner | undefined;
    readonly #queue = new Queue();
    /** Ops whose step 2 committed and whose step 3 has not run: never dropped from the ledger's window. */
    readonly #awaitingStep3 = new Map<string, number>();
    readonly #step3Done = new Set<() => void>();
    #nextOpSeq: number | undefined;
    /**
     * An intent's step 2 failed for now and the intent stays: the next op first applies it (and those after it), so
     * that Durable takes the ops in their order and an old value never lands over a newer one.
     */
    #stalled = false;
    /** Goes up at each open: a step 3 from before it leaves its intent to that open's reconcile. */
    #opened = 0;
    /** Snapshots between their `VACUUM INTO` and their pins' registration: the ledger keeps its whole window. */
    inFlightSnapshots = 0;

    constructor(
        access: JournalAccess,
        durable: DurableSide,
        barrier: DurableBarrier,
        ops: IntentOps,
        options: {
            readonly log?: (line: string) => void;
            readonly pause?: PauseRunner;
        } = {},
    ) {
        this.#access = access;
        this.#durable = durable;
        this.#barrier = barrier;
        this.#ops = ops;
        this.#log = options.log ?? (() => {});
        this.#pause = options.pause;
    }

    get module(): string {
        return this.#access.module;
    }

    /** Ops waiting for step 3 in this process. */
    get awaitingStep3(): number {
        return this.#awaitingStep3.size;
    }

    /** The store was opened again (a restore, a reopen): the next op reads its numbers afresh. */
    reset(): void {
        this.#nextOpSeq = undefined;
        this.#stalled = false;
        this.#opened++;
        this.#awaitingStep3.clear();
        this.#settleStep3();
    }

    /**
     * Steps 1 to 3 of 1 op (beta 4 `withDurable`). `step1(intent)` commits the module's rows and the intent in one Chord
     * transaction. Resolves with its value once step 2 committed; step 3 follows on its own. An op whose step 2 fails
     * for now rejects with 503 (its rows are saved); one refused for good rejects with the refusal (set aside).
     */
    async run<T>(
        op: string,
        durableOp: DurableIntentOp,
        step1: (intent: IntentRow) => Promise<T>,
    ): Promise<T> {
        checkIntent(this.#ops, this.module, op, durableOp);

        const [outcome] = await this.runGroup<T>([{ op, intents: [durableOp] }], async ([rows]) => [
            await settle(step1(rows!.intents[0]!)),
        ]);

        if (outcome!.outcome === "applied") {
            return outcome!.value as T;
        }

        throw outcome!.error;
    }

    /**
     * Steps 1 to 3 of a group of ops in 1 turn of the queue: 1 store transaction (`step1`, for all of them), 1 Durable
     * commit, 1 checkpoint and 1 store transaction for step 3 (group commit, design §4 F bug 5). Each item is its own
     * operation: its rows and intents commit together, or none do, and its outcome is its own. An item with no intent is
     * applied by its rows alone: step 1 records its op in `_pocket_applied_ops`, so its id is used for good too.
     *
     * `step1(items)` writes each item's rows, with `items[i].intents` (to `_pocket_intents`) and `items[i].applied` (to
     * `_pocket_applied_ops`), and settles each item apart (a failed item writes nothing).
     */
    runGroup<T>(
        items: readonly JournalItem[],
        step1: (items: readonly JournalRows[]) => Promise<readonly PromiseSettledResult<T>[]>,
    ): Promise<JournalOutcome<T>[]> {
        const outcomes: (JournalOutcome<T> | undefined)[] = items.map(() => undefined);

        const fail = (at: number, error: unknown) => {
            outcomes[at] ??= { outcome: "refused", error };
        };

        // The ops alone, before the turn: a bad op id or op is refused with nothing written.
        items.forEach((item, at) => {
            try {
                if (item.intents.length === 0) {
                    checkOpId(item.op);
                }

                item.intents.forEach((intent, index) =>
                    checkIntent(this.#ops, this.module, opOf(item.op, index), intent),
                );
            } catch (error) {
                fail(at, error);
            }
        });

        return this.#queue.turn(async () => {
            let harness: Harness;

            try {
                harness = await this.#durable.harness();

                if (this.#stalled) {
                    await this.#catchUp(harness);
                }
            } catch (error) {
                items.forEach((_, at) => fail(at, error));

                return outcomes as JournalOutcome<T>[];
            }

            const ledger =
                (await harness.snapshot(storeOpLedgerDoc(this.module), context)) ?? undefined;
            const taken = new Set<string>();

            for (const [at, item] of items.entries()) {
                if (outcomes[at] !== undefined) {
                    continue;
                }

                try {
                    for (const intent of item.intents) {
                        await this.#ops
                            .require(intent.kind)
                            .precheck?.(harness, this.module, intent);
                    }

                    const ops =
                        item.intents.length === 0
                            ? [item.op]
                            : item.intents.map((_, index) => opOf(item.op, index));

                    for (const op of ops) {
                        if (taken.has(op)) {
                            throw usedOp(op, this.module);
                        }

                        await this.#refuseUsed(ledger, op);
                        taken.add(op);
                    }
                } catch (error) {
                    fail(at, error);
                }
            }

            // Each step gives the event loop a turn first: a store commit and a Durable commit each hold the thread for
            // their sync (about 20 ms on Windows), and the checks above take time for a large group (F bug 5).
            await nextTurn();

            // Step 1: each item gets its op numbers in order, then 1 store transaction writes them all.
            let next = await this.#mint();
            const rows: JournalRows[] = [];
            const live: number[] = [];

            for (const [at, item] of items.entries()) {
                if (outcomes[at] !== undefined) {
                    continue;
                }

                const now = Date.now();
                const intents = item.intents.map((payload, index) => ({
                    op: opOf(item.op, index),
                    opSeq: next++,
                    at: now,
                    opKind: payload.kind,
                    payload,
                }));
                const applied =
                    item.intents.length === 0
                        ? { op: item.op, opSeq: next++, appliedAt: now, durableSeq: 0 }
                        : undefined;

                rows.push({ item: at, intents, ...(applied && { applied }) });
                live.push(at);
            }

            if (live.length === 0) {
                return outcomes as JournalOutcome<T>[];
            }

            let settled: readonly PromiseSettledResult<T>[];

            try {
                settled = await step1(rows);
            } catch (error) {
                settled = rows.map(() => ({ status: "rejected", reason: error }));
            }

            this.#nextOpSeq = next;

            const written: { at: number; rows: JournalRows; value: T }[] = [];

            live.forEach((at, index) => {
                const result = settled[index];

                if (result?.status === "fulfilled") {
                    written.push({ at, rows: rows[index]!, value: result.value });
                } else {
                    fail(at, result?.reason ?? new Error("The rows were not saved."));
                }
            });

            const intents = written.flatMap(({ rows: each }) => each.intents);

            for (const intent of intents) {
                this.#awaitingStep3.set(intent.op, intent.opSeq);
            }

            for (const intent of intents) {
                await this.#pause?.("after-step-1", {
                    module: this.module,
                    op: intent.op,
                    opSeq: intent.opSeq,
                });
            }

            // Step 2: 1 Durable commit for every intent of the group, in op order.
            await nextTurn();

            const decided =
                intents.length === 0 ? new Map() : await this.#step2Group(harness, intents);
            const ticket = this.#barrier.ticket();
            const done: { intent: IntentRow; durableSeq: number }[] = [];

            for (const intent of intents) {
                const result = decided.get(intent.op);

                if (result?.status === "applied") {
                    await this.#pause?.("after-step-2", {
                        module: this.module,
                        op: intent.op,
                        opSeq: intent.opSeq,
                        durableSeq: ticket,
                    });
                    done.push({ intent, durableSeq: result.durableSeq });
                }
            }

            for (const { at, rows: each, value } of written) {
                const results = each.intents.map((intent) => decided.get(intent.op));
                const refusal = results.find((result) => result?.status === "set-aside");

                if (refusal !== undefined) {
                    outcomes[at] = {
                        outcome: "set-aside",
                        error: new HttpError(
                            refusal.error instanceof HttpError ? refusal.error.status : 409,
                            `The rows of ${items[at]!.op} are saved, but its Durable change was refused: ${describe(refusal.error)}`,
                        ),
                        value,
                    };
                } else if (results.some((result) => result?.status !== "applied")) {
                    outcomes[at] = {
                        outcome: "waiting",
                        error: new HttpError(
                            503,
                            `The rows of ${items[at]!.op} are saved; Pi Pocket applies its Durable change before the next op, or at the next start.`,
                        ),
                        value,
                    };
                } else {
                    outcomes[at] = { outcome: "applied", value };
                }
            }

            if (done.length > 0) {
                void this.#step3Later(done, ticket);
            }

            return outcomes as JournalOutcome<T>[];
        });
    }

    /**
     * Step 2 of a group: every intent in 1 Durable commit. When that commit fails, each intent again in its own commit,
     * in op order, so that one refused for good goes to quarantine alone, and one that fails for now holds the ones
     * after it (they wait, as beta 4's did).
     */
    async #step2Group(
        harness: Harness,
        intents: readonly IntentRow[],
    ): Promise<Map<string, Step2Result>> {
        const decided = new Map<string, Step2Result>();

        if (intents.length > 1) {
            try {
                const results = await this.#step2(harness, intents);

                intents.forEach((intent, index) =>
                    decided.set(intent.op, {
                        status: "applied",
                        durableSeq: results[index]!.durableSeq,
                    }),
                );

                return decided;
            } catch {
                // Each one alone, below.
            }
        }

        for (const intent of intents) {
            if (this.#stalled) {
                this.#awaitingStep3.delete(intent.op);
                decided.set(intent.op, { status: "waiting" });
                continue;
            }

            try {
                const [result] = await this.#step2(harness, [intent]);

                decided.set(intent.op, { status: "applied", durableSeq: result!.durableSeq });
            } catch (error) {
                this.#awaitingStep3.delete(intent.op);

                // Refused for good: the rows stay, the intent goes to quarantine for the owner, and later ops go on.
                if (refusedForGood(error)) {
                    await this.#quarantine(intent, error);
                    decided.set(intent.op, { status: "set-aside", error });
                    continue;
                }

                // The rows are saved and the intent stays: the next op or open finishes the Durable part first.
                this.#stalled = true;
                this.#log(
                    `${this.module}: op ${intent.op} waits for the next op or start: ${describe(error)}`,
                );
                decided.set(intent.op, { status: "waiting" });
            }
        }

        return decided;
    }

    /**
     * What became of op `op` and the ops of its group (`<op>.<n>`), from what the store and Durable keep: for a used
     * idempotency key (`web.data.job`). Undefined when neither has it.
     */
    async outcome(op: string): Promise<"applied" | "waiting" | "set-aside" | undefined> {
        return this.#queue.turn(async () => {
            const harness = await this.#durable.harness();
            const ledger = await harness.snapshot(storeOpLedgerDoc(this.module), context);
            const { intents, applied, quarantined } = this.#access.reserved();
            const mine = (name: string) => name === op || name.startsWith(`${op}.`);

            const names = async (rows: AsyncIterable<unknown>) => {
                const found: string[] = [];

                for await (const row of rows) {
                    const name = (row as { op: string }).op;

                    if (mine(name)) {
                        found.push(name);
                    }
                }

                return found;
            };

            if (
                (await names(quarantined.rows(query(QuarantinedIntentsTable), context))).length > 0
            ) {
                return "set-aside";
            }

            const pending = await names(intents.rows(query(IntentsTable), context));

            // An intent whose Durable change is in waits only for step 3: its op is applied.
            if (pending.length > 0) {
                return pending.every(
                    (name) => ledger !== undefined && ledgerEntry(ledger, name) !== undefined,
                )
                    ? "applied"
                    : "waiting";
            }

            return (ledger !== undefined && ledgerEntry(ledger, op) !== undefined) ||
                (await applied.get({ op }, context)) !== undefined
                ? "applied"
                : undefined;
        });
    }

    /**
     * An op id names one operation for good: one that waits, was applied, or is quarantined is refused before step 1.
     * Its rows would be saved, and Durable would skip it as applied already (the ledger is idempotent by op).
     */
    async #refuseUsed(ledger: Readonly<StoreOpLedgerState> | undefined, op: string): Promise<void> {
        const { intents, applied, quarantined } = this.#access.reserved();

        if (
            this.#awaitingStep3.has(op) ||
            (ledger !== undefined && ledgerEntry(ledger, op) !== undefined) ||
            (await intents.get({ op }, context)) !== undefined ||
            (await applied.get({ op }, context)) !== undefined ||
            (await quarantined.get({ op }, context)) !== undefined
        ) {
            throw usedOp(op, this.module);
        }
    }

    /** Resolves once no op of this process waits for step 3, or after `ms`. */
    async drain(ms: number): Promise<void> {
        // Step 3 takes a shared turn: in an exclusive one (a migration's snapshot), it cannot run before the end.
        if (this.#awaitingStep3.size === 0 || this.#access.exclusive()) {
            return;
        }

        this.#barrier.flush();
        await new Promise<void>((resolve) => {
            const timer = setTimeout(done, ms);

            function done() {
                clearTimeout(timer);
                resolve();
            }

            const check = () => {
                if (this.#awaitingStep3.size === 0) {
                    this.#step3Done.delete(check);
                    done();
                }
            };

            this.#step3Done.add(check);
        });
    }

    /**
     * Registers the pins of a snapshot in the ledger, in a turn of the store's queue: an op Durable applied before (or
     * while the snapshot was taken) is pinned now; one it applies later is pinned by its own commit. Resolves with the
     * ledger's `lastDurableSeq`, the snapshot's `durableSeq`.
     */
    registerSnapshotPins(
        snapshot: string,
        pending: readonly { readonly op: string; readonly opSeq: number }[],
    ): Promise<number> {
        return this.#queue.turn(async () => {
            const harness = await this.#durable.harness();

            return harness.commit(async (tx) => {
                const ledger = await tx.doc(storeOpLedgerDoc(this.module));

                registerLedgerPins(ledger, snapshot, pending);

                return ledger.lastDurableSeq;
            }, context);
        });
    }

    /** Snapshots were deleted: their pins go. */
    dropSnapshotPins(snapshots: readonly string[]): Promise<void> {
        if (snapshots.length === 0) {
            return Promise.resolve();
        }

        return this.#queue.turn(async () => {
            const harness = await this.#durable.harness();

            await harness.commit(async (tx) => {
                dropLedgerPins(await tx.doc(storeOpLedgerDoc(this.module)), snapshots);
            }, context);
        });
    }

    /** The module's ledger as committed. */
    async ledger(): Promise<Readonly<StoreOpLedgerState> | undefined> {
        const harness = await this.#durable.harness();

        return harness.snapshot(storeOpLedgerDoc(this.module), context);
    }

    /**
     * Step 4: decides every intent left in the store, oldest op first, with no module code (depth design §1(b)):
     * 1. Durable's ledger has the op (window or a pin): applied already. Record it, remove the intent.
     * 2. The store's `_pocket_applied_ops` has it: step 3 ran. Remove the intent.
     * 3. Neither, and `opSeq` above the highest op ever dropped from the window: never applied. Steps 2, 2.5, 3 once.
     * 4. Neither, and `opSeq` not above it: it may have been applied and dropped. Quarantine it, never apply it.
     */
    reconcile(): Promise<ReconcileReport> {
        return this.#queue.turn(async () => {
            this.#stalled = false;

            const report = await this.#decideAll();

            if (report.skippedAgedOutOps.length > 0) {
                this.#log(
                    `${this.module}: quarantined intents too old to decide: ${report.skippedAgedOutOps.join(", ")}`,
                );
            }

            return report;
        });
    }

    /**
     * The owner's choice for a quarantined intent, or for one that waits, in a turn of the queue. `retry` puts a
     * quarantined one back among the intents and decides them all again with the 4-case rule: an op that Durable has is
     * never applied twice, and one too old to decide goes back to quarantine. An op kind with no executor here (its
     * feature is off) is refused (409), and the intent stays quarantined: as a waiting intent, it would hold every op
     * of the store. `discard` drops a quarantined intent, and Durable never gets it. It also drops a waiting one (one
     * that holds the ops after it), unless Durable already has its op: then it finishes as applied. Resolves with what
     * the decision did (none for a quarantined discard).
     */
    settleQuarantined(
        op: string,
        action: "retry" | "discard",
    ): Promise<ReconcileReport | undefined> {
        return this.#queue.turn(async () => {
            const found = await this.#access.reservedTx(async (tx, tables) => {
                const row = await tx.get(tables.quarantined, { op });

                if (row === undefined) {
                    if (
                        action === "discard" &&
                        (await tx.get(tables.intents, { op })) !== undefined
                    ) {
                        return "waiting";
                    }

                    throw new HttpError(
                        404,
                        `${this.module} has no ${action === "discard" ? "quarantined or waiting" : "quarantined"} op ${op}.`,
                    );
                }

                if (action === "retry" && (await tx.get(tables.intents, { op })) !== undefined) {
                    throw new HttpError(409, `Op ${op} of ${this.module} waits already.`);
                }

                const payload = row.payload as DurableIntentOp;
                const kind = String((payload as { kind?: unknown }).kind);

                if (action === "retry" && this.#ops.get(kind) === undefined) {
                    throw new HttpError(
                        409,
                        `Pi Pocket cannot apply ${kind} intents now: turn on the feature that applies them, then retry op ${op}.`,
                    );
                }

                tx.delete(tables.quarantined, { op });

                if (action === "retry") {
                    tx.put(tables.intents, {
                        op,
                        opSeq: row.opSeq,
                        at: Date.now(),
                        opKind: kind,
                        payload: payload as never,
                    });
                }

                return "quarantined";
            });

            if (found === "waiting") {
                return this.#discardWaiting(op);
            }

            this.#log(`${this.module}: the owner chose ${action} for quarantined op ${op}`);

            if (action === "discard") {
                return undefined;
            }

            this.#stalled = false;

            return this.#decideAll();
        });
    }

    /**
     * The owner discards an intent that waits (in a turn of the queue). An op that Durable has already (or that step 3
     * recorded) finishes as applied instead: it is never lost from the ledger's view. The intents after it are then
     * decided again, so a store that it held goes on.
     */
    async #discardWaiting(op: string): Promise<ReconcileReport> {
        const intent = (await this.#intents()).find((each) => each.op === op);

        if (intent === undefined) {
            throw new HttpError(404, `${this.module} has no waiting op ${op}.`);
        }

        const ledger = await this.ledger();
        const entry = ledger && ledgerEntry(ledger, op);
        const applied = (await this.#access.reserved().applied.get({ op }, context)) !== undefined;

        if (entry !== undefined) {
            if (!(await this.#onDisk())) {
                throw new HttpError(503, `Pi Pocket is stopping: op ${op} waits.`);
            }

            await this.#finish(intent, entry.durableSeq);
        } else {
            await this.#access.reservedTx(async (tx, tables) => {
                tx.delete(tables.intents, { op });
            });
        }

        this.#awaitingStep3.delete(op);
        this.#settleStep3();
        this.#log(
            entry === undefined && !applied
                ? `${this.module}: the owner discarded waiting op ${op}; Durable never gets it`
                : `${this.module}: waiting op ${op} was applied already; it finishes`,
        );
        this.#stalled = false;

        const report = await this.#decideAll();

        if (entry !== undefined || applied) {
            report.alreadyAppliedOps.unshift(op);
        }

        return report;
    }

    /** Before a new op, in its turn: the intents an earlier failure left, in order. Throws 503 while one still waits. */
    async #catchUp(harness: Harness): Promise<void> {
        this.#stalled = false;

        const report = await this.#decideAll(harness);
        const waits = report.waiting ?? report.blocked;

        if (waits !== undefined) {
            throw new HttpError(
                503,
                `An earlier op of ${this.module} waits for its Durable change (${waits}): nothing was saved. Try again later.`,
            );
        }
    }

    /** Decides every intent left in the store, oldest first (`reconcile`). One that must wait stops the ones after it. */
    async #decideAll(known?: Harness): Promise<ReconcileReport> {
        const report: ReconcileReport = {
            rolledForwardOps: [],
            alreadyAppliedOps: [],
            skippedAgedOutOps: [],
        };
        const intents = await this.#intents();

        if (intents.length === 0) {
            return report;
        }

        const harness = known ?? (await this.#durable.harness());
        const { applied } = this.#access.reserved();

        for (const intent of intents) {
            const ledger =
                (await harness.snapshot(storeOpLedgerDoc(this.module), context)) ?? undefined;
            const entry = ledger && ledgerEntry(ledger, intent.op);
            const decided = restoreCase({
                inLedger: entry !== undefined,
                applied:
                    entry === undefined &&
                    (await applied.get({ op: intent.op }, context)) !== undefined,
                opSeq: intent.opSeq,
                evictedThroughOpSeq: ledger?.evictedThroughOpSeq ?? 0,
            });

            if (decided === 1) {
                // Step 2.5 here too: the ledger entry can still be only in Durable's WAL (a crash after step 2).
                if (!(await this.#onDisk())) {
                    report.waiting = `${intent.op}: Pi Pocket is stopping before a checkpoint proved it`;
                    break;
                }

                await this.#finish(intent, entry!.durableSeq);
                report.alreadyAppliedOps.push(intent.op);
                continue;
            }

            if (decided === 2) {
                await this.#access.reservedTx(async (tx, tables) => {
                    tx.delete(tables.intents, { op: intent.op });
                });
                report.alreadyAppliedOps.push(intent.op);
                continue;
            }

            if (decided === 3) {
                if (this.#ops.get(intent.opKind) === undefined) {
                    report.blocked = `${intent.op} needs ${intent.opKind}, which Pi Pocket cannot apply here yet`;
                    break;
                }

                this.#awaitingStep3.set(intent.op, intent.opSeq);

                let step2: { applied: boolean; durableSeq: number };

                try {
                    [step2] = (await this.#step2(harness, [intent])) as [typeof step2];
                } catch (error) {
                    this.#awaitingStep3.delete(intent.op);

                    // Refused for good: quarantined, and the store opens. For now: it and the ones after it wait.
                    if (refusedForGood(error)) {
                        await this.#quarantine(intent, error);
                        (report.refusedOps ??= []).push(intent.op);
                        continue;
                    }

                    this.#stalled = true;
                    report.waiting = `${intent.op}: ${describe(error)}`;
                    this.#log(`${this.module}: op ${intent.op} waits: ${describe(error)}`);
                    break;
                }

                if (!(await this.#onDisk())) {
                    report.waiting = `${intent.op}: Pi Pocket is stopping before a checkpoint proved it`;
                    break;
                }

                await this.#finish(intent, step2.durableSeq);
                (step2.applied ? report.rolledForwardOps : report.alreadyAppliedOps).push(
                    intent.op,
                );
                continue;
            }

            await this.#access.reservedTx(async (tx, tables) => {
                tx.put(tables.quarantined, {
                    op: intent.op,
                    opSeq: intent.opSeq,
                    reason: "aged_out",
                    quarantinedAt: Date.now(),
                    payload: intent.payload as JsonValue,
                });
                tx.delete(tables.intents, { op: intent.op });
            });
            report.skippedAgedOutOps.push(intent.op);
        }

        return report;
    }

    /** An intent whose Durable change was refused for good: kept for the owner with the reason, never applied. */
    async #quarantine(intent: IntentRow, error: unknown): Promise<void> {
        const reason = `refused: ${describe(error)}`.slice(0, 500);

        this.#log(`${this.module}: quarantined op ${intent.op}, ${reason}`);
        await this.#access.reservedTx(async (tx, tables) => {
            const row = await tx.get(tables.intents, { op: intent.op });

            if (row !== undefined && row.opSeq === intent.opSeq) {
                tx.delete(tables.intents, { op: intent.op });
            }

            tx.put(tables.quarantined, {
                op: intent.op,
                opSeq: intent.opSeq,
                reason,
                quarantinedAt: Date.now(),
                payload: intent.payload as JsonValue,
            });
        });
    }

    /** Every intent in the store, oldest op first. */
    async #intents(): Promise<IntentRow[]> {
        const { intents } = this.#access.reserved();
        const rows: IntentRow[] = [];

        for await (const row of intents.rows(
            query(IntentsTable).orderBy((intent) => intent.opSeq, "asc"),
            context,
        )) {
            rows.push(row as unknown as IntentRow);
        }

        return rows;
    }

    /** The next `opSeq`: above every op the ledger or the store has seen. */
    async #mint(): Promise<number> {
        if (this.#nextOpSeq !== undefined) {
            return this.#nextOpSeq;
        }

        const ledger = await this.ledger();
        const { intents, applied } = this.#access.reserved();
        const pending = await intents.page(
            query(IntentsTable).orderBy((row) => row.opSeq, "desc"),
            1,
            context,
        );
        const done = await applied.page(
            query(AppliedOpsTable).orderBy((row) => row.opSeq, "desc"),
            1,
            context,
        );

        this.#nextOpSeq =
            Math.max(
                ledger?.lastOpSeq ?? 0,
                pending.items[0]?.opSeq ?? 0,
                done.items[0]?.opSeq ?? 0,
            ) + 1;

        return this.#nextOpSeq;
    }

    /** Step 2: the op and its ledger entry in one Durable commit; a repeat changes nothing. */
    async #step2(
        harness: Harness,
        intents: readonly IntentRow[],
    ): Promise<{ applied: boolean; durableSeq: number }[]> {
        const executors = intents.map((intent) => this.#ops.require(intent.opKind));

        const results = await harness.commit(async (tx) => {
            const ledger = await tx.doc(storeOpLedgerDoc(this.module));
            const keep = new Set(this.#awaitingStep3.keys());
            const each: { applied: boolean; durableSeq: number }[] = [];

            for (const [index, intent] of intents.entries()) {
                const found = ledgerEntry(ledger, intent.op);

                if (found !== undefined) {
                    each.push({ applied: false, durableSeq: found.durableSeq });
                    continue;
                }

                await useJobKey(tx, this.module, intent.op);
                await executors[index]!.apply(tx, this.module, intent.payload);

                const entry = recordLedgerOp(ledger, intent, {
                    deferTrim: this.inFlightSnapshots > 0,
                    keep,
                });

                each.push({ applied: true, durableSeq: entry.durableSeq });
            }

            return each;
        }, context);

        for (const [index, intent] of intents.entries()) {
            if (results[index]!.applied) {
                try {
                    executors[index]!.committed?.(this.module, intent.payload);
                } catch (error) {
                    this.#log(`${this.module}: after op ${intent.op}: ${describe(error)}`);
                }
            }
        }

        return results;
    }

    /** Steps 2.5 and 3 of a group, after the callers have their answers. A failure leaves the intents for the next open. */
    async #step3Later(
        done: readonly { readonly intent: IntentRow; readonly durableSeq: number }[],
        ticket: number,
    ): Promise<void> {
        const opened = this.#opened;

        try {
            if (!(await this.#barrier.wait(ticket))) {
                return;
            }

            for (const { intent } of done) {
                await this.#pause?.("before-step-3", {
                    module: this.module,
                    op: intent.op,
                    opSeq: intent.opSeq,
                    durableSeq: ticket,
                    checkpointedSeq: this.#barrier.checkpointed,
                });
            }

            // In a shared turn of the gate: never beside a migration, a restore or a reopen. After a reopen, that
            // open's reconcile has decided the intents.
            await this.#access.shared(async () => {
                if (this.#opened === opened) {
                    await this.#finishAll(done);
                }
            });
        } catch (error) {
            this.#log(
                `${this.module}: ops ${done.map(({ intent }) => intent.op).join(", ")} keep their intents: ${describe(error)}`,
            );
        } finally {
            for (const { intent } of done) {
                if (this.#awaitingStep3.get(intent.op) === intent.opSeq) {
                    this.#awaitingStep3.delete(intent.op);
                }
            }

            this.#settleStep3();
        }
    }

    /**
     * Step 2.5 for an op that Durable has now, from this process or an earlier one: a checkpoint that starts now proves
     * every Durable commit so far on disk. False when the barrier closed first: the intent stays for the next open.
     */
    #onDisk(): Promise<boolean> {
        return this.#barrier.wait(this.#barrier.ticket(), true);
    }

    /** Step 3: the intent goes (if it is still this op's) and the store records the op as applied. */
    #finish(intent: IntentRow, durableSeq: number): Promise<void> {
        return this.#finishAll([{ intent, durableSeq }]);
    }

    /** Step 3 of several ops in 1 store transaction. */
    async #finishAll(
        done: readonly { readonly intent: IntentRow; readonly durableSeq: number }[],
    ): Promise<void> {
        await this.#access.reservedTx(async (tx, tables) => {
            for (const { intent, durableSeq } of done) {
                const row = await tx.get(tables.intents, { op: intent.op });

                if (row !== undefined && row.opSeq === intent.opSeq) {
                    tx.delete(tables.intents, { op: intent.op });
                }

                tx.put(tables.applied, {
                    op: intent.op,
                    opSeq: intent.opSeq,
                    appliedAt: Date.now(),
                    durableSeq,
                });
            }
        });

        for (const { intent } of done) {
            if (this.#awaitingStep3.get(intent.op) === intent.opSeq) {
                this.#awaitingStep3.delete(intent.op);
            }
        }
    }

    #settleStep3(): void {
        for (const check of [...this.#step3Done]) {
            check();
        }
    }
}
