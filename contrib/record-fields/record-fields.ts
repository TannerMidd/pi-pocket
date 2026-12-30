/**
 * New fields for records that a module already stores, in a second document joined by record id. The old document stays
 * as it is, so the version before still runs on it. Copy this file into the module's folder. README.md has the rules.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type {
    CommonDocDefinition,
    ConversationDocToken,
    JsonObject,
    LatestConversationSemantics,
    RewindableConversationDocToken,
    SessionDocToken,
} from "@earendil-works/pi-durable";
import { compile, map, obj } from "@earendil-works/pi-schema";
import type { Schema } from "@earendil-works/pi-schema";

/** What the second document holds: the new fields of each record, by the record's id. */
export type StoredFields<T extends JsonObject> = { rows: Record<string, T> };

/**
 * `stored`: the stored fields do not have this shape. `value`: a new value or id is not allowed. `full`: a limit.
 * The message has the place of the fault, never the value.
 */
export class FieldsError extends Error {
    readonly reason: "stored" | "value" | "full";

    constructor(reason: FieldsError["reason"], message: string) {
        super(message);
        this.name = "FieldsError";
        this.reason = reason;
    }
}

export interface FieldsEdit<T> {
    /** A copy. Change it with `set`. */
    get(id: string): T | undefined;
    /** Checks the whole new value of 1 record, and stores a copy. */
    set(id: string, value: T): void;
    delete(id: string): void;
    /** All stored ids, also of records that are gone. */
    ids(): string[];
}

type Options<T extends JsonObject> = {
    checkpointWhen?: CommonDocDefinition<StoredFields<T>>["checkpointWhen"];
};

export interface RecordFields<T extends JsonObject> {
    /** The second document, with the scope, history and fork of `base`. For a session or conversation singleton. */
    document<B extends JsonObject>(
        kind: string,
        base: RewindableConversationDocToken<B>,
        options?: Options<T>,
    ): RewindableConversationDocToken<StoredFields<T>>;
    document<B extends JsonObject>(
        kind: string,
        base: ConversationDocToken<B>,
        options?: Options<T>,
    ): ConversationDocToken<StoredFields<T>>;
    document<B extends JsonObject>(
        kind: string,
        base: SessionDocToken<B>,
        options?: Options<T>,
    ): SessionDocToken<StoredFields<T>>;
    /** Copies of all stored fields. An absent document is empty. An unexpected shape throws. */
    read(stored: Readonly<StoredFields<T>> | undefined): ReadonlyMap<string, T>;
    /** Checks all that is stored, then gives access to change it. For a `tx.doc` in a commit. */
    edit(draft: StoredFields<T>): FieldsEdit<T>;
}

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const DEEPEST = 32;

/** A copy with JSON values only. Leaves out properties that are undefined. */
function copy(value: unknown, reason: FieldsError["reason"], path = "", depth = 0): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return value;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }

    if (typeof value === "object" && depth < DEEPEST) {
        if (Array.isArray(value)) {
            return Array.from(value, (item, at) => copy(item, reason, `${path}/${at}`, depth + 1));
        }

        if ([Object.prototype, null].includes(Object.getPrototypeOf(value))) {
            return Object.fromEntries(
                Object.entries(value)
                    .filter(([, item]) => item !== undefined)
                    .map(([name, item]) => {
                        const at = `${path}/${name}`;

                        if (RESERVED.has(name)) {
                            throw new FieldsError(reason, `The name at ${at} is not allowed`);
                        }

                        return [name, copy(item, reason, at, depth + 1)];
                    }),
            );
        }
    }

    throw new FieldsError(reason, `The value at ${path || "/"} is not plain JSON`);
}

