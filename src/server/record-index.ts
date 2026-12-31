/**
 * Ordered indexes are disposable views of one authorized projection. Never store permission decisions here: a v2 mask
 * (`recordsV2`) holds only which rows one audience saw at its last check, and every write re-checks the rows it touched.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { RecordQueryResult, RecordSnapshot } from "../../types/pocket.d.ts";
import type { RecordChangeSet } from "./api/records-v2.ts";
import { HttpError } from "./errors.ts";
import { type Audience, recordPermission, revision, type SavedRows } from "./record-rows.ts";
import { type History, project } from "./record-schema.ts";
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

// --- recordsV2: shared base tables, audience masks, and cached sorted indexes kept in place. ---

/** What `prepareQuery` reads: a legacy per-audience `RecordIndex`, or a v2 `TableView`. */
export interface QueryIndex {
    readonly page: { readonly revision: string };
    get(id: string, plan: Plan): Row | undefined;
    ordered(name: string, columns: readonly string[]): Row[];
    /** The row as this audience sees it, with its grants or place when it may see them. */
    present?(row: Row): Row;
}

/** At most this many element moves a commit spends to keep sorted indexes in place; past it they go dirty. */
export const SPLICE_WORK_BUDGET = 200_000;
/** At most this many touched rows are spliced in place. */
export const SPLICE_ROWS = 16;
/** Up to this many rows sort at once; more sort in time slices. */
export const SYNC_SORT_ROWS = 8192;
/** The longest a slice of a rebuild runs before it yields (`PROBE_SLICE_MS` in `reload.ts`). */
export const SLICE_MS = 8;
const RUN = 2048;
// One shared LRU of base tables. Masks hold only ids and pointers into them.
const MAX_TABLE_WEIGHT = 192 * 1024 * 1024;
const MAX_TABLES = 64;
const MAX_MASKS = 32;

/** Run `step` until it says it is done, yielding to the event loop each `SLICE_MS`. */
export async function sliced(step: () => boolean): Promise<void> {
    for (;;) {
        const until = performance.now() + SLICE_MS;

        while (performance.now() < until) {
            if (step()) {
                return;
            }
        }

        await new Promise((resolve) => setImmediate(resolve));
    }
}

/** A sorted copy. Large inputs sort as a bottom-up merge sort of 2,048-row runs, in 8 ms slices. */
export async function sortSliced<T>(items: readonly T[], by: (a: T, b: T) => number) {
    if (items.length <= SYNC_SORT_ROWS) {
        return items.toSorted(by);
    }

    const count = items.length;
    let from = items.slice();
    let to = new Array<T>(count);
    let start = 0;

    await sliced(() => {
        const end = Math.min(start + RUN, count);
        const run = from.slice(start, end).sort(by);

        for (let at = 0; at < run.length; at++) {
            from[start + at] = run[at]!;
        }

        start = end;

        return start >= count;
    });

    for (let width = RUN; width < count; width *= 2) {
        let left = 0;
        let right = 0;
        let out = 0;
        let middle = 0;
        let high = 0;

        const next = () => {
            out = left = high;
            middle = Math.min(left + width, count);
            right = middle;
            high = Math.min(left + 2 * width, count);
        };

        next();
        await sliced(() => {
            for (let step = 0; step < 1024; step++) {
                if (left < middle && (right >= high || by(from[left]!, from[right]!) <= 0)) {
                    to[out++] = from[left++]!;
                } else if (right < high) {
                    to[out++] = from[right++]!;
                } else if (high >= count) {
                    return true;
                } else {
                    next();
                }
            }

            return false;
        });
        [from, to] = [to, from];
    }

    return from;
}

