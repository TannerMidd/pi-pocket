/** Owner recovery is a data operation, not a variation of source Undo. No extension code runs here. */
import { createHmac, randomBytes } from "node:crypto";
import type { ConversationId, Storage } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";
import type { ExtensionRequest } from "./extension-request.ts";
import { mayUse } from "./extension-web.ts";
import { checkpointDocuments, unsafe, unseal } from "./record-checkpoint.ts";
import { checkReferences } from "./record-references.ts";
import { beforeRewrite } from "./record-rewrite.ts";
import { digest, openRows, type SavedRows } from "./record-rows.ts";
import type { History } from "./record-schema.ts";
import { readSharing, writeSharing } from "./record-sharing.ts";
import { groupFits, type RecordSharing, type Tree } from "./record-roles.ts";
import { decode, documents, encode, ledgerDocument } from "./record-stores.ts";

type Point = Awaited<ReturnType<typeof unseal>>;
type Entry = Point["entries"][number];
const secret = randomBytes(32);

function stale(): never {
    throw new HttpError(409, "The records or recovery point changed. Review them again.");
}

/** Keep any prefix another conversation still needs. Only a recovery, never a load or a save, scans scopes. */
async function otherVersions(
    storage: Storage,
    scope: ExtensionRequest,
    module: string,
    source: ConversationId | undefined,
    catalog: History[],
    point: Point,
) {
    const versions = new Map<string, number>();
    let newest: ConversationId | undefined;

    if (source !== undefined) {
        const affected = point.entries.map(({ name }) => {
            const reader = catalog.find((each) => each.name === name)!;
            const { records } = documents(module, { reader, catalog });

            return { reader, kind: records.definition.kind };
        });
        let cursor;

        do {
            const page = await storage.scanConversations({}, 256, cursor, scope.context);

            for (const { id } of page.items) {
                newest = id;

                if (id === source) {
                    continue;
                }

                for (const { reader, kind } of affected) {
                    const address = { kind: "conversation" as const, conversationId: id };
                    const record = await storage.findDocument(
                        { kind, scope: address },
                        "current",
                        scope.context,
                    );

                    if (!record) {
                        continue;
                    }

                    const doc = await storage.document(record.id, "current", scope.context);

                    if (
                        doc?.version !== 1 ||
                        doc.record.id !== record.id ||
                        doc.record.kind !== kind ||
                        doc.record.scope.kind !== "conversation" ||
                        doc.record.scope.conversationId !== id ||
                        doc.record.history !== "latest" ||
                        doc.record.fork !== "current" ||
                        doc.record.key !== undefined
                    ) {
                        unsafe();
                    }

                    const saved = doc.value as SavedRows;

                    openRows(saved, reader, {
                        ...reader,
                        versions: reader.versions.slice(0, saved.version),
                    });
                    versions.set(
                        reader.name,
                        Math.max(saved.version, versions.get(reader.name) ?? 0),
                    );
                }
            }

            cursor = page.next;
        } while (cursor);
    }

    return { versions, newest };
}

/** If another conversation bound the refusal first, fall back past it only when the last such scope is recovered. */
function rollbackVersion(set: History, item: Entry) {
    const from = item.original?.version ?? 1;
    const first = set.versions.slice(from, item.after).find((step) => step.earlier === "refuse");

    return first ? Math.min(item.before, first.version - 1) : item.before;
}

type RemovedAccess =
    | { row: string; place: string }
    | { row: string; group: string; access: "read" | "edit"; reason: "missing" | "scope" };

/** Only edit the detached, verified copy from unseal. Preview, link checks and commit use the same rows. */
function removeStaleAccess(original: SavedRows | null, tree: Tree) {
    const removed: RemovedAccess[] = [];

    for (const [row, grant] of Object.entries(original?.grants ?? {})) {
        if (grant.place && !tree.places[grant.place]) {
            removed.push({ row, place: grant.place });
            delete grant.place;
        }

        for (const [group, access] of Object.entries(grant.groups ?? {})) {
            if (!groupFits(tree, group, grant.place)) {
                removed.push({
                    row,
                    group,
                    access,
                    reason: tree.groups[group] ? "scope" : "missing",
                });
                delete grant.groups![group];
            }
        }
    }

    return removed;
}

