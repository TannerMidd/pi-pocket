/**
 * The Durable documents of owned stores (Tier B), re-exported by `docs.ts`. Kinds are stored data: never rename them.
 *
 * - `pocket.store-op-ledger.<module>`: which intent ops of the module's store Durable has applied (`withDurable`). A
 *   window of the newest 1,024 ops, the ops each retained snapshot still holds pending (pinned), and the highest op ever
 *   dropped from the window, so that a restore never applies an op a second time (`owned-store-intents.ts`).
 * - `pocket.store-mirror.<module>`: the keys a module keeps in Durable through `kv.patch` intents.
 * - `pocket.data-job-key.<module>`: 1 document for each key of a `web.data.job` that Durable applied, by its op, with
 *   its outcome. It has no window: a used key answers again however many ops came after it.
 *
 * All are session documents of the server, written only by the host. Beta 3 ignores them.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import {
    type CheckpointInfo,
    defineDoc,
    defineDocFamily,
    type Tx,
} from "@earendil-works/pi-durable";

/** The kind prefixes of owned stores' documents. */
export const OWNED_STORE_DOC_KINDS = Object.freeze({
    opLedger: "pocket.store-op-ledger.",
    mirror: "pocket.store-mirror.",
    jobKey: "pocket.data-job-key.",
});

/** How many applied ops the ledger keeps beside its pins (depth design §1(b)). */
export const STORE_OP_WINDOW = 1024;

/** One applied op in the ledger (`StoreOpLedgerEntry`). */
export type StoreOpLedgerItem = { op: string; opSeq: number; durableSeq: number };

/** `StoreOpLedgerDoc`, as the document stores it. */
export type StoreOpLedgerState = {
    /** The highest `opSeq` Durable applied. */
    lastOpSeq: number;
    /** Counts the ledger's commits that applied an op: an entry's `durableSeq`. */
    lastDurableSeq: number;
    recent: StoreOpLedgerItem[];
    /** The highest `opSeq` ever dropped from `recent`. Never goes down. */
    evictedThroughOpSeq: number;
    pinned: Record<string, StoreOpLedgerItem[]>;
    awaitingPin: Record<string, { op: string; opSeq: number }[]>;
};

/** What became of a job's key. Only `applied`: the store keeps the keys that wait or are set aside. */
export type JobKeyState = { outcome: string };

export type StoreMirrorState = {
    namespaces: Record<string, Record<string, JsonValue>>;
};

/** A base now and then, so that a cold read replays few deltas. Not stored semantics. */
const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

const emptyLedger = (): StoreOpLedgerState => ({
    lastOpSeq: 0,
    lastDurableSeq: 0,
    recent: [],
    evictedThroughOpSeq: 0,
    pinned: {},
    awaitingPin: {},
});

const ledgers = new Map<string, ReturnType<typeof makeLedger>>();
const mirrors = new Map<string, ReturnType<typeof makeMirror>>();
const jobKeys = new Map<string, ReturnType<typeof makeJobKey>>();

const makeLedger = (module: string) =>
    defineDoc<StoreOpLedgerState>({
        kind: `${OWNED_STORE_DOC_KINDS.opLedger}${module}`,
        version: 1,
        scope: "session",
        initial: emptyLedger,
        ...rebased,
    });

const makeMirror = (module: string) =>
    defineDoc<StoreMirrorState>({
        kind: `${OWNED_STORE_DOC_KINDS.mirror}${module}`,
        version: 1,
        scope: "session",
        initial: () => ({ namespaces: {} }),
        ...rebased,
    });

const makeJobKey = (module: string) =>
    defineDocFamily<JobKeyState, string>({
        kind: `${OWNED_STORE_DOC_KINDS.jobKey}${module}`,
        version: 1,
        scope: "session",
        family: true,
        initial: (outcome) => ({ outcome }),
        checkpointWhen: () => false,
    });

/** `pocket.data-job-key.<module>`, by the job's op (`job:<key>`). */
export function jobKeyDoc(module: string) {
    let doc = jobKeys.get(module);

    if (doc === undefined) {
        doc = makeJobKey(module);
        jobKeys.set(module, doc);
    }

    return doc;
}

/**
 * Keeps the outcome of a job's op for good, in the commit that applies it. False when the key is used already. Only the
 * op that names the key (`job:<key>`): its later intents (`job:<key>.1`) and other ops have no key to give again.
 */
export async function useJobKey(tx: Tx, module: string, op: string): Promise<boolean> {
    if (!/^job:[^.]+$/.test(op)) {
        return true;
    }

    const key = await tx.doc(jobKeyDoc(module), op, "");

    if (key.outcome !== "") {
        return false;
    }

    key.outcome = "applied";

    return true;
}

