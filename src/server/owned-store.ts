/**
 * `web.store(spec)` for one module version (Tier B): the spec's checks, and the `OwnedStore` handle that the module
 * gets. Every call goes through the store's gate (`StoreGate`), so that a migration or a restore never runs beside it,
 * and reaches only the module's own tables: the reserved `_pocket_*` tables and raw SQL are out of reach. Reads are
 * bounded (a page is 1 to 1,000 rows, `rows()` stops at 10,000 and yields between pages); there is no count.
 */
import { setImmediate as yieldTurn } from "node:timers/promises";
import { isChordError, query, type Query, type Table, type Tx } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { compile, obj, type Validator } from "@earendil-works/pi-schema";
import type {
    DurableIntentOp,
    OwnedQueryDef,
    OwnedStore,
    OwnedStoreSpec,
    OwnedStoreTx,
    OwnedTable,
} from "./api/owned-store.ts";
import { HttpError } from "./errors.ts";
import {
    IntentsTable,
    type JournalItem,
    type JournalOutcome,
    type JournalRows,
    QuarantinedIntentsTable,
    RESERVED_TABLE_PREFIX,
} from "./owned-store-intents.ts";
import { checkStoreModule } from "./owned-store-paths.ts";
import {
    estimateWrite,
    isStorageFull,
    MAX_SPEC_QUOTA_MIB,
    StoreQuotaError,
} from "./owned-store-quota.ts";
import type { CheckedStoreSpec, LiveObject, StoreEntry } from "./owned-store-registry.ts";

const MAX_TABLES = 32;
const MAX_QUERIES = 64;
const MAX_PAGE = 1000;
const MAX_ROWS = 10_000;
const TABLE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const QUERY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const bad = (message: string) => new HttpError(400, message);
const ctx0 = BACKGROUND_CONTEXT;

/** Checks a module's `web.store(...)` declaration. Nothing opens here. */
export function checkStoreSpec(module: string, spec: OwnedStoreSpec): CheckedStoreSpec {
    checkStoreModule(module);

    if (typeof spec !== "object" || spec === null || spec.optIn !== true) {
        throw bad("web.store needs { optIn: true, purpose, tables }.");
    }

    const purpose = spec.purpose;

    if (
        typeof purpose !== "string" ||
        purpose.trim() === "" ||
        purpose.length > 240 ||
        /[\u0000-\u001f\u007f]/.test(purpose)
    ) {
        throw bad("A store's purpose is one line of 1 to 240 characters.");
    }

    if (
        !Array.isArray(spec.tables) ||
        spec.tables.length === 0 ||
        spec.tables.length > MAX_TABLES
    ) {
        throw bad(`A store declares 1 to ${MAX_TABLES} tables.`);
    }

    const names = new Set<string>();

    for (const table of spec.tables) {
        const name = (table as { name?: unknown } | undefined)?.name;
        const version = (table as { version?: unknown } | undefined)?.version;

        if (typeof name !== "string" || typeof version !== "number" || !Number.isInteger(version)) {
            throw bad("Declare each table with table() or evolveTable() from pi-pocket/store.");
        }

        if (name.startsWith(RESERVED_TABLE_PREFIX) || !TABLE_NAME.test(name)) {
            throw bad(
                `Table name ${name}: use 1 to 64 lowercase letters, digits and '_', starting with a letter.`,
            );
        }

        if (names.has(name)) {
            throw bad(`The store declares table ${name} twice.`);
        }

        names.add(name);
    }

    const queries = spec.queries ?? {};

    if (typeof queries !== "object" || Object.keys(queries).length > MAX_QUERIES) {
        throw bad(`A store declares ${MAX_QUERIES} named queries at most.`);
    }

    for (const [name, def] of Object.entries(queries)) {
        if (!QUERY_NAME.test(name)) {
            throw bad(`Query name ${name}: use letters, digits and '_'.`);
        }

        if (
            typeof def?.build !== "function" ||
            !spec.tables.includes(def.table) ||
            typeof def.args !== "object" ||
            def.args === null
        ) {
            throw bad(
                `Query ${name} needs { table, args, build } over a table the store declares.`,
            );
        }
    }

    const quotaMiB = spec.quotaMiB;

    if (
        quotaMiB !== undefined &&
        (!Number.isInteger(quotaMiB) || quotaMiB < 1 || quotaMiB > MAX_SPEC_QUOTA_MIB)
    ) {
        throw bad(`A store's quotaMiB is a whole number from 1 to ${MAX_SPEC_QUOTA_MIB}.`);
    }

    if (spec.durableIntents !== undefined && spec.durableIntents !== true) {
        throw bad("durableIntents is true or left out.");
    }

    return Object.freeze({
        module,
        purpose: purpose.trim(),
        tables: Object.freeze([...spec.tables]),
        queries: Object.freeze({ ...queries }),
        quotaMiB,
        durableIntents: spec.durableIntents === true,
    });
}

