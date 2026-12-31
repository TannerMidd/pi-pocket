/** Declarative record migrations. Only these bounded data operations cross into a save or the ledger. */
import type { RecordField, RecordOp, RecordVersion } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import {
    exact,
    optional,
    plain,
    reference,
    sameField,
    scalar,
    SIZE,
    validName,
    LEGACY_LIMITS,
    recordLimits,
} from "./record-fields.ts";
import type { Fields, History } from "./record-schema.ts";

type ScalarType = "string" | "number" | "boolean";
type Scalar = Fields[string];
type FieldMap = RecordVersion["fields"];
const MAX_SEPARATOR = 64;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function isScalarType(spec: unknown): spec is ScalarType {
    return spec === "string" || spec === "number" || spec === "boolean";
}

// Do not iterate or index an untrusted array until every slot is a plain data property.
// The most items, unless the caller gives a schema width: the beta 3 width, also with `recordsV2` (query lists).
export function plainArray(value: unknown, most = LEGACY_LIMITS.width): value is unknown[] {
    if (
        !Array.isArray(value) ||
        value.length > most ||
        Object.getPrototypeOf(value) !== Array.prototype ||
        Reflect.ownKeys(value).length !== value.length + 1
    ) {
        return false;
    }

    for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, index);

        if (!property?.enumerable || !("value" in property)) {
            return false;
        }
    }

    return true;
}

function invalid(problem: string): never {
    throw new HttpError(409, `web.records: ${problem}`);
}

function corrupt(message = "Stored record does not match its schema."): never {
    throw new HttpError(409, message);
}

function convertScalar(value: Scalar, toType: ScalarType, fallback?: Scalar): Scalar {
    const fromType = typeof value;

    if (toType === "string") {
        return typeof value === "string" ? value : String(value);
    }

    if (fromType === "boolean" && toType === "number") {
        return value ? 1 : 0;
    }

    if (fromType === "number" && toType === "boolean") {
        return value !== 0;
    }

    if (fromType === "string" && toType === "number") {
        const trimmed = (value as string).trim();

        if (!DECIMAL.test(trimmed)) {
            return fallback as number;
        }

        const parsed = Number(trimmed);

        if (!Number.isFinite(parsed)) {
            return fallback as number;
        }

        return Object.is(parsed, -0) ? 0 : parsed;
    }

    if (fromType === "string" && toType === "boolean") {
        const normalized = (value as string).trim().toLowerCase();

        if (normalized === "true" || normalized === "1" || normalized === "yes") {
            return true;
        }

        if (normalized === "false" || normalized === "0" || normalized === "no") {
            return false;
        }

        return fallback as boolean;
    }

    corrupt();
}

function splitString(source: string, count: number, separator: string, fallback: string): string[] {
    const parts: string[] = [];
    let cursor = 0;

    for (let index = 0; index < count - 1; index++) {
        const hit = source.indexOf(separator, cursor);

        if (hit === -1) {
            parts.push(source.slice(cursor));
            cursor = source.length + 1;
            break;
        }

        parts.push(source.slice(cursor, hit));
        cursor = hit + separator.length;
    }

    if (cursor <= source.length) {
        parts.push(source.slice(cursor));
    }

    while (parts.length < count) {
        parts.push(fallback);
    }

    return parts;
}

export function isProjectableOps(ops: readonly RecordOp[]): boolean {
    return ops.every((op) => "add" in op || "rename" in op);
}

/**
 * Validate and canonicalize one version's declarative ops against its prior and target schemas. `width` is the schema
 * width of the open app (`recordLimits` in `record-fields.ts`): the same bound as `record-schema.ts` uses.
 */
