/** Detached, validated rows. Never pass a draft into module code or trust a browser's copy of hidden fields. */
import { createHash, randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ConversationRecords, RecordSnapshot } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import {
    advance,
    checkFields,
    exact,
    type Fields,
    type History,
    plain,
    project,
} from "./record-schema.ts";

export const MOST = 1000;
export const BYTES = 8 * 1024 * 1024;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Changes = Parameters<ConversationRecords["save"]>[2];
export type SavedRows = {
    revision: string;
    version: number;
    schema: string;
    rows: Record<string, Fields>;
};

export function digest(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function rowId(value: unknown): value is string {
    return typeof value === "string" && ID.test(value);
}

export function checkedChanges(changes: unknown, reader: History): Changes {
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > MOST) {
        throw new HttpError(400, `Give 1 to ${MOST} record changes.`);
    }

    return Array.from(changes, (item) => {
        if (exact(item, ["add"])) {
            return { add: checkFields(item.add, reader.versions, false) };
        }

        if (exact(item, ["remove"]) && rowId(item.remove)) {
            return { remove: item.remove };
        }

        if (exact(item, ["replace", "fields"]) && rowId(item.replace)) {
            return {
                replace: item.replace,
                fields: checkFields(item.fields, reader.versions, false),
            };
        }

        throw new HttpError(400, "Add, replace or remove a record by its id.");
    });
}

/** Every conversation carries a stamp for its exact prefix. A missing or short history cannot explain newer rows. */
export function stamp(full: History, version: number): string {
    const prefix = full.versions.slice(0, version);

    return full.mode === "adopt" ? digest([full.primaryKind, prefix]) : digest([full.name, prefix]);
}

export function openRows(
    saved: Readonly<SavedRows> | undefined,
    stored: History | undefined,
    full: History,
): SavedRows {
    const bad = () =>
        new HttpError(
            409,
            "Cannot verify stored records against their history. Nothing was saved.",
        );

    const rows: SavedRows["rows"] = {};

    if (saved !== undefined) {
        if (
            !exact(saved, ["revision", "version", "schema", "rows"]) ||
            !plain(saved.rows) ||
            Object.keys(saved.rows).length > MOST ||
            Buffer.byteLength(JSON.stringify(saved)) > BYTES
        ) {
            throw bad();
        }

        const { version, revision, schema } = saved;

        if (
            !stored ||
            !Number.isInteger(version) ||
            version < 1 ||
            version > stored.versions.length ||
            schema !== stamp(stored, version) ||
            !rowId(revision)
        ) {
            throw bad();
        }

        const prior = stored.versions.slice(0, version);

        for (const [id, fields] of Object.entries(saved.rows)) {
            if (!rowId(id)) {
                throw bad();
            }

            rows[id] = advance(checkFields(fields, prior, true), version, full);
        }
    }

    return {
        revision: saved?.revision ?? "",
        version: full.versions.length,
        schema: stamp(full, full.versions.length),
        rows,
    };
}

/** Bind even the first edit of an empty list to its actual source and module load. */
export function revision(data: SavedRows, source: ConversationId, load: string): string {
    return digest([source, load, data.revision]);
}

export function snapshot(
    data: SavedRows,
    reader: History,
    source: ConversationId,
    load: string,
): RecordSnapshot {
    return {
        revision: revision(data, source, load),
        rows: Object.entries(data.rows).map(([id, fields]) => ({
            id,
            fields: project(fields, reader),
        })),
    };
}

export function applyChanges(
    data: SavedRows,
    changes: Changes,
    reader: History,
    full: History,
): void {
    const { rows } = data;

    for (const change of changes) {
        if ("add" in change) {
            rows[randomUUID()] = advance(change.add, reader.versions.length, full);
            continue;
        }

        const id = "replace" in change ? change.replace : change.remove;
        const old = rows[id];

        if (old === undefined) {
            throw new HttpError(409, "That record is gone. Read the list again.");
        }

        if ("replace" in change) {
            rows[id] = checkFields({ ...old, ...change.fields }, full.versions, false);
        } else {
            delete rows[id];
        }
    }

    if (Object.keys(rows).length > MOST) {
        throw new HttpError(409, `A conversation holds at most ${MOST} records.`);
    }

    data.revision = randomUUID();

    if (Buffer.byteLength(JSON.stringify(data)) > BYTES) {
        throw new HttpError(409, "The records do not fit in the conversation.");
    }
}