/** `pocket.store-op-ledger.<module>`. */
export function storeOpLedgerDoc(module: string) {
    let doc = ledgers.get(module);

    if (doc === undefined) {
        doc = makeLedger(module);
        ledgers.set(module, doc);
    }

    return doc;
}

/** `pocket.store-mirror.<module>`. */
export function storeMirrorDoc(module: string) {
    let doc = mirrors.get(module);

    if (doc === undefined) {
        doc = makeMirror(module);
        mirrors.set(module, doc);
    }

    return doc;
}

/** The ledger's entry of `op`: in the window, or pinned by any retained snapshot. Either proves Durable applied it. */
export function ledgerEntry(
    ledger: Readonly<StoreOpLedgerState>,
    op: string,
): StoreOpLedgerItem | undefined {
    const recent = ledger.recent.find((entry) => entry.op === op);

    if (recent !== undefined) {
        return recent;
    }

    for (const entries of Object.values(ledger.pinned)) {
        const pinned = entries.find((entry) => entry.op === op);

        if (pinned !== undefined) {
            return pinned;
        }
    }

    return undefined;
}

/**
 * Records that Durable applied `op` (in the commit that applied it). Moves it from every snapshot's `awaitingPin` to
 * that snapshot's `pinned`, then trims the window unless `deferTrim` (a snapshot is being taken). An op in `keep` (its
 * intent still waits to be removed from the store) is never dropped.
 */
export function recordLedgerOp(
    ledger: StoreOpLedgerState,
    op: { readonly op: string; readonly opSeq: number },
    options: { readonly deferTrim: boolean; readonly keep: ReadonlySet<string> },
): StoreOpLedgerItem {
    ledger.lastDurableSeq += 1;

    const entry = { op: op.op, opSeq: op.opSeq, durableSeq: ledger.lastDurableSeq };

    ledger.recent.push(entry);
    ledger.lastOpSeq = Math.max(ledger.lastOpSeq, op.opSeq);

    for (const [snapshot, waiting] of Object.entries(ledger.awaitingPin)) {
        const at = waiting.findIndex((each) => each.op === op.op);

        if (at === -1) {
            continue;
        }

        waiting.splice(at, 1);
        (ledger.pinned[snapshot] ??= []).push({ ...entry });

        if (waiting.length === 0) {
            delete ledger.awaitingPin[snapshot];
        }
    }

    if (!options.deferTrim) {
        trimLedger(ledger, options.keep);
    }

    return entry;
}

/** Drops the oldest ops past the window, except those in `keep`, and raises `evictedThroughOpSeq`. */
export function trimLedger(ledger: StoreOpLedgerState, keep: ReadonlySet<string>): void {
    let over = ledger.recent.length - STORE_OP_WINDOW;

    for (let at = 0; over > 0 && at < ledger.recent.length;) {
        const entry = ledger.recent[at]!;

        if (keep.has(entry.op)) {
            at++;
            continue;
        }

        ledger.evictedThroughOpSeq = Math.max(ledger.evictedThroughOpSeq, entry.opSeq);
        ledger.recent.splice(at, 1);
        over--;
    }
}

/**
 * Pins the ops a snapshot holds pending: one Durable already applied is pinned at once, from the window; one it has not
 * applied yet waits in `awaitingPin` until its Durable commit, which comes after this one (the `withDurable` queue).
 */
export function registerLedgerPins(
    ledger: StoreOpLedgerState,
    snapshot: string,
    pending: readonly { readonly op: string; readonly opSeq: number }[],
): void {
    const pinned: StoreOpLedgerItem[] = [];
    const waiting: { op: string; opSeq: number }[] = [];

    for (const { op, opSeq } of pending) {
        const applied = ledgerEntry(ledger, op);

        if (applied === undefined) {
            waiting.push({ op, opSeq });
        } else {
            pinned.push({ op: applied.op, opSeq: applied.opSeq, durableSeq: applied.durableSeq });
        }
    }

    if (pinned.length > 0) {
        ledger.pinned[snapshot] = pinned;
    }

    if (waiting.length > 0) {
        ledger.awaitingPin[snapshot] = waiting;
    }
}

/** A snapshot was deleted: its pins go. */
export function dropLedgerPins(ledger: StoreOpLedgerState, snapshots: readonly string[]): void {
    for (const snapshot of snapshots) {
        delete ledger.pinned[snapshot];
        delete ledger.awaitingPin[snapshot];
    }
}