/** What a module version's handle needs: its spec, and its store once this version's tables are served. */
export interface StoreBindingLike {
    readonly module: string;
    readonly spec: CheckedStoreSpec;
    /** The store, once this version's spec is served. Starts that if nothing did. */
    ready(): Promise<StoreEntry>;
    /** Cleanups of this version (watches). */
    readonly disposers: Set<() => void>;
    readonly disposed: boolean;
    /** A staged version before its change goes live: only the change may start its store. */
    readonly waiting?: boolean;
    /** The quota this version's store has, in bytes, before it opens. */
    quotaBytes(): number;
}

/** Compiles a query's argument schema: a pi-schema object, or a record of column schemas. */
function argsValidator(def: OwnedQueryDef): Validator {
    const args = def.args as unknown as Record<string, unknown>;
    const schema = typeof args.type === "string" ? args : obj(args as never);

    return compile(schema as never);
}

/** The live handle of `def`, if the store serves the same version of it. */
export function tableOf(live: LiveObject, def: OwnedTable): Table<never, never> {
    const served = live.tables.get(def?.name);

    if (served === undefined) {
        throw bad(`The store has no table ${String(def?.name)}: declare it in web.store.`);
    }

    if (served.def.version !== def.version) {
        throw new HttpError(
            409,
            `This version of the module declared table ${def.name} at version ${def.version}; the store serves version ${served.def.version}.`,
        );
    }

    return served.table;
}

/** A Chord refusal of the module's own call (bad row, bad key) as a 400; storage trouble as it is. */
function refusal(error: unknown): unknown {
    if (error instanceof HttpError) {
        return error;
    }

    if (isStorageFull(error)) {
        return new StoreQuotaError("The store reached its quota; the commit was not saved.");
    }

    if (isChordError(error) && error.code === "invalid") {
        return new HttpError(400, error.message);
    }

    return error;
}

/** `OwnedStoreTx` over Chord's transaction: only the module's tables, and the size of each write counted. */
function wrapTx(
    tx: Tx,
    live: LiveObject,
    count: (bytes: number) => void,
    checks: (() => void | Promise<void>)[],
): OwnedStoreTx {
    return Object.freeze({
        get: (def, key) => tx.get(tableOf(live, def as OwnedTable), key as never) as never,
        put: (def, row) => {
            count(estimateWrite(row));
            tx.put(tableOf(live, def as OwnedTable), row as never);
        },
        update: (def, key, patch) => {
            count(estimateWrite(patch));
            tx.update(tableOf(live, def as OwnedTable), key as never, patch as never);
        },
        delete: (def, key) => {
            tx.delete(tableOf(live, def as OwnedTable), key as never);
        },
        check: (fn) => {
            if (typeof fn !== "function") {
                throw bad("tx.check takes a function.");
            }

            checks.push(fn);
        },
    } satisfies OwnedStoreTx) as OwnedStoreTx;
}

