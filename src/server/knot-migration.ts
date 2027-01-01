/**
 * The move of knots from the beta 4 catalog to the host tables (design §2.2, contract 3), by backup only and with no
 * dual writes. At the first knot call after the harness opens:
 *
 * 1. The marker `pocket.knot-store` is there: the host tables are the authority. Done.
 * 2. The catalog must fit the new limits. If a knot does not, the move does not start: the catalog stays the readable and
 *    writable authority with the beta 4 path (`held`), and the owner sees each knot that does not fit.
 * 3. Else a catalog with knots or links needs a verified backup (`backup-verified.json`, `backup.ts`) whose counts and
 *    catalog hash match the live catalog. With none, knots stay read-only on the catalog, and the owner hears why.
 * 4. The new tables are emptied, then filled in pages of at most `KNOT_STORE.pageChanges` changes. Until the switch the
 *    catalog is the only authority and the new tables are ignored: a crash before it copies again from the start.
 * 5. 1 Durable commit checks that the catalog is as the copy read it and that the tables hold what was copied, and
 *    writes the marker. The catalog keeps its shape and last content, and is never written again.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { KNOT_STORE, type KnotMoveHeld } from "./api/data.ts";
import type { PocketApp } from "./app.ts";
import { CATALOG_ADDRESS, documentHash, readBackupMarker } from "./backup.ts";
import {
    KnotCatalogDoc,
    KnotEnvelopesDoc,
    KnotLinksDoc,
    KnotStoreDoc,
    KnotSubjectsDoc,
    type KnotLink,
    type KnotRow,
} from "./docs.ts";
import {
    envelopeFields,
    linkFields,
    overLimits,
    subjectRows,
    type KnotStore,
} from "./knot-store.ts";
import { rowBytes } from "./knot-table.ts";

const context = BACKGROUND_CONTEXT;

/** Seams for the crash tests: a smaller page, and a stop at a named step (`page:<n>`, `before-switch`, `after-switch`). */
export const migrationHooks: {
    pageChanges?: number;
    step?: (step: string) => void;
} = {};

type Catalog = { items: Record<string, KnotRow>; links: Record<string, KnotLink> };

/** The knots of a catalog over the new limits, and what is over in the whole tables. */
export function heldKnots(catalog: Catalog): KnotMoveHeld {
    const links = new Map<string, number>();

    for (const link of Object.values(catalog.links)) {
        links.set(link.from, (links.get(link.from) ?? 0) + 1);

        if (link.to !== link.from) {
            links.set(link.to, (links.get(link.to) ?? 0) + 1);
        }
    }

    const knots: KnotMoveHeld["knots"][number][] = [];
    const bytes = { knots: 0, subjects: 0, links: 0 };
    let grants = 0;

    for (const row of Object.values(catalog.items)) {
        const over = overLimits(row, links.get(row.id) ?? 0);

        if (over !== undefined) {
            knots.push({ id: row.id, name: row.name, type: row.type, ...over });
        }

        bytes.knots += rowBytes(row.id, envelopeFields(row));

        for (const [key, grant] of subjectRows(row)) {
            grants++;
            bytes.subjects += rowBytes(key, grant);
        }
    }

    for (const link of Object.values(catalog.links)) {
        bytes.links += rowBytes(link.id, linkFields(link));
    }

    const all = (over: string, by: number) =>
        knots.push({ id: "", name: "All knots", type: "", over, by });
    const counts = {
        knots: Object.keys(catalog.items).length,
        subjects: grants,
        links: Object.keys(catalog.links).length,
    };

    for (const table of ["knots", "subjects", "links"] as const) {
        if (counts[table] > KNOT_STORE.maxRows) {
            all(`maxRows:${KNOT_STORE[table]}`, counts[table] - KNOT_STORE.maxRows);
        }

        if (bytes[table] > KNOT_STORE.maxBytes) {
            all(`maxBytes:${KNOT_STORE[table]}`, bytes[table] - KNOT_STORE.maxBytes);
        }
    }

    return { knots };
}

const countGrants = (catalog: Catalog) =>
    Object.values(catalog.items).reduce(
        (sum, row) => sum + Object.keys(row.grants).length + Object.keys(row.groupGrants).length,
        0,
    );

