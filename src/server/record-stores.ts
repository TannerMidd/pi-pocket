/** Versioned drop-in records. Only a live route or checked tool can write, never registration or activation. */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type ConversationId, type Storage } from "@earendil-works/pi-durable";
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
import { HttpError } from "./errors.ts";
import { type Access, authorizeBatch, prepareBatch } from "./record-batch.ts";
import { checkpointRecords } from "./record-checkpoint.ts";
import { inspectSharing, readAudience, saveSharing, writeSharing, type SharingContext } from "./record-sharing.ts";
import { rowId } from "./record-fields.ts";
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
    SIZE,
} from "./record-schema.ts";
import {
    applyChanges,
    type Audience,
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
    if (
        !exact(doc, ["schema"]) ||
        typeof doc.schema !== "string" ||
        Buffer.byteLength(doc.schema) > (SIZE + 1) * SETS + 1
    ) {
        unavailable();
    }

    try {
        const parsed = JSON.parse(doc.schema);
        const entries = Array.isArray(parsed) ? parsed : [parsed];

        if (!entries.length || entries.length > SETS) {
            unavailable();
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

    unavailable();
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

export class RecordStores {
    readonly #tails = new Map<string, Promise<void>>();
    readonly #onChange?: (change: RecordChange) => void;

    constructor(onChange?: (change: RecordChange) => void) {
        this.#onChange = onChange;
    }

    /** Hold through commit settlement or the synchronous activation. A cancelled waiter cannot skip its predecessor. */
    reserve(module: string) {
        const ready = this.#tails.get(module) ?? Promise.resolve();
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

    publish(change: RecordChange) {
        this.#onChange?.(change);
    }

    /** Native and module sharing both use the module fence, the same checks and post-commit publication. */
    sharing(context: SharingContext, bindings: RecordBinding[], binding?: RecordBinding) {
        const { module, access, app } = context;

        return {
            read: (row?: string) => this.#run(module, async () => {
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
            change: (revision: string, change: RecordSharingChange) => this.#run(module, async () => {
                const source = app ? undefined : access(true).source;
                const { view, users } = await saveSharing(context, revision, change);

                let first = true;

                for (const { reader } of bindings) {
                    if (reader.grants && (reader.scope === "app") === app) {
                        this.publish({ module, collection: reader.name, source, users, sharing: first });
                        first = false;
                    }
                }

                // Native spaces and a disabled module still have a live host sheet.
                if (first) {
                    this.publish({ module, collection: "", source, users, sharing: true });
                }

                access(true);
                return view;
            }),
        };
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

                    rows.set(
                        name,
                        openRows(
                            original,
                            before.find((set) => set.name === name),
                            full,
                        ),
                    );
                }

                const sharing = writes.some(({ full }) => full.grants)
                    ? await writeSharing(module, scope === undefined, tx, scope)
                    : undefined;

                authorizeBatch(bindings, entries, access);
                const results = writes.map(({ binding, full, name, expected, edits }) => {
                    const audience = { ...access(binding, true).audience, sharing };
                    const data = rows.get(name)!;

                    if (expected !== revision(data, source, binding.load!, audience)) {
                        throw new HttpError(
                            409,
                            "The list or module changed. Read the records again.",
                        );
                    }

                    const affected = applyChanges(data, edits, binding.reader, full, audience);

                    return { binding, full, name, data, affected, audience, edits };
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
                                "grant" in edit && "user" in edit && edit.access && !current.eligible?.(edit.user),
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

            for (const { name, affected } of saved) {
                this.publish({ module, collection: name, source: scope, users: affected });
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

        const sharing = (request: WebRequest) => this.sharing({
            module, app: reader.scope === "app", load: binding.load!, access: (write) => access(request, write),
        }, bindings, binding);

        return {
            sharing: {
                read: (request, row) => sharing(request).read(row),
                change: (request, revision, change) => sharing(request).change(revision, change),
            },
            read: (request) =>
                this.#run(module, async () => {
                    const { snapshot: read, source, context, authorize } = access(request, false);

                    await authorize?.();
                    const { ledger, records, shared } = documents(module, binding);
                    const full = verify(binding, await read(ledger, context), module);

                    access(request, false);
                    const saved =
                        reader.scope === "app"
                            ? await read(shared, context)
                            : await read(records, source!, context);

                    const audience = await readAudience(module, binding, () => access(request, false));

                    return snapshot(
                        openRows(saved, binding.stored, full),
                        reader,
                        source,
                        binding.load!,
                        audience,
                        full,
                    );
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
