/**
 * The disk quota of an owned store (Tier B). The spike found that a write past SQLite's `max_page_count` fails with
 * `SQLITE_FULL`, which Chord takes as an unknown outcome: the whole store stops until it is opened again. So Pi Pocket
 * checks the size before each commit and refuses with 507 while the store stays open and healthy. `max_page_count`
 * stays as a backstop (the quota and 4 MiB) against one transaction that grows past the estimate; the registry opens
 * the store again when it fires (`OwnedStoreRegistry`).
 */
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { HttpError } from "./errors.ts";

const MIB = 1024 * 1024;

/** The quota of a store that asks for none. */
export const DEFAULT_QUOTA_MIB = 256;
/** The most a module may ask for. */
export const MAX_SPEC_QUOTA_MIB = 1024;
/** The most the owner may allow. */
export const HARD_CAP_MIB = 2048;
/** The room above the quota before SQLite's own cap refuses a page. */
const BACKSTOP_HEADROOM = 4 * MIB;

/** A write that the store's quota has no room for: the store stays open. */
export class StoreQuotaError extends HttpError {
    constructor(message: string) {
        super(507, message);
    }
}

/** The quota in bytes: the owner's choice, else the module's, else the default, never above the hard cap. */
export function quotaBytesOf(specMiB: number | undefined, ownerMiB: number | undefined): number {
    return Math.min(ownerMiB ?? specMiB ?? DEFAULT_QUOTA_MIB, HARD_CAP_MIB) * MIB;
}

/** Whether `error` is SQLite's "database or disk is full", as Chord passes it on. */
export function isStorageFull(error: unknown, depth = 0): boolean {
    if (typeof error !== "object" || error === null || depth > 6) {
        return false;
    }

    const { code, message, errstr, cause, errors } = error as Record<string, unknown>;

    if (
        /SQLITE_FULL|database or disk is full/i.test(
            `${String(code)} ${String(message)} ${String(errstr)}`,
        )
    ) {
        return true;
    }

    return (
        isStorageFull(cause, depth + 1) ||
        (Array.isArray(errors) && errors.some((each) => isStorageFull(each, depth + 1)))
    );
}

/** What a staged write costs at most, roughly: its JSON, twice for the key and indexes, and a page header's share. */
export function estimateWrite(value: unknown): number {
    let text: string;

    try {
        text = JSON.stringify(value) ?? "";
    } catch {
        text = "";
    }

    return Buffer.byteLength(text) * 2 + 256;
}

/** Checks commits of one store against its quota. Sizes are cached by the store's last seq. */
export class QuotaGuard {
    readonly #db: SqliteExecutor;
    #quotaBytes: number;
    #pageSize = 4096;
    #cached: { seq: number; bytes: number } | undefined;

    constructor(db: SqliteExecutor, quotaBytes: number) {
        this.#db = db;
        this.#quotaBytes = quotaBytes;
    }

    get quotaBytes(): number {
        return this.#quotaBytes;
    }

    /** Sets SQLite's own cap on the write connection. Run before `openStore` and after a quota change. */
    async backstop(quotaBytes = this.#quotaBytes): Promise<void> {
        this.#quotaBytes = quotaBytes;

        const page = await this.#db.get<{ page_size: number }>("PRAGMA page_size");

        this.#pageSize = Number(page?.page_size ?? 4096);
        await this.#db.exec(
            `PRAGMA max_page_count = ${Math.ceil((quotaBytes + BACKSTOP_HEADROOM) / this.#pageSize)}`,
        );
        this.#cached = undefined;
    }

    /** The bytes the store's data takes (pages in use, free pages left out), as of commit `seq`. */
    async used(seq: number): Promise<number> {
        if (this.#cached?.seq === seq) {
            return this.#cached.bytes;
        }

        const pages = await this.#db.get<{ page_count: number }>("PRAGMA page_count");
        const free = await this.#db.get<{ freelist_count: number }>("PRAGMA freelist_count");
        const bytes =
            Math.max(0, Number(pages?.page_count ?? 0) - Number(free?.freelist_count ?? 0)) *
            this.#pageSize;

        this.#cached = { seq, bytes };

        return bytes;
    }

    /** Refuses a commit of about `estimate` more bytes that does not fit. A commit that only deletes always fits. */
    async admit(seq: number, estimate: number): Promise<void> {
        if (estimate <= 0) {
            return;
        }

        const used = await this.used(seq);

        if (used + estimate > this.#quotaBytes) {
            throw new StoreQuotaError(
                `The store is full: it uses ${Math.ceil(used / MIB)} MiB of its ${Math.round(
                    this.#quotaBytes / MIB,
                )} MiB quota. Delete rows, or ask the owner for a larger quota.`,
            );
        }
    }
}
