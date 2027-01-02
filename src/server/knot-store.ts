/**
 * Where knot envelopes, grants and links are kept, and which place is the authority now (design §2.2, contract 3).
 * Before the switch, `pocket.knot-catalog` (`knot-catalog.ts`) is the only authority, with the beta 4 code path and
 * limits. From the commit that writes the `pocket.knot-store` marker, the host tables `@pocket:knots`,
 * `@pocket:knot-subjects` and `@pocket:knot-links` are the only authority, and the catalog is never written again.
 * `pocket.knot-roles` and `pocket.knot-retire` stay the authority for `participate` roles and cleanup jobs.
 *
 * Callers read through a `KnotView` and write through a `KnotDraft` inside 1 Durable commit: the same code runs on both
 * places. The move itself is in `knot-migration.ts`.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { KNOT_STORE, type KnotMoveHeld } from "./api/data.ts";
import type { PocketApp } from "./app.ts";
import {
    KnotCatalogDoc,
    KnotEnvelopesDoc,
    KnotLinksDoc,
    KnotStoreDoc,
    KnotSubjectsDoc,
    type KnotEnvelopeFields,
    type KnotLink,
    type KnotLinkFields,
    type KnotRow,
    type KnotStorageRef,
    type KnotSubjectFields,
    type KnotTableDoc,
} from "./docs.ts";
import { HttpError } from "./errors.ts";
import { KnotCatalog, MAX_LINKS, MAX_LINKS_PER_KNOT } from "./knot-catalog.ts";
import { HostTable, rowBytes } from "./knot-table.ts";

const context = BACKGROUND_CONTEXT;

/** Where the authority is now. */
export type KnotStoreMode =
    /** The store has not read its marker yet: every call waits for it. */
    | "opening"
    /** No verified backup: the beta 4 catalog answers reads, and no knot write happens. */
    | "read-only"
    /** The beta 4 catalog does not fit the new limits: it stays the authority, readable and writable, as in beta 4. */
    | "held"
    /** The host tables are the authority (the marker is there). */
    | "indexed";

/** The ways a query can reach a knot (contract 1). The host checks each row's role again; this only narrows. */
export type KnotPlan =
    | { readonly all: true; readonly type?: string }
    | {
          readonly all?: false;
          readonly type?: string;
          readonly ownerId?: string;
          readonly subjects?: readonly { kind: "person" | "group"; subject: string }[];
          readonly places?: readonly string[];
          /** Sessions for knots in no place. */
          readonly conversations?: (id: number) => boolean;
      };

/** Committed knots, read at once. */
export interface KnotView {
    row(id: string): KnotRow | undefined;
    /** The knots that a plan reaches. */
    candidates(plan: KnotPlan): KnotRow[];
    /** The links from a knot and to it. */
    linksOf(id: string): KnotLink[];
    readonly count: number;
    /** The rows that the last `candidates` read. */
    readonly examined: number;
}

/** 1 commit's changes. Rows that `row` gives are drafts: their changes are kept at the end of the commit. */
export interface KnotDraft {
    readonly tx: Tx;
    row(id: string): KnotRow | undefined;
    add(row: KnotRow): void;
    /** Removes the knot, its grants, and its links both ways. */
    remove(id: string): void;
    /** Whether another live knot of `type` is in `placeId`. */
    liveInPlace(type: string, placeId: string, except?: string): boolean;
    link(id: string): KnotLink | undefined;
    linksOf(id: string): KnotLink[];
    addLink(link: KnotLink): void;
    removeLink(id: string): void;
}

// ─── Rows of the host tables ───

export const subjectKey = (knot: string, kind: "person" | "group", subject: string) =>
    `${knot}|${kind}|${subject}`;

