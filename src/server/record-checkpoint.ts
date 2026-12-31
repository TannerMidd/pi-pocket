/** A single recovery generation per managed module and scope, saved with the first incompatible write. */
import { randomUUID } from "node:crypto";
import { defineDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { HttpError } from "./errors.ts";
import {
    BYTES,
    LARGE_BYTES,
    digest,
    openRows,
    rowId,
    stamp,
    type SavedRows,
} from "./record-rows.ts";
import { exact, type History, large, SETS } from "./record-schema.ts";

// Store detached JSON, not a proxy to the live document that this transaction is about to change.
function budget(catalog: readonly History[], source?: ConversationId) {
    const extended = catalog.some(
        (set) => (set.scope === "app") === (source === undefined) && large(set),
    );

    return 2 * (extended ? LARGE_BYTES : BYTES);
}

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
    targets?: string[]; // Last refusal in each declared history in this scope. Absent on older points.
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
        Buffer.byteLength(doc.payload) > budget(catalog, source) ||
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
        !exact(point, [
            "generation",
            "at",
            "origin",
            "entries",
            ...(point?.targets === undefined ? [] : ["targets"]),
        ]) ||
        (point.targets !== undefined &&
            (!Array.isArray(point.targets) ||
                !point.targets.length ||
                point.targets.length > SETS ||
                point.targets.some(
                    (value) => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value),
                ) ||
                new Set(point.targets).size !== point.targets.length)) ||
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

        const target = refusal(set, original?.version, after);

        if (target) {
            if (point.targets && !point.targets.includes(target)) {
                unsafe();
            }

            incompatible = true;
        }
    }

    if (!incompatible) {
        unsafe();
    }

    return point;
}

// A first write in an empty scope crosses every refusal. Project steps after the last refusal,
// declaration order, reloads and other scopes must not split one upgrade into separate points.
function refusal(set: History, from = 1, end = set.versions.length) {
    const last = set.versions.slice(from, end).findLast((step) => step.earlier === "refuse");

    return last && stamp(set, last.version);
}

function sameUpgrade(point: Checkpoint, crossed: string[], scoped: History[]) {
    const { targets } = point;

    if (targets) {
        return crossed.every((target) => targets.includes(target));
    }

    // Older points lack targets. Keep them unless an included history has a newer refusal.
    return point.entries.every(({ name, after }) => {
        const set = scoped.find((each) => each.name === name);

        return set && !refusal(set, after);
    });
}

/** Called once per save, after validation, while all the originals still refer to the pre-write drafts. */
export async function checkpointRecords(
    tx: Tx,
    module: string,
    source: ConversationId | undefined,
    before: readonly History[],
    after: readonly History[],
    originals: ReadonlyMap<string, Readonly<SavedRows> | undefined>,
    declarations: readonly History[],
) {
    const entries: Entry[] = [];
    const crossed: string[] = [];

    for (const [name, original] of originals) {
        const set = after.find((each) => each.name === name);
        const prior = before.find((each) => each.name === name);

        if (!set || set.mode || (set.scope === "app") !== (source === undefined)) {
            unsafe();
        }

        const target = refusal(set, original?.version);

        if (target) {
            crossed.push(target);
        }

        entries.push({
            name,
            before: prior?.versions.length ?? 0,
            after: set.versions.length,
            schema: stamp(set, set.versions.length),
            original: original ?? null,
        });
    }

    if (!crossed.length) {
        return;
    }

    const { fresh, records, shared } = checkpointDocuments(module);
    const doc = source === undefined ? await tx.doc(shared) : await tx.doc(records, source);
    const lookup: Tx["conversation"] = (id) => tx.conversation(id);
    const previous =
        doc.seal === fresh ? undefined : await unseal(doc, module, source, before, lookup);
    // The ledger alone omits uncommitted siblings. Remember their declared targets at the first
    // crossing, but never bind a history until its own save. A new target starts the next generation.
    const scoped = declarations.filter((set) => (set.scope === "app") === (source === undefined));
    const prior = previous && sameUpgrade(previous, crossed, scoped) ? previous : undefined;
    const first = prior?.entries ?? [];
    const payload = JSON.stringify({
        generation: prior?.generation ?? randomUUID(),
        at: prior?.at ?? Date.now(),
        origin: source === undefined ? null : Number(source),
        targets: prior?.targets ?? scoped.flatMap((set) => refusal(set) ?? []),
        entries: [
            ...first,
            ...entries.filter(({ name }) => !first.some((item) => item.name === name)),
        ],
    } satisfies Checkpoint);

    const limit = budget(after, source);

    if (Buffer.byteLength(payload) > limit) {
        throw new HttpError(
            409,
            `The record recovery point exceeds ${limit / 1024 ** 2} MiB. Nothing was saved.`,
        );
    }

    const sealed = { payload, seal: digest([module, payload]) };

    await unseal(sealed, module, source, after, lookup);
    Object.assign(doc, sealed);
}
