/**
 * The catalog of knot envelopes, and the cleanup jobs of deleted knots. Interim store: one server-wide Durable document
 * (`KnotCatalogDoc`) and an in-memory scan, bounded by `MAX_KNOTS`. Its query takes the filter of Tier A records v2
 * (`RecordWhere`, `api/records-v2.ts`), so that `@pocket:knots` can replace it when records v2 lands, with no change to
 * its callers. Beta 3 never reads these documents.
 */
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { RecordValues, RecordWhere } from "./api/records-v2.ts";
import type { PocketApp } from "./app.ts";
import {
    KnotCatalogDoc,
    KnotRetireDoc,
    type KnotLink,
    type KnotRetireJob,
    type KnotRow,
} from "./docs.ts";
import { HttpError } from "./errors.ts";

const context = BACKGROUND_CONTEXT;

/** The most knots of the interim catalog. Records v2 raise it to 100,000. */
export const MAX_KNOTS = 10_000;
/** The most links of the interim catalog, and of one knot (from it and to it). */
export const MAX_LINKS = 20_000;
export const MAX_LINKS_PER_KNOT = 256;
/** The most attempts of one cleanup job. */
export const MAX_RETIRE_ATTEMPTS = 20;

const KNOT_ID = /^knt_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isKnotId = (value: unknown): value is string =>
    typeof value === "string" && KNOT_ID.test(value);

/** A fresh knot id: `knt_` and a UUIDv7. */
export function newKnotId(now = Date.now()): string {
    return newId("knt", now);
}

/** A fresh link id: `kln_` and a UUIDv7. */
export function newLinkId(now = Date.now()): string {
    return newId("kln", now);
}

function newId(prefix: string, now: number): string {
    const bytes = randomBytes(16);
    const time = BigInt(now);

    for (let index = 0; index < 6; index++) {
        bytes[index] = Number((time >> BigInt(8 * (5 - index))) & 0xffn);
    }

    bytes[6] = (bytes[6]! & 0x0f) | 0x70;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.toString("hex");

    return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type Value = string | number | boolean;

const scalar = (value: unknown): value is Value =>
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));

const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;

function compare(one: Value, other: Value): number {
    return typeof one === "string" && typeof other === "string"
        ? one.localeCompare(other)
        : Number(one) - Number(other);
}

/**
 * A test of one summary row against a records filter: equality, `in`, `ne`, `exists`, and ranges, as in
 * `record-query.ts`. Throws 400 on a filter it cannot read.
 */
export function summaryFilter(
    where: RecordWhere<RecordValues> | undefined,
): (summary: Readonly<Record<string, Value>>) => boolean {
    if (where === undefined) {
        return () => true;
    }

    const bad = () =>
        new HttpError(400, "Check whereSummary: fields with values, in, ne, exists, or a range.");

    if (!plain(where) || Object.keys(where).length > 8) {
        throw bad();
    }

    const tests = Object.entries(where).map(
        ([, given]): ((value: Value | undefined) => boolean) => {
            const test: unknown = given;

            if (scalar(test)) {
                return (value) => value === test;
            }

            if (!plain(test)) {
                throw bad();
            }

            const keys = Object.keys(test);

            if (keys.length === 1 && keys[0] === "in") {
                const values = test.in;

                if (!Array.isArray(values) || values.length > 64 || !values.every(scalar)) {
                    throw bad();
                }

                const set = new Set<unknown>(values);

                return (value) => value !== undefined && set.has(value);
            }

            if (keys.length === 1 && keys[0] === "ne" && scalar(test.ne)) {
                const ne = test.ne;

                return (value) => value !== undefined && value !== ne;
            }

            if (keys.length === 1 && keys[0] === "exists" && typeof test.exists === "boolean") {
                const exists = test.exists;

                return (value) => (value !== undefined) === exists;
            }

            if (
                keys.length === 0 ||
                !keys.every((each) => ["gt", "gte", "lt", "lte"].includes(each)) ||
                ("gt" in test && "gte" in test) ||
                ("lt" in test && "lte" in test) ||
                !Object.values(test).every(scalar)
            ) {
                throw bad();
            }

            const range = test as Partial<Record<"gt" | "gte" | "lt" | "lte", Value>>;

            return (value) =>
                value !== undefined &&
                (range.gt === undefined || compare(value, range.gt) > 0) &&
                (range.gte === undefined || compare(value, range.gte) >= 0) &&
                (range.lt === undefined || compare(value, range.lt) < 0) &&
                (range.lte === undefined || compare(value, range.lte) <= 0);
        },
    );
    const names = Object.keys(where);

    return (summary) =>
        tests.every((test, at) =>
            test(Object.hasOwn(summary, names[at]!) ? summary[names[at]!] : undefined),
        );
}

export type KnotOrder = "updatedAt" | "createdAt" | "name";

