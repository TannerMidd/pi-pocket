/** Versioned drop-in records. Only a live route or checked tool can write, never registration or activation. */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    defineDoc,
    type ConversationId,
    type DocumentReader,
    type Storage,
    type Tx,
} from "@earendil-works/pi-durable";
import type {
    AdoptedRecords,
    ConversationRecords,
    ConversationWebRequest,
    RecordBatch,
    RecordRecipient,
    RecordSnapshot,
    RecordSharingChange,
    ToolCallRef,
    WebRequest,
} from "../../types/pocket.d.ts";
import { HttpError, RefusedForGood } from "./errors.ts";
import { type Access, authorizeBatch, prepareBatch } from "./record-batch.ts";
import { checkpointRecords } from "./record-checkpoint.ts";
import {
    inspectSharing,
    readAudience,
    saveSharing,
    writeSharing,
    type SharingContext,
} from "./record-sharing.ts";
import { recordLimits, reference, rowId, validName, withV2Limits } from "./record-fields.ts";
import { nativeTree } from "./sharing-docs.ts";
import { type BaseRead, BaseTables, RecordIndexes } from "./record-index.ts";
import type { RecordChange as RecordEdit, RecordChangeSet } from "./api/records-v2.ts";
import { prepareQuery } from "./record-query.ts";
import { beforeRewrite, requireManager, requireRewrite, startRewrite } from "./record-rewrite.ts";
import {
    appendPage,
    clearStage,
    consumeStage,
    encodePage,
    planRewrite,
    rewriteSource,
    stageDraft,
} from "./record-rewrite-pages.ts";
import { bindReferences, checkReferences } from "./record-references.ts";
import {
    type Adoption,
    joinRows,
    primaryList,
    primaryRows,
    primaryToken,
    saveExtras,
    sidecar,
    type Sidecar,
} from "./record-adoption.ts";
import {
    compatible,
    exact,
    history,
    type History,
    type RecordPolicy,
    SETS,
} from "./record-schema.ts";
import {
    applyChanges,
    type Audience,
    changeSet,
    checkedChanges,
    digest,
    openRows,
    revision,
    type SavedRows,
    snapshot,
} from "./record-rows.ts";

export type RecordChange = {
    module: string;
    collection: string;
    source?: ConversationId;
    users?: ReadonlySet<string>;
    sharing?: boolean;
    /** `recordsV2`: the row ids the save changed. */
    changes?: RecordChangeSet;
};

/** What a committed save wrote to one collection: a base table splices it (`recordsV2`). */
type Written = {
    binding: RecordBinding;
    data: SavedRows;
    full: History;
    /** The stored revision the save read, or undefined for a new document. */
    before: string | undefined;
    changes: RecordChangeSet;
};

export type RecordAccess = Pick<WebRequest, "snapshot" | "commit" | "context"> & {
    source: ConversationId;
    primary?: (value: unknown) => ReturnType<typeof primaryRows>;
};
export type ManagedAccess = Omit<RecordAccess, "source"> & {
    source?: ConversationId;
    audience: Audience;
    authorize?: () => Promise<void>;
    recipients?: () => RecordRecipient[];
    directory?: () => RecordRecipient[];
    viewer?: (id: string) => boolean;
    delegate?: boolean;
};
export type RecordBinding = RecordPolicy & {
    reader: History;
    stored?: History;
    load?: string;
    targets?: RecordBinding[];
    /** All declarations of this generation share one ordered, preflighted ledger. */
    catalog?: History[];
    /**
     * A name that the manifest retires (`data.retired`, `data-web.ts`): its stored history and rows stay, with no
     * declaration. The load takes the stored history as its reader; nothing reads or writes it.
     */
    retired?: true;
    token?: Adoption["token"];
};

// One ledger per file, including every committed set. A different name cannot hide earlier history.
const ledgerKind = (module: string) => `pocket.record-history.${module}`;

function unavailable(): never {
    throw new HttpError(
        409,
        "web.records: cannot verify stored history. Restore compatible code or check storage.",
    );
}

export function encode(sets: History[]) {
    // Keep the original format for a single declaration, including the adoption bridge.
    return JSON.stringify(sets.length === 1 ? sets[0] : sets);
}

export function decode(doc: unknown, module: string): History[] {
    const sets = decoded(doc, module);

    if (sets) {
        return sets;
    }

    // Saved while `recordsV2` was on, with more than the beta 3 bounds: say so, and keep it as it is.
    if (!recordLimits().v2 && withV2Limits(() => decoded(doc, module))) {
        throw new HttpError(
            409,
            "web.records: the stored history uses the wider limits of the depth feature recordsV2. Turn it on again to use these records. They are kept.",
        );
    }

    unavailable();
}

