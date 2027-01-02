/**
 * The store tier of `web.data` (`data-web.ts`, beta 5 design §2.1): the tables of a manifest's `data.tables` as Chord
 * tables of the module's own store, and a `DataQuery` as a Chord query. The host reads the schema as JSON, with no code.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
    and,
    bool,
    defineTable,
    eq,
    evolveTable,
    int,
    json,
    num,
    opt,
    query,
    str,
    unknown,
    type Query,
} from "@earendil-works/chord";
import type { DataField, DataQuery, DataScalar, DataTableSchema } from "./api/data.ts";
import { type OwnedTable, ownedStoreObject } from "./api/owned-store.ts";
import { restoredSnapshot } from "./owned-store-disclosure.ts";
import { snapshotsFolder, storeFile } from "./owned-store-paths.ts";
import { addedFields, addedIndexes, notAdditive } from "./record-data.ts";

type TableEditor = {
    add(name: string, column: unknown): TableEditor;
    index(name: string, columns: readonly string[]): TableEditor;
};
import { HttpError } from "./errors.ts";

const bad = (message: string) => new HttpError(400, message);

const SCALARS: ReadonlySet<string> = new Set(["str", "int", "num", "bool", "json"]);

/** A field as its scalar and whether it may be left out. A `ref` field is records-only: undefined here. */
export function fieldScalar(
    field: DataField,
): { readonly type: DataScalar; readonly optional: boolean } | undefined {
    if (typeof field === "string") {
        return SCALARS.has(field) ? { type: field, optional: false } : undefined;
    }

    if (typeof field !== "object" || field === null || "ref" in field) {
        return undefined;
    }

    return SCALARS.has(field.type)
        ? { type: field.type, optional: field.optional === true }
        : undefined;
}

/** The key of a table: the schema's, or `["id"]` with a host-made `id`. */
export function tableKey(schema: DataTableSchema): readonly string[] {
    return schema.key ?? ["id"];
}

function column(type: DataScalar) {
    switch (type) {
        case "str":
            return str();
        case "int":
            return int();
        case "num":
            return num();
        case "bool":
            return bool();
        default:
            return json(unknown(), { version: 1 });
    }
}

/**
 * The Chord table of a manifest table, for the module's store. The schema's own version is the table's version: a store
 * serves it when it has no table of that name yet, or has it at the same version. A later version needs the earlier
 * ones to migrate (`evolveTable`), which the manifest does not keep: it is refused with `feature_unavailable` by the
 * caller.
 */
export function storeTable(name: string, schema: DataTableSchema): OwnedTable {
    const key = tableKey(schema);
    const columns: Record<string, ReturnType<typeof column> | ReturnType<typeof opt>> = {};

    if (key.length === 1 && key[0] === "id" && !Object.hasOwn(schema.fields, "id")) {
        columns.id = str();
    }

    for (const [field, declared] of Object.entries(schema.fields)) {
        const scalar = fieldScalar(declared);

        if (scalar === undefined) {
            throw bad(
                `web.data: table ${name}, field ${field}: a store field is str, int, num, bool or json.`,
            );
        }

        if (key.includes(field) && (scalar.optional || !["str", "int"].includes(scalar.type))) {
            throw bad(
                `web.data: table ${name}: key field ${field} must be str or int, and not optional.`,
            );
        }

        columns[field] = scalar.optional ? opt(column(scalar.type)) : column(scalar.type);
    }

    for (const field of key) {
        if (!Object.hasOwn(columns, field)) {
            throw bad(`web.data: table ${name}: key field ${field} is not one of its fields.`);
        }
    }

    const indexes: Record<string, string[]> = {};

    for (const [index, fields] of Object.entries(schema.indexes ?? {})) {
        for (const field of fields) {
            const scalar = Object.hasOwn(schema.fields, field)
                ? fieldScalar(schema.fields[field]!)
                : undefined;

            if (field === "id" && columns.id !== undefined && !Object.hasOwn(schema.fields, "id")) {
                continue;
            }

            if (scalar === undefined) {
                throw bad(
                    `web.data: table ${name}, index ${index}: ${field} is not one of its fields.`,
                );
            }

            // Chord indexes only non-optional str, int and bool columns (`TableTailEditor.index`).
            if (scalar.optional || !["str", "int", "bool"].includes(scalar.type)) {
                throw bad(
                    `web.data: table ${name}, index ${index}: ${field} is ${scalar.optional ? "optional" : scalar.type}; the store indexes only str, int and bool fields that are not optional.`,
                );
            }
        }

        indexes[index] = [...fields];
    }

    try {
        return defineTable(name, {
            version: schema.version,
            columns: columns as never,
            key: [...key] as never,
            ...(Object.keys(indexes).length > 0 && { indexes: indexes as never }),
        }) as unknown as OwnedTable;
    } catch (error) {
        throw bad(`web.data: table ${name}: ${(error as Error).message}`);
    }
}

