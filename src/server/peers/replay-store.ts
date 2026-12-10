/**
 * Crash-safe, bounded, private durable `PeerReplayStore` backed by `node:sqlite` at
 * `<dataDir>/x.pocket-peers/replay.sqlite` (separate from `pocket.sqlite`, rule 36).
 *
 * Guarantees:
 * - Atomic `BEGIN IMMEDIATE` + `PRAGMA synchronous = FULL` commits every accepted nonce BEFORE
 *   `verifyPeerRequest` returns to its caller.
 * - Any row pruning (`expires_at_ms < now`) and monotonic watermark advancement
 *   (`max_observed_now_ms = MAX(max_observed_now_ms, now)`) commit in the SAME transaction,
 *   defeating equal-time, future-skew, and clock-rollback replays across restarts and crashes.
 * - Missing expected store (`expectExisting: true`), corrupt SQLite state, missing schema/meta,
 *   symlinks, or insecure POSIX permissions fail closed with `STORAGE_DAMAGED` (503).
 */
import { closeSync, lstatSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openNoFollowSync } from "../no-follow.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    PEER_REPLAY_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    REPLAY_CACHE_MAX_ENTRIES,
    SIGNATURE_WINDOW_MS,
    SYSTEM_CLOCK,
} from "./limits.ts";
import {
    assertPrivateRegularFd,
    ensureVerifiedPeerDir,
    errnoCode,
    verifyExistingPeerDir,
    writeExclusivePrivateFd,
} from "./storage-fs.ts";
import type { PeerReplayStore } from "./wire.ts";

const SIDECAR_SUFFIXES = ["-journal", "-wal", "-shm"] as const;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const requireFromHere = createRequire(import.meta.url);

type NodeSqliteModule = { readonly DatabaseSync: typeof DatabaseSync };

/**
 * Load `node:sqlite` lazily only when Peers is actually enabled so importing peer modules and
 * serving default-off traffic never require optional SQLite runtime support at module load time.
 */
function loadNodeSqlite(): NodeSqliteModule {
    try {
        const mod = requireFromHere("node:sqlite") as Partial<NodeSqliteModule>;

        if (typeof mod.DatabaseSync !== "function") {
            damagedReplay("Peer replay SQLite runtime is unavailable.");
        }

        return { DatabaseSync: mod.DatabaseSync };
    } catch (error) {
        if (error instanceof PeerProtocolError) {
            throw error;
        }

        damagedReplay("Peer replay SQLite runtime is unavailable.");
    }
}

export interface DurableReplayStoreOptions {
    readonly dataDir: string;
    /** Local server peer id bound into `peer_replay_meta` and verified on every reopen (rule 34). */
    readonly localPeerId: PeerId;
    readonly clock?: Clock;
    readonly windowMs?: number;
    readonly maxEntries?: number;
    /**
     * When true, a missing `replay.sqlite` fails closed (`STORAGE_DAMAGED`) instead of creating an
     * empty store — preventing silent trust reset if the replay store was deleted while state exists.
     */
    readonly expectExisting?: boolean;
}

/** Path to `<dataDir>/x.pocket-peers/replay.sqlite`. */
export function peerReplayPath(dataDir: string): string {
    return join(dataDir, PEER_STORAGE_DIR, PEER_REPLAY_FILE);
}

function damagedReplay(message: string): never {
    throw new PeerProtocolError("STORAGE_DAMAGED", 503, message);
}

function assertNoSymlinkSidecars(dbPath: string): void {
    for (const suffix of SIDECAR_SUFFIXES) {
        try {
            const stat = lstatSync(`${dbPath}${suffix}`);

            if (stat.isSymbolicLink() || !stat.isFile()) {
                damagedReplay("Peer replay journal path is invalid.");
            }
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw error;
            }

            if (errnoCode(error) !== "ENOENT") {
                damagedReplay("Peer replay journal path is unreadable.");
            }
        }
    }
}

export class DurableReplayStore implements PeerReplayStore {
    readonly #clock: Clock;
    readonly #windowMs: number;
    readonly #maxEntries: number;
    readonly #db: DatabaseSync;
    readonly #selectOne: StatementSync;
    readonly #deleteExpired: StatementSync;
    readonly #updateWatermark: StatementSync;
    readonly #countAll: StatementSync;
    readonly #countLive: StatementSync;
    readonly #insertOne: StatementSync;
    #maxObservedNowMs: number;
    #closed = false;

    constructor(options: DurableReplayStoreOptions) {
        const localPeerId = parsePeerId(options.localPeerId, "Local peer id");

        this.#clock = options.clock ?? SYSTEM_CLOCK;

        const windowMs = assertSafeNonNegativeInt(
            options.windowMs ?? SIGNATURE_WINDOW_MS,
            "windowMs",
            SIGNATURE_WINDOW_MS,
        );

        if (windowMs < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `windowMs must be between 1 and ${SIGNATURE_WINDOW_MS}.`,
            );
        }