function decoded(doc: unknown, module: string): History[] | undefined {
    if (
        !exact(doc, ["schema"]) ||
        typeof doc.schema !== "string" ||
        Buffer.byteLength(doc.schema) > (recordLimits().historyBytes + 1) * SETS + 1
    ) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(doc.schema);
        const entries = Array.isArray(parsed) ? parsed : [parsed];

        if (!entries.length || entries.length > SETS) {
            return undefined;
        }

        const checked = entries.map((entry) => {
            const adopted = entry.mode === "adopt";

            if (adopted && (entries.length > 1 || entry.scope || entry.grants)) {
                unavailable();
            }

            return history(
                entry.name,
                entry.versions,
                adopted ? { module, kind: entry.primaryKind } : undefined,
                entry,
            );
        });

        if (
            new Set(checked.map((entry) => entry.name)).size === checked.length &&
            encode(checked) === doc.schema
        ) {
            return checked;
        }
    } catch {
        // Do not quote data or raw JSON errors.
    }

    return undefined;
}

/** Runs before Harness.open too. No scan, activation write, or access to conversation values. */
export async function recordHistory(
    storage: Storage | undefined,
    module: string,
): Promise<History[] | undefined> {
    if (!storage) {
        unavailable();
    }

    const kind = ledgerKind(module);
    let record;
    let doc;

    try {
        record = await storage.findDocument(
            { kind, scope: { kind: "session" } },
            "current",
            context,
        );

        if (record === undefined) {
            return undefined;
        }

        doc = await storage.document(record.id, "current", context);
    } catch (cause) {
        // This is a load failure, not a compatibility refusal. A materializer error can quote stored bytes.
        throw new Error("web.records: could not read the stored history. Check storage.", {
            cause,
        });
    }

    if (
        doc?.version !== 1 ||
        doc.record.id !== record.id ||
        doc.record.kind !== kind ||
        doc.record.scope.kind !== "session" ||
        doc.record.key !== undefined
    ) {
        unavailable();
    }

    return decode(doc.value, module);
}

export function preflight(bindings: RecordBinding[] = [], stored: History[] = []): void {
    for (const binding of bindings) {
        const entry = binding.retired && stored.find(({ name }) => name === binding.reader.name);

        if (entry) {
            binding.reader = entry;
        }
    }

    for (const entry of stored) {
        compatible(bindings.find(({ reader }) => reader.name === entry.name)?.reader, entry);
    }

    for (const binding of bindings) {
        binding.load = randomUUID();
        binding.catalog = stored;
        binding.stored = stored.find((entry) => entry.name === binding.reader.name);
    }

    bindReferences(bindings);
}

// A fresh marker is private to this call. It cannot be mistaken for a stored malformed or empty document.
export function ledgerDocument(module: string) {
    const fresh = randomUUID();
    const ledger = defineDoc({
        kind: ledgerKind(module),
        version: 1,
        scope: "session",
        initial: (): { schema: string } => ({ schema: fresh }),
        checkpointWhen: () => true,
    });

    return { fresh, ledger };
}

export function documents(module: string, binding: Pick<RecordBinding, "catalog" | "reader">) {
    const { fresh, ledger } = ledgerDocument(module);
    const options = {
        version: 1,
        initial: (): SavedRows => ({ revision: "", version: 0, schema: fresh, rows: {} }),
        checkpointWhen: () => true,
    };
    // A legacy set is always first in the ledger, regardless of registration order.
    const { name } = binding.reader;
    const first = binding.catalog?.[0];
    const suffix = first && first.name !== name ? `.${name}` : "";
    const records = defineDoc<SavedRows>({
        ...options,
        kind: `pocket.record-rows.${module}${suffix}`,
        scope: "conversation",
        history: "latest",
        fork: "current",
    });
    const shared = defineDoc<SavedRows>({
        ...options,
        kind: `pocket.record-app.${module}.${name}`,
        scope: "session",
    });

    return { fresh, ledger, records, shared };
}

/** Do not let a missing or changed ledger between load and use turn into a fresh set. */
function verify(binding: RecordBinding, doc: unknown, module: string): History {
    const sets = doc === undefined ? [] : decode(doc, module);

    if (JSON.stringify(sets) !== JSON.stringify(binding.catalog)) {
        unavailable();
    }

    return binding.stored ? compatible(binding.reader, binding.stored) : binding.reader;
}

/** Return the ledger to commit, without changing the running copy until that commit settles. */
function nextCatalog(binding: RecordBinding, full: History): History[] {
    const sets = [...binding.catalog!];

    sets[binding.stored ? sets.indexOf(binding.stored) : sets.length] = full;

    return sets;
}

function committed(binding: RecordBinding, full: History) {
    const sets = binding.catalog!;

    sets.splice(0, sets.length, ...nextCatalog(binding, full));
    binding.stored = full;
}

/** tx.doc creates missing documents. Probe existence under the module fence, then re-open inside the transaction. */
async function existingRelatives(
    module: string,
    bindings: RecordBinding[],
    changed: ReadonlySet<string>,
    request: ManagedAccess,
) {
    const relatives: History[] = [];
    const { snapshot: read, context, source } = request;

    for (const binding of bindings) {
        const { stored } = binding;

        if (
            !stored ||
            changed.has(stored.name) ||
            !bindings.some(
                (set) =>
                    changed.has(set.reader.name) &&
                    (set.targets?.includes(binding) || binding.targets?.includes(set)),
            )
        ) {
            continue;
        }

        const { records, shared } = documents(module, binding);
        const prior =
            stored.scope === "app"
                ? await read(shared, context)
                : await read(records, source!, context);

        if (prior !== undefined) {
            relatives.push(stored);
        }
    }

    return relatives;
}