export function checkOps(
    ops: unknown,
    prior: FieldMap,
    next: FieldMap,
    earlier: "project" | "refuse",
    width = recordLimits().width,
): RecordOp[] {
    if (!plainArray(ops, width) || ops.length === 0 || ops.length > width) {
        invalid(`give 1 to ${width} declarative migration ops`);
    }

    const state: Record<string, RecordField> = Object.create(null);
    const lineage = new Map<string, string>();
    const added = new Set<string>();
    const created = new Set<string>();
    const converted = new Set<string>();
    const priorKeys = Object.keys(prior).sort();
    const nextKeys = Object.keys(next).sort();

    if (nextKeys.length === 0 || nextKeys.length > width) {
        invalid(`declare 1 to ${width} fields`);
    }

    for (const key of priorKeys) {
        state[key] = prior[key]!;
        lineage.set(key, key);
    }

    const canonical: RecordOp[] = [];

    for (const op of ops) {
        if (!plain(op)) {
            invalid("each migration op must be a plain object");
        }

        if (Object.hasOwn(op, "add")) {
            const hasDefault = Object.hasOwn(op, "default");

            if (!exact(op, hasDefault ? ["add", "default"] : ["add"]) || !validName(op.add)) {
                invalid("add op requires a valid field name and optional default");
            }

            if (Object.hasOwn(state, op.add) || !Object.hasOwn(next, op.add)) {
                invalid(`add target "${op.add}" must be a new field in the next schema`);
            }

            const target = next[op.add]!;

            if (optional(target)) {
                if (hasDefault) {
                    invalid(`optional added field "${op.add}" must not supply a default`);
                }

                canonical.push({ add: op.add });
            } else {
                if (reference(target)) {
                    invalid(`cannot add required reference field "${op.add}"`);
                }

                if (!hasDefault || !scalar(op.default, target)) {
                    invalid(`wrong default for added field "${op.add}"`);
                }

                canonical.push({ add: op.add, default: op.default });
            }

            state[op.add] = target;
            added.add(op.add);
            created.add(op.add);
            continue;
        }

        if (Object.hasOwn(op, "rename")) {
            if (!exact(op, ["rename", "to"]) || !validName(op.rename) || !validName(op.to)) {
                invalid("rename op requires valid source and target field names");
            }

            if (op.rename === op.to) {
                invalid(`rename source and target "${op.rename}" must differ`);
            }

            if (!Object.hasOwn(state, op.rename) || Object.hasOwn(state, op.to)) {
                invalid(`cannot rename "${op.rename}" to "${op.to}"`);
            }

            if (created.has(op.rename) || converted.has(op.rename)) {
                invalid(`rename "${op.rename}" before converting or creating it`);
            }

            state[op.to] = state[op.rename]!;
            delete state[op.rename];

            const origin = lineage.get(op.rename);

            if (origin !== undefined) {
                lineage.delete(op.rename);
                lineage.set(op.to, origin);
            }

            canonical.push({ rename: op.rename, to: op.to });
            continue;
        }

        if (Object.hasOwn(op, "drop")) {
            if (earlier === "project") {
                invalid('drop is lossy and requires earlier: "refuse"');
            }

            if (!exact(op, ["drop"]) || !validName(op.drop)) {
                invalid("drop op requires a valid field name");
            }

            if (!Object.hasOwn(state, op.drop) || created.has(op.drop)) {
                invalid(`cannot drop "${op.drop}"`);
            }

            delete state[op.drop];
            converted.delete(op.drop);
            lineage.delete(op.drop);
            canonical.push({ drop: op.drop });
            continue;
        }

        if (Object.hasOwn(op, "convert")) {
            if (earlier === "project") {
                invalid('convert is lossy and requires earlier: "refuse"');
            }

            const hasFallback = Object.hasOwn(op, "fallback");

            if (
                !exact(op, hasFallback ? ["convert", "fallback"] : ["convert"]) ||
                !validName(op.convert)
            ) {
                invalid("convert op requires a valid field name and optional fallback");
            }

            if (
                !Object.hasOwn(state, op.convert) ||
                !Object.hasOwn(next, op.convert) ||
                added.has(op.convert) ||
                converted.has(op.convert)
            ) {
                invalid(`cannot convert "${op.convert}"`);
            }

            const fromType = state[op.convert]!;
            const toType = next[op.convert]!;

            if (!isScalarType(fromType) || !isScalarType(toType) || fromType === toType) {
                invalid(
                    `convert "${op.convert}" must change between distinct required scalar types`,
                );
            }

            const fallible = fromType === "string" && (toType === "number" || toType === "boolean");

            if (fallible) {
                if (!hasFallback || !scalar(op.fallback, toType)) {
                    invalid(
                        `convert "${op.convert}" from string to ${toType} requires a valid ${toType} fallback`,
                    );
                }

                canonical.push({ convert: op.convert, fallback: op.fallback as number | boolean });
            } else {
                if (hasFallback) {
                    invalid(
                        `convert "${op.convert}" from ${fromType} to ${toType} does not take a fallback`,
                    );
                }

                canonical.push({ convert: op.convert });
            }

            state[op.convert] = toType;
            converted.add(op.convert);
            lineage.delete(op.convert);
            continue;
        }

        if (Object.hasOwn(op, "split")) {
            if (earlier === "project") {
                invalid('split is lossy and requires earlier: "refuse"');
            }

            const hasFallback = Object.hasOwn(op, "fallback");

            if (
                !exact(
                    op,
                    hasFallback
                        ? ["split", "to", "separator", "fallback"]
                        : ["split", "to", "separator"],
                ) ||
                !validName(op.split)
            ) {
                invalid("split op requires split, to, separator and optional fallback");
            }

            if (
                !Object.hasOwn(state, op.split) ||
                added.has(op.split) ||
                state[op.split] !== "string"
            ) {
                invalid(`split source "${op.split}" must be an existing required string field`);
            }

            if (
                typeof op.separator !== "string" ||
                op.separator.length === 0 ||
                Buffer.byteLength(op.separator) > MAX_SEPARATOR
            ) {
                invalid(`split separator must be 1 to ${MAX_SEPARATOR} UTF-8 bytes`);
            }

            if (hasFallback && !scalar(op.fallback, "string")) {
                invalid("split fallback must be a bounded string");
            }

            if (!plainArray(op.to, width) || op.to.length < 2 || op.to.length > width) {
                invalid(`split requires 2 to ${width} target fields`);
            }

            const targets: string[] = [];
            const seen = new Set<string>();

            for (const target of op.to) {
                if (!validName(target) || seen.has(target)) {
                    invalid("split targets must be distinct valid field names");
                }

                seen.add(target);
                targets.push(target);
            }

            delete state[op.split];
            created.delete(op.split);
            converted.delete(op.split);
            lineage.delete(op.split);

            for (const target of targets) {
                if (Object.hasOwn(state, target)) {
                    invalid(`split target "${target}" already exists`);
                }

                state[target] = "string";
                created.add(target);
            }

            if (Object.keys(state).length > width) {
                invalid(`split exceeds ${width} fields`);
            }

            const fallback = hasFallback ? (op.fallback as string) : undefined;

            canonical.push(
                fallback !== undefined && fallback !== ""
                    ? { split: op.split, to: targets, separator: op.separator, fallback }
                    : { split: op.split, to: targets, separator: op.separator },
            );
            continue;
        }

        if (Object.hasOwn(op, "join")) {
            if (earlier === "project") {
                invalid('join is lossy and requires earlier: "refuse"');
            }

            if (!exact(op, ["join", "to", "separator"]) || !validName(op.to)) {
                invalid("join op requires join, to and separator");
            }

            if (
                typeof op.separator !== "string" ||
                Buffer.byteLength(op.separator) > MAX_SEPARATOR
            ) {
                invalid(`join separator must be at most ${MAX_SEPARATOR} UTF-8 bytes`);
            }

            if (!plainArray(op.join, width) || op.join.length < 2 || op.join.length > width) {
                invalid(`join requires 2 to ${width} source fields`);
            }

            const sources: string[] = [];
            const seen = new Set<string>();

            for (const source of op.join) {
                if (
                    !validName(source) ||
                    seen.has(source) ||
                    !Object.hasOwn(state, source) ||
                    added.has(source) ||
                    !isScalarType(state[source])
                ) {
                    invalid("join sources must be distinct existing required scalar fields");
                }

                seen.add(source);
                sources.push(source);
            }

            for (const source of sources) {
                delete state[source];
                created.delete(source);
                converted.delete(source);
                lineage.delete(source);
            }

            if (Object.hasOwn(state, op.to)) {
                invalid(`join target "${op.to}" already exists`);
            }

            state[op.to] = "string";
            created.add(op.to);
            canonical.push({ join: sources, to: op.to, separator: op.separator });
            continue;
        }

        invalid("unknown migration op");
    }

    const stateKeys = Object.keys(state).sort();

    if (
        stateKeys.length !== nextKeys.length ||
        stateKeys.some(
            (key, index) => key !== nextKeys[index] || !sameField(state[key]!, next[key]!),
        )
    ) {
        invalid("migration ops do not produce the declared fields schema");
    }

    const unchanged =
        stateKeys.length === priorKeys.length &&
        stateKeys.every(
            (key, index) =>
                key === priorKeys[index] &&
                sameField(state[key]!, prior[key]!) &&
                lineage.get(key) === key,
        );

    if (unchanged) {
        invalid("migration ops must change the schema or field mapping");
    }

    return canonical;
}

