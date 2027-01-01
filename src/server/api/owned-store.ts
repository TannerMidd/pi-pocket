/**
 * Track 2 contract: Tier B, an extension's own SQLite store (Chord 1.11.0, `node:sqlite`). Types only; the table and
 * query vocabulary for extensions is `pi-pocket/store` (`owned-store-entry.ts`). Owned by Track 2 after Day 0. Nothing
 * here runs while the `ownedStores` depth flag is off (`depth-flags.ts`).
 *
 * Stored identity: the Chord object of a module's store is `pocket.ext.<module>.store`, and Chord names each SQL table
 * after it. Never rename it.
 */
import type {
    Columns,
    KeyOf,
    Page,
    PutRowOf,
    Query,
    RowOf,
    Schema,
    TableDefinition,
} from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { KnotId } from "./knots.ts";
import type { RecordChange } from "./records-v2.ts";

/** The Chord object name of a module's store. Stored data: never change it. */
export const ownedStoreObject = (module: string) => `pocket.ext.${module}.store`;

export type OwnedTable = TableDefinition<Columns, readonly string[], number>;

/** A named, indexed query: no raw SQL, no full scans. */
export interface OwnedQueryDef<
    C extends Columns = Columns,
    A extends Record<string, unknown> = Record<string, unknown>,
> {
    readonly table: TableDefinition<C, readonly string[], number>;
    readonly args: Schema<A>;
    /** A method, so that a query of concrete arguments fits `Record<string, OwnedQueryDef>`. */
    build(args: A): Query<C>;
    /** Columns to read, to decode less. */
    readonly reads?: readonly (keyof C & string)[];
}

/** Host-declared operations that `withDurable` applies in Pi Durable. The host replays them; no extension code runs. */
export type DurableIntentOp =
    | {
          readonly kind: "knot.upsertSummary";
          readonly knotId: KnotId;
          readonly summary: Readonly<Record<string, string | number | boolean>>;
      }
    | { readonly kind: "knot.retire"; readonly knotId: KnotId }
    | {
          readonly kind: "record.applyChanges";
          readonly collection: string;
          readonly conversationId?: number;
          readonly changes: readonly RecordChange[];
      }
    | {
          readonly kind: "kv.patch";
          readonly namespace: string;
          readonly patch: Readonly<Record<string, JsonValue | null>>;
      };

export interface OwnedStoreSpec<
    Q extends Record<string, OwnedQueryDef> = Record<string, OwnedQueryDef>,
> {
    /** The explicit opt-in, checked statically and on the approval card. */
    readonly optIn: true;
    /** What the store keeps and who can reach it, for the owner (240 characters at most). */
    readonly purpose: string;
    /** Tables from `table()` and forward-only `evolveTable()`. 32 at most. */
    readonly tables: readonly OwnedTable[];
    /** Named indexed queries. 64 at most. */
    readonly queries?: Q;
    /** Disk quota in MiB: default 256, at most 1024 (hard cap 2048). */
    readonly quotaMiB?: number;
    /** Use the cross-file intent journal (`withDurable`). */
    readonly durableIntents?: true;
}

export interface OwnedStoreTx {
    get<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        key: KeyOf<C, K>,
    ): Promise<RowOf<C> | undefined>;
    put<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        row: PutRowOf<C>,
    ): void;
    update<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        key: KeyOf<C, K>,
        patch: Partial<Omit<RowOf<C>, K[number] & keyof RowOf<C>>>,
    ): void;
    delete<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        key: KeyOf<C, K>,
    ): void;
    /** Runs `fn` after the callback, before the commit: a throw refuses the whole transaction. */
    check(fn: () => void | Promise<void>): void;
}

type ArgsOf<D> = D extends OwnedQueryDef<infer _C, infer A> ? A : never;
type RowOfQuery<D> = D extends OwnedQueryDef<infer C> ? RowOf<C> : never;

export interface OwnedStore<
    Q extends Record<string, OwnedQueryDef> = Record<string, OwnedQueryDef>,