/** One source of authorized, projected rows for reads, queries and explicit owner rewrites. */
async function readPage(
    module: string,
    binding: RecordBinding,
    access: () => ManagedAccess,
    prior = false,
) {
    const { snapshot: read, source, context, authorize } = access();
    const { reader } = binding;

    if (prior) {
        requireManager(access().audience);
    }

    await authorize?.();
    const { ledger, records, shared } = documents(module, binding);
    const full = verify(binding, await read(ledger, context), module);

    access();
    const saved =
        reader.scope === "app"
            ? await read(shared, context)
            : await read(records, source!, context);
    const audience = await readAudience(module, binding, access);

    if (prior) {
        requireManager(audience);
    }

    const schema = prior ? requireRewrite(full, saved) : full;
    const data = openRows(saved, binding.stored, schema);
    const page = snapshot(data, prior ? schema : reader, source, binding.load!, audience, schema);

    return {
        page,
        version: data.version,
        prior: prior
            ? {
                  version: data.version,
                  stamp: rewriteSource(module, reader, data, source, audience),
              }
            : undefined,
    };
}

/** The physical rows of a collection and the audience of the request (`recordsV2` base tables). */
async function readBase(
    module: string,
    binding: RecordBinding,
    access: () => ManagedAccess,
): Promise<BaseRead> {
    const { snapshot: read, source, context, authorize } = access();

    await authorize?.();
    const { ledger, records, shared } = documents(module, binding);
    const full = verify(binding, await read(ledger, context), module);

    access();
    const saved =
        binding.reader.scope === "app"
            ? await read(shared, context)
            : await read(records, source!, context);
    const audience = await readAudience(module, binding, access);

    return { data: openRows(saved, binding.stored, full), full, audience };
}

export class RecordStores {
    readonly #tails = new Map<string, Promise<void>>();
    readonly #indexes = new RecordIndexes();
    readonly #tables = new BaseTables();
    readonly #onChange?: (change: RecordChange) => void;
    readonly #bindings: (module: string) => RecordBinding[];

    constructor(
        onChange?: (change: RecordChange) => void,
        bindings: (module: string) => RecordBinding[] = () => [],
    ) {
        this.#onChange = onChange;
        this.#bindings = bindings;
    }

    /** Drop what a write outside a save can change, with no event (`recordApplyChangesExecutor`). */
    dropCached(change: RecordChange) {
        this.#indexes.invalidate(change.module, change);
        this.#tables.invalidate(change.module, change);
    }

    /**
     * Under the module fence, drop affected projections before notifying any listener. With `written` (`recordsV2`),
     * splice the save into its cached base table instead of dropping it.
     */
    publish(change: RecordChange, written?: Written) {
        this.#indexes.invalidate(change.module, change);

        if (written) {
            this.#tables.apply(
                change.module,
                written.binding,
                change.source,
                written,
                written.changes,
            );
        } else {
            this.#tables.invalidate(change.module, change);
        }

