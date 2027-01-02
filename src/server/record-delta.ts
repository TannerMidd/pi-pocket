/**
 * Live query deltas (`recordsV2`). A watch keeps only the ids of its window and small tokens of what each row showed,
 * never another audience's rows. Each change runs the query again for the watch's own audience and sends the difference.
 */
import { createHash } from "node:crypto";
import type {
    QueryDeltaOp,
    RecordQueryDeltaEvent,
    RecordQueryResultV2,
    RecordValues,
} from "./api/records-v2.ts";

type ResultRow = RecordQueryResultV2["rows"][number];
type Value = RecordValues[string];

/** More changed rows than this, or a bigger frame, and the tab reads the query again (`reset`). */
export const MAX_DELTA_ROWS = 256;
export const MAX_DELTA_BYTES = 128 * 1024;
/** A string field longer than this is kept as a hash, not as its value. */
const SHORT = 64;

function hash(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
}

/** A field as the watch keeps it: a short value as it is, a long string as its hash. */
function token(value: Value): Value {
    return typeof value === "string" && value.length > SHORT ? `#${hash(value)}` : value;
}

type Kept = {
    fields: Map<string, Value>;
    /** What else the row showed: its grants, groups, place, and legacy `linked` row. */
    extra: string;
    joined: Map<string, string>;
};

function keep(row: ResultRow): Kept {
    const { id: _id, fields, joined, ...extra } = row;

    return {
        fields: new Map(Object.entries(fields).map(([key, value]) => [key, token(value)])),
        extra: hash(extra),
        joined: new Map(Object.entries(joined ?? {}).map(([alias, item]) => [alias, hash(item)])),
    };
}

/** What changed in a row the window kept: its changed fields and joins, or `replace` when a patch cannot say it. */
function compareRow(kept: Kept, row: ResultRow) {
    const now = keep(row);

    if (
        now.extra !== kept.extra ||
        [...kept.fields.keys()].some((key) => !now.fields.has(key)) ||
        [...kept.joined.keys()].some((alias) => !now.joined.has(alias))
    ) {
        return { replace: true as const };
    }

    const fields: Record<string, Value> = {};
    const joined: Record<string, NonNullable<ResultRow["joined"]>[string]> = {};

    for (const [key, value] of now.fields) {
        if (kept.fields.get(key) !== value) {
            fields[key] = row.fields[key]!;
        }
    }

    for (const [alias, value] of now.joined) {
        if (kept.joined.get(alias) !== value) {
            joined[alias] = row.joined![alias]!;
        }
    }

    return {
        replace: false as const,
        ...(Object.keys(fields).length ? { fields } : {}),
        ...(Object.keys(joined).length ? { joined } : {}),
    };
}

type Summary = Pick<
    RecordQueryResultV2,
    "revision" | "linkedRevision" | "linkedRevisions" | "count" | "aggregate"
>;

function summary(result: RecordQueryResultV2): string {
    const { revision, linkedRevision, linkedRevisions, count, aggregate } = result;

    return JSON.stringify({
        revision,
        linkedRevision,
        linkedRevisions,
        count,
        aggregate,
    } satisfies Summary);
}

/** The window of one live query as its tab last got it: ids in order, and a token of each row. */
export class MaterializedWatch {
    readonly limit: number;
    ids: string[] = [];
    rows = new Map<string, Kept>();
    revision = "";
    #summary = "";

    constructor(limit: number) {
        this.limit = limit;
    }

    /** The tab now has `result`. */
    adopt(result: RecordQueryResultV2) {
        this.ids = result.rows.map((row) => row.id);
        this.rows = new Map(result.rows.map((row) => [row.id, keep(row)]));
        this.revision = result.revision;
        this.#summary = summary(result);
    }

    /**
     * The event that turns the window into `result`, or `undefined` when nothing the tab sees changed. A row that left
     * goes as `remove` (or `evict`, when new rows pushed it out of a full window) with no field data.
     */
    diff(
        result: RecordQueryResultV2,
        watchId: string,
        seq: number,
    ): RecordQueryDeltaEvent | undefined {
        const reset: RecordQueryDeltaEvent = {
            watchId,
            seq,
            kind: "reset",
            revision: result.revision,
            ...(result.linkedRevision === undefined
                ? {}
                : { linkedRevision: result.linkedRevision }),
            ...(result.linkedRevisions ? { linkedRevisions: result.linkedRevisions } : {}),
        };

        if (result.groups) {
            return reset;
        }

        const next = result.rows.map((row) => row.id);
        const present = new Set(next);
        const added = next.filter((id) => !this.rows.has(id)).length;
        const full = this.ids.length >= this.limit && next.length >= this.limit;
        const ops: QueryDeltaOp[] = [];
        const current: string[] = [];

        for (const [rank, id] of this.ids.entries()) {
            if (present.has(id)) {
                current.push(id);
            } else {
                ops.push({ op: full && rank >= this.limit - added ? "evict" : "remove", id });
            }
        }

        for (const [index, row] of result.rows.entries()) {
            const kept = this.rows.get(row.id);

            if (ops.length > MAX_DELTA_ROWS) {
                return reset;
            }

            if (!kept) {
                ops.push({ op: "insert", index, row });
                current.splice(index, 0, row.id);
                continue;
            }

            const at = current.indexOf(row.id, index);
            const change = compareRow(kept, row);

            current.splice(at, 1);
            current.splice(index, 0, row.id);

            if (change.replace) {
                ops.push({ op: "remove", id: row.id }, { op: "insert", index, row });
            } else if (at !== index || change.fields || change.joined) {
                ops.push({
                    op: "patch",
                    id: row.id,
                    ...(change.fields ? { fields: change.fields } : {}),
                    ...(change.joined ? { joined: change.joined } : {}),
                    ...(at !== index ? { toIndex: index } : {}),
                });
            }
        }

        if (ops.length > MAX_DELTA_ROWS) {
            return reset;
        }

        if (!ops.length && summary(result) === this.#summary) {
            return undefined;
        }

        const event: RecordQueryDeltaEvent = {
            watchId,
            seq,
            kind: "delta",
            baseRevision: this.revision,
            revision: result.revision,
            ...(result.linkedRevision === undefined
                ? {}
                : { linkedRevision: result.linkedRevision }),
            ...(result.linkedRevisions ? { linkedRevisions: result.linkedRevisions } : {}),
            ops,
            ...(result.count === undefined ? {} : { count: result.count }),
            ...(result.aggregate === undefined ? {} : { aggregate: result.aggregate }),
        };

        return Buffer.byteLength(JSON.stringify(event)) > MAX_DELTA_BYTES ? reset : event;
    }
}
