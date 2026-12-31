/** A single recovery generation per managed module and scope, saved with the first incompatible write. */
import { randomUUID } from "node:crypto";
import { defineDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { HttpError } from "./errors.ts";
import { BYTES, digest, openRows, rowId, stamp, type SavedRows } from "./record-rows.ts";
import { exact, type History, SETS } from "./record-schema.ts";

// Store detached JSON, not a proxy to the live document that this transaction is about to change.
const LIMIT = 2 * BYTES;

type Sealed = { payload: string; seal: string };
type Entry = {
    name: string;
    before: number; // 0 means this name was not in the ledger.
    after: number;
    schema: string;
    original: SavedRows | null; // Absence is different from a saved empty set.
};
type Checkpoint = {
    generation: string;
    at: number;
    origin: number | null;
    entries: Entry[];
};

export function checkpointDocuments(module: string) {
    const fresh = randomUUID();
    const options = {
        version: 1,
        initial: (): Sealed => ({ payload: "", seal: fresh }),
        checkpointWhen: () => true,
    };
    const records = defineDoc({
        ...options,
        kind: `pocket.record-recovery.${module}`,
        scope: "conversation",
        history: "latest",
        fork: "current",
    });
    const shared = defineDoc({
        ...options,
        kind: `pocket.record-recovery-app.${module}`,
        scope: "session",
    });

    return { fresh, records, shared };
}

export function unsafe(): never {
    throw new HttpError(409, "Cannot verify this record recovery point. Nothing was saved.");
}

/** A fork can inherit its parent's sealed point, never another conversation's or the app's. */
export async function unseal(
    doc: Readonly<Sealed>,
    module: string,
    source: ConversationId | undefined,
    catalog: readonly History[],
    conversation: Tx["conversation"],
): Promise<Checkpoint> {
    if (
        !exact(doc, ["payload", "seal"]) ||
        typeof doc.payload !== "string" ||
        Buffer.byteLength(doc.payload) > LIMIT ||
        doc.seal !== digest([module, doc.payload])
    ) {
        unsafe();
    }

    let point: Checkpoint;

    try {
        point = JSON.parse(doc.payload);
    } catch {
        unsafe();
    }

    if (
        !exact(point, ["generation", "at", "origin", "entries"]) ||
        !rowId(point.generation) ||
        !Number.isSafeInteger(point.at) ||
        point.at <= 0 ||
        !Array.isArray(point.entries) ||
        !point.entries.length ||
        point.entries.length > SETS ||
        (point.origin === null) !== (source === undefined)
    ) {
        unsafe();
    }

    let ancestor = source;

    while (ancestor !== undefined && Number(ancestor) !== point.origin) {
        ancestor = (await conversation(ancestor))?.parent?.conversationId;

        if (ancestor === undefined) {
            unsafe();
        }
    }

    const names = new Set<string>();
    let incompatible = false;

    for (const item of point.entries) {
        if (!exact(item, ["name", "before", "after", "schema", "original"])) {
            unsafe();
        }

        const { name, before, after, schema, original } = item;
        const set = catalog.find((each) => each.name === name);

        if (
            !set ||
            set.mode ||
            names.has(name) ||
            (set.scope === "app") !== (source === undefined) ||
            !Number.isInteger(before) ||
            !Number.isInteger(after) ||
            before < 0 ||
            before > after ||
            after < 1 ||
            after > set.versions.length ||
            schema !== stamp(set, after)
        ) {
            unsafe();
        }

        names.add(name);

        if (original !== null) {
            if (!original || original.version > before) {
                unsafe();
            }

            openRows(original, set, { ...set, versions: set.versions.slice(0, original.version) });
        }

        incompatible ||= crosses(set, original?.version, after);
    }

    if (!incompatible) {
        unsafe();
    }

    return point;
}

// Even a first write into an empty scope can bind a previously uncommitted refusal in the global ledger.
function crosses(set: History, from = 1, end = set.versions.length) {
    return set.versions.slice(from, end).some((step) => step.earlier === "refuse");
}

/** Called once per save, after validation, while all the originals still refer to the pre-write drafts. */
export async function checkpointRecords(
    tx: Tx,
    module: string,
    source: ConversationId | undefined,
    before: readonly History[],
    after: readonly History[],
    originals: ReadonlyMap<string, Readonly<SavedRows> | undefined>,
) {
    const entries: Entry[] = [];
    let needed = false;

    for (const [name, original] of originals) {
        const set = after.find((each) => each.name === name);
        const prior = before.find((each) => each.name === name);

        if (!set || set.mode || (set.scope === "app") !== (source === undefined)) {
            unsafe();
        }

        needed ||= crosses(set, original?.version);
        entries.push({
            name,
            before: prior?.versions.length ?? 0,
            after: set.versions.length,
            schema: stamp(set, set.versions.length),
            original: original ?? null,
        });
    }

    if (!needed) {
        return;
    }

    const payload = JSON.stringify({
        generation: randomUUID(),
        at: Date.now(),
        origin: source === undefined ? null : Number(source),
        entries,
    } satisfies Checkpoint);

    if (Buffer.byteLength(payload) > LIMIT) {
        throw new HttpError(409, "The record recovery point exceeds 16 MiB. Nothing was saved.");
    }

    const { fresh, records, shared } = checkpointDocuments(module);
    const doc = source === undefined ? await tx.doc(shared) : await tx.doc(records, source);
    const lookup: Tx["conversation"] = (id) => tx.conversation(id);

    if (doc.seal !== fresh) {
        await unseal(doc, module, source, before, lookup);
    }

    const sealed = { payload, seal: digest([module, payload]) };

    await unseal(sealed, module, source, after, lookup);
    Object.assign(doc, sealed);
}