> {
    readonly module: string;
    readonly quotaBytes: number;
    /** One atomic write (one seq), after a quota check. */
    tx<T>(fn: (tx: OwnedStoreTx) => Promise<T>, context?: Context): Promise<T>;
    get<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        key: KeyOf<C, K>,
        context?: Context,
    ): Promise<RowOf<C> | undefined>;
    /** A bounded scan over an indexed query: 10,000 rows at most, yielding between chunks. */
    rows<C extends Columns, K extends readonly string[]>(
        table: TableDefinition<C, K, number>,
        q: Query<C>,
        context?: Context,
        options?: { readonly limit?: number },
    ): AsyncIterable<RowOf<C>>;
    /** `store.queries.<name>.page(args, limit, ctx, { after })`, 1 to 1000 rows. */
    readonly queries: {
        readonly [Name in keyof Q]: {
            page(
                args: ArgsOf<Q[Name]>,
                limit: number,
                context?: Context,
                options?: { readonly after?: string },
            ): Promise<Page<RowOfQuery<Q[Name]>>>;
            watch(args: ArgsOf<Q[Name]>, onChange: (seq: number) => void): () => void;
        };
    };
    /**
     * Rows and a host-declared Durable op, made consistent by the intent journal. Serialized per store. `op` names one
     * operation for good: an id that the store saw before (waiting, applied, or quarantined) is refused with a 409.
     */
    withDurable<T>(
        op: string,
        writeRows: (tx: OwnedStoreTx) => Promise<T>,
        durableOp: DurableIntentOp,
        context?: Context,
    ): Promise<T>;
    stats(): Promise<{
        bytes: number;
        quotaBytes: number;
        lastSeq: number;
        pendingIntents: number;
        quarantinedIntents: number;
        tables: Record<string, number>;
    }>;
}

export interface StoreOpLedgerEntry {
    readonly op: string;
    readonly opSeq: number;
    readonly durableSeq: number;
}

/** `pocket.store-op-ledger.<module>` (`owned-store-docs.ts`). */
export interface StoreOpLedgerDoc {
    readonly lastOpSeq: number;
    /** Counts the ledger commits that applied an op; an entry's `durableSeq` is this count at its commit. */
    readonly lastDurableSeq: number;
    /** The 1,024 newest ops. */
    readonly recent: readonly StoreOpLedgerEntry[];
    /** The highest `opSeq` ever evicted from `recent`; never decreases. */
    readonly evictedThroughOpSeq: number;
    /** By retained snapshot id. */
    readonly pinned: Readonly<Record<string, readonly StoreOpLedgerEntry[]>>;
    /** By retained snapshot id: its pending ops that Durable had not applied yet when it was registered. */
    readonly awaitingPin: Readonly<
        Record<string, readonly { readonly op: string; readonly opSeq: number }[]>
    >;
}

export interface OwnedStoreSnapshotManifest {
    /** `snap_<uuidv7>`. */
    readonly id: string;
    readonly createdAt: number;
    readonly module: string;
    readonly moduleDigest: string;
    readonly storeLastSeq: number;
    readonly durableSeq: number;
    readonly maxAppliedOpSeq: number;
    readonly pendingIntentOps: readonly { readonly op: string; readonly opSeq: number }[];
    readonly tableVersionsBefore: Readonly<Record<string, number>>;
    readonly tableVersionsAfter?: Readonly<Record<string, number>>;
    readonly bytes: number;
    readonly sha256: string;
    /** `"owner"`: the owner took it. Retention never deletes it; only the owner's removal of the store does. */
    readonly takenBy?: "owner";
    readonly seal: string;
}

export interface OwnedStoreRestoreResult {
    readonly restored: true;
    readonly snapshotId: string;
    readonly rolledForwardOps: readonly string[];
    readonly alreadyAppliedOps: readonly string[];
    /** Aged-out ops that were quarantined, never applied again. */
    readonly skippedAgedOutOps: readonly string[];
}

/** What the owner approves for a module's store. */
export interface OwnedStoreDisclosure {
    readonly tier: "owned-sqlite";
    readonly module: string;
    readonly purpose: string;
    readonly quotaMiB: number;
    readonly usesDurableIntents: boolean;
    readonly accessModel: "extension-enforced";
    readonly tables: readonly {
        readonly name: string;
        readonly currentVersion: number | null;
        readonly nextVersion: number;
        readonly change: "new" | "migrated" | "unchanged";
    }[];
    readonly snapshotWillBeTaken: boolean;
    readonly dynamicDeclaration: boolean;
}
