/** Versioned drop-in records. Only a live conversation request can write, never registration or activation. */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type ConversationId, type Storage } from "@earendil-works/pi-durable";
import type {
    AdoptedRecords,
    ConversationRecords,
    ConversationWebRequest,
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
import { compatible, exact, history, type History, SIZE } from "./record-schema.ts";
import {
    applyChanges,
    checkedChanges,
    digest,
    openRows,
    revision,
    type SavedRows,
    snapshot,
} from "./record-rows.ts";

export type RecordAccess = Pick<WebRequest, "snapshot" | "commit" | "context"> & {
    source: ConversationId;
    primary?: (value: unknown) => ReturnType<typeof primaryRows>;
};
export type RecordBinding = { reader: History; stored?: History; token?: Adoption["token"] };

// The file, not a declaration in it, determines both addresses. A different name cannot hide earlier history.
const ledgerKind = (module: string) => `pocket.record-history.${module}`;

function unavailable(): never {
    throw new HttpError(
        409,
        "web.records: cannot verify stored history. Restore compatible code or check storage.",
    );
}

function decode(doc: unknown, module: string): History {
    if (
        !exact(doc, ["schema"]) ||
        typeof doc.schema !== "string" ||
        Buffer.byteLength(doc.schema) > SIZE
    ) {
        unavailable();
    }

    try {
        const parsed = JSON.parse(doc.schema);
        const checked = history(
            parsed.name,
            parsed.versions,
            parsed.mode === "adopt" ? { module, kind: parsed.primaryKind } : undefined,
        );

        if (JSON.stringify(checked) === doc.schema) {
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
): Promise<History | undefined> {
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

export function preflight(binding: RecordBinding | undefined, stored: History | undefined): void {
    if (stored) {
        compatible(binding?.reader, stored);
    }

    if (binding) {
        binding.stored = stored;
    }
}

// A fresh marker is private to this call. It cannot be mistaken for a stored malformed or empty document.
function documents(module: string) {
    const fresh = randomUUID();
    const ledger = defineDoc({
        kind: ledgerKind(module),
        version: 1,
        scope: "session",
        initial: (): { schema: string } => ({ schema: fresh }),
        checkpointWhen: () => true,
    });
    const records = defineDoc<SavedRows>({
        kind: `pocket.record-rows.${module}`,
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
        initial: () => ({ revision: "", version: 0, schema: fresh, rows: {} }),
        checkpointWhen: () => true,
    });

    return { fresh, ledger, records };
}

/** Do not let a missing or changed ledger between load and use turn into a fresh set. */
function verify(binding: RecordBinding, doc: unknown, module: string): History {
    const stored = doc === undefined ? undefined : decode(doc, module);

    if (JSON.stringify(stored) !== JSON.stringify(binding.stored)) {
        unavailable();
    }

    return stored ? compatible(binding.reader, stored) : binding.reader;
}

export class RecordStores {
    readonly #tails = new Map<string, Promise<void>>();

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
                const { fresh, ledger } = documents(module);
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

                binding.stored = written.target;
                access(request, true);

                return written.answer;
            });

        return {
            read: (request, value) =>
                this.#run(module, async () => {
                    const { snapshot: read, source, context, primary } = access(request, false);
                    const original = primary!(value);
                    const { fresh, ledger } = documents(module);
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
        access: (request: ConversationWebRequest, write: boolean) => RecordAccess,
    ): ConversationRecords {
        const { reader } = binding;
        const load = randomUUID();

        return {
            read: (request) =>
                this.#run(module, async () => {
                    const { snapshot: read, source, context } = access(request, false);
                    const { ledger, records } = documents(module);
                    const full = verify(binding, await read(ledger, context), module);

                    access(request, false);
                    const saved = await read(records, source, context);

                    access(request, false);

                    return snapshot(openRows(saved, binding.stored, full), reader, source, load);
                }),
            save: (request, expected, changes) =>
                this.#run(module, async () => {
                    const { commit, source } = access(request, true);
                    const edits = checkedChanges(changes, reader);
                    const { fresh, ledger, records } = documents(module);
                    const { result, full } = await commit(async (tx) => {
                        access(request, true);
                        const meta = await tx.doc(ledger);
                        const full = verify(
                            binding,
                            meta.schema === fresh ? undefined : meta,
                            module,
                        );
                        const draft = await tx.doc(records, source);

                        access(request, true);
                        const data = openRows(
                            draft.schema === fresh ? undefined : draft,
                            binding.stored,
                            full,
                        );

                        if (expected !== revision(data, source, load)) {
                            throw new HttpError(
                                409,
                                "The list or module changed. Read the records again.",
                            );
                        }

                        applyChanges(data, edits, reader, full);

                        if (full.versions.length > (binding.stored?.versions.length ?? 0)) {
                            meta.schema = JSON.stringify(full);
                        }

                        const result = snapshot(data, reader, source, load);

                        Object.assign(draft, data);

                        return { result, full };
                    });

                    binding.stored = full;
                    access(request, true);

                    return result;
                }),
        };
    }
}