        this.#onChange?.(change);
    }

    /** Hold through commit settlement or the synchronous activation. A cancelled waiter cannot skip its predecessor. */
    reserve(module: string) {
        // A native edit can change any bound module's audience, including a cached query. A native
        // turn waits for all earlier readers; later module turns wait for its invalidations. Ordinary
        // modules still run independently. The turn is reserved synchronously, before any await.
        const ready =
            module === nativeTree
                ? Promise.all(this.#tails.values()).then(() => {})
                : Promise.all([this.#tails.get(module), this.#tails.get(nativeTree)]).then(
                      () => {},
                  );
        const { promise, resolve } = Promise.withResolvers<void>();
        const end = ready.then(() => promise);

        this.#tails.set(module, end);
        void end.then(() => {
            if (this.#tails.get(module) === end) {
                this.#tails.delete(module);
            }
        });

        return { ready, release: resolve };
    }

    async #run<T>(module: string, run: () => Promise<T>): Promise<T> {
        const turn = this.reserve(module);

        try {
            await turn.ready;

            return await run();
        } catch (error) {
            if (error instanceof HttpError) {
                throw error;
            }

            // Untyped Durable version/semantics failures and storage errors are never empty data or a retry.
            throw new Error(
                "Could not access the module's records. Check the stored format and storage.",
            );
        } finally {
            turn.release();
        }
    }

    adopt(
        module: string,
        binding: Adoption & RecordBinding,
        access: (request: ConversationWebRequest, write: boolean) => RecordAccess,
    ): AdoptedRecords<{ rows: { id: string }[] }> {
        const { reader } = binding;
        const load = randomUUID();
        const token = (
            source: ConversationId,
            absent: boolean,
            fingerprint: string,
            saved?: Readonly<Sidecar>,
        ) =>
            digest([
                load,
                source,
                absent,
                fingerprint,
                saved && [
                    saved.revision,
                    saved.version,
                    saved.schema,
                    saved.primaryFingerprint,
                    saved.extras,
                ],
            ]);
        const result = (data: SavedRows, source: ConversationId, revision: string) => ({
            rows: snapshot(data, reader, source, load).rows,
            revision,
        });
        const write = (
            request: ConversationWebRequest,
            value: unknown,
            expected: string,
            action: { changes: unknown } | { reconcile: true },
        ) =>
            this.#run(module, async () => {
                const { commit, source, primary } = access(request, true);
                const before = primary!(value);
                const absent = value === undefined;
                const edits =
                    "changes" in action ? checkedChanges(action.changes, reader) : undefined;
                const { fresh, ledger } = ledgerDocument(module);
                const extra = sidecar(module, fresh);
                const written = await commit(async (tx) => {
                    access(request, true);
                    const meta = await tx.doc(ledger);
                    const full = verify(binding, meta.schema === fresh ? undefined : meta, module);
                    const companion = await tx.doc(extra, source);
                    const saved = companion.schema === fresh ? undefined : companion;
                    const draft = await tx.doc(primaryToken(binding), source);

                    access(request, true);
                    const current = primaryRows(draft, reader);
                    // Reconciliation repairs the link at K, never commits a new declaration.
                    const target = edits ? full : (binding.stored ?? full);
                    const { merged, drift } = joinRows(
                        current,
                        absent,
                        saved,
                        binding.stored,
                        target,
                    );

                    if (
                        before.fingerprint !== current.fingerprint ||
                        expected !== token(source, absent, current.fingerprint, saved) ||
                        drift !== !edits
                    ) {
                        throw new HttpError(
                            409,
                            "The list or module changed. Review the records again.",
                        );
                    }

                    if (edits) {
                        applyChanges(merged, edits, reader, full);
                    }

                    const list = primaryList(merged.rows, reader);
                    const fingerprint = digest(list);
                    const next = saveExtras(merged, target, fingerprint);
                    const projected = joinRows(
                        primaryRows(list, reader),
                        false,
                        next,
                        target,
                        full,
                    ).merged;
                    const answer = result(
                        projected,
                        source,
                        token(source, false, fingerprint, next),
                    );

                    if (edits && current.fingerprint !== fingerprint) {
                        draft.rows = list.rows;
                    }

                    Object.assign(companion, next);

                    if (target.versions.length > (binding.stored?.versions.length ?? 0)) {
                        meta.schema = JSON.stringify(target);
                    }

                    return { answer, target };
                });

                committed(binding, written.target);
                access(request, true);

                return written.answer;
            });

        return {
            read: (request, value) =>
                this.#run(module, async () => {
                    const { snapshot: read, source, context, primary } = access(request, false);
                    const original = primary!(value);
                    const { fresh, ledger } = ledgerDocument(module);
                    const full = verify(binding, await read(ledger, context), module);

                    access(request, false);
                    const saved = await read(sidecar(module, fresh), source, context);

                    access(request, false);
                    const absent = value === undefined;
                    const { merged, drift } = joinRows(
                        original,
                        absent,
                        saved,
                        binding.stored,
                        full,
                    );
                    const revision = token(source, absent, original.fingerprint, saved);

                    return drift ? { drift: revision } : result(merged, source, revision);
                }),
            save: (request, value, expected, changes) =>
                write(request, value, expected, { changes }),
            reconcile: (request, value, expected) =>
                write(request, value, expected, { reconcile: true }),
        };
    }

    /** Under the same module fence as row writes. A removed group or place cannot strand a live row. */
    async #checkRemoval(
        { module, app, access }: SharingContext,
        bindings: RecordBinding[],
        id: string,
    ) {
        const { audience, snapshot: read, context, source } = access(true);

        if (!audience.manage) {
            throw new HttpError(403, "Only the owner can remove a group or place.");
        }

        if (module !== nativeTree && !bindings.length) {
            throw new HttpError(409, "Enable the module to check for records that use this item.");
        }

        for (const binding of bindings) {
            if (!binding.stored?.grants || (binding.reader.scope === "app") !== app) {
                continue;
            }

            const { records, shared } = documents(module, binding);
            const rows = app ? await read(shared, context) : await read(records, source!, context);

            if (
                Object.values(rows?.grants ?? {}).some(
                    (row) => row.place === id || row.groups?.[id],
                )
            ) {
                throw new HttpError(
                    409,
                    `Move the records or remove the group grant in “${binding.reader.name}” first.`,
                );
            }
        }
    }

    /** Native and module sharing both use the module fence, the same checks and post-commit publication. */
    sharing(context: SharingContext, bindings: RecordBinding[], binding?: RecordBinding) {
        const { module, access, app } = context;

        return {
            read: (row?: string) =>
                this.#run(module, async () => {
                    if (row === undefined) {
                        return inspectSharing(context);
                    }

                    const { snapshot: read, context: ctx, source, audience } = access(false);

                    if (!binding || !audience.manage || !rowId(row) || !binding.reader.grants) {
                        throw new HttpError(403, "This call cannot inspect a record.");
                    }

                    const { ledger, records, shared } = documents(module, binding);
                    const full = verify(binding, await read(ledger, ctx), module);
                    const data = app ? await read(shared, ctx) : await read(records, source!, ctx);
                    const grants = openRows(data, binding.stored, full).grants?.[row];

                    if (!grants) {
                        throw new HttpError(404, "No such record.");
                    }

                    return inspectSharing(context, { id: row, grants });
                }),
            change: (revision: string, change: RecordSharingChange) =>
                this.#run(module, async () => {
                    const source = app ? undefined : access(true).source;
                    const command: unknown = structuredClone(change);

                    if (exact(command, ["remove"]) && rowId(command.remove)) {
                        await this.#checkRemoval(context, bindings, command.remove);
                    }

                    const { view, users, bound } = await saveSharing(context, revision, command);
                    const notify = new Set(users);

                    // Only the native edit has dependents. Include a lost reader even if the native
                    // place itself was not visible. One payload-free roster notification per person.
                    bound.set(module, users);

                    for (const [name, affected] of bound) {
                        const sets = name === module ? bindings : this.#bindings(name);

                        this.#indexes.invalidate(name);
                        this.#tables.invalidate(name);
                        affected.forEach((id) => notify.add(id));

                        for (const { reader } of sets) {
                            if (reader.grants && (reader.scope === "app") === app) {
                                this.#onChange?.({
                                    module: name,
                                    collection: reader.name,
                                    source,
                                    users: affected,
                                });
                            }
                        }
                    }

                    this.#onChange?.({
                        module,
                        collection: "",
                        source,
                        users: notify,
                        sharing: true,
                    });

                    access(true);

                    return view;
                }),
        };
    }

    /**
     * Stores the history of `names` that has none yet, with no row (`web.data`, `data-web.ts`): a host intent
     * (`record.applyChanges`) changes only a collection whose history is stored, so that recovery needs no module code.
     * The same fence, ledger check and access as a save.
     */
    commitHistory(
        module: string,
        bindings: RecordBinding[],
        names: readonly string[],
        access: Access,
    ): Promise<void> {
        return this.#run(module, async () => {
            const targets = bindings.filter(
                (binding) => names.includes(binding.reader.name) && binding.stored === undefined,
            );

            if (targets.length === 0) {
                return;
            }

            const first = targets[0]!;
            const { commit } = access(first, true);
            const before = first.catalog!;
            const after = [...before, ...targets.map((binding) => binding.reader)];
            const { fresh, ledger } = ledgerDocument(module);

            await commit(async (tx) => {
                const meta = await tx.doc(ledger);

                verify(first, meta.schema === fresh ? undefined : meta, module);
                meta.schema = encode(after);
            });

            before.splice(0, before.length, ...after);

            for (const binding of targets) {
                binding.stored = binding.reader;
            }
        });
    }

    /** Single saves and batches use the same fence, ledger, access checks, transaction and events. */
    save(
        module: string,
        bindings: RecordBinding[],
        batch: RecordBatch,
        access: Access,
        single = false,
    ): Promise<Record<string, RecordSnapshot>> {
        return this.#run(module, async () => {
            const entries = prepareBatch(bindings, batch, access, single);

            authorizeBatch(bindings, entries, access);
            const first = entries[0]!.binding;
            const request = access(first, true);
            const { source, commit } = request;
            const scope = first.reader.scope === "app" ? undefined : source;
            const changed = new Set(entries.map(({ name }) => name));
            const before = first.catalog!;
            const after = [...before];

            // Pick the legacy (unsuffixed) document exactly once, including on a first multi-set save.
            const writes = entries.map((entry) => {
                const { binding } = entry;
                const full = binding.stored
                    ? compatible(binding.reader, binding.stored)
                    : binding.reader;

                after[binding.stored ? after.indexOf(binding.stored) : after.length] = full;

                return { ...entry, full };
            });
            const relatives = await existingRelatives(module, bindings, changed, request);
            const { fresh, ledger } = ledgerDocument(module);
            const saved = await commit(async (tx) => {
                const meta = await tx.doc(ledger);

                verify(first, meta.schema === fresh ? undefined : meta, module);
                const rows = new Map<string, SavedRows>();
                const originals = new Map<string, Readonly<SavedRows> | undefined>();
                const drafts = new Map<string, SavedRows>();

                for (const full of [...writes.map((item) => item.full), ...relatives]) {
                    const name = full.name;
                    const docs = documents(module, { reader: full, catalog: after });
                    const draft =
                        scope === undefined
                            ? await tx.doc(docs.shared)
                            : await tx.doc(docs.records, scope);
                    const original = draft.schema === docs.fresh ? undefined : draft;

                    if (changed.has(name)) {
                        originals.set(name, original);
                        drafts.set(name, draft);
                    } else if (!original) {
                        unavailable();
                    }

                    const write = writes.find((entry) => entry.name === name);
                    const schema = write?.rewrite
                        ? requireRewrite(full, original)
                        : write
                          ? full
                          : beforeRewrite(full, original);

                    rows.set(
                        name,
                        openRows(
                            original,
                            before.find((set) => set.name === name),
                            schema,
                        ),
                    );
                }

                const sharing = writes.some(({ full }) => full.grants)
                    ? await writeSharing(module, scope === undefined, tx, scope)
                    : undefined;

                // Resolve only host-issued tokens, never a document or staged rows from the caller.
                for (const write of writes) {
                    if (!write.rewrite) {
                        continue;
                    }

                    const stage = await stageDraft(tx, module, write.full, source);
                    const audience = {
                        ...access(write.binding, true).audience,
                        sharing: write.full.grants ? sharing : undefined,
                    };
                    const data = rows.get(write.name)!;
                    const origin = rewriteSource(module, write.full, data, source, audience);

                    if (write.staged) {
                        write.edits = consumeStage(
                            stage,
                            write.staged,
                            origin,
                            write.full,
                            Object.keys(data.rows).length,
                        );
                    } else if (stage.token) {
                        // A successful one-shot rewrite supersedes any staged alternative. Recovery
                        // must not revive those pages even if it restores the exact original rows.
                        clearStage(stage, stage.token);
                    }
                }

                authorizeBatch(bindings, entries, access);
                const results = writes.map(({ binding, full, name, expected, edits, rewrite }) => {
                    const audience = { ...access(binding, true).audience, sharing };
                    const data = rows.get(name)!;

                    if (expected !== revision(data, source, binding.load!, audience)) {
                        throw new HttpError(
                            409,
                            "The list or module changed. Read the records again.",
                        );
                    }

                    if (rewrite) {
                        if (full.versions.length !== binding.reader.versions.length) {
                            throw new HttpError(
                                409,
                                "Restore the latest schema before rewriting records.",
                            );
                        }

                        startRewrite(data, full, edits);
                    }

                    const changes = recordLimits().v2 ? changeSet() : undefined;
                    const affected = applyChanges(
                        data,
                        edits,
                        binding.reader,
                        full,
                        audience,
                        changes,
                    );

                    const prior = originals.get(name)?.revision;

                    return {
                        binding,
                        full,
                        name,
                        data,
                        affected,
                        audience,
                        edits,
                        changes,
                        rewrite,
                        prior,
                    };
                });

                checkReferences(after, rows, results);
                await checkpointRecords(
                    tx,
                    module,
                    scope,
                    before,
                    after,
                    originals,
                    bindings.map(({ reader }) => reader),
                );
                authorizeBatch(bindings, entries, access);

                for (const { binding, name, data, audience, edits } of results) {
                    const current = { ...access(binding, true).audience, sharing };

                    if (
                        JSON.stringify(current) !== JSON.stringify(audience) ||
                        edits.some(
                            (edit) =>
                                "grant" in edit &&
                                "user" in edit &&
                                edit.access &&
                                !current.eligible?.(edit.user),
                        )
                    ) {
                        throw new HttpError(403, "This call cannot use these records.");
                    }

                    Object.assign(drafts.get(name)!, data);
                }

                if (writes.some(({ binding, full }) => full !== binding.stored)) {
                    meta.schema = encode(after);
                }

                return results;
            });

            before.splice(0, before.length, ...after);

            for (const { binding, full } of saved) {
                binding.stored = full;
            }

            for (const { binding, name, data, full, affected, changes, rewrite, prior } of saved) {
                const written =
                    changes && !rewrite
                        ? {
                              binding,
                              data,
                              full,
                              before: prior,
                              changes,
                          }
                        : undefined;

                this.publish(
                    {
                        module,
                        collection: name,
                        source: scope,
                        users: affected,
                        ...(changes ? { changes } : {}),
                    },
                    written,
                );
            }

            return Object.fromEntries(
                saved.map(({ name, binding, data, full, audience }) => [
                    name,
                    snapshot(
                        data,
                        binding.reader,
                        source,
                        binding.load!,
                        { ...access(binding, true).audience, sharing: audience.sharing },
                        full,
                    ),
                ]),
            );
        });
    }

    handle(
        module: string,
        bindings: RecordBinding[],
        binding: RecordBinding,
        authorizeRequest: (
            request: WebRequest | ToolCallRef,
            binding: RecordBinding,
            write: boolean,
        ) => ManagedAccess,
    ): ConversationRecords {
        const { reader } = binding;
        const access = (request: WebRequest | ToolCallRef, write: boolean) =>
            authorizeRequest(request, binding, write);

        const sharing = (request: WebRequest) =>
            this.sharing(
                {
                    module,
                    app: reader.scope === "app",
                    load: binding.load!,
                    access: (write) => access(request, write),
                },
                bindings,
                binding,
            );

        return {
            sharing: {
                read: (request, row) => sharing(request).read(row),
                change: (request, revision, change) => sharing(request).change(revision, change),
            },
            read: (request) =>
                this.#run(
                    module,
                    async () =>
                        (await readPage(module, binding, () => access(request, false))).page,
                ),
            query: (request, input) =>
                this.#run(module, async () => {
                    access(request, false);
                    const prepared = prepareQuery(binding, input);
                    const { target, execute } = prepared;
                    const v2 = recordLimits().v2;

                    const open = (set: RecordBinding) => {
                        const check = () => authorizeRequest(request, set, false);

                        return v2
                            ? this.#tables.open(
                                  module,
                                  set,
                                  check,
                                  () => readBase(module, set, check),
                                  () => readAudience(module, set, check),
                              )
                            : this.#indexes.open(
                                  module,
                                  set,
                                  check,
                                  async () => (await readPage(module, set, check)).page,
                              );
                    };

                    const root = await open(binding);
                    const linked = target && (target === binding ? root : await open(target));
                    const opened = new Map([[binding, root]]);

                    if (linked) {
                        opened.set(target!, linked);
                    }

                    for (const set of prepared.bindings) {
                        if (!opened.has(set)) {
                            opened.set(set, await open(set));
                        }
                    }

                    if (prepared.index && "ensure" in root.index) {
                        await root.index.ensure(prepared.index.name, prepared.index.keys);
                    }

                    // Request rights or the live tool audience can change during the later reads.
                    for (const each of opened.values()) {
                        each.recheck();
                    }

                    return execute(
                        root.index,
                        linked?.index,
                        new Map([...opened].map(([set, each]) => [set, each.index])),
                    );
                }),
            prior: (request) =>
                this.#run(module, async () => {
                    const { page, version } = await readPage(
                        module,
                        binding,
                        () => access(request, false),
                        true,
                    );

                    return { ...page, version };
                }),
            rewritePage: async (request, options, compute) => {
                const manager = () => {
                    const live = access(request, true);

                    requireManager(live.audience);

                    return live;
                };

                const plan = await this.#run(module, async () => {
                    const { index } = await this.#indexes.open(
                        module,
                        binding,
                        manager,
                        async () => {
                            const { page, prior } = await readPage(module, binding, manager, true);

                            return { ...page, prior };
                        },
                        true,
                    );

                    return planRewrite(module, reader, manager, index.page, options);
                });

                if (plan.ready) {
                    return plan.result;
                }

                // No extension code runs on a draft or under the module fence. A rejected computation
                // leaves the preceding page intact and can never expose part of the replacement.
                const output = await compute(structuredClone(plan.input));
                const encoded = encodePage(plan, output, reader);

                return this.#run(module, async () => {
                    const { commit, source } = manager();
                    const { ledger, shared, records } = documents(module, binding);
                    const app = reader.scope === "app";

                    return commit(async (tx) => {
                        const full = verify(binding, await tx.doc(ledger), module);
                        const data = app ? await tx.doc(shared) : await tx.doc(records, source!);
                        const sharing = reader.grants
                            ? await writeSharing(module, app, tx, source)
                            : undefined;
                        const stage = await stageDraft(tx, module, reader, source);
                        const audience = { ...manager().audience, sharing };

                        requireRewrite(full, data);
                        const origin = rewriteSource(module, full, data, source, audience);

                        return appendPage(stage, plan, encoded, origin, reader);
                    });
                });
            },
            discardRewrite: (request, token) =>
                this.#run(module, async () => {
                    const { commit, source, audience } = access(request, true);

                    requireManager(audience);
                    await commit(async (tx) => {
                        const stage = await stageDraft(tx, module, reader, source);

                        requireManager(access(request, true).audience);
                        clearStage(stage, token);
                    });
                }),
            save: async (request, revision, changes) => {
                const pages = await this.save(
                    module,
                    bindings,
                    { [reader.name]: { revision, changes } },
                    (set, write) => authorizeRequest(request, set, write),
                    true,
                );

                return pages[reader.name]!;
            },
            recipients: async (request) => {
                const { recipients } = access(request, false);

                if (!recipients) {
                    throw new HttpError(403, "This call cannot use these records.");
                }

                return recipients();
            },
        };
    }
}

