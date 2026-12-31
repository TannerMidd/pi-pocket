/** Closed record field declarations. Copy and canonicalize every descriptor before it reaches the ledger. */
import type { RecordField } from "../../types/pocket.d.ts";

export const SIZE = 4096;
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
