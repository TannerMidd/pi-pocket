/**
 * Track 1 contract: Tier A records, extended (multi-join queries and live query deltas). Types only. Owned by Track 1
 * after Day 0. Nothing here runs while the `recordsV2` depth flag is off (`depth-flags.ts`).
 */
import type {
    ConversationRecords,
    RecordQuery,
    RecordQueryResult,
    RecordSnapshot,
} from "pi-pocket";

export type RecordValues = Record<string, string | boolean | number>;
export type RecordWhere<F = RecordValues> = NonNullable<RecordQuery<F>["where"]>;
/** One change of `ConversationRecords.save`. */
export type RecordChange<F = RecordValues> = Parameters<ConversationRecords<F>["save"]>[2][number];
type Row = RecordSnapshot["rows"][number];

/** A join on `RecordQueryV2.joins`. */
export interface RecordJoinSpec {
    /** Reference field name on the source collection (root or `from` alias). */
    readonly via: string;
    /** A prior join alias for chained joins (depth 3 at most). Omit for the root. */
    readonly from?: string;
    /** `"inner"` (default) leaves out unmatched or hidden targets; `"left"` gives `null`. */
    readonly kind?: "inner" | "left";
    readonly where?: RecordWhere;
    readonly orderBy?: readonly string[];
}

export interface RecordQueryV2<F = RecordValues> extends RecordQuery<F> {
    /** Up to 4 named joins. Not with the legacy `join`. */
    readonly joins?: Readonly<Record<string, RecordJoinSpec>>;
}

export interface RecordQueryResultV2<F = RecordValues> extends RecordQueryResult<F> {
    /** Visible revisions by alias, when `joins` is used. */
    linkedRevisions?: Record<string, string>;
    rows: (RecordSnapshot<F>["rows"][number] & {
        linked?: Row;
        /** Joined rows by alias from `RecordQueryV2.joins`. */
        joined?: Record<string, Row | null>;
    })[];
}

export type QueryDeltaOp<F = RecordValues> =
    | {
          readonly op: "insert";
          readonly index: number;
          readonly row: RecordQueryResultV2<F>["rows"][number];
      }
    | {
          readonly op: "patch";
          readonly id: string;
          readonly fields?: Partial<F>;
          readonly joined?: Record<string, Row | null>;
          readonly toIndex?: number;
      }
    | { readonly op: "remove"; readonly id: string }
    | { readonly op: "evict"; readonly id: string };

export type RecordQueryDeltaEvent<F = RecordValues> =
    | {
          readonly watchId: string;
          readonly seq: number;
          readonly kind: "delta";
          readonly baseRevision: string;
          readonly revision: string;
          /** The joined collection's revision, with one `join`. */
          readonly linkedRevision?: string;
          readonly linkedRevisions?: Record<string, string>;
          readonly ops: readonly QueryDeltaOp<F>[];
          readonly count?: number;
          readonly aggregate?: Record<string, number | null>;
      }
    | {
          readonly watchId: string;
          readonly seq: number;
          readonly kind: "reset";
          readonly revision: string;
          /** The joined collection's revision, with one `join`. */
          readonly linkedRevision?: string;
          readonly linkedRevisions?: Record<string, string>;
      }
    | { readonly watchId: string; readonly seq: number; readonly kind: "revoked" };

/** A browser handle of a live query (`web/record-watch.js`). */
export interface PocketQueryWatchHandle<F = RecordValues> {
    readonly watchId: string;
    readonly current: RecordQueryResultV2<F> | undefined;
    stop(): void;
}

/** What one save changed, by row id (`record-rows.ts` `applyChanges`). Host-internal. */
export interface RecordChangeSet {
    readonly added: ReadonlySet<string>;
    readonly replaced: ReadonlySet<string>;
    readonly removed: ReadonlySet<string>;
    readonly grantChanged: ReadonlySet<string>;
}

/** The most live query watches of one tab. */
export const MAX_QUERY_WATCHES = 32;