        const maxEntries = assertSafeNonNegativeInt(
            options.maxEntries ?? REPLAY_CACHE_MAX_ENTRIES,
            "maxEntries",
            REPLAY_CACHE_MAX_ENTRIES,
        );

        if (maxEntries < 1) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "maxEntries must be at least 1.");
        }

        this.#windowMs = windowMs;
        this.#maxEntries = maxEntries;

        const { DatabaseSync: SqliteDatabase } = loadNodeSqlite();
        const dbPath = peerReplayPath(options.dataDir);
        let createdFresh = false;
        const dirState = verifyExistingPeerDir(options.dataDir, "STORAGE_DAMAGED");

        if (dirState === "missing") {
            if (options.expectExisting === true) {
                damagedReplay("Expected peer replay store is missing.");
            }

            ensureVerifiedPeerDir(options.dataDir, "STORAGE_DAMAGED");
        }

        assertNoSymlinkSidecars(dbPath);

        let existed = true;

        try {
            const fd = openNoFollowSync(dbPath);

            try {
                assertPrivateRegularFd(fd, "STORAGE_DAMAGED", "Peer replay store");
            } finally {
                closeSync(fd);
            }
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw error;
            }

            if (errnoCode(error) !== "ENOENT") {
                damagedReplay("Peer replay store cannot be opened safely.");
            }

            existed = false;
        }

        if (!existed) {
            if (options.expectExisting === true) {
                damagedReplay("Expected peer replay store is missing.");
            }

            // Pre-create with 0600 exclusive no-follow permissions before SQLite opens it.
            writeExclusivePrivateFd(dbPath, Buffer.alloc(0), "STORAGE_DAMAGED");
            createdFresh = true;
        }

        let db: DatabaseSync | undefined;

        try {
            db = new SqliteDatabase(dbPath, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
            db.exec(
                `PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`,
            );

            const check = db.prepare("PRAGMA quick_check").get() as
                { quick_check?: unknown } | undefined;

            if (check?.quick_check !== "ok") {
                damagedReplay("Peer replay store failed integrity check.");
            }

            if (createdFresh) {
                const initNow = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

                db.exec("BEGIN IMMEDIATE");

                try {
                    db.exec(`
                        CREATE TABLE peer_replay_meta (
                            id INTEGER PRIMARY KEY CHECK (id = 1),
                            local_peer_id TEXT NOT NULL,
                            max_observed_now_ms INTEGER NOT NULL
                        );
                        CREATE TABLE peer_replay (
                            replay_key TEXT PRIMARY KEY,
                            expires_at_ms INTEGER NOT NULL
                        );
                        CREATE INDEX idx_peer_replay_expires ON peer_replay (expires_at_ms);
                    `);
                    db.prepare(
                        "INSERT INTO peer_replay_meta (id, local_peer_id, max_observed_now_ms) VALUES (1, ?, ?)",
                    ).run(localPeerId, initNow);
                    db.exec("COMMIT");
                } catch (error) {
                    try {
                        db.exec("ROLLBACK");
                    } catch {
                        // Ignore rollback error during init failure.
                    }

                    throw error;
                }

                this.#maxObservedNowMs = initNow;
            } else {
                const tables = db
                    .prepare(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('peer_replay_meta', 'peer_replay')",
                    )
                    .all() as { name?: unknown }[];

                if (tables.length !== 2) {
                    damagedReplay("Peer replay store schema is missing or damaged.");
                }

                const meta = db
                    .prepare(
                        "SELECT local_peer_id, max_observed_now_ms FROM peer_replay_meta WHERE id = 1",
                    )
                    .get() as
                    { local_peer_id?: unknown; max_observed_now_ms?: unknown } | undefined;

                if (
                    meta === undefined ||
                    typeof meta.local_peer_id !== "string" ||
                    !peerIdsEqual(meta.local_peer_id, localPeerId)
                ) {
                    damagedReplay(
                        "Peer replay store belongs to a different or missing local identity.",
                    );
                }

                if (
                    typeof meta.max_observed_now_ms !== "number" ||
                    !Number.isSafeInteger(meta.max_observed_now_ms) ||
                    meta.max_observed_now_ms < 0
                ) {
                    damagedReplay("Peer replay store watermark is missing or invalid.");
                }

                // Probe the replay table columns to verify schema integrity fail-closed.
                db.prepare("SELECT replay_key, expires_at_ms FROM peer_replay LIMIT 1").get();
                this.#maxObservedNowMs = meta.max_observed_now_ms;
            }

            this.#db = db;
            this.#selectOne = db.prepare(
                "SELECT expires_at_ms FROM peer_replay WHERE replay_key = ?",
            );
            this.#deleteExpired = db.prepare("DELETE FROM peer_replay WHERE expires_at_ms < ?");
            this.#updateWatermark = db.prepare(
                "UPDATE peer_replay_meta SET max_observed_now_ms = MAX(max_observed_now_ms, ?) WHERE id = 1",
            );
            this.#countAll = db.prepare("SELECT COUNT(*) AS count FROM peer_replay");
            this.#countLive = db.prepare(
                "SELECT COUNT(*) AS count FROM peer_replay WHERE expires_at_ms >= ?",
            );
            this.#insertOne = db.prepare(
                "INSERT INTO peer_replay (replay_key, expires_at_ms) VALUES (?, ?)",
            );
        } catch (error) {
            if (db !== undefined) {
                try {
                    db.close();
                } catch {
                    // Ignore close failure while unwinding.
                }
            }

            if (createdFresh) {
                rmSync(dbPath, { force: true });
            }

            if (error instanceof PeerProtocolError) {
                throw error;
            }

            damagedReplay("Peer replay store is damaged or unreadable.");
        }
    }

    get windowMs(): number {
        return this.#windowMs;
    }

    get maxEntries(): number {
        return this.#maxEntries;
    }

    get closed(): boolean {
        return this.#closed;
    }

    #assertOpen(): void {
        if (this.#closed) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peer replay store is closed.");
        }
    }

    /** Monotonic current timestamp; never moves backward below persisted watermark. */
    effectiveNow(): number {
        this.#assertOpen();
        const wall = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        if (wall > this.#maxObservedNowMs) {
            this.#maxObservedNowMs = wall;
        }

        return this.#maxObservedNowMs;
    }

    /** Pure check: true if `key` is durably recorded and unexpired relative to `effectiveNow()`. */
    has(key: string): boolean {
        this.#assertOpen();
        const row = this.#selectOne.get(key) as { expires_at_ms?: unknown } | undefined;

        if (row === undefined || typeof row.expires_at_ms !== "number") {
            return false;
        }

        return row.expires_at_ms >= this.effectiveNow();
    }

    /**
     * Atomically prune expired rows, advance the persisted watermark, enforce capacity, and insert
     * `key` in a single crash-safe `BEGIN IMMEDIATE` transaction before returning.
     */
    accept(key: string, expiresAtMs: number): void {
        this.#assertOpen();
        const safeExpiry = assertSafeNonNegativeInt(expiresAtMs, "expiresAtMs");
        const now = Math.max(
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            this.#maxObservedNowMs,
        );

        this.#db.exec("BEGIN IMMEDIATE");

        try {
            this.#deleteExpired.run(now);
            this.#updateWatermark.run(now);

            const existing = this.#selectOne.get(key) as { expires_at_ms?: unknown } | undefined;

            if (existing !== undefined) {
                throw new PeerProtocolError("REPLAY", 401, "Replayed peer request nonce.");
            }

            const countRow = this.#countAll.get() as { count?: unknown } | undefined;
            const count = typeof countRow?.count === "number" ? countRow.count : this.#maxEntries;

            if (count >= this.#maxEntries) {
                throw new PeerProtocolError(
                    "REPLAY_CACHE_FULL",
                    503,
                    "Peer replay store is at capacity.",
                );
            }

            this.#insertOne.run(key, Math.max(safeExpiry, now + this.#windowMs));
            this.#db.exec("COMMIT");
            this.#maxObservedNowMs = now;
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Ignore rollback error if transaction already ended.
            }

            if (error instanceof PeerProtocolError) {
                throw error;
            }

            damagedReplay("Peer replay store write failed.");
        }
    }

    /** Atomically prune expired entries and persist the advanced monotonic watermark. */
    prune(): number {
        this.#assertOpen();
        const now = Math.max(
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            this.#maxObservedNowMs,
        );

        this.#db.exec("BEGIN IMMEDIATE");

        try {
            this.#deleteExpired.run(now);
            this.#updateWatermark.run(now);
            const row = this.#countAll.get() as { count?: unknown } | undefined;

            this.#db.exec("COMMIT");
            this.#maxObservedNowMs = now;

            return typeof row?.count === "number" ? row.count : 0;
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Ignore rollback error.
            }

            if (error instanceof PeerProtocolError) {
                throw error;
            }

            damagedReplay("Peer replay store prune failed.");
        }
    }

    /** Count of currently live (unexpired) durable replay entries. */
    size(): number {
        this.#assertOpen();
        const row = this.#countLive.get(this.effectiveNow()) as { count?: unknown } | undefined;

        return typeof row?.count === "number" ? row.count : 0;
    }

    /** Close the SQLite handle cleanly (idempotent). */
    close(): void {
        if (this.#closed) {
            return;
        }

        this.#closed = true;
        this.#db.close();
    }
}
