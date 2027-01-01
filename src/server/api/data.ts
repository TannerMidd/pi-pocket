/**
 * `web.data`, `ctx.data` and `pocket.data`: 1 data API over the 2 storage tiers (beta 5 design §2.1). Types and the
 * frozen contracts of `beta5-contracts.md`: authorization (which reads a side may make), recovery (the outcomes of a
 * transaction and a job), and the knot store (the tables and the markers of the knot migration, §2.2).
 *
 * Frozen after Day 0: a change goes through the lead as a seam change. Until Track A1 lands the engine, every member
 * refuses with `feature_unavailable` (`FeatureUnavailable` in `errors.ts`).
 */
import type { ToolCallRef, WebRequest } from "pi-pocket";
import type { KnotTypeHandle } from "./knots.ts";

// ─── Schema (the manifest's `data` block) ─────────────────────────────────────

/** A scalar field type. `num` is a float; `json` is any JSON value. */
export type DataScalar = "str" | "int" | "num" | "bool" | "json";

/**
 * A field: a scalar, or a scalar with options, or a reference to a row of another table of the same module (a `ref`
 * field puts the table on the records tier, and so does being the target of one).
 */
export type DataField =
    | DataScalar
    | { readonly type: DataScalar; readonly optional?: boolean }
    | { readonly ref: string; readonly optional?: boolean };

/** 1 table of the manifest's `data.tables`. The schema is JSON, so the host reads it with no code. */
export interface DataTableSchema {
    /** Starts at 1. A new version may add optional fields and indexes, or ask for a migration. */
    readonly version: number;
    /** The primary key: field names. Default `["id"]` with a host-made `id`. */
    readonly key?: readonly string[];
    readonly fields: Readonly<Record<string, DataField>>;
    /** Named indexes, each a list of fields. */
    readonly indexes?: Readonly<Record<string, readonly string[]>>;
    /** `"rows"`: each row has its own grants (records tier). Default: no row grants. */
    readonly share?: "rows";
    /** `"conversation"`: a table for each session, forked with it (records tier). Default `"app"`. */
    readonly scope?: "app" | "conversation";
    /** `"deltas"`: watches get row deltas (records tier). Default `"changes"`: watches hear that it changed. */
    readonly live?: "deltas" | "changes";
}

/** The manifest's `data` block. */
export interface DataSpec {
    /** The store's quota in MiB (store tier). */
    readonly quotaMiB?: number;
    readonly tables?: Readonly<Record<string, DataTableSchema>>;
    /** Names kept reserved with their rows, with no declaration (no reads or writes). */
    readonly retired?: readonly string[];
}

// ─── Tiers (frozen rule, §2.1) ────────────────────────────────────────────────

/** `records`: Durable documents (`web.records`). `store`: the module's SQLite store (`web.store`). */
export type DataTier = "records" | "store";

/**
 * The tier of a table: applied once, at the first declaration of `name`, then pinned for the table's life. Stored data
 * wins: a name that already has rows keeps the tier of those rows (`stored`). Else a table goes to records when it has
 * row grants, a conversation scope, a `ref` field, row-delta watches, or is the target of a `ref` of another table of
 * the same module (`targets`). Everything else goes to the store. The host never moves a table by itself.
 */
export function dataTier(
    schema: DataTableSchema,
    options: { readonly stored?: DataTier; readonly targeted?: boolean } = {},
): DataTier {
    if (options.stored !== undefined) {
        return options.stored;
    }

    const references = Object.values(schema.fields).some(
        (field) => typeof field === "object" && "ref" in field,
    );

    return schema.share === "rows" ||
        schema.scope === "conversation" ||
        schema.live === "deltas" ||
        references ||
        options.targeted === true
        ? "records"
        : "store";
}

// ─── Authorization (frozen contract, §2.1 "Agent and browser reads") ──────────

