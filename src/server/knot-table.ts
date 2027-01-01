/**
 * A host table of the records tier (`KnotTableDoc`, `docs.ts`): 1 Durable document of rows, and its indexes in memory.
 * Each commit that changes rows stamps a new `revision` and notes which rows it changed, so a read after it updates only
 * those rows of the indexes. A document that changed in another way (an unknown revision) is indexed again in full.
 * An index narrows the work of a query; it never grants access.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SessionDocToken } from "@earendil-works/pi-durable";
import type { KnotTableDoc, KnotTableRow } from "./docs.ts";

const context = BACKGROUND_CONTEXT;
/** The revisions whose changed rows are kept: enough for the commits between 2 reads. */
const LOG_SIZE = 4096;
const NONE: ReadonlySet<string> = new Set();

type Reader = {
    snapshot(
        token: SessionDocToken<KnotTableDoc>,
        context: typeof BACKGROUND_CONTEXT,
    ): Promise<unknown>;
};

/** What 1 index reads from a row: a key, or none (the row is not in that index). */
export type IndexKey<F> = (row: F) => string | undefined;

/** The bytes that a row takes in the table's document: its key and its fields as JSON. */
export const rowBytes = (id: string, row: unknown) =>
    Buffer.byteLength(id) + Buffer.byteLength(JSON.stringify(row)) + 4;

export class HostTable<F extends KnotTableRow> {
    readonly doc: SessionDocToken<KnotTableDoc<F>>;
    readonly #keys: Readonly<Record<string, IndexKey<F>>>;
    readonly #indexes = new Map<string, Map<string, Set<string>>>();
    readonly #log = new Map<string, { prev: string; ids: readonly string[] }>();
    readonly #sizes = new Map<string, number>();
    #value: unknown;
    #rows: Readonly<Record<string, F>> = {};
    #revision = "";
    #bytes = 0;
    /** How many rows the last full indexing read: a test sees that a read after a known commit reads only its rows. */
    fullReads = 0;

    constructor(
        doc: SessionDocToken<KnotTableDoc<F>>,
        keys: Readonly<Record<string, IndexKey<F>>>,
    ) {
        this.doc = doc;
        this.#keys = keys;

        for (const name of Object.keys(keys)) {
            this.#indexes.set(name, new Map());
        }
    }

    /** Brings the indexes to the committed document. */
    async sync(harness: Reader): Promise<void> {
        this.adopt(
            (await harness.snapshot(
                this.doc as unknown as SessionDocToken<KnotTableDoc>,
                context,
            )) as KnotTableDoc<F> | undefined,
        );
    }

    /** Brings the indexes to `value`, a committed document (or none). */
    adopt(value: Readonly<KnotTableDoc<F>> | undefined): void {
        if (value === this.#value && value !== undefined) {
            return;
        }

        const rows = value?.rows ?? {};
        const revision = value?.revision ?? "";
        const changed = this.#changedSince(revision);

        if (changed === undefined || (revision === this.#revision && rows !== this.#rows)) {
            this.#rebuild(rows);
        } else {
            for (const id of changed) {
                this.#reindex(
                    id,
                    Object.hasOwn(this.#rows, id) ? this.#rows[id] : undefined,
                    Object.hasOwn(rows, id) ? rows[id] : undefined,
                );
            }
        }

        this.#value = value;
        this.#rows = rows;
        this.#revision = revision;
    }

    /** The rows that the commits after the indexed revision changed; undefined when a commit is not known. */
    #changedSince(revision: string): Set<string> | undefined {
        const ids = new Set<string>();
        let at = revision;

        for (let step = 0; at !== this.#revision; step++) {
            const entry = this.#log.get(at);

            if (entry === undefined || step > LOG_SIZE) {
                return undefined;
            }

            entry.ids.forEach((id) => ids.add(id));
            at = entry.prev;
        }

        return ids;
    }

    #rebuild(rows: Readonly<Record<string, F>>): void {
        for (const index of this.#indexes.values()) {
            index.clear();
        }

        this.#sizes.clear();
        this.#bytes = 0;
        this.fullReads = 0;

        for (const id of Object.keys(rows)) {
            this.fullReads++;
            this.#reindex(id, undefined, rows[id]);
        }
    }

    #reindex(id: string, before: F | undefined, after: F | undefined): void {
        for (const [name, key] of Object.entries(this.#keys)) {
            const index = this.#indexes.get(name)!;
            const old = before === undefined ? undefined : key(before);
            const next = after === undefined ? undefined : key(after);

            if (old === next && before !== undefined && after !== undefined) {
                continue;
            }

            if (old !== undefined) {
                const set = index.get(old);

                set?.delete(id);

                if (set?.size === 0) {
                    index.delete(old);
                }
            }

            if (next !== undefined) {
                let set = index.get(next);

                if (set === undefined) {
                    set = new Set();
                    index.set(next, set);
                }

                set.add(id);
            }
        }

        this.#bytes -= this.#sizes.get(id) ?? 0;
        this.#sizes.delete(id);

        if (after !== undefined) {
            const size = rowBytes(id, after);

            this.#sizes.set(id, size);
            this.#bytes += size;
        }
    }

    /**
     * Stamps a new revision on a draft of the document, inside the commit that changes `ids`. A commit that fails leaves
     * a note that no document ever reaches; it is dropped with the oldest ones.
     */
    stamp(draft: KnotTableDoc<F>, ids: Iterable<string>): void {
        const prev = draft.revision;
        const next = randomUUID();

        draft.revision = next;
        this.#log.set(next, { prev, ids: [...ids] });

        if (this.#log.size > LOG_SIZE) {
            this.#log.delete(this.#log.keys().next().value!);
        }
    }

    /** The committed rows that the indexes show. Detached from any draft; never change them. */
    get rows(): Readonly<Record<string, F>> {
        return this.#rows;
    }

    get revision(): string {
        return this.#revision;
    }

    get count(): number {
        return this.#sizes.size;
    }

    get bytes(): number {
        return this.#bytes;
    }

    sizeOf(id: string): number {
        return this.#sizes.get(id) ?? 0;
    }

    row(id: string): F | undefined {
        return Object.hasOwn(this.#rows, id) ? this.#rows[id] : undefined;
    }

    /** The ids of the rows whose index `name` has `key`. */
    find(name: string, key: string): ReadonlySet<string> {
        return this.#indexes.get(name)?.get(key) ?? NONE;
    }

    /** The keys of index `name` that some row has. */
    keys(name: string): IterableIterator<string> {
        return (this.#indexes.get(name) ?? new Map<string, Set<string>>()).keys();
    }
}