/** Whether the backup marker covers this catalog: the same counts, and the same catalog by its hash. */
export function backupCovers(app: PocketApp, catalog: Catalog | undefined): boolean {
    const marker = readBackupMarker(app.dataDir);

    return (
        marker !== undefined &&
        catalog !== undefined &&
        marker.knots === Object.keys(catalog.items).length &&
        marker.links === Object.keys(catalog.links).length &&
        marker.grants === countGrants(catalog) &&
        marker.documents[CATALOG_ADDRESS] === documentHash(catalog)
    );
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** The line of Tools → Extensions → Knots, and of the owner's notice, while the catalog is held. */
export function heldLine(held: KnotMoveHeld): string {
    const knots = new Set(held.knots.map((each) => each.id)).size;

    return `Knots stay in the beta 4 catalog: ${plural(knots, "knot")} ${knots === 1 ? "does" : "do"} not fit the new limits.`;
}

/** Runs the move once. Sets the store's mode; throws when a step fails (the next start copies again). */
export async function openKnotStore(app: PocketApp, store: KnotStore): Promise<void> {
    const marker = await app.harness.snapshot(KnotStoreDoc, context);

    if (marker?.version === 2) {
        store.settle("indexed");

        return;
    }

    const stored = await app.harness.snapshot(KnotCatalogDoc, context);
    const catalog: Catalog | undefined =
        stored === undefined
            ? undefined
            : {
                  items: stored.items as Record<string, KnotRow>,
                  links: (stored.links ?? {}) as Record<string, KnotLink>,
              };
    const empty =
        catalog === undefined ||
        (Object.keys(catalog.items).length === 0 && Object.keys(catalog.links).length === 0);

    // An empty catalog has nothing to lose: it moves with no backup.
    const backed = empty || store.backupChecked || backupCovers(app, catalog);

    // Remembered also while held: Try again after a fix then needs no other backup.
    store.backupChecked = backed;

    // The limits come first: a held catalog does not move, so it stays writable, also when no backup matches it.
    const held = catalog === undefined ? { knots: [] } : heldKnots(catalog);

    if (held.knots.length > 0) {
        const notice = `${heldLine(held)} See Tools → Extensions → Knots, fix them, and try again.`;

        store.settle("held", held, notice);
        app.ownerNotice("warning", notice);

        return;
    }

    if (!backed) {
        const notice =
            "Knots are read-only: stop the server, run pi-pocket backup --verify, and start it again. Beta 5 then moves knots to its new tables. Do not start beta 4 on the moved data: restore the backup to go back.";

        store.settle("read-only", undefined, notice);
        app.ownerNotice("warning", notice);

        return;
    }

    await copy(app, store, catalog ?? { items: {}, links: {} }, stored);
    store.settle("indexed");
}

/** Steps 4 and 5: the pages, then the switch. */
async function copy(
    app: PocketApp,
    store: KnotStore,
    catalog: Catalog,
    stored: unknown,
): Promise<void> {
    const { tables } = store;
    const hash = stored === undefined ? undefined : documentHash(stored);
    const pageChanges = migrationHooks.pageChanges ?? KNOT_STORE.pageChanges;

    // A copy that a crash cut off is dropped: the tables start empty.
    await app.harness.commit(async (tx) => {
        for (const [name, doc] of [
            ["knots", KnotEnvelopesDoc],
            ["subjects", KnotSubjectsDoc],
            ["links", KnotLinksDoc],
        ] as const) {
            const draft = await tx.doc(doc as typeof KnotEnvelopesDoc);
            const ids = Object.keys(draft.rows);

            if (ids.length > 0 || draft.revision !== "") {
                draft.rows = {};
                tables[name].stamp(draft as never, ids);
            }
        }
    }, context);

    type Change = readonly [table: "knots" | "subjects" | "links", key: string, fields: object];
    const changes: Change[] = [];

    for (const row of Object.values(catalog.items)) {
        changes.push(["knots", row.id, envelopeFields(row)]);

        for (const [key, grant] of subjectRows(row)) {
            changes.push(["subjects", key, grant]);
        }
    }

    for (const link of Object.values(catalog.links)) {
        changes.push(["links", link.id, linkFields(link)]);
    }

    for (let start = 0, page = 1; start < changes.length; start += pageChanges, page++) {
        const slice = changes.slice(start, start + pageChanges);

        await app.harness.commit(async (tx) => {
            const drafts = {
                knots: await tx.doc(KnotEnvelopesDoc),
                subjects: await tx.doc(KnotSubjectsDoc),
                links: await tx.doc(KnotLinksDoc),
            };
            const ids = { knots: [] as string[], subjects: [] as string[], links: [] as string[] };

            for (const [table, key, fields] of slice) {
                (drafts[table].rows as Record<string, object>)[key] = fields;
                ids[table].push(key);
            }

            for (const table of ["knots", "subjects", "links"] as const) {
                if (ids[table].length > 0) {
                    tables[table].stamp(drafts[table] as never, ids[table]);
                }
            }
        }, context);
        migrationHooks.step?.(`page:${page}`);
    }

    migrationHooks.step?.("before-switch");

    const counts = {
        knots: Object.keys(catalog.items).length,
        links: Object.keys(catalog.links).length,
        subjects: changes.filter(([table]) => table === "subjects").length,
    };

    await app.harness.commit(async (tx) => {
        // The catalog is as the copy read it: a write that came between makes the next start copy again.
        if (hash !== undefined && documentHash(await tx.doc(KnotCatalogDoc)) !== hash) {
            throw new Error("The knot catalog changed during the move: it runs again.");
        }

        for (const [table, doc] of [
            ["knots", KnotEnvelopesDoc],
            ["subjects", KnotSubjectsDoc],
            ["links", KnotLinksDoc],
        ] as const) {
            const have = Object.keys((await tx.doc(doc as typeof KnotEnvelopesDoc)).rows).length;

            if (have !== counts[table]) {
                throw new Error(
                    `The copy of ${KNOT_STORE[table]} has ${have} rows, not ${counts[table]}.`,
                );
            }
        }

        const marker = await tx.doc(KnotStoreDoc);

        marker.version = KNOT_STORE.version;
        marker.knots = counts.knots;
        marker.links = counts.links;
        marker.subjects = counts.subjects;
        marker.at = new Date(app.now()).toISOString();
    }, context);
    migrationHooks.step?.("after-switch");
}