/** Apply the same transformations to verified rows and to the subset of fields with known defaults. */
export function applyOps(row: Fields, step: RecordVersion): void {
    if (step.migrate) {
        Object.assign(row, step.migrate);

        return;
    }

    for (const op of step.ops!) {
        if ("add" in op) {
            if (op.default !== undefined) {
                row[op.add] = op.default;
            }
        } else if ("rename" in op) {
            if (Object.hasOwn(row, op.rename)) {
                row[op.to] = row[op.rename]!;
                delete row[op.rename];
            }
        } else if ("drop" in op) {
            delete row[op.drop];
        } else if ("convert" in op) {
            if (Object.hasOwn(row, op.convert)) {
                row[op.convert] = convertScalar(
                    row[op.convert]!,
                    step.fields[op.convert] as ScalarType,
                    op.fallback,
                );
            }
        } else if ("split" in op) {
            if (Object.hasOwn(row, op.split)) {
                const parts = splitString(
                    row[op.split] as string,
                    op.to.length,
                    op.separator,
                    op.fallback ?? "",
                );

                delete row[op.split];

                for (const [i, target] of op.to.entries()) {
                    row[target] = parts[i]!;
                }
            }
        } else {
            const pieces = op.join.map((name) => row[name]);

            for (const source of op.join) {
                delete row[source];
            }

            if (!pieces.includes(undefined)) {
                const joined = pieces.join(op.separator);

                if (Buffer.byteLength(joined) > SIZE) {
                    corrupt("Joined record field exceeds the maximum size.");
                }

                row[op.to] = joined;
            }
        }
    }
}