/** A store's gated turns for one module version: what `ownedStoreHandle` and `web.data` (`data-web.ts`) use. */
export interface StoreAccess {
    /** One turn of the store's gate for this version; a stopped store opens again after it. */
    use<T>(work: (entry: StoreEntry, live: LiveObject) => Promise<T>): Promise<T>;
    /** One quota-checked transaction of `fn`, plus `extra` writes of the host. */
    transaction<T>(
        entry: StoreEntry,
        fn: (tx: OwnedStoreTx) => Promise<T>,
        ctx: Context,
        extra?: (tx: Tx, live: LiveObject) => number,
    ): Promise<T>;
    /**
     * 1 operation through the intent journal: `write`'s rows and the item's intents commit together, or none do. The
     * operations of 1 turn of the event loop share 1 store transaction, 1 Durable commit and 1 checkpoint (group
     * commit); each has its own outcome.
     */
    journal<T>(
        item: JournalItem,
        write: (tx: OwnedStoreTx) => Promise<T>,
        ctx?: Context,
    ): Promise<JournalOutcome<T>>;
}

/**
 * For tests: how long each store commit holds the thread after it, as a synchronous `fsync` of a `synchronous = FULL`
 * commit does on Windows (about 20 ms, F bug 5). 0 here.
 */
export const storeTesting = { syncMs: 0 };

function holdSync(): void {
    const until = performance.now() + storeTesting.syncMs;

    while (performance.now() < until) {
        // Held, as a blocking sync is.
    }
}

/** The most operations of 1 group commit. */
const MAX_GROUP = 256;

const accesses = new WeakMap<StoreBindingLike, StoreAccess>();

/** The gated turns of `binding` (`StoreAccess`), 1 for each binding. */
export function storeAccess(
    binding: StoreBindingLike,
    log: (line: string) => void = () => {},
): StoreAccess {
    let access = accesses.get(binding);

    if (access === undefined) {
        access = newStoreAccess(binding, log);
        accesses.set(binding, access);
    }

    return access;
}