/** A store table as the store keeps it (`chord_tables.definition`): what an additive step starts from. */
export interface StoredTable {
    readonly version: number;
    readonly columns: Readonly<
        Record<
            string,
            {
                readonly type: DataScalar;
                readonly optional?: boolean;
                readonly version?: number;
                /** A default that `evolveTable` gave a new column (`int({ default: 0 })`): in the fingerprint. */
                readonly default?: string | number | boolean;
            }
        >
    >;
    readonly key: readonly string[];
    readonly indexes: Readonly<Record<string, readonly string[]>>;
    /** Chord's fingerprint of the stored version: the base that the host builds must have the same. */
    readonly fingerprint?: string;
}

/**
 * The module's store tables as its store keeps them, by name, read with a read-only connection and no module code. An
 * empty map with no store (or no table yet). `staged`: the files of the version that loads, when it is a staged one. An
 * Undo that restores a snapshot gets that snapshot's tables: its store goes back before that version goes live.
 */
export function storedTables(
    dataDir: string,
    module: string,
    staged?: ReadonlyMap<string, Buffer>,
): Map<string, StoredTable> {
    const found = new Map<string, StoredTable>();
    let path: string;

    try {
        const snapshot = restoredSnapshot(staged);

        path =
            snapshot === undefined
                ? storeFile(dataDir, module)
                : join(snapshotsFolder(dataDir, module), `${snapshot}.sqlite`);
    } catch {
        return found;
    }

    if (!existsSync(path)) {
        return found;
    }

    const prefix = `${ownedStoreObject(module)}:`;
    const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });

    try {
        for (const { name, definition } of db
            .prepare("SELECT name, definition FROM chord_tables")
            .all() as { name: string; definition: string }[]) {
            if (name.startsWith(prefix) && !name.startsWith(`${prefix}_pocket_`)) {
                const parsed = JSON.parse(definition) as StoredTable;

                found.set(name.slice(prefix.length), {
                    version: parsed.version,
                    columns: parsed.columns ?? {},
                    key: parsed.key ?? [],
                    indexes: parsed.indexes ?? {},
                    ...(typeof parsed.fingerprint === "string" && {
                        fingerprint: parsed.fingerprint,
                    }),
                });
            }
        }
    } catch {
        // No Chord tables yet.
    } finally {
        db.close();
    }

    return found;
}

/**
 * The Chord table of a manifest table whose store already has it (design §2.1, additive steps only): the stored
 * version as the base, built from the stored definition (so a beta 4 table that `evolveTable` raised to version 2 or more,
 * with its column defaults, has the stored fingerprint), and 1 step to the manifest's version that adds optional fields
 * and indexes. The data is never moved or rewritten. A removal, a rename, a type change, a new required field or a key
 * change is refused with `feature_unavailable`.
 */
export function storeStep(name: string, schema: DataTableSchema, stored: StoredTable): OwnedTable {
    // Checks the manifest's own table (its types, key and indexes), as a new table is checked.
    storeTable(name, schema);
    const shape = (columns: Readonly<Record<string, { type: string; optional?: boolean }>>) =>
        Object.fromEntries(
            Object.entries(columns).map(([field, column]) => [
                field,
                { type: column.type, optional: column.optional === true },
            ]),
        );
    // The manifest's columns as the store keeps them (with the host's `id` when the manifest has none).
    const declared: Record<string, { type: string; optional: boolean }> = {};
    const key = tableKey(schema);

    if (key.length === 1 && key[0] === "id" && !Object.hasOwn(schema.fields, "id")) {
        declared.id = { type: "str", optional: false };
    }

    for (const [field, value] of Object.entries(schema.fields)) {
        const scalar = fieldScalar(value)!;

        declared[field] = { type: scalar.type, optional: scalar.optional };
    }

    const nextColumns = shape(declared);

    if (schema.version < stored.version) {
        throw notAdditive(
            name,
            `version ${schema.version}, below the stored version ${stored.version},`,
        );
    }

    if (JSON.stringify(tableKey(schema)) !== JSON.stringify(stored.key)) {
        throw notAdditive(name, "a change of its key");
    }

    const added = addedFields(
        name,
        shape(stored.columns),
        nextColumns,
        (column) => (column as { optional: boolean }).optional,
    );
    const indexes = addedIndexes(name, stored.indexes, schema.indexes ?? {});

    if ((added.length > 0 || indexes.length > 0) && schema.version === stored.version) {
        throw notAdditive(name, `a change with no new version (it stays ${stored.version})`);
    }

    const base = defineTable(name, {
        version: stored.version,
        columns: Object.fromEntries(
            Object.entries(stored.columns).map(([field, each]) => [
                field,
                each.optional === true
                    ? opt(column(each.type))
                    : each.default !== undefined && each.type !== "json"
                      ? storedDefault(each.type, each.default)
                      : column(each.type),
            ]),
        ) as never,
        key: [...stored.key] as never,
        ...(Object.keys(stored.indexes).length > 0 && {
            indexes: Object.fromEntries(
                Object.entries(stored.indexes).map(([index, on]) => [index, [...on]]),
            ) as never,
        }),
    });

    // The stored version, as the store recorded it: else Chord refuses the store ("recorded with another definition").
    if (
        stored.fingerprint !== undefined &&
        (base as unknown as { fingerprint: string }).fingerprint !== stored.fingerprint
    ) {
        throw notAdditive(
            name,
            `its stored version ${stored.version}, which has a definition that the manifest cannot give (a json field with its own schema),`,
        );
    }

    if (added.length === 0 && indexes.length === 0 && schema.version === stored.version) {
        return base as unknown as OwnedTable;
    }

    let table = evolveTable(
        base as never,
        ((edit: TableEditor) => {
            let step = edit;

            for (const field of added) {
                const scalar = fieldScalar(schema.fields[field]!)!;

                step = step.add(field, opt(column(scalar.type)) as never) as never;
            }

            for (const index of indexes) {
                step = step.index(index, [...schema.indexes![index]!] as never) as never;
            }

            return step;
        }) as never,
    ) as unknown as OwnedTable;

    // Versions with no change up to the manifest's.
    while (table.version < schema.version) {
        table = evolveTable(
            table as never,
            ((edit: TableEditor) => edit) as never,
        ) as unknown as OwnedTable;
    }

    return table;
}

