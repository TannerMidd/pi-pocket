/** Ordered indexes are disposable views of one authorized projection. Never store permission decisions here. */
import type { RecordQueryResult, RecordSnapshot } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import type { ManagedAccess, RecordBinding, RecordChange } from "./record-stores.ts";

export type Row = RecordSnapshot["rows"][number];
export type Value = Row["fields"][string];
export type Plan = RecordQueryResult["plan"];

// Absence sorts before present values. A column's non-absent values all have the same primitive type.
export function compare(a?: Value, b?: Value) {
    return a === b ? 0 : a === undefined || (b !== undefined && a < b) ? -1 : 1;
}

export function order(a: Row, b: Row, columns: readonly string[]) {
    for (const column of columns) {
        const difference = compare(a.fields[column], b.fields[column]);

        if (difference) {
            return difference;
        }
    }

    return 0;
}

export class RecordIndex {
    readonly page: RecordSnapshot & { prior?: { version: number; stamp: string } };
    readonly #ids = new Map<string, Row>();
    readonly #orders = new Map<string, Row[]>();

    constructor(page: RecordIndex["page"]) {
        this.page = page;

        for (const row of page.rows) {
            this.#ids.set(row.id, row);
        }
    }

    get(id: string, plan: Plan) {
        plan.probes++;

        return this.#ids.get(id);
    }

    /** Only a validated declared index (or the built-in id order) can allocate a sorted array. */
    ordered(name: string, columns: readonly string[]) {
        let rows = this.#orders.get(name);

        if (!rows) {
            rows = this.page.rows.toSorted((a, b) => order(a, b, columns) || compare(a.id, b.id));
            this.#orders.set(name, rows);
        }

        return rows;
    }
}

/** First row >= key (or > key for an exclusive lower or inclusive upper boundary). */
export function bound(
    rows: Row[],
    columns: readonly string[],
    key: Value[],
    after: boolean,
    plan: Plan,
) {
    let low = 0;
    let high = rows.length;

    while (low < high) {
        const mid = (low + high) >>> 1;
        const row = rows[mid]!;
        let comparison = 0;

        plan.probes++;

        for (const [i, value] of key.entries()) {
            comparison = compare(row.fields[columns[i]!], value);

            if (comparison) {
                break;
            }
        }

        if (comparison < 0 || (after && comparison === 0)) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    return low;
}

// One shared LRU. Bound both the serialized rows and index slots even for tiny schemas and many audiences.
const MAX_WEIGHT = 96 * 1024 * 1024;

type Entry = Pick<RecordChange, "module" | "collection" | "source"> & {
    weight: number;
    index: RecordIndex;
};

export class RecordIndexes {
    readonly #entries = new Map<string, Entry>();
    #weight = 0;

    invalidate(module: string, change?: RecordChange) {
        for (const [key, entry] of this.#entries) {
            if (
                entry.module === module &&
                (!change ||
                    change.sharing ||
                    (entry.collection === change.collection && entry.source === change.source))
            ) {
                this.#entries.delete(key);
                this.#weight -= entry.weight;
            }
        }
    }

    /** The module fence covers reads and publication. A new activation mints a new binding.load. */
    async open(
        module: string,
        binding: RecordBinding,
        access: () => ManagedAccess,
        read: () => Promise<RecordIndex["page"]>,
        prior = false,
    ) {
        const identity = () => {
            const { source, audience } = access();
            const { actor, owner, manage, others } = audience;
            // A declaring route can see parent ids that its services and tools cannot.
            const declaring = "declaring" in audience && audience.declaring;

            return JSON.stringify([
                module,
                binding.reader.name,
                binding.load,
                prior,
                source,
                actor,
                owner,
                manage,
                declaring,
                others,
            ]);
        };

        const key = identity();

        const recheck = () => {
            if (identity() !== key) {
                throw new HttpError(403, "This call cannot use these records.");
            }
        };

        let entry = this.#entries.get(key);

        if (entry) {
            // Even a hit must verify a tool's currently running Durable task, not just the tool name.
            await access().authorize?.();
            recheck();
            this.#entries.delete(key);
            this.#entries.set(key, entry);
        } else {
            const page = await read();

            recheck();
            const orders = Object.keys(binding.reader.versions.at(-1)!.indexes ?? {}).length + 1;
            const weight =
                Buffer.byteLength(JSON.stringify(page)) + page.rows.length * (128 + orders * 8);

            // App tables can be queried from many bound conversations. Their cache identities must
            // stay separate, but a write invalidates every projection of that one physical table.
            const source = binding.reader.scope === "app" ? undefined : access().source;

            entry = {
                module,
                collection: binding.reader.name,
                source,
                weight,
                index: new RecordIndex(page),
            };

            if (weight <= MAX_WEIGHT) {
                while (this.#entries.size >= 64 || this.#weight + weight > MAX_WEIGHT) {
                    const [oldest, old] = this.#entries.entries().next().value!;

                    this.#entries.delete(oldest);
                    this.#weight -= old.weight;
                }

                this.#entries.set(key, entry);
                this.#weight += weight;
            }
        }

        return { index: entry.index, recheck };
    }
}