function newStoreAccess(binding: StoreBindingLike, log: (line: string) => void): StoreAccess {
    /** One turn of the store's gate for this version; a stopped store opens again after it. */
    const use = async <T>(
        work: (entry: StoreEntry, live: LiveObject) => Promise<T>,
    ): Promise<T> => {
        if (binding.disposed) {
            throw new HttpError(409, "This version of the module was replaced or turned off.");
        }

        if (binding.waiting === true) {
            throw new HttpError(
                409,
                `The store of ${binding.module} opens when this version goes live: use it from routes and tools, not while it loads.`,
            );
        }

        const entry = await binding.ready();

        // A store that a failed open left closed opens again first (it reconciles its intents before it serves).
        if (!entry.open) {
            await entry.reopenIfStopped().catch((reopen: unknown) => {
                log(`The store of ${binding.module} did not open again: ${String(reopen)}`);

                throw new HttpError(503, `The store of ${binding.module} is not open.`);
            });
        }

        try {
            // The migration fence of a change that binds another version: wait until it goes live or is taken back.
            for (;;) {
                await entry.pass(binding);

                if (binding.disposed) {
                    throw new HttpError(
                        409,
                        "This version of the module was replaced or turned off.",
                    );
                }

                const done = await entry.gate.shared(async () => {
                    if (entry.fenced(binding)) {
                        return undefined;
                    }

                    if (entry.blocked !== undefined) {
                        throw new HttpError(
                            503,
                            `The store waits for the owner: ${entry.blocked}.`,
                        );
                    }

                    return { value: await work(entry, entry.live()) };
                });

                if (done !== undefined) {
                    return done.value;
                }
            }
        } catch (error) {
            await entry.reopenIfStopped().catch((reopen: unknown) => {
                log(`The store of ${binding.module} did not open again: ${String(reopen)}`);
            });

            throw refusal(error);
        }
    };

    /** One quota-checked transaction of `fn`, plus `extra` writes of the host. */
    const transaction = <T>(
        entry: StoreEntry,
        fn: (tx: OwnedStoreTx) => Promise<T>,
        ctx: Context,
        extra?: (tx: Tx, live: LiveObject) => number,
    ): Promise<T> => {
        let bytes = 0;

        return entry
            .transaction(
                async (tx, live) => {
                    const checks: (() => void | Promise<void>)[] = [];
                    const result = await fn(wrapTx(tx, live, (more) => (bytes += more), checks));

                    for (const check of checks) {
                        await check();
                    }

                    bytes += extra?.(tx, live) ?? 0;

                    return result;
                },
                () => bytes,
                ctx,
            )
            .then((result) => {
                holdSync();

                return result;
            });
    };

    type Pending = {
        item: JournalItem;
        write: (tx: OwnedStoreTx) => Promise<unknown>;
        ctx: Context;
        resolve: (outcome: JournalOutcome<unknown>) => void;
    };

    const pending: Pending[] = [];
    let scheduled = false;

    /** Host rows of 1 item: its intents, or its op as applied. */
    const hostRows = (tx: Tx, live: LiveObject, rows: JournalRows) => {
        let bytes = 0;

        for (const intent of rows.intents) {
            tx.put(live.reserved.intents, intent as never);
            bytes += estimateWrite(intent);
        }

        if (rows.applied !== undefined) {
            tx.put(live.reserved.applied, rows.applied as never);
            bytes += estimateWrite(rows.applied);
        }

        return bytes;
    };

    const flush = () => {
        scheduled = false;

        const batch = pending.splice(0, MAX_GROUP);

        if (pending.length > 0) {
            scheduled = true;
            setImmediate(flush);
        }

        const step1 = async (
            entry: StoreEntry,
            rows: readonly JournalRows[],
        ): Promise<PromiseSettledResult<unknown>[]> => {
            const items = rows.map((each) => batch[each.item]!);

            if (items.length > 1) {
                try {
                    const values = await transaction(
                        entry,
                        async (tx) => {
                            const out: unknown[] = [];

                            for (const each of items) {
                                out.push(await each.write(tx));
                            }

                            return out;
                        },
                        BACKGROUND_CONTEXT,
                        (tx, object) =>
                            rows.reduce((sum, each) => sum + hostRows(tx, object, each), 0),
                    );

                    return values.map((value) => ({ status: "fulfilled", value }));
                } catch {
                    // Each one alone, so that one bad item does not refuse the others.
                }
            }

            const settled: PromiseSettledResult<unknown>[] = [];

            for (const [at, each] of items.entries()) {
                try {
                    settled.push({
                        status: "fulfilled",
                        value: await transaction(entry, each.write, each.ctx, (tx, object) =>
                            hostRows(tx, object, rows[at]!),
                        ),
                    });
                } catch (reason) {
                    settled.push({ status: "rejected", reason });
                }
            }

            return settled;
        };

        use((entry) =>
            entry.journal.runGroup(
                batch.map(({ item }) => item),
                (rows) => step1(entry, rows),
            ),
        ).then(
            (outcomes) => batch.forEach((each, at) => each.resolve(outcomes[at]!)),
            (error: unknown) =>
                batch.forEach((each) => each.resolve({ outcome: "refused", error })),
        );
    };

    const journal = <T>(
        item: JournalItem,
        write: (tx: OwnedStoreTx) => Promise<T>,
        ctx: Context = BACKGROUND_CONTEXT,
    ): Promise<JournalOutcome<T>> =>
        new Promise((resolve) => {
            pending.push({
                item,
                write,
                ctx,
                resolve: resolve as (outcome: JournalOutcome<unknown>) => void,
            });

            if (!scheduled) {
                scheduled = true;
                setImmediate(flush);
            }
        });

    return { use, transaction, journal };
}

