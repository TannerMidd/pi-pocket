/**
 * `pi-pocket/store`: the table and query vocabulary for `web.store(...)` (Chord 1.11.0), and its types. Owned by Track 2
 * after Day 0. It declares tables only: a store opens through `web.store`, which exists only while the `ownedStores`
 * depth flag is on.
 */
export {
    and,
    bool,
    eq,
    evolveTable,
    gt,
    gte,
    inArray,
    int,
    isNull,
    json,
    lt,
    lte,
    ne,
    not,
    num,
    obj,
    opt,
    or,
    prefix,
    query,
    str,
    defineTable as table,
} from "@earendil-works/chord";
export type {
    DurableIntentOp,
    OwnedQueryDef,
    OwnedStore,
    OwnedStoreSpec,
    OwnedStoreTx,
} from "./owned-store.ts";