/** The envelope row of a knot: its scalar fields, and `summary` and `storageRef` as JSON strings. */
export function envelopeFields(row: KnotRow): KnotEnvelopeFields {
    return {
        type: row.type,
        schemaVersion: row.schemaVersion,
        name: row.name,
        ...(row.description === undefined ? {} : { description: row.description }),
        ownerId: row.ownerId,
        ...(row.placeId === undefined ? {} : { placeId: row.placeId }),
        ...(row.conversationId === undefined ? {} : { conversationId: row.conversationId }),
        ...(row.archivedAt === undefined ? {} : { archivedAt: row.archivedAt }),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        revision: row.revision,
        summary: JSON.stringify(row.summary),
        storageRef: JSON.stringify(row.storageRef),
    };
}

/** The grant rows of a knot, by key. */
export function subjectRows(row: KnotRow): Map<string, KnotSubjectFields> {
    const rows = new Map<string, KnotSubjectFields>();

    for (const [subject, role] of Object.entries(row.grants)) {
        rows.set(subjectKey(row.id, "person", subject), {
            knot: row.id,
            kind: "person",
            subject,
            role,
        });
    }

    for (const [subject, role] of Object.entries(row.groupGrants)) {
        rows.set(subjectKey(row.id, "group", subject), {
            knot: row.id,
            kind: "group",
            subject,
            role,
        });
    }

    return rows;
}

export const linkFields = (link: KnotLink): KnotLinkFields => ({
    from: link.from,
    to: link.to,
    rel: link.rel,
    createdBy: link.createdBy,
    createdAt: link.createdAt,
});

/** What of a knot is over the new limits (`KnotMoveHeld`): the limit's name and by how much. */
export function overLimits(row: KnotRow, links: number): { over: string; by: number } | undefined {
    const fields = envelopeFields(row);

    for (const name of ["name", "description", "summary", "storageRef"] as const) {
        const bytes = Buffer.byteLength(fields[name] ?? "");

        if (bytes > KNOT_STORE.maxFieldBytes) {
            return { over: `maxFieldBytes:${name}`, by: bytes - KNOT_STORE.maxFieldBytes };
        }
    }

    const grants = Object.keys(row.grants).length + Object.keys(row.groupGrants).length;

    if (grants > KNOT_STORE.maxGrants) {
        return { over: "maxGrants", by: grants - KNOT_STORE.maxGrants };
    }

    if (links > KNOT_STORE.maxLinks) {
        return { over: "maxLinks", by: links - KNOT_STORE.maxLinks };
    }

    return undefined;
}

/** Refuses a write over a limit, with the limit's name (contract 3). */
function refuseOver(row: KnotRow): void {
    const over = overLimits(row, 0);

    if (over !== undefined) {
        throw new HttpError(
            409,
            `This knot is over the limit ${over.over} by ${over.by}: make it smaller first.`,
        );
    }
}

// ─── The host tables ───

export type KnotTables = {
    readonly knots: HostTable<KnotEnvelopeFields>;
    readonly subjects: HostTable<KnotSubjectFields>;
    readonly links: HostTable<KnotLinkFields>;
};

export function knotTables(): KnotTables {
    return {
        knots: new HostTable(KnotEnvelopesDoc, {
            type: (row) => row.type,
            placeId: (row) => row.placeId,
            ownerId: (row) => row.ownerId,
            conversationId: (row) =>
                row.conversationId === undefined ? undefined : String(row.conversationId),
            // No place: the session path of contract 1 reads only these.
            unplaced: (row) => (row.placeId === undefined ? "1" : undefined),
        }),
        subjects: new HostTable(KnotSubjectsDoc, {
            subject: (row) => `${row.kind}|${row.subject}`,
            knot: (row) => row.knot,
        }),
        links: new HostTable(KnotLinksDoc, {
            from: (row) => row.from,
            to: (row) => row.to,
            rel: (row) => row.rel,
        }),
    };
}

/** The parsed JSON fields of an envelope row, once for each committed row object. */
const parsed = new WeakMap<object, { summary: KnotRow["summary"]; storageRef: KnotStorageRef }>();