/** A page cursor: the sort value and id of the last item given. */
export function cursorOf(order: KnotOrder, item: { id: string } & Record<KnotOrder, unknown>) {
    return Buffer.from(JSON.stringify([item[order], item.id])).toString("base64url");
}

function readCursor(after: string | undefined): [Value, string] | undefined {
    if (after === undefined) {
        return undefined;
    }

    try {
        const value: unknown = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));

        if (
            Array.isArray(value) &&
            value.length === 2 &&
            scalar(value[0]) &&
            typeof value[1] === "string"
        ) {
            return [value[0], value[1]];
        }
    } catch {
        // Not a cursor of ours.
    }

    throw new HttpError(400, "Bad cursor.");
}

/** Sorts and pages items. Ties break on the id, so a page never repeats or skips one. */
export function page<T extends { id: string } & Record<KnotOrder, Value>>(
    items: T[],
    order: KnotOrder,
    direction: "asc" | "desc",
    limit: number,
    after?: string,
): { items: T[]; next?: string } {
    const sign = direction === "asc" ? 1 : -1;

    const sorted = items.toSorted(
        (one, other) =>
            sign * compare(one[order], other[order]) || sign * one.id.localeCompare(other.id),
    );
    const cursor = readCursor(after);
    const start =
        cursor === undefined
            ? 0
            : sorted.findIndex(
                  (item) =>
                      sign * compare(item[order], cursor[0]) > 0 ||
                      (compare(item[order], cursor[0]) === 0 &&
                          sign * item.id.localeCompare(cursor[1]) > 0),
              );
    const from = start < 0 ? sorted.length : start;
    const slice = sorted.slice(from, from + limit);
    const last = slice.at(-1);

    return {
        items: slice,
        ...(from + limit < sorted.length && last !== undefined
            ? { next: cursorOf(order, last) }
            : {}),
    };
}

export class KnotCatalog {
    readonly #app: PocketApp;
    readonly #committed = new Set<() => void>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Hear each commit of the catalog, after it is stored. */
    onCommitted(listener: () => void): () => void {
        this.#committed.add(listener);

        return () => this.#committed.delete(listener);
    }

    /** Every envelope, as committed. Detached: a caller may not change the store through it. */
    async rows(): Promise<Readonly<Record<string, KnotRow>>> {
        return (await this.#app.harness.snapshot(KnotCatalogDoc, context))?.items ?? {};
    }

    async row(id: string): Promise<KnotRow | undefined> {
        const items = await this.rows();

        return Object.hasOwn(items, id) ? items[id] : undefined;
    }

    /** Every link, as committed. */
    async links(): Promise<Readonly<Record<string, KnotLink>>> {
        return (await this.#app.harness.snapshot(KnotCatalogDoc, context))?.links ?? {};
    }

    /** One commit over the catalog and whatever else `change` reads through `tx`. */
    async commit<T>(
        change: (
            tx: Tx,
            items: Record<string, KnotRow>,
            links: Record<string, KnotLink>,
        ) => Promise<T>,
    ): Promise<T> {
        const result = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(KnotCatalogDoc);

            doc.links ??= {};

            return change(tx, doc.items, doc.links);
        }, context);

        for (const listener of this.#committed) {
            listener();
        }

        return result;
    }

    /** Removes a knot's links, both ways, in the commit that deletes it. */
    static unlinkAll(links: Record<string, KnotLink>, knotId: string): void {
        for (const [id, link] of Object.entries(links)) {
            if (link.from === knotId || link.to === knotId) {
                delete links[id];
            }
        }
    }

    /** Refuses a new knot past the bound of the interim catalog. */
    static room(items: Record<string, KnotRow>): void {
        if (Object.keys(items).length >= MAX_KNOTS) {
            throw new HttpError(409, `This server keeps ${MAX_KNOTS} knots at most.`);
        }
    }

    /** Adds a cleanup job in the commit that deletes the knot. */
    static async retire(tx: Tx, knotId: string, type: string, at: number): Promise<void> {
        const doc = await tx.doc(KnotRetireDoc);

        doc.jobs[knotId] = { knotId, type, at, attempts: 0 };
    }

    async jobs(type?: string): Promise<KnotRetireJob[]> {
        const jobs = (await this.#app.harness.snapshot(KnotRetireDoc, context))?.jobs ?? {};

        return Object.values(jobs).filter(
            (job) =>
                (type === undefined || job.type === type) && job.attempts < MAX_RETIRE_ATTEMPTS,
        );
    }

    /** A job ran: it goes. A failure counts an attempt and keeps the error, so that the owner can see it. */
    async settle(knotId: string, error?: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(KnotRetireDoc);
            const job = Object.hasOwn(doc.jobs, knotId) ? doc.jobs[knotId] : undefined;

            if (job === undefined) {
                return;
            }

            if (error === undefined) {
                delete doc.jobs[knotId];
            } else {
                job.attempts += 1;
                job.error = error.slice(0, 500);
            }
        }, context);
    }
}
