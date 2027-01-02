/**
 * The records tier of `web.data` (`data-web.ts`, beta 5 design §2.1): a manifest table as a `web.records` declaration,
 * a `DataQuery` as a records query, and a records row as a flat row. A records row has a host-made `id`, which is not
 * one of its fields.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apply } from "@earendil-works/chord/delta";
import type {
    ConversationRecords,
    RecordField,
    RecordOptions,
    RecordQuery,
    RecordSnapshot,
} from "../../types/pocket.d.ts";
import type { DataPage, DataQuery, DataRow, DataTableSchema } from "./api/data.ts";
import { FeatureUnavailable, HttpError } from "./errors.ts";
import { orderOf, pageLimit } from "./owned-store-data.ts";
import type { History } from "./record-schema.ts";
import { decode } from "./record-stores.ts";

const bad = (message: string) => new HttpError(400, message);

const TYPES = { str: "string", int: "number", num: "number", bool: "boolean" } as const;

/** The records fields of a manifest table (the manifest's scalars as records types). */
function recordFields(name: string, schema: DataTableSchema): Record<string, RecordField> {
    if (schema.key !== undefined && (schema.key.length !== 1 || schema.key[0] !== "id")) {
        throw bad(`web.data: table ${name} is on the records tier, whose key is the host's id.`);
    }

    const fields: Record<string, RecordField> = {};

    for (const [field, declared] of Object.entries(schema.fields)) {
        if (field === "id") {
            throw bad(
                `web.data: table ${name}: on the records tier, id is the host's, not a field.`,
            );
        }

        if (typeof declared === "object" && declared !== null && "ref" in declared) {
            fields[field] = {
                ref: declared.ref,
                ...(declared.optional === true && { optional: true as const }),
            };
            continue;
        }

        const type = typeof declared === "string" ? declared : declared?.type;
        const optional = typeof declared === "object" && declared?.optional === true;

        if (type === undefined || !Object.hasOwn(TYPES, type)) {
            throw bad(
                `web.data: table ${name}, field ${field}: a records field is str, int, num, bool or a ref (json needs the store tier).`,
            );
        }

        const mapped = TYPES[type as keyof typeof TYPES];

        fields[field] = optional ? { type: mapped, optional: true } : mapped;
    }

    return fields;
}

/** A schema change that beta 5 does not make by itself (only additive steps, design §2.1): `feature_unavailable`. */
export function notAdditive(name: string, change: string): FeatureUnavailable {
    return new FeatureUnavailable(
        "web.data.table",
        `table ${name}: ${change} is not an additive step (a new optional field or a new index); a migration is not in this Pi Pocket`,
    );
}

/**
 * Checks that `next` only adds to `before`: each field stays with its type, and each new one is optional. Throws the
 * first change that is not additive. Returns the new fields.
 */
export function addedFields(
    name: string,
    before: Readonly<Record<string, unknown>>,
    next: Readonly<Record<string, unknown>>,
    optional: (field: unknown) => boolean,
): string[] {
    for (const [field, type] of Object.entries(before)) {
        if (!Object.hasOwn(next, field)) {
            throw notAdditive(name, `the removal or rename of field ${field}`);
        }

        if (JSON.stringify(type) !== JSON.stringify(next[field])) {
            throw notAdditive(name, `the type change of field ${field}`);
        }
    }

    const added = Object.keys(next).filter((field) => !Object.hasOwn(before, field));

    for (const field of added) {
        if (!optional(next[field])) {
            throw notAdditive(name, `the new required field ${field}`);
        }
    }

    return added;
}

/** Checks that `next` keeps each index of `before` as it is. Returns the new indexes. */
export function addedIndexes(
    name: string,
    before: Readonly<Record<string, readonly string[]>>,
    next: Readonly<Record<string, readonly string[]>>,
): string[] {
    for (const [index, fields] of Object.entries(before)) {
        if (!Object.hasOwn(next, index)) {
            throw notAdditive(name, `the removal of index ${index}`);
        }

        if (JSON.stringify(fields) !== JSON.stringify(next[index])) {
            throw notAdditive(name, `the change of index ${index}`);
        }
    }

    return Object.keys(next).filter((index) => !Object.hasOwn(before, index));
}

/**
 * The \`web.records\` declaration of a manifest table. With no stored history: version 1, \`large\` (100,000 rows or 32
 * MiB), its indexes, its scope and its row grants. With one: the stored versions, and 1 more when the manifest adds
 * optional fields or indexes (an additive step, design §2.1). Any other change is refused with \`feature_unavailable\`.
 */
export function recordOptions(
    name: string,
    schema: DataTableSchema,
    stored?: History,
): RecordOptions {
    const fields = recordFields(name, schema);
    const indexes = Object.fromEntries(
        Object.entries(schema.indexes ?? {}).map(([index, on]) => [index, [...on]]),
    );
    const scope = schema.scope === "conversation" ? "conversation" : "app";
    const grants = schema.share === "rows";
    const options = { scope, ...(grants && { grants: true }) } as const;

    if (stored === undefined) {
        return {
            versions: [
                {
                    version: 1,
                    fields,
                    ...(Object.keys(indexes).length > 0 && { indexes }),
                    large: true,
                },
            ] as never,
            ...options,
        };
    }

    if (stored.mode === "adopt") {
        throw notAdditive(name, "a table of the adoption bridge");
    }

    if ((stored.scope === "app") !== (scope === "app") || (stored.grants === true) !== grants) {
        throw notAdditive(name, "a change of its scope or of its row grants");
    }

    const last = stored.versions.at(-1)!;
    const added = addedFields(
        name,
        last.fields,
        fields,
        (field) => typeof field === "object" && (field as { optional?: unknown }).optional === true,
    );
    const newIndexes = addedIndexes(name, last.indexes ?? {}, indexes);

    if (added.length === 0 && newIndexes.length === 0) {
        return { versions: stored.versions as never, ...options };
    }

    return {
        versions: [
            ...stored.versions,
            {
                version: last.version + 1,
                fields,
                migrate: {},
                earlier: "project",
                ...(Object.keys(indexes).length > 0 && { indexes }),
            },
        ] as never,
        ...options,
    };
}