/** The index of `row` in `rows`, sorted by `by`, or where it goes. */
function position(rows: readonly Row[], row: Row, by: (a: Row, b: Row) => number) {
    let low = 0;
    let high = rows.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (by(rows[middle]!, row) < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}

function sorter(columns: readonly string[]) {
    return (a: Row, b: Row) => order(a, b, columns) || compare(a.id, b.id);
}

/** Who sees a projection. Rows visible to it, its revision, and its own sorted arrays of visible rows. */
export class AudienceMask {
    readonly audience: Audience;
    readonly source: ConversationId | undefined;
    /** Every row, or only these ids. */
    visible: Set<string> | "all";
    revision: string | undefined;
    readonly orders = new Map<string, Row[]>();

    constructor(
        audience: Audience,
        source: ConversationId | undefined,
        visible: Set<string> | "all",
    ) {
        this.audience = audience;
        this.source = source;
        this.visible = visible;
    }

    sees(id: string) {
        return this.visible === "all" || this.visible.has(id);
    }
}

/** The physical rows of one collection, projected for one module load, shared by every audience. */
export class BaseTable {
    readonly module: string;
    readonly collection: string;
    readonly source: ConversationId | undefined;
    readonly load: string;
    readonly reader: History;
    full: History;
    readonly rows = new Map<string, Row>();
    /** The revision and grants `revision()` reads, in their stored order. */
    data: Pick<SavedRows, "revision" | "rows" | "grants">;
    readonly ordered = new Map<string, Row[]>();
    readonly #building = new Map<string, Promise<Row[]>>();
    readonly masks = new Map<string, AudienceMask>();
    weight: number;
    /** Bumped by each change: a rebuild that saw an older one starts again. */
    generation = 0;

    constructor(
        key: Pick<BaseTable, "module" | "collection" | "source" | "load" | "reader" | "full">,
        data: SavedRows,
    ) {
        this.module = key.module;
        this.collection = key.collection;
        this.source = key.source;
        this.load = key.load;
        this.reader = key.reader;
        this.full = key.full;
        this.data = data;
        this.weight = 0;
    }

    /** Project every row, in slices. */
    async fill() {
        const entries = Object.entries(this.data.rows);
        let at = 0;

        await sliced(() => {
            const end = Math.min(at + 512, entries.length);

            for (; at < end; at++) {
                const [id, fields] = entries[at]!;

                this.rows.set(id, { id, fields: project(fields, this.reader, this.full) });
            }

            return at >= entries.length;
        });
        this.weight = Buffer.byteLength(JSON.stringify(this.data.rows)) + this.rows.size * 160;
    }

    columns(name: string) {
        return name === "$id" ? [] : this.reader.versions.at(-1)!.indexes?.[name];
    }

    /** The sorted array of an index, built at most once at a time, in slices when large. */
    async ensure(name: string, columns: readonly string[]): Promise<Row[]> {
        for (;;) {
            const ready = this.ordered.get(name);

            if (ready) {
                return ready;
            }

            const building = this.#building.get(name);

            if (building) {
                await building;
                continue;
            }

            const generation = this.generation;
            const build = sortSliced([...this.rows.values()], sorter(columns));

            this.#building.set(name, build);

            try {
                const rows = await build;

                if (generation === this.generation) {
                    this.ordered.set(name, rows);

                    return rows;
                }
            } finally {
                this.#building.delete(name);
            }
        }
    }

    /** The visible rows of an index for one mask, kept until the next change. */
    async ensureVisible(mask: AudienceMask, name: string, columns: readonly string[]) {
        for (;;) {
            const all = await this.ensure(name, columns);

            if (mask.visible === "all") {
                return all;
            }

            const kept = mask.orders.get(name);

            if (kept) {
                return kept;
            }

            const generation = this.generation;
            const visible = mask.visible;
            const rows: Row[] = [];
            let at = 0;

            await sliced(() => {
                const end = Math.min(at + 4096, all.length);

                for (; at < end; at++) {
                    if (visible.has(all[at]!.id)) {
                        rows.push(all[at]!);
                    }
                }

                return at >= all.length;
            });

            if (generation === this.generation && mask.visible === visible) {
                mask.orders.set(name, rows);

                return rows;
            }
        }
    }

    /**
     * Apply one committed save. Touched rows are projected again; a materialized index whose columns they changed is
     * spliced in place within `SPLICE_WORK_BUDGET`, or else dropped (dirty) to be rebuilt by the next query that needs
     * it. Untouched indexes stay warm. Masks re-check only the touched rows.
     */
    apply(data: SavedRows, changes: RecordChangeSet) {
        this.generation++;
        const before = new Map<string, Row["fields"]>();

        for (const id of [...changes.replaced, ...changes.removed]) {
            const row = this.rows.get(id);

            if (row) {
                before.set(id, row.fields);
            }
        }

        const next = new Map<string, Row["fields"]>();

        for (const id of [...changes.added, ...changes.replaced]) {
            next.set(id, project(data.rows[id]!, this.reader, this.full));
        }

        const touched = changes.added.size + changes.replaced.size + changes.removed.size;
        const affected: string[] = [];

        for (const name of this.ordered.keys()) {
            const columns = this.columns(name) ?? [];
            const moved =
                changes.added.size > 0 ||
                changes.removed.size > 0 ||
                [...changes.replaced].some((id) =>
                    columns.some((column) => before.get(id)?.[column] !== next.get(id)?.[column]),
                );

            if (moved) {
                affected.push(name);
            }
        }

        const splice =
            touched <= SPLICE_ROWS &&
            this.rows.size * touched * affected.length <= SPLICE_WORK_BUDGET;

        for (const name of affected) {
            const rows = this.ordered.get(name)!;
            const by = sorter(this.columns(name) ?? []);

            if (!splice) {
                this.ordered.delete(name);
                continue;
            }

            for (const [id, fields] of before) {
                const at = position(rows, { id, fields }, by);

                if (rows[at]?.id === id) {
                    rows.splice(at, 1);
                }
            }
        }

        for (const id of changes.removed) {
            this.rows.delete(id);
        }

        for (const [id, fields] of next) {
            const row = this.rows.get(id);

            if (row) {
                row.fields = fields;
            } else {
                this.rows.set(id, { id, fields });
            }
        }

        if (splice) {
            for (const name of affected) {
                const rows = this.ordered.get(name)!;
                const by = sorter(this.columns(name) ?? []);

                for (const id of next.keys()) {
                    const row = this.rows.get(id)!;

                    rows.splice(position(rows, row, by), 0, row);
                }
            }
        }

        this.data = data;

        for (const mask of this.masks.values()) {
            mask.revision = undefined;
            mask.orders.clear();

            if (mask.visible !== "all") {
                for (const id of [
                    ...changes.added,
                    ...changes.removed,
                    ...changes.replaced,
                    ...changes.grantChanged,
                ]) {
                    const item = data.grants?.[id];

                    if (item && recordPermission(item, mask.audience)) {
                        mask.visible.add(id);
                    } else {
                        mask.visible.delete(id);
                    }
                }
            }
        }
    }
}

/** One audience's view of a base table: what `prepareQuery` reads. */
export class TableView implements QueryIndex {
    readonly table: BaseTable;
    readonly mask: AudienceMask;

    constructor(table: BaseTable, mask: AudienceMask) {
        this.table = table;
        this.mask = mask;
    }

    get page() {
        const { table, mask } = this;

        mask.revision ??= revision(table.data as SavedRows, mask.source, table.load, mask.audience);

        return { revision: mask.revision };
    }

    get(id: string, plan: Plan) {
        plan.probes++;

        return this.mask.sees(id) ? this.table.rows.get(id) : undefined;
    }

    /** Only after `ensure`: a query never sorts on the event loop at once. */
    ordered(name: string) {
        const rows =
            this.mask.visible === "all" ? this.table.ordered.get(name) : this.mask.orders.get(name);

        if (!rows) {
            throw new Error(`The index ${name} is not ready.`);
        }

        return rows;
    }

    ensure(name: string, columns: readonly string[]) {
        return this.table.ensureVisible(this.mask, name, columns);
    }

    present(row: Row): Row {
        const { audience } = this.mask;
        const item = this.table.data.grants?.[row.id];

        if (!item || (!audience.manage && !audience.declaring)) {
            return row;
        }

        return {
            id: row.id,
            fields: row.fields,
            ...(audience.manage ? { grants: { ...item.users } } : {}),
            ...(item.groups && audience.manage && Object.keys(item.groups).length
                ? { groups: { ...item.groups } }
                : {}),
            ...(item.place &&
            audience.declaring &&
            (audience.manage || audience.sharing?.place(item.place, audience.actor))
                ? { place: item.place }
                : {}),
        };
    }
}

/** What a v2 read gives a base table and its mask. */
export type BaseRead = { data: SavedRows; full: History; audience: Audience };

/** The cached base tables of every module, by collection, scope and load (`recordsV2`). */
export class BaseTables {
    readonly #tables = new Map<string, BaseTable>();

    #key(module: string, collection: string, source: ConversationId | undefined, load: string) {
        return JSON.stringify([module, collection, source, load]);
    }

    #drop(key: string) {
        this.#tables.delete(key);
    }

    #keep(key: string, table: BaseTable) {
        this.#tables.delete(key);

        if (table.weight > MAX_TABLE_WEIGHT) {
            return;
        }

        let weight = table.weight;

        for (const other of this.#tables.values()) {
            weight += other.weight;
        }

        while (this.#tables.size >= MAX_TABLES || weight > MAX_TABLE_WEIGHT) {
            const [oldest, old] = this.#tables.entries().next().value!;

            this.#tables.delete(oldest);
            weight -= old.weight;
        }

        this.#tables.set(key, table);
    }

    /** A write or sharing change outside a save: drop what it can change (`invalidate` of `RecordIndexes`). */
    invalidate(module: string, change?: RecordChange) {
        for (const [key, table] of this.#tables) {
            if (table.module !== module) {
                continue;
            }

            if (!change || change.sharing) {
                // Sharing moves visibility only. The physical rows stay; each mask is checked again.
                table.masks.clear();
            } else if (table.collection === change.collection && table.source === change.source) {
                this.#drop(key);
            }
        }
    }

    /** A committed save of one collection. Splice its base table, or drop it when it is not the one saved over. */
    apply(
        module: string,
        binding: RecordBinding,
        source: ConversationId | undefined,
        written: { data: SavedRows; full: History; before: string | undefined },
        changes: RecordChangeSet,
    ) {
        const { name } = binding.reader;
        const key = this.#key(module, name, source, binding.load!);

        for (const [other, table] of this.#tables) {
            if (
                other !== key &&
                table.module === module &&
                table.collection === name &&
                table.source === source
            ) {
                this.#drop(other);
            }
        }

        const table = this.#tables.get(key);

        if (!table) {
            return;
        }

        if (
            table.data.revision !== (written.before ?? "") ||
            JSON.stringify(table.full) !== JSON.stringify(written.full)
        ) {
            this.#drop(key);

            return;
        }

        table.apply(written.data, changes);
    }

    /**
     * The view of `binding` for the audience of `access`. A cold table reads and projects every row in slices; a known
     * table with a new audience reads only that audience. Every hit checks the live request again.
     */
    async open(
        module: string,
        binding: RecordBinding,
        access: () => ManagedAccess,
        read: () => Promise<BaseRead>,
        audienceOf: () => Promise<Audience>,
    ) {
        const identity = () => {
            const { source, audience } = access();
            const { actor, owner, manage, others } = audience;
            const declaring = "declaring" in audience && audience.declaring;

            return JSON.stringify([source, actor, owner, manage, declaring, others]);
        };

        const maskKey = identity();

        const recheck = () => {
            if (identity() !== maskKey) {
                throw new HttpError(403, "This call cannot use these records.");
            }
        };

        const source = binding.reader.scope === "app" ? undefined : access().source;
        const key = this.#key(module, binding.reader.name, source, binding.load!);
        let table = this.#tables.get(key);
        let mask = table?.masks.get(maskKey);

        if (table && mask) {
            await access().authorize?.();
            recheck();
            this.#keep(key, table);

            return { index: new TableView(table, mask), recheck };
        }

        let audience: Audience;

        if (table) {
            await access().authorize?.();
            audience = await audienceOf();
        } else {
            const fresh = await read();

            audience = fresh.audience;
            table = new BaseTable(
                {
                    module,
                    collection: binding.reader.name,
                    source,
                    load: binding.load!,
                    reader: binding.reader,
                    full: fresh.full,
                },
                fresh.data,
            );
            await table.fill();
        }

        recheck();
        const { grants } = table.data;
        let visible: Set<string> | "all" = "all";

        if (grants && (!audience.owner || audience.others?.length)) {
            const ids = Object.keys(grants);
            const seen = new Set<string>();
            let at = 0;

            await sliced(() => {
                const end = Math.min(at + 1024, ids.length);

                for (; at < end; at++) {
                    if (recordPermission(grants[ids[at]!]!, audience)) {
                        seen.add(ids[at]!);
                    }
                }

                return at >= ids.length;
            });
            visible = seen;
        }

        recheck();
        mask = new AudienceMask(audience, access().source, visible);

        // Tool calls can bring many audiences. Keep the most recent ones.
        if (table.masks.size >= MAX_MASKS) {
            table.masks.delete(table.masks.keys().next().value!);
        }

        table.masks.set(maskKey, mask);
        this.#keep(key, table);

        return { index: new TableView(table, mask), recheck };
    }
}