/** A stored column with its default, as `evolveTable` added it (`int({ default: 0 })`). */
function storedDefault(type: DataScalar, value: string | number | boolean) {
    switch (type) {
        case "str":
            return str({ default: value as string });
        case "int":
            return int({ default: value as number });
        case "num":
            return num({ default: value as number });
        default:
            return bool({ default: value as boolean });
    }
}

/** The key of `row` (or of a key given alone) as Chord takes it: an object of the key fields. */
export function storeKey(
    schema: DataTableSchema,
    key: string | readonly unknown[] | Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const fields = tableKey(schema);

    if (typeof key === "string") {
        if (fields.length !== 1) {
            throw bad(`This table's key has ${fields.length} fields: give them as a list.`);
        }

        return { [fields[0]!]: key };
    }

    if (Array.isArray(key)) {
        if (key.length !== fields.length) {
            throw bad(`This table's key has ${fields.length} fields.`);
        }

        return Object.fromEntries(fields.map((field, at) => [field, key[at]]));
    }

    return Object.fromEntries(
        fields.map((field) => [field, (key as Readonly<Record<string, unknown>>)[field]]),
    );
}

/** The Chord query of a `DataQuery`: equality on fields, and 1 order direction (Chord's rule). */
export function storeQuery(
    def: OwnedTable,
    schema: DataTableSchema,
    request: DataQuery = {},
): Query {
    let built = query(def) as unknown as Query;
    const where = Object.entries(request.where ?? {});
    const known = (field: string) =>
        Object.hasOwn(schema.fields, field) || (field === "id" && tableKey(schema).includes("id"));

    for (const [field] of where) {
        if (!known(field)) {
            throw bad(`The table has no field ${field}.`);
        }
    }

    if (where.length > 0) {
        built = built.where((row) =>
            and(...where.map(([field, value]) => eq(row[field] as never, value as never))),
        );
    }

    const order = orderOf(request.orderBy);

    for (const field of order.fields) {
        if (!known(field)) {
            throw bad(`The table has no field ${field}.`);
        }

        built = built.orderBy((row) => row[field] as never, order.direction);
    }

    return built;
}

/** `orderBy` of a `DataQuery`: field names, `-name` for descending; 1 direction for all of them. */
export function orderOf(orderBy: readonly string[] | undefined): {
    fields: string[];
    direction: "asc" | "desc";
} {
    const fields = (orderBy ?? []).map((each) => (each.startsWith("-") ? each.slice(1) : each));
    const directions = new Set(
        (orderBy ?? []).map((each) => (each.startsWith("-") ? "desc" : "asc")),
    );

    if (directions.size > 1) {
        throw bad("A query orders its fields in 1 direction: all ascending, or all with -.");
    }

    return { fields, direction: directions.has("desc") ? "desc" : "asc" };
}

/** The page size of a `DataQuery`: 100 by default, 1 to 1,000. */
export function pageLimit(limit: number | undefined): number {
    const value = limit ?? 100;

    if (!Number.isInteger(value) || value < 1 || value > 1000) {
        throw bad("A page has 1 to 1000 rows.");
    }

    return value;
}
