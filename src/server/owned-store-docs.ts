/**
 * Track 2 seam: the Durable documents of owned stores, re-exported by `docs.ts`. Day 0 defines no document kind: Track 2
 * adds `pocket.store-op-ledger.<module>` and `pocket.store-mirror.<module>` here. Kinds are stored data: once defined,
 * never rename them.
 */

/** The kind prefixes that Track 2 reserves. Nothing is defined with them yet. */
export const OWNED_STORE_DOC_KINDS = Object.freeze({
    opLedger: "pocket.store-op-ledger.",
    mirror: "pocket.store-mirror.",
});
