// This is the reader's wire format, not a path. Only the parent joins its own key to a child.
/** @typedef {import("./public.d.ts").Detail} Detail */
/** @typedef {import("./public.d.ts").DocumentTarget} DocumentTarget */

/** @param {unknown} n */
function number(n) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) {
        throw new TypeError("Expected a positive public number");
    }

    return String(n);
}

// The public open method can receive untyped data. Do not read getters or coerce fields.
/**
 * @template {object} T
 * @template {keyof T & string} A
 * @template {keyof T & string} B
 * @param {T} value
 * @param {A} a
 * @param {B} b
 * @returns {[T[A], T[B]]}
 */
export function fields(value, a, b) {
    if (
        !value ||
        typeof value !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Reflect.ownKeys(value).length !== 2
    ) {
        throw new TypeError("Expected two public keys");
    }

    const first = Object.getOwnPropertyDescriptor(value, a);
    const second = Object.getOwnPropertyDescriptor(value, b);

    if (!first || !second || !("value" in first) || !("value" in second)) {
        throw new TypeError("Expected own data fields");
    }

    return [first.value, second.value];
}

/** @type {import("./app-parts.d.ts").PageCodec<Detail | null>} */
export const detail = {
    parse(piece) {
        if (piece === "") {
            return null;
        }

        const match =
            typeof piece === "string" && /^v=([1-9]\d{0,15})(?:&t=(preview|facts))?$/.exec(piece);

        if (!match || !Number.isSafeInteger(Number(match[1]))) {
            return undefined;
        }

        const tab = match[2] === "preview" || match[2] === "facts" ? match[2] : null;

        return { version: Number(match[1]), tab };
    },
    format(value) {
        if (value === null) {
            return "";
        }

        const [version, tab] = fields(value, "version", "tab");

        if (tab !== null && tab !== "preview" && tab !== "facts") {
            throw new TypeError("Unknown tab");
        }

        return `v=${number(version)}` + (tab === null ? "" : `&t=${tab}`);
    },
};

/** @type {import("./app-parts.d.ts").PageCodec<DocumentTarget | null>} */
export const reader = {
    parse(piece) {
        if (piece === "") {
            return null;
        }

        if (typeof piece !== "string" || piece.length > 256) {
            return undefined;
        }

        const match = /^d=([1-9]\d{0,15})(?:&(.+))?$/.exec(piece);

        if (!match || !Number.isSafeInteger(Number(match[1]))) {
            return undefined;
        }

        const child = detail.parse(match[2] ?? "");

        return child === undefined ? undefined : { doc: Number(match[1]), detail: child };
    },
    format(value) {
        if (value === null) {
            return "";
        }

        const [doc, child] = fields(value, "doc", "detail");
        const suffix = detail.format(child);

        return `d=${number(doc)}` + (suffix ? `&${suffix}` : "");
    },
};