function impact(
    app: PocketApp,
    source: ConversationId | undefined,
    current: SavedRows,
    item: Entry,
    graph: RecordSharing,
) {
    const previous = item.original;
    const ids = new Set([...Object.keys(current.rows), ...Object.keys(previous?.rows ?? {})]);
    const access = new Map<string, { name: string; read: number; edit: number; removed: number }>();
    let remove = 0;
    let restore = 0;
    let replace = 0;

    for (const id of ids) {
        if (!previous?.rows[id]) {
            remove++;
        } else if (!current.rows[id]) {
            restore++;
        } else if (digest(previous.rows[id]) !== digest(current.rows[id])) {
            replace++;
        }

        const now = graph.readers(current.grants?.[id]);
        const next = graph.readers(previous?.grants?.[id]);

        for (const key of new Set([...Object.keys(now), ...Object.keys(next)])) {
            const user = app.config.userById(key);

            if (
                next[key] &&
                (!user ||
                    user.role === "owner" ||
                    !mayUse(user, "view") ||
                    (source !== undefined && !app.canSee(user, source)))
            ) {
                throw new HttpError(
                    409,
                    "An account can no longer receive the saved access. Nothing was restored.",
                );
            }

            if (now[key] !== next[key]) {
                const diff = access.get(key) ?? {
                    name: user?.name ?? "Former account",
                    read: 0,
                    edit: 0,
                    removed: 0,
                };

                diff[next[key] ?? "removed"]++;
                access.set(key, diff);
            }
        }
    }

    return { remove, restore, replace, sharing: [...access.values()] };
}