/** What 1 side (`agent.reads` or `browser.reads`) may read of 1 table. A bare list is `{ fields }`. */
export type DataReadSpec =
    | readonly string[]
    | {
          readonly fields: readonly string[];
          /** Rows are read through a knot: the caller's lowest role must give `capability` on the knot in `field`. */
          readonly knot?: { readonly field: string; readonly capability: string };
          /** Agent side only: the agent entry's tools that may read this table. Any other tool is refused. */
          readonly tools?: readonly string[];
      };

/** `agent.reads` and `browser.reads`: no access by default; only the tables named here. */
export type DataReads = Readonly<Record<string, DataReadSpec>>;

/**
 * How the host admits a declared read:
 * - `owner-alone`: a table with no row grants and no knot rule has no audience mask. An agent reads it only when the
 *   audience is the owner alone (the owner asked, and nobody else sees the session); a browser reads it only in the
 *   owner's own tabs. In a shared session the read is refused, also for a declared table.
 * - `per-row`: a `share: "rows"` table, or a table with a knot rule. The caller's lowest role must give each row (its
 *   grant, or the capability on the linked knot).
 */
export type DataReadRule = "owner-alone" | "per-row";

/** The rule of a declared read (see `DataReadRule`). */
export function dataReadRule(schema: DataTableSchema, read: DataReadSpec): DataReadRule {
    return schema.share === "rows" || (!Array.isArray(read) && "knot" in read && read.knot)
        ? "per-row"
        : "owner-alone";
}

/**
 * The moments the host checks a read, each time: before the read, and again before the result or the error goes back.
 * Each check covers: the tool call still runs in that session, the requester may still steer, the audience's lowest
 * role, and each row's rule. An error never names a row that the caller cannot read.
 */
export const DATA_READ_CHECKS = Object.freeze(["before-read", "before-answer"] as const);

// ─── Recovery (frozen contract, §2.1 "Transactions") ──────────────────────────

/**
 * The outcome of a transaction or a job:
 * - `applied`: every write is in, the host intents too.
 * - `waiting`: the store rows are in; host intents wait for the Durable barrier, and recovery finishes them with no
 *   module code.
 * - `set-aside`: an intent was refused for good. The store rows stay; the owner sees it in the app's Data tab with
 *   Retry (same key) and Discard.
 */
export type DataOutcome = "applied" | "waiting" | "set-aside";

