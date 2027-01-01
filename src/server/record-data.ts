/**
 * The records tier of `web.data` (`data-web.ts`, beta 5 design §2.1): a manifest table as a `web.records` declaration,
 * a `DataQuery` as a records query, and a records row as a flat row. A records row has a host-made `id`, which is not
 * one of its fields.
 */
import type {
    ConversationRecords,
    RecordOptions,
    RecordQuery,
    RecordSnapshot,
} from "../../types/pocket.d.ts";
import type { DataPage, DataQuery, DataRow, DataTableSchema } from "./api/data.ts";
import { FeatureUnavailable, HttpError } from "./errors.ts";
import { orderOf, pageLimit } from "./owned-store-data.ts";

const bad = (message: string) => new HttpError(400, message);

const TYPES = { str: "string", int: "number", num: "number", bool: "boolean" } as const;

/**
 * The `web.records` declaration of a manifest table: 1 version, `large` (100,000 rows or 32 MiB), with its indexes, its
 * scope and its row grants. A later schema version needs the earlier ones (`versions`), which the manifest does not
 * keep: `feature_unavailable`.
 */
export function recordOptions(name: string, schema: DataTableSchema): RecordOptions {
    if (schema.version !== 1) {
        throw new FeatureUnavailable(
            "web.data.table",
            `table ${name} is at version ${schema.version}; this Pi Pocket serves version 1 of a records table`,
        );
    }

    if (schema.key !== undefined && (schema.key.length !== 1 || schema.key[0] !== "id")) {
        throw bad(`web.data: table ${name} is on the records tier, whose key is the host's id.`);
    }

    const fields: Record<string, unknown> = {};

    for (const [field, declared] of Object.entries(schema.fields)) {
        if (field === "id") {
            throw bad(
                `web.data: table ${name}: on the records tier, id is the host's, not a field.`,
            );
        }

        if (typeof declared === "object" && declared !== null && "ref" in declared) {
            fields[field] = {
                ref: declared.ref,
                ...(declared.optional === true && { optional: true }),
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

    return {
        versions: [
            {
                version: 1,
                fields,
                ...(schema.indexes !== undefined && {
                    indexes: Object.fromEntries(
                        Object.entries(schema.indexes).map(([index, on]) => [index, [...on]]),
                    ),
                }),
                large: true,
            },
        ] as never,
        scope: schema.scope === "conversation" ? "conversation" : "app",
        ...(schema.share === "rows" && { grants: true }),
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
