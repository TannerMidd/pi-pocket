/** An opt-in bridge. The author keeps the original document, its token and its checkpoint policy. */
import { randomUUID } from "node:crypto";
import {
    defineDoc,
    type ConversationDocToken,
    type ConversationId,
} from "@earendil-works/pi-durable";
import type { WebRequest } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import {
    advance,
    checkFields,
    exact,
    type Fields,
    type History,
    history,
    plain,
} from "./record-schema.ts";
import { BYTES, digest, MOST, rowId, type SavedRows, stamp } from "./record-rows.ts";

type Primary = { rows: { id: string }[] };
type Token = ConversationDocToken<Primary>;
export type Adoption = { token: Token; reader: History };
export type Sidecar = Omit<SavedRows, "rows"> & {
    primaryFingerprint: string;
    extras: Record<string, Fields>;
};

function invalid(): never {
    throw new HttpError(
        409,
        "web.adoptRecords: check the original document, its ids and the stored fields. Nothing was saved.",
    );
}

/** Never construct or wrap an x. token. Check it again on use: a token can be mutable. */
export function primaryToken({ token, reader }: Adoption): Token {
    const def = token?.definition;

    if (
        !exact(token, ["definition"]) ||
        !exact(def, ["kind", "version", "scope", "history", "fork", "initial", "checkpointWhen"]) ||
        def.kind !== reader.primaryKind ||
        def.version !== 1 ||
        def.scope !== "conversation" ||
        def.history !== "latest" ||
        def.fork !== "current" ||
        typeof def.initial !== "function" ||
        typeof def.checkpointWhen !== "function"
    ) {
        throw new HttpError(
            409,
            "web.adoptRecords needs the original v1 conversation list token (latest, current, no migration).",
        );
    }

    return token;
}

export function adoption(module: string, name: string, token: Token, versions: unknown): Adoption {
    const reader = history(name, versions, { module, kind: token?.definition?.kind });
    const binding = { token, reader };

    primaryToken(binding);

    return binding;
}

/** Track raw calls passively, including from old parts that are still finishing earlier requests. */
export class RawWrites {
    closed = false;
    readonly pending = new Set<Promise<unknown>>();

    track(commit: WebRequest["commit"]): WebRequest["commit"] {
        return async (change) => {
            if (this.closed) {
                throw new HttpError(
                    409,
                    "The module is changing its records. Read again before saving.",
                );
            }

            const call = commit(change);

            this.pending.add(call);

            try {
                return await call;
            } finally {
                this.pending.delete(call);
            }
        };
    }
}

/** Canonical, detached v1 fields in list order. Never take an id from a position or reusable name. */
export function primaryRows(doc: unknown, reader: History) {
    const rows: Record<string, Fields> = {};
    const first = reader.versions[0]!;

    if (doc !== undefined) {
        if (
            !exact(doc, ["rows"]) ||
            !Array.isArray(doc.rows) ||
            doc.rows.length > MOST ||
            Object.keys(doc.rows).length !== doc.rows.length
        ) {
            invalid();
        }

        const keys = ["id", ...Object.keys(first.fields)];

        for (const row of doc.rows) {
            if (!exact(row, keys) || !rowId(row.id) || Object.hasOwn(rows, row.id)) {
                invalid();
            }

            const { id, ...fields } = row;

            rows[id] = checkFields(fields, [first], true);
        }
    }

    return { rows, fingerprint: digest(primaryList(rows, reader)) };
}

export function primaryList(rows: Record<string, Fields>, reader: History): Primary {
    const keys = Object.keys(reader.versions[0]!.fields);
    const list = {
        rows: Object.entries(rows).map(([id, fields]) => ({
            id,
            ...Object.fromEntries(keys.map((key) => [key, fields[key]!])),
        })),
    };

    if (Buffer.byteLength(JSON.stringify(list)) > BYTES) {
        invalid();
    }

    return list;
}