function composeRow(
    id: string,
    fields: KnotEnvelopeFields,
    grants: Iterable<KnotSubjectFields>,
): KnotRow {
    let json = parsed.get(fields);

    if (json === undefined) {
        json = {
            summary: JSON.parse(fields.summary) as KnotRow["summary"],
            storageRef: JSON.parse(fields.storageRef) as KnotStorageRef,
        };
        parsed.set(fields, json);
    }

    const row: KnotRow = {
        id,
        type: fields.type,
        schemaVersion: fields.schemaVersion,
        name: fields.name,
        ...(fields.description === undefined ? {} : { description: fields.description }),
        ownerId: fields.ownerId,
        ...(fields.placeId === undefined ? {} : { placeId: fields.placeId }),
        ...(fields.conversationId === undefined ? {} : { conversationId: fields.conversationId }),
        ...(fields.archivedAt === undefined ? {} : { archivedAt: fields.archivedAt }),
        createdAt: fields.createdAt,
        updatedAt: fields.updatedAt,
        revision: fields.revision,
        summary: { ...json.summary },
        storageRef: structuredClone(json.storageRef),
        grants: {},
        groupGrants: {},
    };

    for (const grant of grants) {
        (grant.kind === "person" ? row.grants : row.groupGrants)[grant.subject] = grant.role;
    }

    return row;
}

const linkOf = (id: string, fields: KnotLinkFields): KnotLink => ({ id, ...fields });

class IndexedView implements KnotView {
    readonly #tables: KnotTables;
    examined = 0;

    constructor(tables: KnotTables) {
        this.#tables = tables;
    }

    get count(): number {
        return this.#tables.knots.count;
    }

    row(id: string): KnotRow | undefined {
        const fields = typeof id === "string" ? this.#tables.knots.row(id) : undefined;

        if (fields === undefined) {
            return undefined;
        }

        const { subjects } = this.#tables;

        return composeRow(
            id,
            fields,
            [...subjects.find("knot", id)].flatMap((key) => subjects.row(key) ?? []),
        );
    }

    candidates(plan: KnotPlan): KnotRow[] {
        const { knots, subjects } = this.#tables;
        let ids: Iterable<string>;

        if (plan.all === true) {
            ids = plan.type === undefined ? Object.keys(knots.rows) : knots.find("type", plan.type);
        } else {
            const union = new Set<string>();

            if (plan.ownerId !== undefined) {
                knots.find("ownerId", plan.ownerId).forEach((id) => union.add(id));
            }

            for (const { kind, subject } of plan.subjects ?? []) {
                for (const key of subjects.find("subject", `${kind}|${subject}`)) {
                    const grant = subjects.row(key);

                    if (grant !== undefined) {
                        union.add(grant.knot);
                    }
                }
            }

            for (const place of plan.places ?? []) {
                knots.find("placeId", place).forEach((id) => union.add(id));
            }

            if (plan.conversations !== undefined) {
                for (const key of knots.keys("conversationId")) {
                    if (plan.conversations(Number(key))) {
                        for (const id of knots.find("conversationId", key)) {
                            if (knots.row(id)?.placeId === undefined) {
                                union.add(id);
                            }
                        }
                    }
                }
            }

            ids = union;

            if (plan.type !== undefined) {
                const type = plan.type;

                ids = [...union].filter((id) => knots.row(id)?.type === type);
            }
        }

        const rows: KnotRow[] = [];

        this.examined = 0;

        for (const id of ids) {
            this.examined++;

            const row = this.row(id);

            if (row !== undefined) {
                rows.push(row);
            }
        }

        return rows;
    }

    linksOf(id: string): KnotLink[] {
        const { links } = this.#tables;
        const ids = new Set([...links.find("from", id), ...links.find("to", id)]);

        return [...ids].flatMap((each) => {
            const fields = links.row(each);

            return fields === undefined ? [] : [linkOf(each, fields)];
        });
    }
}

/** The beta 4 path: the catalog document and its in-memory scan. */
class CatalogView implements KnotView {
    readonly #items: Readonly<Record<string, KnotRow>>;
    readonly #links: Readonly<Record<string, KnotLink>>;
    examined = 0;

    constructor(
        items: Readonly<Record<string, KnotRow>>,
        links: Readonly<Record<string, KnotLink>>,
    ) {
        this.#items = items;
        this.#links = links;
    }

