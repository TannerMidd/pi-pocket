/** Detached, validated rows. Never pass a draft into module code or trust a browser's copy of hidden fields. */
import { createHash, randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ConversationRecords, RecordSnapshot } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { reference, rowId } from "./record-fields.ts";
import { replaceFields } from "./record-ops.ts";
import { groupFits, RecordSharing, type Grants } from "./record-roles.ts";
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
type Changes = readonly (
    Exclude<Change, { add: Fields }> | { add: Fields; id: string; place?: string }
)[];
export type Aliases = Map<string, { collection: string; id: string }>;
export type Audience = {
    actor: string;
    owner: boolean;
    manage: boolean;
    // Tool results go to the whole current session, not just its requester.
    others?: string[];
    eligible?: (id: string) => boolean;
    declaring?: boolean;
    delegate?: boolean;
    sharing?: RecordSharing;
};
const directOnly = new RecordSharing();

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
        const placed =
            reader.grants && plain(item) && rowId(item.place) ? { place: item.place } : {};
        const keys = Object.keys(placed);

        if (exact(item, ["add", ...keys])) {
            return { add: fields(item.add), id: randomUUID(), ...placed };
        }

        if (aliases && exact(item, ["add", "as", ...keys]) && typeof item.as === "string") {
            const alias = aliases.get(item.as);

            if (alias?.collection === reader.name) {
                return { add: fields(item.add), id: alias.id, ...placed };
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
            exact(item, ["place", "parent"]) &&
            rowId(item.place) &&
            (item.parent === null || rowId(item.parent))
        ) {
            return { place: item.place, parent: item.parent };
        }

        if (
            reader.grants &&
            plain(item) &&
            rowId(item.grant) &&
            (item.access === "read" || item.access === "edit" || item.access === null)
        ) {
            if (exact(item, ["grant", "user", "access"]) && rowId(item.user)) {
                return { grant: item.grant, user: item.user, access: item.access };
            }

            if (exact(item, ["grant", "group", "access"]) && rowId(item.group)) {
                return { grant: item.grant, group: item.group, access: item.access };
            }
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
                    !exact(item, [
                        "revision",
                        "users",
                        ...(item?.place ? ["place"] : []),
                        ...(item?.groups ? ["groups"] : []),
                    ]) ||
                    !rowId(item.revision) ||
                    (item.place !== undefined && !rowId(item.place)) ||
                    (item.groups !== undefined &&
                        (!plain(item.groups) ||
                            Object.entries(item.groups).some(
                                ([key, role]) =>
                                    !rowId(key) || (role !== "read" && role !== "edit"),
                            ))) ||
                    !plain(item.users) ||
                    Object.entries(item.users).some(
                        ([key, role]) => !rowId(key) || (role !== "read" && role !== "edit"),
                    )
                ) {
                    throw bad();
                }

                grants[id] = {
                    ...item,
                    users: { ...item.users },
                    ...(item.groups ? { groups: { ...item.groups } } : {}),
                };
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

export function recordPermission(item: Grants, audience: Audience) {
    const sharing = audience.sharing ?? directOnly;

    if (audience.others?.some((id) => !sharing.record(item, id))) {
        return undefined;
    }

    const role = audience.owner ? "edit" : sharing.record(item, audience.actor)?.role;

    return role === "manage" ? "edit" : role;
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
            recordPermission(item, audience!),
        );

        return digest([
            source,
            load,
            audience!.actor,
            visible.map(([id, item]) => [
                id,
                item.revision,
                !audience!.owner && audience!.sharing?.record(item, audience!.actor)?.stamp,
                audience!.others?.map((user) => [
                    user,
                    audience!.sharing?.record(item, user)?.stamp,
                ]),
            ]),
            audience!.owner && !audience!.others ? audience!.sharing?.policy : undefined,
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

        if (!item || recordPermission(item, audience!)) {
            rows.push({
                id,
                fields: project(fields, reader, full),
                ...(item && audience?.manage ? { grants: { ...item.users } } : {}),
                ...(item?.groups && audience?.manage && Object.keys(item.groups).length
                    ? { groups: { ...item.groups } }
                    : {}),
                ...(item?.place &&
                audience?.declaring &&
                (audience.manage || audience.sharing?.place(item.place, audience.actor))
                    ? { place: item.place }
                    : {}),
            });
        }
    }

    return { revision: revision(data, source, load, audience), rows };
}

/** What one save changed, by row id, as `applyChanges` collects it (`RecordChangeSet` in `api/records-v2.ts`). */
export type ChangeSetDraft = {
    added: Set<string>;
    replaced: Set<string>;
    removed: Set<string>;
    grantChanged: Set<string>;
};

export function changeSet(): ChangeSetDraft {
    return { added: new Set(), replaced: new Set(), removed: new Set(), grantChanged: new Set() };
}

/** A row added and removed in the same save was never there; one added, then replaced, is only added. */
function settle(set: ChangeSetDraft) {
    for (const id of set.added) {
        set.replaced.delete(id);

        if (set.removed.delete(id)) {
            set.added.delete(id);
            set.grantChanged.delete(id);
        }
    }

    for (const id of set.removed) {
        set.replaced.delete(id);
        set.grantChanged.delete(id);
    }
}

/** `changed`, when given, collects the ids each change touched (`recordsV2` base tables and live deltas). */
export function applyChanges(
    data: SavedRows,
    changes: Changes,
    reader: History,
    full: History,
    audience?: Audience,
    changed?: ChangeSetDraft,
): Set<string> | undefined {
    const { rows, grants } = data;
    // A grant also rotates the row revision. Include all readers before or after this transaction,
    // but not someone granted and revoked inside it. Newly added protected rows start private.
    const touched = new Set<string>();
    const affected = new Set<string>();

    const readers = (id: string) => {
        for (const user of Object.keys((audience?.sharing ?? directOnly).readers(grants?.[id]))) {
            affected.add(user);
        }
    };

    for (const change of changes) {
        if ("add" in change) {
            const { id } = change;

            if (grants) {
                if (
                    !audience?.manage &&
                    !(
                        change.place &&
                        audience?.delegate &&
                        audience.sharing?.place(change.place, audience.actor)?.role === "manage"
                    )
                ) {
                    throw new HttpError(
                        403,
                        "Only the owner's route can create or share a protected record.",
                    );
                }

                if (change.place && !audience.sharing?.tree.places[change.place]) {
                    throw new HttpError(404, "No such place.");
                }

                grants[id] = {
                    revision: randomUUID(),
                    users: {},
                    ...(change.place ? { place: change.place } : {}),
                };
                touched.add(id);
            }

            rows[id] = advance(change.add, reader.versions.length, full);
            changed?.added.add(id);
            continue;
        }

        const id =
            "grant" in change
                ? change.grant
                : "place" in change
                  ? change.place
                  : "replace" in change
                    ? change.replace
                    : change.remove;

        if (grants && !touched.has(id)) {
            touched.add(id);
            readers(id);
        }

        if ("grant" in change || "place" in change) {
            if (!grants || !audience?.manage) {
                throw new HttpError(
                    403,
                    "Only the owner's route can create or share a protected record.",
                );
            }

            const item = grants[id];
            const graph = audience.sharing?.tree ?? directOnly.tree;

            if (!item) {
                throw new HttpError(404, "No such record or eligible account.");
            }

            if ("place" in change) {
                if (change.parent && !graph.places[change.parent]) {
                    throw new HttpError(404, "No such place.");
                }

                if (
                    Object.keys(item.groups ?? {}).some(
                        (group) => !groupFits(graph, group, change.parent ?? undefined),
                    )
                ) {
                    throw new HttpError(
                        409,
                        "Revoke the scoped group grant before moving this record.",
                    );
                }

                if (change.parent) {
                    item.place = change.parent;
                } else {
                    delete item.place;
                }
            } else if ("group" in change) {
                if (change.access === null) {
                    delete item.groups?.[change.group];
                } else if (groupFits(graph, change.group, item.place)) {
                    (item.groups ??= {})[change.group] = change.access;
                } else {
                    throw new HttpError(404, "No such eligible group.");
                }
            } else if (change.access === null) {
                delete item.users[change.user];
            } else if (audience.eligible?.(change.user)) {
                item.users[change.user] = change.access;
            } else {
                throw new HttpError(404, "No such record or eligible account.");
            }

            item.revision = randomUUID();
            changed?.grantChanged.add(id);
            continue;
        }

        const old = rows[id];

        if (grants) {
            const item = grants[id];

            if (!item || recordPermission(item, audience!) !== "edit") {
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
            changed?.replaced.add(id);
        } else {
            delete rows[id];
            changed?.removed.add(id);
        }
    }

    if (changed) {
        settle(changed);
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