/** An object that accepts unknown names would let an older version keep, or drop, what it does not know. */
function refuseOpen(schema: unknown): void {
    if (typeof schema !== "object" || schema === null) {
        return;
    }

    const { type, additionalProperties: more } = schema as Record<string, unknown>;

    if (type === "object" && (more === undefined || more === true)) {
        throw new TypeError("Record fields need a closed schema: an object here accepts any name");
    }

    Object.values(schema).forEach(refuseOpen);
}

/**
 * `schema` is a closed `obj(…)`. Once it is stored, do not change it: give another shape another document kind.
 * `most` bounds the number of records, and `size` the JSON length of 1 record's fields.
 */
export function recordFields<T extends JsonObject>(
    schema: Schema<T>,
    { most = 1000, size = 4096 }: { most?: number; size?: number } = {},
): RecordFields<T> {
    if (schema.type !== "object" || schema.additionalProperties !== false) {
        throw new TypeError("Record fields need a closed object schema: obj({ … })");
    }

    refuseOpen(schema);

    const one = compile(schema);
    const all = compile(obj({ rows: map(schema) }));

    const checked = (stored: unknown): Map<string, T> => {
        const value = copy(stored, "stored");

        if (!all.check(value)) {
            const [fault] = all.errors(value);

            throw new FieldsError("stored", `Unexpected data at ${fault?.path}: ${fault?.keyword}`);
        }

        return new Map(Object.entries(value.rows as Record<string, T>));
    };

    const document = (
        kind: string,
        base: { readonly definition: object },
        { checkpointWhen = () => false }: Options<T> = {},
    ) => {
        // Only these: never the old document's version, migration, first value, or checkpoint policy.
        const { family, scope, history, fork, ...rest } = base.definition as Record<
            string,
            unknown
        >;
        const forks =
            history === "rewindable" ? ["asOf", "current", "initial"] : ["current", "initial"];
        const supported =
            scope === "session"
                ? history === undefined && fork === undefined
                : scope === "conversation" &&
                  (history === "latest" || history === "rewindable") &&
                  forks.includes(fork as string);

        if (family !== undefined || !supported) {
            throw new TypeError(
                `Record fields do not support the kind of document that ${rest.kind} is`,
            );
        }

        if (kind === rest.kind) {
            throw new TypeError(`Record fields need a document kind of their own, not ${kind}`);
        }

        return defineDoc<StoredFields<T>>({
            kind,
            version: 1,
            initial: () => ({ rows: {} }),
            checkpointWhen,
            // Checked above. The cast is for `defineDoc`, which has 1 overload for each of the 3 combinations.
            ...((scope === "session"
                ? { scope }
                : { scope, history, fork }) as LatestConversationSemantics),
        });
    };

    return {
        document: document as unknown as RecordFields<T>["document"],
        read: (stored) => (stored === undefined ? new Map() : checked(stored)),
        edit(draft) {
            const rows = checked(draft);

            return {
                get: (id) => (rows.has(id) ? (copy(rows.get(id), "stored") as T) : undefined),
                set(id, value) {
                    if (
                        typeof id !== "string" ||
                        id === "" ||
                        id.length > 200 ||
                        RESERVED.has(id)
                    ) {
                        throw new FieldsError("value", "A record id is 1 to 200 characters");
                    }

                    const next = copy(value, "value");

                    if (!one.check(next)) {
                        const [fault] = one.errors(next);

                        throw new FieldsError(
                            "value",
                            `Not allowed at ${fault?.path || "/"}: ${fault?.message}`,
                        );
                    }

                    if (JSON.stringify(next).length > size) {
                        throw new FieldsError("full", `A record has ${size} characters at most`);
                    }

                    if (!rows.has(id) && rows.size >= most) {
                        throw new FieldsError("full", `${most} records have extra fields already`);
                    }

                    rows.set(id, next);
                    draft.rows[id] = copy(next, "value") as T;
                },
                delete(id) {
                    if (rows.delete(id)) {
                        delete draft.rows[id];
                    }
                },
                ids: () => [...rows.keys()],
            };
        },
    };
}