/** The host-declared Durable op that applies record changes (Track 2's `DurableIntentOp`). */
export type RecordIntent = {
    readonly kind: "record.applyChanges";
    readonly collection: string;
    readonly conversationId?: number;
    readonly changes: readonly RecordEdit[];
};

/** Track 2's `DurableIntentExecutor` (`owned-store-intents.ts`), by shape, with `committed` added. */
export interface RecordIntentExecutor {
    check(module: string, op: { readonly kind: string }): void;
    precheck(
        harness: Pick<DocumentReader, "snapshot"> & {
            conversation(id: ConversationId, ctx: typeof context): Promise<unknown>;
        },
        module: string,
        op: { readonly kind: string },
    ): Promise<void>;
    apply(tx: Tx, module: string, op: { readonly kind: string }): Promise<void>;
    /** After the commit of `apply` settled: drop cached views and tell live watches. */
    committed(module: string, op: { readonly kind: string }): void;
}

/** The op does not fit its collection's stored history: no retry can apply it (the intent is quarantined). */
const intentRefused = (message: string) =>
    new RefusedForGood(409, `record.applyChanges: ${message}`);

/** A conversation that is gone (or never was) never comes back: no retry can apply the op. */
const conversationGone = (id: number) =>
    new RefusedForGood(404, `record.applyChanges: conversation ${id} does not exist.`);