/** The `OwnedStore` a module version gets from `web.store`. */
export function ownedStoreHandle<Q extends Record<string, OwnedQueryDef>>(
    binding: StoreBindingLike,
    log: (line: string) => void = () => {},
): OwnedStore<Q> {
    const { spec } = binding;
    const { use, transaction, journal } = storeAccess(binding, log);

    const queries: Record<string, unknown> = {};

    for (const [name, def] of Object.entries(spec.queries)) {
        const validator = argsValidator(def);

        const checked = (args: unknown) => {
            const result = validator.validate(args);

            if (!result.ok) {
                throw bad(`Query ${name}: ${result.errors.map((each) => each.message).join("; ")}`);
            }

            return def.build(args as never);
        };

        queries[name] = Object.freeze({
            page: async (args: unknown, limit: number, ctx = BACKGROUND_CONTEXT, options = {}) => {
                if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
                    throw bad(`A page has 1 to ${MAX_PAGE} rows.`);
                }

                const q = checked(args);

                return use((_entry, live) =>
                    tableOf(live, def.table).page(q as never, limit, ctx, options),
                );
            },
            watch: (args: unknown, onChange: (seq: number) => void) => {
                checked(args);

                let stop: (() => void) | undefined;
                let stopped = false;

                const end = () => {
                    stopped = true;
                    stop?.();
                    binding.disposers.delete(end);
                };

                binding.disposers.add(end);
                void binding.ready().then(
                    (entry) => {
                        if (!stopped) {
                            stop = entry.onCommitted(onChange);
                        }
                    },
                    () => {},
                );

                return end;
            },
        });
    }

    const store = {
        module: binding.module,
        get quotaBytes() {
            return binding.quotaBytes();
        },
        tx: async <T>(fn: (tx: OwnedStoreTx) => Promise<T>, ctx: Context = BACKGROUND_CONTEXT) => {
            if (typeof fn !== "function") {
                throw bad("store.tx takes a function.");
            }

            return use((entry) => transaction(entry, fn, ctx));
        },
        get: (def: OwnedTable, key: unknown, ctx: Context = BACKGROUND_CONTEXT) =>
            use((_entry, live) => tableOf(live, def).get(key as never, ctx)),
        rows: (
            def: OwnedTable,
            q: Query,
            ctx: Context = BACKGROUND_CONTEXT,
            options: { readonly limit?: number } = {},
        ) => {
            const limit = Math.min(options.limit ?? MAX_ROWS, MAX_ROWS);

            if (!Number.isInteger(limit) || limit < 1) {
                throw bad(`rows() reads 1 to ${MAX_ROWS} rows.`);
            }

            return {
                async *[Symbol.asyncIterator]() {
                    let left = limit;
                    let after: string | undefined;

                    while (left > 0) {
                        const page = await use((_entry, live) =>
                            tableOf(live, def).page(
                                q as never,
                                Math.min(left, MAX_PAGE),
                                ctx,
                                after === undefined ? {} : { after },
                            ),
                        );

                        for (const row of page.items) {
                            yield row;
                        }

                        left -= page.items.length;
                        after = page.next;

                        if (after === undefined || page.items.length === 0) {
                            return;
                        }

                        // Other work runs between pages: a long scan never holds the server.
                        await yieldTurn();
                    }
                },
            };
        },
        queries: Object.freeze(queries),
        withDurable: async <T>(
            op: string,
            writeRows: (tx: OwnedStoreTx) => Promise<T>,
            durableOp: DurableIntentOp,
            ctx: Context = BACKGROUND_CONTEXT,
        ) => {
            if (!spec.durableIntents) {
                throw bad("withDurable needs durableIntents: true in web.store.");
            }

            if (typeof writeRows !== "function") {
                throw bad("withDurable takes a function that writes the rows.");
            }

            const outcome = await journal({ op, intents: [durableOp] }, writeRows, ctx);

            if (outcome.outcome === "applied") {
                return outcome.value;
            }

            throw outcome.error;
        },
        stats: () =>
            use(async (entry, live) => ({
                bytes: await entry.usedBytes(),
                quotaBytes: entry.quotaBytes,
                lastSeq: entry.lastSeq,
                pendingIntents: await live.reserved.intents.count(query(IntentsTable), ctx0),
                quarantinedIntents: await live.reserved.quarantined.count(
                    query(QuarantinedIntentsTable),
                    ctx0,
                ),
                tables: entry.tableVersions(),
            })),
    };

    return Object.freeze(store) as unknown as OwnedStore<Q>;
}