/** The module fence also serializes activation. Disabled modules have no live bindings or old-writer revisions to renew. */
export async function recoverRecords(
    app: PocketApp,
    scope: ExtensionRequest,
    module: string,
    source: ConversationId | undefined,
    confirmation?: string,
) {
    const check = () => {
        const actor = scope.current();

        if (actor.role !== "owner" || actor.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can recover records.");
        }

        if (app.loader.enabled(`${module}.ts`)) {
            throw new HttpError(409, "Turn this extension off before recovering records.");
        }

        return actor.id;
    };

    const turn = app.webs.stores.reserve(module);

    try {
        await turn.ready;
        const actor = check();
        const storage = app.durableStorage();
        const checkpoint = checkpointDocuments(module);
        const saved =
            source === undefined
                ? await scope.snapshot(checkpoint.shared, scope.context)
                : await scope.snapshot(checkpoint.records, source, scope.context);

        if (!saved) {
            if (confirmation !== undefined) {
                stale();
            }

            return { available: false };
        }

        const { ledger } = ledgerDocument(module);
        const meta = await scope.snapshot(ledger, scope.context);

        if (!storage || !meta) {
            unsafe();
        }

        const catalog = decode(meta, module);
        const point = await unseal(saved, module, source, catalog, (id) =>
            storage.conversation(id, scope.context),
        );
        const others = await otherVersions(storage, scope, module, source, catalog, point);
        const graph = await readSharing(module, source === undefined, {
            source,
            snapshot: scope.snapshot,
            context: scope.context,
        });
        const entries = new Map(point.entries.map((each) => [each.name, each]));
        const live = new Map<string, Readonly<SavedRows>>();
        const proposed = new Map<string, Readonly<SavedRows>>();
        const target: History[] = [];
        const changes = [];

        for (const set of catalog) {
            if ((set.scope === "app") !== (source === undefined)) {
                target.push(set);
                continue;
            }

            const { shared, records } = documents(module, { reader: set, catalog });
            const data =
                source === undefined
                    ? await scope.snapshot(shared, scope.context)
                    : await scope.snapshot(records, source, scope.context);
            const item = entries.get(set.name);
            const desired = item ? rollbackVersion(set, item) : set.versions.length;
            const version = Math.max(desired, others.versions.get(set.name) ?? 0);
            const next = { ...set, versions: set.versions.slice(0, version) };

            if (data) {
                openRows(data, set, { ...set, versions: set.versions.slice(0, data.version) });
                live.set(set.name, data);
            }

            if (item) {
                if (!data || data.version < item.after || app.webs.recordHandle(module, set.name)) {
                    unsafe();
                }

                const removedAccess = removeStaleAccess(item.original, graph.tree);

                changes.push({
                    collection: set.name,
                    removedAccess,
                    current: data.version,
                    restoreVersion: item.original?.version ?? 0,
                    ledgerVersion: version,
                    pinned: version > desired,
                    ...impact(app, source, data, item, graph),
                });
            }

            if (version > 0) {
                const value = item ? item.original : data;

                target.push(next);

                if (value) {
                    proposed.set(set.name, openRows(value, next, beforeRewrite(next, value)));
                }
            }
        }

        // The first name owns the legacy unsuffixed document. Never silently move another set into its slot.
        if (target.length && target[0]!.name !== catalog[0]!.name) {
            throw new HttpError(409, "A later collection needs this ledger. Nothing was restored.");
        }

        checkReferences(
            target.filter((set) => (set.scope === "app") === (source === undefined)),
            proposed,
        );
        check();
        const revision = createHmac("sha256", secret)
            .update(
                JSON.stringify([
                    actor,
                    module,
                    source,
                    saved.seal,
                    graph.policy,
                    meta.schema,
                    encode(target),
                    changes,
                    [...live].map(([name, data]) => [name, digest(data)]),
                ]),
            )
            .digest("hex");

        if (confirmation === undefined) {
            return { available: true, at: point.at, changes, revision };
        }

        if (revision !== confirmation) {
            stale();
        }

        await scope.commit(async (tx) => {
            const current = await tx.doc(ledger);
            const doc =
                source === undefined
                    ? await tx.doc(checkpoint.shared)
                    : await tx.doc(checkpoint.records, source);

            // A fork may have inherited newer rows while the owner reviewed the snapshot or during our last scan.
            if (
                digest((await writeSharing(module, source === undefined, tx, source)).policy) !==
                    digest(graph.policy) ||
                current.schema !== meta.schema ||
                digest(doc) !== digest(saved) ||
                (source !== undefined &&
                    (await tx.scanConversations({ order: "descending" }, 1)).items[0]?.id !==
                        others.newest)
            ) {
                stale();
            }

            for (const [name, prior] of live) {
                const reader = catalog.find((set) => set.name === name)!;
                const { shared, records } = documents(module, { reader, catalog });
                const draft =
                    source === undefined ? await tx.doc(shared) : await tx.doc(records, source);

                if (digest(draft) !== digest(prior)) {
                    stale();
                }

                const item = entries.get(name);

                if (item?.original) {
                    Object.assign(draft, item.original);
                } else if (item) {
                    if (source === undefined) {
                        await tx.retireDoc(shared);
                    } else {
                        await tx.retireDoc(records, source);
                    }
                }
            }

            if (target.length) {
                current.schema = encode(target);
            } else {
                await tx.retireDoc(ledger);
            }

            if (source === undefined) {
                await tx.retireDoc(checkpoint.shared);
            } else {
                await tx.retireDoc(checkpoint.records, source);
            }

            for (const item of entries.values()) {
                impact(app, source, live.get(item.name)!, item, graph);
            }

            check();
        });

        return { restored: true };
    } catch (error) {
        if (error instanceof HttpError) {
            throw error;
        }

        unsafe();
    } finally {
        turn.release();
    }
}