/**
 * Runs a check of the op's changes against its collection, or their application: a 4xx there (a row that is gone, a
 * change the history refuses) holds for good. What it cannot verify now (storage, `recordsV2` off) is left as it is.
 */
function forGood<T>(check: () => T): T {
    try {
        return check();
    } catch (error) {
        if (
            error instanceof HttpError &&
            !(error instanceof RefusedForGood) &&
            error.status >= 400 &&
            error.status < 500
        ) {
            throw new RefusedForGood(error.status, error.message);
        }

        throw error;
    }
}

/**
 * The stored history of the op's collection, and refusals of what a host op cannot decide alone: a protected collection
 * needs an actor for its sharing, and a link needs the rows of another collection, which a transaction cannot read
 * without making the document.
 */
function intentSet(sets: History[], op: RecordIntent) {
    const set = sets.find((entry) => entry.name === op.collection);

    if (!set || set.mode === "adopt") {
        throw intentRefused("the collection has no stored records history.");
    }

    if ((set.scope === "app") !== (op.conversationId === undefined)) {
        throw intentRefused("give a conversationId only for a conversation collection.");
    }

    if (set.grants) {
        throw intentRefused("a collection with item grants needs a person's request.");
    }

    const linked = (entry: History) =>
        entry.versions.flatMap((step) => Object.values(step.fields).map(reference));

    if (
        linked(set).some(Boolean) ||
        sets.some((entry) => entry !== set && linked(entry).includes(set.name))
    ) {
        throw intentRefused("a collection with links needs a person's request.");
    }

    return set;
}

