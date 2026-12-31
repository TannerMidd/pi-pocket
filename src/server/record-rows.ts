/** Detached, validated rows. Never pass a draft into module code or trust a browser's copy of hidden fields. */
import { createHash, randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ConversationRecords, RecordSnapshot } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { reference, rowId } from "./record-fields.ts";
import { replaceFields } from "./record-ops.ts";
import {
    advance,
    checkFields,
    exact,
    type Fields,
    type History,
    large,
    plain,
    project,
} from "./record-schema.ts";

export const MOST = 1000;
export const BYTES = 8 * 1024 * 1024;
export const LARGE_BYTES = 32 * 1024 * 1024;
const LARGE_ROWS = 100_000;

export const maxChanges = (set: History) => (large(set) ? 10_000 : MOST);
export { rowId } from "./record-fields.ts";

type Change = Parameters<ConversationRecords["save"]>[2][number];
type Changes = readonly (Exclude<Change, { add: Fields }> | { add: Fields; id: string })[];
export type Aliases = Map<string, { collection: string; id: string }>;
export type Audience = {
    actor: string;
    owner: boolean;
    manage: boolean;
    // Tool results go to the whole current session, not just its requester.
    others?: string[];
    eligible?: (id: string) => boolean;
};
type Grants = { revision: string; users: Record<string, "read" | "edit"> };
export type SavedRows = {
    revision: string;
    version: number;
    schema: string;
    rows: Record<string, Fields>;
    grants?: Record<string, Grants>;
};