    get count(): number {
        return Object.keys(this.#items).length;
    }

    row(id: string): KnotRow | undefined {
        return typeof id === "string" && Object.hasOwn(this.#items, id)
            ? this.#items[id]
            : undefined;
    }

    candidates(): KnotRow[] {
        const rows = Object.values(this.#items);

        this.examined = rows.length;

        return rows;
    }

    linksOf(id: string): KnotLink[] {
        return Object.values(this.#links).filter((link) => link.from === id || link.to === id);
    }
}

/** A write on the beta 4 catalog, with its limits. Rows are the document's own drafts. */
class CatalogDraft implements KnotDraft {
    readonly tx: Tx;
    readonly #items: Record<string, KnotRow>;
    readonly #links: Record<string, KnotLink>;

    constructor(tx: Tx, items: Record<string, KnotRow>, links: Record<string, KnotLink>) {
        this.tx = tx;
        this.#items = items;
        this.#links = links;
    }

    row(id: string): KnotRow | undefined {
        return typeof id === "string" && Object.hasOwn(this.#items, id)
            ? this.#items[id]
            : undefined;
    }

    add(row: KnotRow): void {
        KnotCatalog.room(this.#items);
        this.#items[row.id] = row;
    }

    remove(id: string): void {
        delete this.#items[id];
        KnotCatalog.unlinkAll(this.#links, id);
    }

    liveInPlace(type: string, placeId: string, except?: string): boolean {
        return Object.values(this.#items).some(
            (each) =>
                each.id !== except &&
                each.type === type &&
                each.placeId === placeId &&
                each.archivedAt === undefined,
        );
    }

    link(id: string): KnotLink | undefined {
        return typeof id === "string" && Object.hasOwn(this.#links, id)
            ? this.#links[id]
            : undefined;
    }

    linksOf(id: string): KnotLink[] {
        return Object.values(this.#links).filter((link) => link.from === id || link.to === id);
    }

    addLink(link: KnotLink): void {
        const all = Object.values(this.#links);

        if (
            all.length >= MAX_LINKS ||
            all.filter((each) =>
                [each.from, each.to].some((end) => end === link.from || end === link.to),
            ).length >= MAX_LINKS_PER_KNOT
        ) {
            throw new HttpError(409, "Too many links. Remove some first.");
        }

        this.#links[link.id] = link;
    }

    removeLink(id: string): void {
        delete this.#links[id];
    }
}

type Touched = { readonly before: KnotRow | undefined; row: KnotRow | undefined };
type Drafts = {
    readonly knots: KnotTableDoc<KnotEnvelopeFields>;
    readonly subjects: KnotTableDoc<KnotSubjectFields>;
    readonly links: KnotTableDoc<KnotLinkFields>;
};

/**
 * A write on the host tables. It reads the committed indexes, which match the drafts' revisions (checked when it
 * opens), and keeps its own changes apart until `flush` writes them into the 3 drafts at the end of the commit.
 */
class IndexedDraft implements KnotDraft {
    readonly tx: Tx;
    readonly #tables: KnotTables;
    /** The tables whose log notes the revision that this commit stamps. */
    readonly #stampers: KnotTables;
    readonly #docs: Drafts;
    readonly #touched = new Map<string, Touched>();
    readonly #links = new Map<string, KnotLink | undefined>();

    constructor(tx: Tx, tables: KnotTables, stampers: KnotTables, docs: Drafts) {
        this.tx = tx;
        this.#tables = tables;
        this.#stampers = stampers;
        this.#docs = docs;
    }

    /**
     * Opens the 3 drafts. A table whose committed indexes are at another revision than this commit (a commit came
     * between) is indexed again from the draft, for this commit only. It never reads a snapshot inside a commit.
     */
    static async open(tx: Tx, tables: KnotTables) {
        const docs: Drafts = {
            knots: await tx.doc(KnotEnvelopesDoc),
            subjects: await tx.doc(KnotSubjectsDoc),
            links: await tx.doc(KnotLinksDoc),
        };
        const fresh = knotTables();
        const lookup: KnotTables = {
            knots: tables.knots,
            subjects: tables.subjects,
            links: tables.links,
        };

        for (const name of ["knots", "subjects", "links"] as const) {
            if (tables[name].revision !== docs[name].revision) {
                fresh[name].adopt(docs[name] as never);
                (lookup as Record<string, unknown>)[name] = fresh[name];
            }
        }

        return new IndexedDraft(tx, lookup, tables, docs);
    }

    #committed(id: string): KnotRow | undefined {
        const fields = Object.hasOwn(this.#docs.knots.rows, id)
            ? this.#docs.knots.rows[id]
            : undefined;

        if (fields === undefined) {
            return undefined;
        }

        const { subjects } = this.#tables;

        return composeRow(
            id,
            fields,
            [...subjects.find("knot", id)].flatMap((key) => subjects.row(key) ?? []),
        );
    }

    row(id: string): KnotRow | undefined {
        if (typeof id !== "string") {
            return undefined;
        }

        const touched = this.#touched.get(id);

        if (touched !== undefined) {
            return touched.row;
        }

        const before = this.#committed(id);

        if (before === undefined) {
            return undefined;
        }

        const row = structuredClone(before);

        this.#touched.set(id, { before, row });

        return row;
    }

    #count(): number {
        let count = this.#tables.knots.count;

        for (const { before, row } of this.#touched.values()) {
            count += (row === undefined ? 0 : 1) - (before === undefined ? 0 : 1);
        }

        return count;
    }

    add(row: KnotRow): void {
        if (this.#count() >= KNOT_STORE.maxRows) {
            throw new HttpError(409, `This server keeps ${KNOT_STORE.maxRows} knots at most.`);
        }

        refuseOver(row);
        this.#touched.set(row.id, { before: this.#touched.get(row.id)?.before, row });
    }

    remove(id: string): void {
        if (this.row(id) === undefined) {
            return;
        }

        this.#touched.get(id)!.row = undefined;

        for (const link of this.linksOf(id)) {
            this.removeLink(link.id);
        }
    }

    liveInPlace(type: string, placeId: string, except?: string): boolean {
        const ids = new Set([
            ...this.#tables.knots.find("placeId", placeId),
            ...this.#touched.keys(),
        ]);

        for (const id of ids) {
            const row = this.#touched.has(id) ? this.#touched.get(id)!.row : this.#committed(id);

            if (
                row !== undefined &&
                row.id !== except &&
                row.type === type &&
                row.placeId === placeId &&
                row.archivedAt === undefined
            ) {
                return true;
            }
        }

        return false;
    }

    link(id: string): KnotLink | undefined {
        if (typeof id !== "string") {
            return undefined;
        }

        if (this.#links.has(id)) {
            return this.#links.get(id);
        }

        const fields = Object.hasOwn(this.#docs.links.rows, id)
            ? this.#docs.links.rows[id]
            : undefined;

        return fields === undefined ? undefined : linkOf(id, fields);
    }

    linksOf(id: string): KnotLink[] {
        const { links } = this.#tables;
        const ids = new Set([...links.find("from", id), ...links.find("to", id)]);

        for (const [each, link] of this.#links) {
            if (link === undefined || link.from === id || link.to === id) {
                ids.add(each);
            }
        }

        return [...ids].flatMap((each) => {
            const link = this.link(each);

            return link !== undefined && (link.from === id || link.to === id) ? [link] : [];
        });
    }

    addLink(link: KnotLink): void {
        const count = (id: string) =>
            this.linksOf(id).filter((each) => each.from === id || each.to === id).length;
        let total = this.#tables.links.count;

        for (const [id, each] of this.#links) {
            total += (each === undefined ? 0 : 1) - (this.#tables.links.row(id) ? 1 : 0);
        }

        if (
            total >= KNOT_STORE.maxRows ||
            count(link.from) >= KNOT_STORE.maxLinks ||
            count(link.to) >= KNOT_STORE.maxLinks
        ) {
            throw new HttpError(409, "Too many links. Remove some first.");
        }

        this.#links.set(link.id, link);
    }

    removeLink(id: string): void {
        this.#links.set(id, undefined);
    }

    /** Writes the changes into the drafts, checks the limits, and stamps each changed table. */
    flush(): void {
        const { knots, subjects, links } = this.#docs;
        const changed = { knots: new Set<string>(), subjects: new Set<string>() };
        let knotBytes = this.#tables.knots.bytes;
        let subjectBytes = this.#tables.subjects.bytes;
        let subjectCount = this.#tables.subjects.count;

        for (const [id, { before, row }] of this.#touched) {
            const old = before === undefined ? new Map() : subjectRows(before);
            const next =
                row === undefined ? new Map<string, KnotSubjectFields>() : subjectRows(row);

            if (row !== undefined) {
                refuseOver(row);

                const fields = envelopeFields(row);

                if (
                    before === undefined ||
                    JSON.stringify(fields) !== JSON.stringify(envelopeFields(before))
                ) {
                    knotBytes += rowBytes(id, fields) - this.#tables.knots.sizeOf(id);
                    knots.rows[id] = fields;
                    changed.knots.add(id);
                }
            } else if (before !== undefined) {
                knotBytes -= this.#tables.knots.sizeOf(id);
                delete knots.rows[id];
                changed.knots.add(id);
            }

            for (const key of old.keys()) {
                if (!next.has(key)) {
                    subjectBytes -= this.#tables.subjects.sizeOf(key);
                    subjectCount--;
                    delete subjects.rows[key];
                    changed.subjects.add(key);
                }
            }

            for (const [key, grant] of next) {
                if (JSON.stringify(old.get(key)) !== JSON.stringify(grant)) {
                    subjectBytes += rowBytes(key, grant) - this.#tables.subjects.sizeOf(key);
                    subjectCount += old.has(key) ? 0 : 1;
                    subjects.rows[key] = grant;
                    changed.subjects.add(key);
                }
            }
        }

        if (knotBytes > KNOT_STORE.maxBytes) {
            throw new HttpError(409, `The knots are over the limit maxBytes: remove some first.`);
        }

        if (subjectCount > KNOT_STORE.maxRows || subjectBytes > KNOT_STORE.maxBytes) {
            throw new HttpError(409, "The knot grants are over their limit: remove some first.");
        }

        let linkBytes = this.#tables.links.bytes;

        for (const [id, link] of this.#links) {
            linkBytes -= this.#tables.links.sizeOf(id);

            if (link === undefined) {
                delete links.rows[id];
            } else {
                links.rows[id] = linkFields(link);
                linkBytes += rowBytes(id, links.rows[id]);
            }
        }

        if (linkBytes > KNOT_STORE.maxBytes) {
            throw new HttpError(409, "The knot links are over the limit maxBytes.");
        }

        if (changed.knots.size > 0) {
            this.#stampers.knots.stamp(knots, changed.knots);
        }

        if (changed.subjects.size > 0) {
            this.#stampers.subjects.stamp(subjects, changed.subjects);
        }

        if (this.#links.size > 0) {
            this.#stampers.links.stamp(links, this.#links.keys());
        }
    }
}

// ─── The store ───

/** The committed catalog of beta 4, as a view. */
export async function catalogView(app: PocketApp): Promise<KnotView> {
    const doc = await app.harness.snapshot(KnotCatalogDoc, context);

    return new CatalogView(doc?.items ?? {}, doc?.links ?? {});
}

const readOnly = () =>
    new HttpError(
        503,
        "Knots are read-only until the owner makes a verified backup: stop the server, then run pi-pocket backup --verify.",
    );

export class KnotStore {
    readonly #app: PocketApp;
    readonly tables = knotTables();
    readonly #committed = new Set<() => void>();
    #mode: KnotStoreMode = "opening";
    #held: KnotMoveHeld | undefined;
    #opening: Promise<void> | undefined;
    #notice: string | undefined;
    /**
     * A backup marker covered the catalog in this process. The catalog then changes only by beta 5's own writes while
     * it is held, so Try again needs no other backup. The next start checks the marker again.
     */
    backupChecked = false;
    /** Runs the move (`knot-migration.ts`); set by `createKnots`. */
    open: () => Promise<void> = async () => {};

    constructor(app: PocketApp) {
        this.#app = app;
    }

    get mode(): KnotStoreMode {
        return this.#mode;
    }

    /** The knots that keep the catalog in beta 4, while the mode is `held`. */
    get held(): KnotMoveHeld | undefined {
        return this.#held;
    }

    /**
     * Why the knots did not move, for the owner. The move runs as the server starts, before any tab is open: each owner
     * tab that opens later gets it too (`app.ts`).
     */
    get notice(): string | undefined {
        return this.#mode === "indexed" ? undefined : this.#notice;
    }

    /** `knot-migration.ts` sets where the authority is, and why the owner must act (`notice`). */
    settle(mode: Exclude<KnotStoreMode, "opening">, held?: KnotMoveHeld, notice?: string): void {
        this.#mode = mode;
        this.#held = mode === "held" ? held : undefined;
        this.#notice = notice;
    }

    /** The move runs once, at the first call after the harness opens; every call waits for it. */
    ready(): Promise<void> {
        this.#opening ??= this.open().catch((error: unknown) => {
            // The next call tries again; until then the catalog stays the authority, read-only.
            this.#opening = undefined;
            this.#mode = "read-only";

            throw error;
        });

        return this.#opening;
    }

    /** Try again: the move's checks run again (Tools → Extensions → Knots). */
    async retry(): Promise<void> {
        await this.ready().catch(() => {});

        if (this.#mode === "indexed") {
            return;
        }

        this.#mode = "opening";
        this.#opening = undefined;
        await this.ready();
    }

    onCommitted(listener: () => void): () => void {
        this.#committed.add(listener);

        return () => this.#committed.delete(listener);
    }

    /** The committed knots of the authority now. */
    async view(): Promise<KnotView> {
        await this.ready();

        if (this.#mode !== "indexed") {
            return catalogView(this.#app);
        }

        await Promise.all(Object.values(this.tables).map((table) => table.sync(this.#app.harness)));

        return new IndexedView(this.tables);
    }

    /** 1 Durable commit on the authority. Refused with no verified backup. */
    async commit<T>(change: (draft: KnotDraft) => Promise<T>): Promise<T> {
        await this.ready();

        for (;;) {
            // The indexes come to the committed state before the commit: inside it, no snapshot is read.
            if (this.#mode === "indexed") {
                await Promise.all(
                    Object.values(this.tables).map((table) => table.sync(this.#app.harness)),
                );
            }

            try {
                const result = await this.#app.harness.commit(
                    (tx) => this.inTx(tx, change),
                    context,
                );

                for (const listener of this.#committed) {
                    listener();
                }

                return result;
            } catch (error) {
                if ((error as { moved?: boolean }).moved !== true) {
                    throw error;
                }
            }
        }
    }

    /**
     * The same change inside a commit that another part runs (an owned store's intent journal). The marker in that
     * commit decides the authority, so a catalog write never follows the switch.
     */
    async inTx<T>(tx: Tx, change: (draft: KnotDraft) => Promise<T>): Promise<T> {
        if (this.#mode === "indexed") {
            const draft = await IndexedDraft.open(tx, this.tables);
            const result = await change(draft);

            draft.flush();

            return result;
        }

        if (this.#mode !== "held") {
            throw readOnly();
        }

        if ((await tx.doc(KnotStoreDoc)).version === 2) {
            // The move switched meanwhile: run again on the host tables.
            this.#mode = "indexed";

            throw Object.assign(new HttpError(503, "The knots moved: try again."), { moved: true });
        }

        const doc = await tx.doc(KnotCatalogDoc);

        doc.links ??= {};

        return change(new CatalogDraft(tx, doc.items, doc.links));
    }

    /** Whether a write can happen now: refuses before any module code when knots are read-only. */
    async writable(): Promise<void> {
        await this.ready();

        if (this.#mode === "read-only" || this.#mode === "opening") {
            throw readOnly();
        }
    }
}