function intentEdits(set: History, op: RecordIntent) {
    const edits = forGood(() => checkedChanges(op.changes, set));

    if (edits.some((edit) => !("add" in edit || "replace" in edit || "remove" in edit))) {
        throw intentRefused("only add, replace and remove changes.");
    }

    return edits;
}

function asIntent(op: { readonly kind: string }): RecordIntent {
    const intent = op as RecordIntent;

    if (
        intent.kind !== "record.applyChanges" ||
        !validName(intent.collection) ||
        (intent.conversationId !== undefined &&
            (!Number.isSafeInteger(intent.conversationId) || intent.conversationId <= 0)) ||
        !Array.isArray(intent.changes)
    ) {
        throw new RefusedForGood(400, "Check the record.applyChanges op.");
    }

    return intent;
}

/**
 * The host executor of `record.applyChanges` (`ops.register("record.applyChanges", recordApplyChangesExecutor(stores))`).
 * It applies add, replace and remove changes of one plain collection in the ledger's Durable transaction, against the
 * stored history only: no module code runs, and the module may be off (recovery).
 */
export function recordApplyChangesExecutor(stores: RecordStores): RecordIntentExecutor {
    const change = (module: string, op: RecordIntent): RecordChange => ({
        module,
        collection: op.collection,
        ...(op.conversationId === undefined
            ? {}
            : { source: op.conversationId as unknown as ConversationId }),
    });

    return {
        check(_module, op) {
            asIntent(op);
        },
        async precheck(harness, module, op) {
            const intent = asIntent(op);
            const { ledger } = ledgerDocument(module);
            const doc = await harness.snapshot(ledger, context);

            if (doc === undefined) {
                throw intentRefused("the module has no stored records.");
            }

            intentEdits(intentSet(decode(doc, module), intent), intent);

            const id = intent.conversationId;

            if (
                id !== undefined &&
                (await harness.conversation(id as unknown as ConversationId, context)) === undefined
            ) {
                throw conversationGone(id);
            }
        },
        async apply(tx, module, op) {
            const intent = asIntent(op);
            const { fresh, ledger } = ledgerDocument(module);
            const meta = await tx.doc(ledger);

            if (meta.schema === fresh) {
                throw intentRefused("the module has no stored records.");
            }

            const sets = decode(meta, module);
            const set = intentSet(sets, intent);
            const edits = intentEdits(set, intent);
            const docs = documents(module, { reader: set, catalog: sets });

            // Before the conversation's document, which rejects a missing conversation with a plain error.
            if (
                intent.conversationId !== undefined &&
                (await tx.conversation(intent.conversationId as unknown as ConversationId)) ===
                    undefined
            ) {
                throw conversationGone(intent.conversationId);
            }

            const draft =
                intent.conversationId === undefined
                    ? await tx.doc(docs.shared)
                    : await tx.doc(
                          docs.records,
                          intent.conversationId as unknown as ConversationId,
                      );
            const data = openRows(draft.schema === docs.fresh ? undefined : draft, set, set);

            forGood(() => applyChanges(data, edits, set, set));
            Object.assign(draft, data);
            stores.dropCached(change(module, intent));
        },
        committed(module, op) {
            stores.publish(change(module, asIntent(op)));
        },
    };
}