/** A records row as `web.data` gives it: its `id`, then its fields. */
export function flatRow(row: RecordSnapshot["rows"][number]): DataRow {
    return { id: row.id, ...row.fields };
}

/** The records query of a `DataQuery`. */
export function recordQuery(schema: DataTableSchema, request: DataQuery = {}): RecordQuery {
    const where = request.where ?? {};

    for (const field of Object.keys(where)) {
        if (!Object.hasOwn(schema.fields, field) && field !== "id") {
            throw bad(`The table has no field ${field}.`);
        }
    }

    const { id, ...fields } = where as Record<string, unknown>;
    const order = orderOf(request.orderBy);

    for (const field of order.fields) {
        if (!Object.hasOwn(schema.fields, field)) {
            throw bad(`The table has no field ${field}.`);
        }
    }

    return {
        ...(typeof id === "string" && { id }),
        ...(Object.keys(fields).length > 0 && { where: fields as never }),
        ...(order.fields.length > 0 && { orderBy: order.fields, direction: order.direction }),
        limit: pageLimit(request.limit),
        ...(request.after !== undefined && { after: request.after }),
    };
}

/** The key of a records table: the row's id. */
export function recordId(
    key: string | readonly unknown[] | Readonly<Record<string, unknown>>,
): string {
    const id =
        typeof key === "string" ? key : Array.isArray(key) ? key[0] : (key as { id?: unknown }).id;

    if (typeof id !== "string" || (Array.isArray(key) && key.length !== 1)) {
        throw bad("A records row's key is its id.");
    }

    return id;
}

/** The change of a `put`: a row with an `id` replaces that row; a row with none adds one with a new id. */
export function putChange(row: DataRow) {
    const { id, ...fields } = row as Record<string, unknown>;

    if (id === undefined) {
        return { add: fields as Record<string, string | number | boolean> };
    }

    if (typeof id !== "string") {
        throw bad("A records row's id is a string.");
    }

    return { replace: id, fields: fields as Record<string, string | number | boolean> };
}

/** 1 page of a records table, as `web.data` gives it. */
export async function recordPage(
    handle: Pick<ConversationRecords, "query">,
    caller: Parameters<ConversationRecords["query"]>[0],
    schema: DataTableSchema,
    request: DataQuery = {},
): Promise<DataPage> {
    const result = await handle.query(caller, recordQuery(schema, request));

    return {
        rows: result.rows.map(flatRow),
        ...(result.next !== undefined && { after: result.next }),
    };
}

const HISTORY_KIND = "pocket.record-history.";

/**
 * The stored records history of every module, read once from `pocket.sqlite` with a read-only connection and no
 * module code (design §2.1, the pre-load pass): modules load before Pi Durable opens, so this reads the documents as
 * Durable's SQLite storage keeps them (a base and its deltas, `materializeDocument`). Undefined when it cannot read
 * them: the host then proves a table's tier at its first call instead. `module`: only that module's.
 */
export function readRecordHistories(
    dataDir: string,
    module?: string,
): Map<string, History[]> | undefined {
    const path = join(dataDir, "pocket.sqlite");
    const found = new Map<string, History[]>();

    if (!existsSync(path)) {
        return found;
    }

    let db: DatabaseSync | undefined;

    try {
        db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
        // 1 read transaction: 1 committed state for the records and their revisions.
        db.exec("BEGIN");

        const rows = db
            .prepare(
                `SELECT id, kind FROM documents WHERE substr(kind, 1, ${HISTORY_KIND.length}) = ?
                 AND scope_kind = 'session' AND owner_id = 0 AND family = 0 AND key_value = ''
                 AND retired_at IS NULL ${module === undefined ? "" : "AND kind = ?"} ORDER BY created_at DESC`,
            )
            .all(HISTORY_KIND, ...(module === undefined ? [] : [HISTORY_KIND + module])) as {
            id: number;
            kind: string;
        }[];

        for (const { id, kind } of rows) {
            const module = kind.slice(HISTORY_KIND.length);

            if (found.has(module)) {
                continue;
            }

            const base = db
                .prepare(
                    "SELECT seq, version, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1",
                )
                .get(id) as { seq: number; version: number; content: string } | undefined;

            if (base === undefined || base.version !== 1) {
                return undefined;
            }

            let value = JSON.parse(base.content) as unknown;

            for (const revision of db
                .prepare(
                    "SELECT kind, version, content FROM document_revisions WHERE document_id = ? AND seq > ? ORDER BY seq",
                )
                .all(id, base.seq) as { kind: string; version: number; content: string }[]) {
                if (revision.kind !== "delta" || revision.version !== base.version) {
                    return undefined;
                }

                value = apply(value, JSON.parse(revision.content));
            }

            found.set(module, decode(value, module));
        }

        return found;
    } catch {
        return undefined;
    } finally {
        try {
            db?.exec("ROLLBACK");
        } catch {
            // No transaction.
        }

        db?.close();
    }
}