export interface DataResult {
    readonly outcome: DataOutcome;
    /** The idempotency key: the caller's, or a UUID the host made. A second call with a used key answers this again. */
    readonly key: string;
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export type DataRow = Readonly<Record<string, unknown>>;

export interface DataQuery<R extends DataRow = DataRow> {
    /** Equality on fields; an index serves it. */
    readonly where?: Partial<Readonly<R>>;
    /** Field names; `-name` for descending. */
    readonly orderBy?: readonly string[];
    readonly limit?: number;
    /** The cursor of the page before. */
    readonly after?: string;
}

export interface DataPage<R extends DataRow = DataRow> {
    readonly rows: readonly R[];
    /** Set when there are more rows. */
    readonly after?: string;
}

/** A watch event. The store tier sends only `changed`; the records tier with `live: "deltas"` sends row deltas. */
export type DataWatchEvent<R extends DataRow = DataRow> =
    | { readonly type: "changed" }
    | {
          readonly type: "delta";
          readonly put: readonly R[];
          readonly removed: readonly string[];
      };

// ─── Server: `web.data` ───────────────────────────────────────────────────────

/** Who asks: a live route request or a running tool call. The host checks access with it before any write. */
export type DataCaller = WebRequest | ToolCallRef;

/** A table of the module's manifest. */
export interface DataTable<R extends DataRow = DataRow> {
    readonly name: string;
    get(caller: DataCaller, key: string | readonly unknown[]): Promise<R | undefined>;
    query(caller: DataCaller, query?: DataQuery<R>): Promise<DataPage<R>>;
    put(caller: DataCaller, row: R): Promise<DataResult>;
    delete(caller: DataCaller, key: string | readonly unknown[]): Promise<DataResult>;
    /** Returns how to stop; it stops when this version of the module goes. */
    watch(query: DataQuery<R>, listener: (event: DataWatchEvent<R>) => void): () => void;
}

/** The writes of 1 transaction. They commit together, or none does. */
export interface DataWrites {
    put<R extends DataRow>(table: DataTable<R>, row: R): void;
    delete(table: DataTable, key: string | readonly unknown[]): void;
    /** A knot summary change of a knot type of this module, in the same commit (through a host intent). */
    knot(type: KnotTypeHandle | string): {
        summary(id: string, summary: Readonly<Record<string, unknown>>): void;
    };
}

/**
 * What `web.data.job` gives: the same writes, and reads. The host refuses a grant or `ref` table there. For knots, a job
 * makes summary-only updates (`knot.upsertSummary`) of a knot of a type of this module; the host checks, at the call and
 * again before a replay, that the knot exists, is of such a type, and that the summary fits the type. A job never
 * changes grants, places, owners, links or a knot's life (create, archive, delete).
 *
 * The reads are the module's own server code with no request (a runner after a restart), as beta 4's `web.store`: no
 * person's role applies. They read the tables that a job may write, as they are committed now (not this job's writes),
 * while the job's function runs. A job with reads alone and no key writes and records nothing.
 */
export interface DataJobWrites extends DataWrites {
    /** 1 row by its key. */
    get<R extends DataRow>(
        table: DataTable<R>,
        key: string | readonly unknown[],
    ): Promise<R | undefined>;
    /** 1 page, only on an index: the `where` fields are the first fields of an index, then the `orderBy` fields. */
    query<R extends DataRow>(table: DataTable<R>, query?: DataQuery<R>): Promise<DataPage<R>>;
}

/** The host intents that a transaction or a job may journal (frozen). Nothing else is replayed after a crash. */
export const DATA_INTENTS = Object.freeze(["record.applyChanges", "knot.upsertSummary"] as const);

/**
 * The order of a journaled write (frozen; as beta 4, `owned-store-intents.ts`). The host never removes a store intent
 * before `checkpoint`. After a crash, each intent left is decided by the 4-case rule at the next open, before anything
 * else reaches the store.
 */
export const DATA_WRITE_ORDER = Object.freeze([
    /** 1 store transaction: the module's rows and the intent row (`_pocket_intents`). */
    "store",
    /** 1 Durable commit applies the intent, once by its op, and records it in `pocket.store-op-ledger.<module>`. */
    "durable",
    /** The host waits for a Durable checkpoint that started after that commit. */
    "checkpoint",
    /** 1 store transaction removes the intent row and records the op in `_pocket_applied_ops`. */
    "settle",
] as const);

export interface WebData {
    /**
     * A table that the manifest declares. Call it while the module loads; its calls reject at once until the version
     * is live ("the table opens when the module is live").
     */
    table<R extends DataRow = DataRow>(name: string): DataTable<R>;
    /**
     * Writes several tables in 1 step, for a live request or tool call. Journaled only for plain tables (no row grants,
     * no `ref`) and knot summaries. A transaction that mixes a grant or `ref` table with a store table is refused (400)
     * before any write.
     */
    transaction<T>(
        caller: DataCaller,
        writes: (tx: DataWrites) => T | Promise<T>,
    ): Promise<DataResult>;
    /**
     * Work with no request (a runner, a queue, a timer). It writes only tables with no row grants and no `ref`, and no
     * knot envelope or grant. `key`: an idempotency key, unique in the module.
     */
    job(key: string | undefined, writes: (tx: DataJobWrites) => unknown): Promise<DataResult>;
    /** Runs `ready` once the version is live. The loader never waits for it. */
    onReady(ready: () => unknown): void;
}

// ─── Agent entry: `ctx.data` ──────────────────────────────────────────────────

/** A table as the agent entry's running tool call reads it: only declared tables and fields (`agent.reads`). */
export interface AgentDataTable<R extends DataRow = DataRow> {
    get(key: string | readonly unknown[]): Promise<R | undefined>;
    query(query?: DataQuery<R>): Promise<DataPage<R>>;
}

/** `ctx.data`: reads only, in the agent entry's own tool calls, never in sections and hooks. */
export interface AgentData {
    table<R extends DataRow = DataRow>(name: string): AgentDataTable<R>;
}

// ─── Browser: `pocket.data` ───────────────────────────────────────────────────

/**
 * `pocket.data`: reads of the tables that `browser.reads` declares, as this tab's person. A setup that awaits a read is
 * refused, as one that awaits `pocket.api` is.
 */
export interface PocketData {
    get<R extends DataRow = DataRow>(
        table: string,
        key: string | readonly unknown[],
    ): Promise<R | undefined>;
    query<R extends DataRow = DataRow>(table: string, query?: DataQuery<R>): Promise<DataPage<R>>;
    /** Returns how to stop; it stops with this version of the module too. */
    watch<R extends DataRow = DataRow>(
        table: string,
        query: DataQuery<R>,
        listener: (event: DataWatchEvent<R>) => void,
    ): () => void;
}

// ─── Knot store (frozen contract, §2.2) ───────────────────────────────────────

/** The host's app-scope records tables of knots (`large`), their indexes, and the markers of the migration. */
export const KNOT_STORE = Object.freeze({
    knots: "@pocket:knots",
    links: "@pocket:knot-links",
    /** 1 row per grant: the only authority for grants after the switch (the grant maps leave the envelope row). */
    subjects: "@pocket:knot-subjects",
    indexes: Object.freeze({
        "@pocket:knots": Object.freeze([
            "type",
            "placeId",
            "ownerId",
            "conversationId",
            "updatedAt",
        ]),
        "@pocket:knot-links": Object.freeze(["from", "to", "rel"]),
        "@pocket:knot-subjects": Object.freeze([["kind", "subject"], ["knot"]]),
    }),
    /** The document kind of the switch marker (new, additive). Its commit makes the new tables the authority. */
    marker: "pocket.knot-store",
    version: 2,
    /** The file of the verified backup marker, in the data folder (written by `pi-pocket backup --verify`). */
    backupMarker: "backup-verified.json",
    /** At most this many changes in 1 page of the copy (the records limit of 1 save). */
    pageChanges: 10_000,
    /** Each of the 3 tables: at most this many rows, and `maxBytes`. A2 can set `knots` lower to stay in `maxBytes`. */
    maxRows: 100_000,
    maxBytes: 32 * 1024 * 1024,
    /** For each knot. */
    maxLinks: 256,
    maxGrants: 256,
    /** `name`, `description`, and the JSON strings `summary` (at most 8 fields) and `storageRef`: at most these bytes. */
    maxFieldBytes: 4096,
});

/**
 * What the owner sees when a beta 4 catalog does not fit the new limits: the move does not start, and
 * `pocket.knot-catalog` stays the readable and writable authority with the beta 4 code path and limits. 1 notice, and
 * a line in Tools → Extensions → Knots, for the owner only, with Open for each knot and Try again.
 */
export interface KnotMoveHeld {
    readonly knots: readonly {
        readonly id: string;
        readonly name: string;
        readonly type: string;
        /** The limit's name, such as `maxGrants` or `maxFieldBytes:summary`. */
        readonly over: string;
        /** By how much, in the limit's unit. */
        readonly by: number;
    }[];
}

/** A row of `@pocket:knot-subjects`. */
export interface KnotSubjectRow {
    readonly knot: string;
    readonly kind: "person" | "group";
    readonly subject: string;
    readonly role: string;
}

/** The `pocket.knot-store` marker: written in 1 Durable transaction at the switch. */
export interface KnotStoreMarker {
    readonly version: 2;
    readonly knots: number;
    readonly links: number;
    readonly subjects: number;
    /** ISO time of the switch. */
    readonly at: string;
}

/** The backup marker: what `pi-pocket backup --verify` checked in the copy, with the server stopped. */
export interface BackupMarker {
    readonly version: 1;
    /** The backup's folder. */
    readonly path: string;
    /** ISO time of the check. */
    readonly at: string;
    readonly knots: number;
    readonly links: number;
    readonly grants: number;
    /** SHA-256 (hex) of each Durable document, by document id. */
    readonly documents: Readonly<Record<string, string>>;
}
