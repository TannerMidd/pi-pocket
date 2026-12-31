/** Versioned drop-in records. Only a live route or checked tool can write, never registration or activation. */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type ConversationId, type Storage } from "@earendil-works/pi-durable";
import type {
    AdoptedRecords,
    ConversationRecords,
    ConversationWebRequest,
    RecordRecipient,
    ToolCallRef,
    WebRequest,
} from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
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
};
export type RecordBinding = RecordPolicy & {
    reader: History;
    stored?: History;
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

function encode(sets: History[]) {
    // Keep the original format for a single declaration, including the adoption bridge.
    return JSON.stringify(sets.length === 1 ? sets[0] : sets);
}

function decode(doc: unknown, module: string): History[] {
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
        binding.catalog = stored;
        binding.stored = stored.find((entry) => entry.name === binding.reader.name);
    }
}

// A fresh marker is private to this call. It cannot be mistaken for a stored malformed or empty document.
function ledgerDocument(module: string) {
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

    handle(
        module: string,
        binding: RecordBinding,
        access: (request: WebRequest | ToolCallRef, write: boolean) => ManagedAccess,
    ): ConversationRecords {
        const { reader } = binding;
        const load = randomUUID();

        return {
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

                    const { audience } = access(request, false);

                    return snapshot(
                        openRows(saved, binding.stored, full),
                        reader,
                        source,
                        load,
                        audience,
                        full,
                    );
                }),
            save: (request, expected, changes) =>
                this.#run(module, async () => {
                    const { commit, source } = access(request, true);
                    const edits = checkedChanges(changes, reader);
                    const { fresh, ledger, records, shared } = documents(module, binding);
                    const { data, full, affected } = await commit(async (tx) => {
                        access(request, true);
                        const meta = await tx.doc(ledger);
                        const full = verify(
                            binding,
                            meta.schema === fresh ? undefined : meta,
                            module,
                        );
                        const draft =
                            reader.scope === "app"
                                ? await tx.doc(shared)
                                : await tx.doc(records, source!);

                        const { audience } = access(request, true);
                        const data = openRows(
                            draft.schema === fresh ? undefined : draft,
                            binding.stored,
                            full,
                        );

                        if (expected !== revision(data, source, load, audience)) {
                            throw new HttpError(
                                409,
                                "The list or module changed. Read the records again.",
                            );
                        }

                        const affected = applyChanges(data, edits, reader, full, audience);

                        if (full.versions.length > (binding.stored?.versions.length ?? 0)) {
                            meta.schema = encode(nextCatalog(binding, full));
                        }

                        Object.assign(draft, data);

                        return { data, full, affected };
                    });

                    committed(binding, full);
                    this.#onChange?.({
                        module,
                        collection: reader.name,
                        source: reader.scope === "app" ? undefined : source,
                        users: affected,
                    });
                    const { audience } = access(request, true);

                    return snapshot(data, reader, source, load, audience, full);
                }),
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
