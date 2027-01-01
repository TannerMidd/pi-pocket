/** Closed record field declarations. Copy and canonicalize every descriptor before it reaches the ledger. */
import type { RecordField } from "../../types/pocket.d.ts";

export const SIZE = 4096;
/** The most fields of one version, versions of one history, and migration ops of one step (`recordsV2`). */
export const WIDTH = 48;
/** The most bytes of JSON of one record history (`recordsV2`). A maximal 48-field, 48-version history fits. */
export const HISTORY_BYTES = 128 * 1024;

/** The schema and batch bounds of the records: the beta 3 ones, or the wider `recordsV2` ones. */
export interface RecordLimits {
    /** The most fields of a version, versions of a history, and ops of a migration step. */
    readonly width: number;
    readonly historyBytes: number;
    /** The most named indexes of one version. */
    readonly indexes: number;
    /** The most collections of one `RecordBatch`. */
    readonly batch: number;
    /** Multi-join queries (`RecordQueryV2.joins`), cached base tables, and live query deltas. */
    readonly v2: boolean;
}

export const LEGACY_LIMITS: RecordLimits = Object.freeze({
    width: 32,
    historyBytes: 64 * 1024,
    indexes: 16,
    batch: 4,
    v2: false,
});

export const V2_LIMITS: RecordLimits = Object.freeze({
    width: WIDTH,
    historyBytes: HISTORY_BYTES,
    indexes: 24,
    batch: 8,
    v2: true,
});

let active = LEGACY_LIMITS;

/**
 * The bounds of the open app. The app sets them once as it opens, from its `recordsV2` depth flag: a stored history,
 * a declaration and a batch must all meet the same ones. Off, they are exactly the beta 3 ones.
 */
export function recordLimits(): RecordLimits {
    return active;
}

/** Set by the app as it opens (`app.depth.flags.recordsV2`), before any module declares records. */
export function useRecordsV2(on: boolean): void {
    active = on ? V2_LIMITS : LEGACY_LIMITS;
}

/**
 * With `recordsV2` off, the end of an error for a bound that it widens: a history saved while it was on can use more.
 * Empty while it is on.
 */
export function widerLimit(key: "width" | "indexes" | "historyBytes"): string {
    return active.v2
        ? ""
        : `. The depth feature recordsV2 allows ${V2_LIMITS[key]}: turn it on again to use records saved with it`;
}

/** Run a synchronous check with the `recordsV2` bounds, then go back to the open app's. */
export function withV2Limits<T>(check: () => T): T {
    const before = active;

    active = V2_LIMITS;

    try {
        return check();
    } finally {
        active = before;
    }
}

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const NAME = /^[A-Za-z][a-zA-Z0-9_-]*$/;

export function rowId(value: unknown): value is string {
    return typeof value === "string" && ID.test(value);
}

export function plain(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
        Reflect.ownKeys(value).every((key) => {
            const property = Object.getOwnPropertyDescriptor(value, key);

            return typeof key === "string" && property?.enumerable === true && "value" in property;
        })
    );
}

/** Require all and only these own properties. Never fill a missing field from a prototype. */
export function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
    return (
        plain(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}

export function validName(key: unknown): key is string {
    return (
        typeof key === "string" &&
        NAME.test(key) &&
        !Object.hasOwn(Object.prototype, key) &&
        key !== "prototype"
    );
}

function primitive(value: unknown) {
    return value === "string" || value === "number" || value === "boolean";
}

function choices(value: unknown): value is string[] {
    if (
        !Array.isArray(value) ||
        !value.length ||
        value.length > 32 ||
        Reflect.ownKeys(value).length !== value.length + 1
    ) {
        return false;
    }

    for (let at = 0; at < value.length; at++) {
        const property = Object.getOwnPropertyDescriptor(value, at);

        if (!property?.enumerable || typeof property.value !== "string" || !property.value) {
            return false;
        }
    }

    return new Set(value).size === value.length;
}

export function fieldType(value: unknown): RecordField | undefined {
    if (primitive(value)) {
        return value;
    }

    if (!plain(value)) {
        return;
    }

    const keys = value.optional === true ? ["optional"] : [];
    const option = value.optional === true ? { optional: true as const } : {};

    if (exact(value, ["type", "optional"]) && value.optional === true && primitive(value.type)) {
        return { type: value.type, optional: true };
    }

    if (exact(value, ["enum", ...keys]) && choices(value.enum)) {
        return { enum: [...value.enum], ...option };
    }

    if (exact(value, ["ref", ...keys]) && validName(value.ref)) {
        return { ref: value.ref, ...option };
    }
}

export function sameField(a: RecordField, b: RecordField) {
    return JSON.stringify(a) === JSON.stringify(b);
}

export function optional(field: RecordField) {
    return typeof field === "object" && field.optional === true;
}

export function reference(field: RecordField) {
    return typeof field === "object" && "ref" in field ? field.ref : undefined;
}

export function scalar(value: unknown, type: RecordField): value is string | number | boolean {
    if (typeof type === "object") {
        if ("enum" in type) {
            return typeof value === "string" && type.enum.includes(value);
        }

        if ("ref" in type) {
            return rowId(value);
        }

        type = type.type;
    }

    return (
        typeof value === type &&
        (type !== "number" || (Number.isFinite(value) && !Object.is(value, -0))) &&
        (typeof value !== "string" || Buffer.byteLength(value) <= SIZE)
    );
}