export function digest(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function checkedChanges(changes: unknown, reader: History, aliases?: Aliases): Changes {
    const limit = maxChanges(reader);

    if (!Array.isArray(changes) || changes.length === 0 || changes.length > limit) {
        throw new HttpError(400, `Give 1 to ${limit} record changes.`);
    }

    function fields(value: unknown) {
        if (!aliases || !plain(value)) {
            return checkFields(value, reader.versions, false);
        }

        const copy = { ...value };

        for (const [key, field] of Object.entries(reader.versions.at(-1)!.fields)) {
            const target = reference(field);
            const item = copy[key];

            if (target && typeof item === "string" && item.startsWith("@")) {
                const alias = aliases.get(item.slice(1));

                if (!alias || alias.collection !== target) {
                    throw new HttpError(400, "Check the reference alias and its collection.");
                }

                copy[key] = alias.id;
            }
        }

        return checkFields(copy, reader.versions, false);
    }

    return Array.from(changes, (item) => {
        if (exact(item, ["add"])) {
            return { add: fields(item.add), id: randomUUID() };
        }

        if (aliases && exact(item, ["add", "as"]) && typeof item.as === "string") {
            const alias = aliases.get(item.as);

            if (alias?.collection === reader.name) {
                return { add: fields(item.add), id: alias.id };
            }
        }

        if (exact(item, ["remove"]) && rowId(item.remove)) {
            return { remove: item.remove };
        }

        if (exact(item, ["replace", "fields"]) && rowId(item.replace)) {
            return {
                replace: item.replace,
                fields: fields(item.fields),
            };
        }

        if (
            reader.grants &&
            exact(item, ["grant", "user", "access"]) &&
            rowId(item.grant) &&
            rowId(item.user) &&
            (item.access === "read" || item.access === "edit" || item.access === null)
        ) {
            return { grant: item.grant, user: item.user, access: item.access };
        }

        throw new HttpError(400, "Check the record change and its id.");
    });
}

/** Every conversation carries a stamp for its exact prefix. A missing or short history cannot explain newer rows. */
export function stamp(full: History, version: number): string {
    const prefix = full.versions.slice(0, version);

    if (full.scope || full.grants) {
        return digest([full.name, full.scope, full.grants, prefix]);
    }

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
    const grants: Record<string, Grants> = {};

    if (saved !== undefined) {
        if (
            !exact(saved, [
                "revision",
                "version",
                "schema",
                "rows",
                ...(full.grants ? ["grants"] : []),
            ]) ||
            !plain(saved.rows) ||
            Object.keys(saved.rows).length > (large(full, saved.version) ? LARGE_ROWS : MOST) ||
            Buffer.byteLength(JSON.stringify(saved)) >
                (large(full, saved.version) ? LARGE_BYTES : BYTES)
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

        if (full.grants && !exact(saved.grants, Object.keys(saved.rows))) {
            throw bad();
        }

        for (const [id, fields] of Object.entries(saved.rows)) {
            if (!rowId(id)) {
                throw bad();
            }

            if (full.grants) {
                const item = saved.grants![id];

                if (
                    !exact(item, ["revision", "users"]) ||
                    !rowId(item.revision) ||
                    !plain(item.users) ||
                    Object.entries(item.users).some(
                        ([key, role]) => !rowId(key) || (role !== "read" && role !== "edit"),
                    )
                ) {
                    throw bad();
                }

                grants[id] = { revision: item.revision, users: { ...item.users } };
            }

            rows[id] = advance(checkFields(fields, prior, true), version, full);
        }
    }

    return {
        revision: saved?.revision ?? "",
        version: full.versions.length,
        schema: stamp(full, full.versions.length),
        rows,
        ...(full.grants ? { grants } : {}),
    };
}

function permission(item: Grants, audience: Audience) {
    if (audience.others?.some((id) => !Object.hasOwn(item.users, id))) {
        return undefined;
    }

    return audience.owner
        ? "edit"
        : Object.hasOwn(item.users, audience.actor)
          ? item.users[audience.actor]
          : undefined;
}

/** No global revision or hidden-row count in a filtered projection. A revoke and re-grant invalidates an old edit. */
export function revision(
    data: SavedRows,
    source: ConversationId | undefined,
    load: string,
    audience?: Audience,
): string {
    if (data.grants) {
        const visible = Object.entries(data.grants).filter(([, item]) =>
            permission(item, audience!),
        );

        return digest([
            source,
            load,
            audience!.actor,
            visible.map(([id, item]) => [id, item.revision]),
        ]);
    }

    return digest([source, load, data.revision]);
}

export function snapshot(
    data: SavedRows,
    reader: History,
    source: ConversationId | undefined,
    load: string,
    audience?: Audience,
    full = reader,
): RecordSnapshot {
    const rows: RecordSnapshot["rows"] = [];

    for (const [id, fields] of Object.entries(data.rows)) {
        const item = data.grants?.[id];

        if (!item || permission(item, audience!)) {
            rows.push({
                id,
                fields: project(fields, reader, full),
                ...(item && audience?.manage ? { grants: { ...item.users } } : {}),
            });
        }
    }

    return { revision: revision(data, source, load, audience), rows };
}

export function applyChanges(
    data: SavedRows,
    changes: Changes,
    reader: History,
    full: History,
    audience?: Audience,
): Set<string> | undefined {
    const { rows, grants } = data;
    // A grant also rotates the row revision. Include all readers before or after this transaction,
    // but not someone granted and revoked inside it. Newly added protected rows start private.
    const touched = new Set<string>();
    const affected = new Set<string>();

    const readers = (id: string) => {
        for (const user of Object.keys(grants?.[id]?.users ?? {})) {
            affected.add(user);
        }
    };

    for (const change of changes) {
        if ("add" in change) {
            const { id } = change;

            if (grants) {
                if (!audience?.manage) {
                    throw new HttpError(
                        403,
                        "Only the owner's route can create or share a protected record.",
                    );
                }

                grants[id] = { revision: randomUUID(), users: {} };
            }

            rows[id] = advance(change.add, reader.versions.length, full);
            continue;
        }

        const id =
            "grant" in change ? change.grant : "replace" in change ? change.replace : change.remove;

        if (grants && !touched.has(id)) {
            touched.add(id);
            readers(id);
        }

        if ("grant" in change) {
            if (!grants || !audience?.manage) {
                throw new HttpError(
                    403,
                    "Only the owner's route can create or share a protected record.",
                );
            }

            const item = grants[change.grant];

            if (!item || (change.access && !audience.eligible?.(change.user))) {
                throw new HttpError(404, "No such record or eligible account.");
            }

            if (change.access === null) {
                delete item.users[change.user];
            } else {
                item.users[change.user] = change.access;
            }

            item.revision = randomUUID();
            continue;
        }

        const old = rows[id];

        if (grants) {
            const item = grants[id];

            if (!item || permission(item, audience!) !== "edit") {
                throw new HttpError(404, "No such editable record.");
            }

            if ("replace" in change) {
                item.revision = randomUUID();
            } else {
                delete grants[id];
            }
        }

        if (old === undefined) {
            throw new HttpError(409, "That record is gone. Read the list again.");
        }

        if ("replace" in change) {
            const merged = replaceFields(old, change.fields, reader, full);

            rows[id] = checkFields(merged, full.versions, false);
        } else {
            delete rows[id];
        }
    }

    const limit = large(full) ? LARGE_ROWS : MOST;

    if (Object.keys(rows).length > limit) {
        throw new HttpError(409, `A collection holds at most ${limit} records.`);
    }

    data.revision = randomUUID();

    if (Buffer.byteLength(JSON.stringify(data)) > (large(full) ? LARGE_BYTES : BYTES)) {
        throw new HttpError(409, "The records do not fit in the collection.");
    }

    if (!grants) {
        return undefined;
    }

    for (const id of touched) {
        readers(id);
    }

    return affected;
}