/** One request, one declared token and one bound source. Never treat a caller-created empty list as absence. */
export function trackPrimary(input: WebRequest, source: ConversationId, binding: Adoption) {
    const snapshot = input.snapshot;
    const known = new WeakMap<object, string>();
    let absent = false;
    const observe = (async (...args: unknown[]) => {
        const matches = args.length === 3 && args[0] === binding.token && args[1] === source;
        const value = await Reflect.apply(snapshot, undefined, args);

        if (matches && value === undefined) {
            absent = true;
        } else if (matches && value !== null && typeof value === "object") {
            // Raw snapshots must still work for diagnosis of a malformed list.
            try {
                known.set(value, primaryRows(value, binding.reader).fingerprint);
            } catch (error) {
                if (!(error instanceof HttpError)) {
                    throw error;
                }
            }
        }

        return value;
    }) as WebRequest["snapshot"];

    Object.assign(input, { snapshot: observe });

    return (value: unknown) => {
        primaryToken(binding);
        const primary = primaryRows(value, binding.reader);

        if (value === undefined ? !absent : known.get(value as object) !== primary.fingerprint) {
            throw new HttpError(409, "Use this request's unchanged snapshot of the original list.");
        }

        return primary;
    };
}

export function sidecar(module: string, fresh: string) {
    return defineDoc<Sidecar>({
        kind: `pocket.record-sidecar.${module}`,
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
        initial: () => ({
            revision: "",
            version: 0,
            schema: fresh,
            primaryFingerprint: "",
            extras: {},
        }),
        checkpointWhen: () => true,
    });
}

/** Verify the sidecar as a whole before joining. Missing ids are only recoverable on explicit drift. */
export function joinRows(
    primary: ReturnType<typeof primaryRows>,
    absent: boolean,
    saved: Readonly<Sidecar> | undefined,
    stored: History | undefined,
    full: History,
) {
    const { rows, fingerprint } = primary;
    const drift = saved !== undefined && fingerprint !== saved?.primaryFingerprint;
    const version = saved?.version ?? 1;
    const prior = full.versions.slice(0, version);
    const added = prior.flatMap((step) => Object.keys(step.migrate ?? {}));

    if (saved !== undefined) {
        if (
            absent ||
            !stored ||
            !exact(saved, ["revision", "schema", "version", "primaryFingerprint", "extras"]) ||
            !Number.isInteger(saved.version) ||
            version < 1 ||
            version > stored.versions.length ||
            !rowId(saved.revision) ||
            saved.schema !== stamp(stored, version) ||
            typeof saved.primaryFingerprint !== "string" ||
            !/^[0-9a-f]{64}$/.test(saved.primaryFingerprint) ||
            !plain(saved.extras) ||
            Object.keys(saved.extras).length > MOST ||
            Buffer.byteLength(JSON.stringify(saved)) > BYTES
        ) {
            invalid();
        }

        for (const [id, extra] of Object.entries(saved.extras)) {
            if (!rowId(id) || !exact(extra, added)) {
                invalid();
            }

            if (!Object.hasOwn(rows, id)) {
                throw new HttpError(
                    409,
                    "A primary id is missing. Restore the matching list before reconciling. No fields were removed.",
                );
            }
        }
    }

    const merged: SavedRows = {
        revision: saved?.revision ?? "",
        version: full.versions.length,
        schema: stamp(full, full.versions.length),
        rows: {},
    };

    for (const [id, fields] of Object.entries(rows)) {
        const extra = saved?.extras[id];

        if (saved && extra === undefined && !drift) {
            invalid();
        }

        merged.rows[id] =
            extra === undefined
                ? advance(fields, 1, full)
                : advance(checkFields({ ...fields, ...extra }, prior, true), version, full);
    }

    return { merged, drift };
}

export function saveExtras(data: SavedRows, full: History, fingerprint: string): Sidecar {
    const keys = full.versions.flatMap((step) => Object.keys(step.migrate ?? {}));
    const extras: Sidecar["extras"] = {};

    for (const [id, fields] of Object.entries(data.rows)) {
        extras[id] = Object.fromEntries(keys.map((key) => [key, fields[key]!]));
    }

    const saved = {
        revision: randomUUID(),
        schema: data.schema,
        version: data.version,
        primaryFingerprint: fingerprint,
        extras,
    };

    if (Buffer.byteLength(JSON.stringify(saved)) > BYTES) {
        invalid();
    }

    return saved;
}