export function migrationDefaults(versions: readonly RecordVersion[]) {
    const defaults: Fields = {};
    const from = Math.max(1, versions.findLastIndex((step) => step.rewrite) + 1);

    for (const step of versions.slice(from)) {
        applyOps(defaults, step);
    }

    return defaults;
}

function fieldMapping(reader: History, full: History): Map<string, string> {
    if (reader.versions.length === 0 || reader.versions.length > full.versions.length) {
        corrupt("Cannot project records across incompatible history versions.");
    }

    const mapping = new Map<string, string>();
    const currentToReader = new Map<string, string>();

    for (const key of Object.keys(reader.versions.at(-1)!.fields).sort()) {
        mapping.set(key, key);
        currentToReader.set(key, key);
    }

    for (const step of full.versions.slice(reader.versions.length)) {
        if (step.earlier !== "project") {
            corrupt("Cannot project across a version that refuses earlier code.");
        }

        if (step.ops) {
            if (!isProjectableOps(step.ops)) {
                corrupt("Cannot project across lossy migration ops.");
            }

            for (const op of step.ops) {
                if ("rename" in op) {
                    const origin = currentToReader.get(op.rename);

                    if (origin !== undefined) {
                        currentToReader.delete(op.rename);
                        currentToReader.set(op.to, origin);
                        mapping.set(origin, op.to);
                    }
                }
            }
        } else if (!step.migrate) {
            corrupt();
        }
    }

    return mapping;
}

/** Project a stored `full` row backwards to `reader`'s schema, reversing renames and preserving omissions. */
export function projectFields(fields: Fields, reader: History, full: History = reader): Fields {
    const mapping = fieldMapping(reader, full);
    const readerSchema = reader.versions.at(-1)!.fields;
    const projected: Fields = {};

    for (const [readerKey, fullKey] of mapping) {
        if (Object.hasOwn(fields, fullKey)) {
            projected[readerKey] = fields[fullKey]!;
        } else if (!optional(readerSchema[readerKey]!)) {
            corrupt();
        }
    }

    return projected;
}

/** Merge a `reader`-version replacement into an existing `full`-version row, preserving newer fields and omissions. */
export function replaceFields(
    existing: Fields,
    replacement: Fields,
    reader: History,
    full: History,
): Fields {
    const mapping = fieldMapping(reader, full);
    const readerSchema = reader.versions.at(-1)!.fields;
    const merged: Record<string, Scalar> = { ...existing };

    for (const [readerKey, fullKey] of mapping) {
        if (Object.hasOwn(replacement, readerKey)) {
            merged[fullKey] = replacement[readerKey]!;
        } else if (optional(readerSchema[readerKey]!)) {
            delete merged[fullKey];
        } else {
            throw new HttpError(400, "Check the record's fields, types and size.");
        }
    }

    return merged;
}
