/**
 * Startup-only deletion of removed sessions from Pi Pocket's SQLite database (`pocket.sqlite`) and optional disk
 * compaction (`VACUUM`).
 *
 * Pi Durable caches conversations and document trackers while its `Harness` is open, so SQLite rows are NEVER deleted
 * behind a running `Harness`. Instead, when the owner schedules a purge from Session cleanup, Pi Pocket writes
 * `<dataDir>/pending-purge.json`. On the next server startup — BEFORE `SqliteStorage.open()` and `Harness.open()` are
 * called — `runStartupPurgeIfScheduled()` deletes the eligible removed sessions in one atomic transaction, optionally
 * runs `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`, and writes `<dataDir>/last-purge.json` so `SessionCleanup.resume()`
 * can mark those entries `purged` through a normal `Harness.commit()`.
 *
 * Safety invariants:
 * - Never touches `pocket.sqlite` for writes while `Harness` is open.
 * - Never auto-purges sessions on upgrade without explicit owner action (`pending-purge.json`).
 * - Never touches `durable_metadata` (`next_id`, `next_seq` only ever move forward, so IDs are never reused),
 *   `durable_schema`, or `scope_kind = 'session'` documents.
 * - Never deletes any conversation with a non-terminal task or an active (`queued`/`placed`) submission.
 * - Never deletes any conversation still referenced (directly or transitively) via `parent.conversationId` or
 *   `owner_conversation_id` by any surviving conversation.
 */
import {
    existsSync,
    readFileSync,
    renameSync,
    rmSync,
    statfsSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** Maximum IDs per `json_each(?)` batch to keep statement payloads modest even for huge sessions. */
const CHUNK = 5_000;

/** Databases above 256 MiB show an explicit pause/space warning and confirmation before scheduling `VACUUM`. */
export const LARGE_DATABASE_BYTES = 256 * 1024 * 1024;

export const PENDING_PURGE_FILE = "pending-purge.json";
export const LAST_PURGE_FILE = "last-purge.json";

export type PendingPurgePlan = {
    version: 1;
    requestedAt: number;
    requestedBy: string;
    compact: boolean;
    /** Map of `DeletedDoc` key -> conversation IDs authorized for pre-open SQLite purge. */
    groups: Record<string, number[]>;
    /** Pi Durable's `next_seq` when the plan was made: a database behind it is not the one the plan was made for. */
    nextSeq: number;
};

/** Pi Durable's commit counter: it only moves forward, so it tells a restored older database from the planned one. */
export async function durableNextSeq(db: NodeSqliteDatabase): Promise<number> {
    const hasMetadata = (await db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_metadata'",
    )) as { name?: string } | undefined;

    if (hasMetadata === undefined) {
        return 0;
    }

    const row = (await db.get("SELECT next_seq AS seq FROM durable_metadata")) as
        { seq?: number | bigint } | undefined;

    return Number(row?.seq ?? 0);
}

export type LastPurgeRecord = {
    version: 1;
    completedAt: number;
    purgedKeys: string[];
    purgedConversations: number[];
    keptKeys: string[];
    rowsDeleted: number;
    compacted: boolean;
    beforeBytes: number;
    afterBytes: number;
    freedBytes: number;
    synced: boolean;
    error?: string;
};

export type DatabaseStats = {
    fileBytes: number;
    freeBytes: number;
    availableBytes: number;
    estimatedCompactBytes: number;
    largeDatabase: boolean;
};

export type PurgeResult = {
    /** Keys from `groups` whose rows are now absent from SQLite (purged now or already absent). */
    purgedKeys: string[];
    /** Conversation IDs whose rows were deleted in this pass. */
    purgedConversations: number[];
    /** Keys from `groups` kept because a live fork still reads them or a task is not terminal. */
    keptKeys: string[];
    rowsDeleted: number;
};

export type CompactResult = {
    beforeBytes: number;
    afterBytes: number;
    freedBytes: number;
};

function fileSizeOrZero(path: string): number {
    try {
        return statSync(path).size;
    } catch {
        return 0;
    }
}

/** Total bytes on disk for `pocket.sqlite` plus its WAL and SHM sidecars. */
export function sqliteDiskBytes(dbPath: string): number {
    return (
        fileSizeOrZero(dbPath) + fileSizeOrZero(`${dbPath}-wal`) + fileSizeOrZero(`${dbPath}-shm`)
    );
}

/** Free bytes available to non-root users on the filesystem containing `path`, or `undefined` if unavailable. */
export function availableDiskBytes(path: string): number | undefined {
    try {
        const stats = statfsSync(path);

        return Number(stats.bavail) * Number(stats.bsize);
    } catch {
        return undefined;
    }
}

/**
 * Conservative estimate of free disk space required on the database filesystem for `VACUUM` in WAL mode:
 * SQLite writes the compacted database into the WAL (plus temporary journal/scratch space) before truncating.
 */
export function requiredCompactSpaceBytes(fileBytes: number, freeBytes: number): number {
    const compactedEstimate = Math.max(0, fileBytes - freeBytes);

    return Math.ceil(compactedEstimate * 1.35) + 32 * 1024 * 1024;
}

/** Current database size on disk, unused freelist bytes, and available disk space. */
export async function databaseStats(
    db: NodeSqliteDatabase,
    dbPath: string,
): Promise<DatabaseStats> {
    const pageSizeRow = (await db.get("PRAGMA page_size")) as { page_size?: number } | undefined;
    const freelistRow = (await db.get("PRAGMA freelist_count")) as
        { freelist_count?: number } | undefined;
    const pageSize = Number(pageSizeRow?.page_size ?? 0);
    const freelistCount = Number(freelistRow?.freelist_count ?? 0);
    const fileBytes = sqliteDiskBytes(dbPath);
    const freeBytes = pageSize * freelistCount;
    const availableBytes = availableDiskBytes(dirname(dbPath)) ?? 0;

    return {
        fileBytes,
        freeBytes,
        availableBytes,
        estimatedCompactBytes: requiredCompactSpaceBytes(fileBytes, freeBytes),
        largeDatabase: fileBytes > LARGE_DATABASE_BYTES,
    };
}

/**
 * Estimates stored payload bytes in SQLite for each conversation ID in one batched pass (indexed GROUP BY queries),
 * instead of issuing per-session scans when planning cleanup of hundreds of sessions.
 */
export async function estimateConversationBytesMap(
    db: NodeSqliteDatabase,
    conversationIds: readonly number[],
): Promise<Map<number, number>> {
    const unique = [...new Set(conversationIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
    const totals = new Map<number, number>();

    if (unique.length === 0) {
        return totals;
    }

    const add = (rows: unknown[]) => {
        for (const row of rows as { id: number; bytes: number | null }[]) {
            const id = Number(row.id);
            const bytes = Number(row.bytes ?? 0);

            if (bytes > 0) {
                totals.set(id, (totals.get(id) ?? 0) + bytes);
            }
        }
    };

    for (let offset = 0; offset < unique.length; offset += CHUNK) {
        const json = JSON.stringify(unique.slice(offset, offset + CHUNK));

        add(
            await db.all(
                `SELECT id, LENGTH(record) AS bytes FROM conversations WHERE id IN (SELECT value FROM json_each(?))`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT owner_id AS id, SUM(LENGTH(record)) AS bytes FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?)) GROUP BY owner_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT d.owner_id AS id, SUM(LENGTH(r.content)) AS bytes FROM documents d JOIN document_revisions r ON r.document_id = d.id WHERE d.scope_kind = 'conversation' AND d.owner_id IN (SELECT value FROM json_each(?)) GROUP BY d.owner_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT t.conversation_id AS id, SUM(LENGTH(d.record)) AS bytes FROM tasks t JOIN documents d ON d.scope_kind = 'task' AND d.owner_id = t.id WHERE t.conversation_id IN (SELECT value FROM json_each(?)) GROUP BY t.conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT t.conversation_id AS id, SUM(LENGTH(r.content)) AS bytes FROM tasks t JOIN documents d ON d.scope_kind = 'task' AND d.owner_id = t.id JOIN document_revisions r ON r.document_id = d.id WHERE t.conversation_id IN (SELECT value FROM json_each(?)) GROUP BY t.conversation_id`,
                json,
            ),
        );
    }

    return totals;
}

/** Estimates stored payload bytes in SQLite for a set of conversation IDs (their entries, tasks, submissions, and docs). */
export async function estimateConversationBytes(
    db: NodeSqliteDatabase,
    conversationIds: readonly number[],
): Promise<number> {
    const map = await estimateConversationBytesMap(db, conversationIds);
    let total = 0;

    for (const bytes of map.values()) {
        total += bytes;
    }

    return total;
}

async function runChunkedDelete(
    tx: { runCounted(sql: string, ...params: unknown[]): Promise<number> },
    sql: string,
    ids: readonly number[],
): Promise<number> {
    let deleted = 0;

    for (let offset = 0; offset < ids.length; offset += CHUNK) {
        deleted += await tx.runCounted(sql, JSON.stringify(ids.slice(offset, offset + CHUNK)));
    }

    return deleted;
}

async function queryChunkedIds(
    tx: { all(sql: string, ...params: unknown[]): Promise<unknown[]> },
    sql: string,
    ids: readonly number[],
): Promise<number[]> {
    const out: number[] = [];

    for (let offset = 0; offset < ids.length; offset += CHUNK) {
        const rows = (await tx.all(sql, JSON.stringify(ids.slice(offset, offset + CHUNK)))) as {
            id: number;
        }[];

        for (const row of rows) {
            out.push(Number(row.id));
        }
    }

    return out;
}

/**
 * Deletes every eligible removed session group from Pi Durable's SQLite tables in one atomic transaction.
 * Groups still referenced by any surviving fork/child or still holding a non-terminal task are left intact and
 * reported in `keptKeys`.
 */
export async function purgeConversationsFromSqlite(
    db: NodeSqliteDatabase,
    groups: ReadonlyMap<string, readonly number[]>,
): Promise<PurgeResult> {
    if (groups.size === 0) {
        return { purgedKeys: [], purgedConversations: [], keptKeys: [], rowsDeleted: 0 };
    }

    return db.transaction(async (tx) => {
        const allConvRows = (await tx.all(
            `SELECT id, owner_conversation_id AS ownerId, json_extract(record, '$.parent.conversationId') AS parentId FROM conversations`,
        )) as { id: number; ownerId: number | null; parentId: number | null }[];

        const convInfo = new Map<number, { ownerId: number | null; parentId: number | null }>();
        const ownedBy = new Map<number, number[]>();

        for (const row of allConvRows) {
            const id = Number(row.id);
            const ownerId = row.ownerId === null ? null : Number(row.ownerId);
            const parentId = row.parentId === null ? null : Number(row.parentId);

            convInfo.set(id, { ownerId, parentId });

            if (ownerId !== null) {
                const list = ownedBy.get(ownerId) ?? [];

                list.push(id);
                ownedBy.set(ownerId, list);
            }
        }

        // Expand each group with any owned subagents still present in SQLite.
        const expanded = new Map<string, Set<number>>();
        const alreadyAbsent: string[] = [];

        for (const [key, seedIds] of groups) {
            const set = new Set<number>();
            const queue = seedIds.filter((id) => convInfo.has(id));

            while (queue.length > 0) {
                const current = queue.pop()!;

                if (set.has(current)) {
                    continue;
                }

                set.add(current);

                for (const child of ownedBy.get(current) ?? []) {
                    if (!set.has(child)) {
                        queue.push(child);
                    }
                }
            }

            if (set.size === 0) {
                alreadyAbsent.push(key);
            } else {
                expanded.set(key, set);
            }
        }

        if (expanded.size === 0) {
            return {
                purgedKeys: alreadyAbsent,
                purgedConversations: [],
                keptKeys: [],
                rowsDeleted: 0,
            };
        }

        const allCandidateIds = [...new Set([...expanded.values()].flatMap((set) => [...set]))];

        // Refuse to purge any group that still has a non-terminal task or an active submission.
        const activeConvIds = new Set<number>();

        for (let offset = 0; offset < allCandidateIds.length; offset += CHUNK) {
            const json = JSON.stringify(allCandidateIds.slice(offset, offset + CHUNK));
            const busyTasks = (await tx.all(
                `SELECT DISTINCT conversation_id AS id FROM tasks WHERE status != 'terminal' AND conversation_id IN (SELECT value FROM json_each(?))`,
                json,
            )) as { id: number }[];
            const activeSubs = (await tx.all(
                `SELECT DISTINCT conversation_id AS id FROM submissions WHERE status IN ('queued', 'placed') AND conversation_id IN (SELECT value FROM json_each(?))`,
                json,
            )) as { id: number }[];

            for (const row of busyTasks) {
                activeConvIds.add(Number(row.id));
            }

            for (const row of activeSubs) {
                activeConvIds.add(Number(row.id));
            }
        }

        // Fixed-point retention: keep any group that has active work OR is needed by any surviving conversation
        // via fork lineage (`parentId`) or ownership (`ownerId`).
        const activeKeys = new Set<string>();
        const keptKeys = new Set<string>();

        for (const [key, set] of expanded) {
            if ([...set].some((id) => activeConvIds.has(id))) {
                keptKeys.add(key);
            } else {
                activeKeys.add(key);
            }
        }

        let changed = true;

        while (changed) {
            changed = false;
            const candidateSet = new Set<number>();

            for (const key of activeKeys) {
                for (const id of expanded.get(key)!) {
                    candidateSet.add(id);
                }
            }

            const protectedIds = new Set<number>();
            const walk: number[] = [];

            for (const id of convInfo.keys()) {
                if (!candidateSet.has(id)) {
                    protectedIds.add(id);
                    walk.push(id);
                }
            }

            while (walk.length > 0) {
                const current = walk.pop()!;
                const info = convInfo.get(current);

                if (info === undefined) {
                    continue;
                }

                for (const ancestor of [info.parentId, info.ownerId]) {
                    if (ancestor !== null && !protectedIds.has(ancestor)) {
                        protectedIds.add(ancestor);
                        walk.push(ancestor);
                    }
                }
            }

            for (const key of [...activeKeys]) {
                const set = expanded.get(key)!;

                if ([...set].some((id) => protectedIds.has(id))) {
                    activeKeys.delete(key);
                    keptKeys.add(key);
                    changed = true;
                }
            }
        }

        const purgeIds = [...new Set([...activeKeys].flatMap((key) => [...expanded.get(key)!]))];

        if (purgeIds.length === 0) {
            return {
                purgedKeys: alreadyAbsent,
                purgedConversations: [],
                keptKeys: [...keptKeys],
                rowsDeleted: 0,
            };
        }

        const taskIds = await queryChunkedIds(
            tx,
            `SELECT id FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const entryIds = await queryChunkedIds(
            tx,
            `SELECT id FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const submissionIds = await queryChunkedIds(
            tx,
            `SELECT id FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const convDocIds = await queryChunkedIds(
            tx,
            `SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const taskDocIds =
            taskIds.length === 0
                ? []
                : await queryChunkedIds(
                      tx,
                      `SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN (SELECT value FROM json_each(?))`,
                      taskIds,
                  );
        const docIds = [...new Set([...convDocIds, ...taskDocIds])];
        const recordIds = [
            ...new Set([...purgeIds, ...taskIds, ...entryIds, ...submissionIds, ...docIds]),
        ];

        let rowsDeleted = 0;

        if (docIds.length > 0) {
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?))`,
                docIds,
            );
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM documents WHERE id IN (SELECT value FROM json_each(?))`,
                docIds,
            );
        }

        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM conversations WHERE id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );

        if (recordIds.length > 0) {
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM record_ids WHERE id IN (SELECT value FROM json_each(?))`,
                recordIds,
            );
        }

        return {
            purgedKeys: [...alreadyAbsent, ...activeKeys],
            purgedConversations: purgeIds,
            keptKeys: [...keptKeys],
            rowsDeleted,
        };
    });
}

function formatMiB(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) {
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    }

    return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

function writeJsonAtomic(file: string, value: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;

    writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
    renameSync(tmp, file);
}

export function readPendingPurge(dataDir: string): PendingPurgePlan | undefined {
    const file = join(dataDir, PENDING_PURGE_FILE);

    if (!existsSync(file)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PendingPurgePlan>;

        if (
            parsed.version !== 1 ||
            typeof parsed.requestedAt !== "number" ||
            typeof parsed.requestedBy !== "string" ||
            typeof parsed.compact !== "boolean" ||
            typeof parsed.nextSeq !== "number" ||
            !Number.isFinite(parsed.nextSeq) ||
            parsed.groups === null ||
            typeof parsed.groups !== "object"
        ) {
            return undefined;
        }

        const groups: Record<string, number[]> = {};

        for (const [key, list] of Object.entries(parsed.groups)) {
            if (Array.isArray(list)) {
                const clean = list.filter(
                    (id): id is number =>
                        typeof id === "number" && Number.isSafeInteger(id) && id > 0,
                );

                if (clean.length > 0) {
                    groups[key] = clean;
                }
            }
        }

        return {
            version: 1,
            requestedAt: parsed.requestedAt,
            requestedBy: parsed.requestedBy,
            compact: parsed.compact,
            groups,
            nextSeq: parsed.nextSeq,
        };
    } catch {
        return undefined;
    }
}

export function writePendingPurge(dataDir: string, plan: PendingPurgePlan): void {
    writeJsonAtomic(join(dataDir, PENDING_PURGE_FILE), plan);
}

export function clearPendingPurge(dataDir: string): boolean {
    const file = join(dataDir, PENDING_PURGE_FILE);

    if (!existsSync(file)) {
        return false;
    }

    rmSync(file, { force: true });

    return true;
}

export function readLastPurge(dataDir: string): LastPurgeRecord | undefined {
    const file = join(dataDir, LAST_PURGE_FILE);

    if (!existsSync(file)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LastPurgeRecord>;

        if (
            parsed.version !== 1 ||
            typeof parsed.completedAt !== "number" ||
            !Array.isArray(parsed.purgedKeys)
        ) {
            return undefined;
        }

        return parsed as LastPurgeRecord;
    } catch {
        return undefined;
    }
}

export function writeLastPurge(dataDir: string, record: LastPurgeRecord): void {
    writeJsonAtomic(join(dataDir, LAST_PURGE_FILE), record);
}

/** Validates sufficient free space on both the database filesystem and `tmpdir()` before running `VACUUM`. */
export async function checkCompactSpace(
    db: NodeSqliteDatabase,
    dbPath: string,
    options: { availableBytesOverride?: number; tempAvailableBytesOverride?: number } = {},
): Promise<DatabaseStats> {
    const stats = await databaseStats(db, dbPath);
    const available = options.availableBytesOverride ?? availableDiskBytes(dirname(dbPath));
    const needed = stats.estimatedCompactBytes;

    if (available !== undefined && available < needed) {
        throw new Error(
            `Not enough free disk space to compact database (need about ${formatMiB(needed)} free, ${formatMiB(available)} available). You can still purge removed sessions without compacting and SQLite will reuse their space automatically.`,
        );
    }

    const tempAvail = options.tempAvailableBytesOverride ?? availableDiskBytes(tmpdir());
    const tempNeeded = Math.max(0, stats.fileBytes - stats.freeBytes) + 32 * 1024 * 1024;

    if (tempAvail !== undefined && tempAvail < tempNeeded) {
        throw new Error(
            `Not enough free temporary space in ${tmpdir()} to compact database (need about ${formatMiB(tempNeeded)} free, ${formatMiB(tempAvail)} available). You can still purge removed sessions without compacting and SQLite will reuse their space automatically.`,
        );
    }

    return stats;
}

/**
 * Rewrites `pocket.sqlite` to release free pages back to the OS and truncates the WAL file.
 * Verifies sufficient free disk space first so compacting a large database can never fill the user's drive.
 */
export async function compactSqliteDatabase(
    db: NodeSqliteDatabase,
    dbPath: string,
    options: { availableBytesOverride?: number; tempAvailableBytesOverride?: number } = {},
): Promise<CompactResult> {
    const stats = await checkCompactSpace(db, dbPath, options);
    const beforeBytes = stats.fileBytes;

    await db.exec("VACUUM");
    await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const afterBytes = sqliteDiskBytes(dbPath);

    return {
        beforeBytes,
        afterBytes,
        freedBytes: Math.max(0, beforeBytes - afterBytes),
    };
}

/**
 * Runs an owner-scheduled SQLite purge (and optional `VACUUM`) BEFORE Pi Durable opens `SqliteStorage`/`Harness`.
 * Because Pi Durable has no in-memory caches or document trackers yet, purged rows can never cause `SessionFailed`.
 */
export async function runStartupPurgeIfScheduled(
    db: NodeSqliteDatabase,
    dbPath: string,
    dataDir: string,
    log?: (line: string) => void,
    options?: { defer?: boolean },
): Promise<LastPurgeRecord | undefined> {
    const plan = readPendingPurge(dataDir);

    if (plan === undefined) {
        return undefined;
    }

    // Do not run purge/VACUUM during an app update restart (where the launcher enforces a startup timeout):
    // keep the scheduled plan intact so it runs on the next normal restart.
    if (options?.defer === true) {
        log?.(
            "Deferred the scheduled database purge: an app update is starting. It stays scheduled for the next normal restart.",
        );

        return undefined;
    }

    // Clear the pending marker first so a failure during maintenance can never create a restart loop.
    clearPendingPurge(dataDir);

    // Confirm durable tables exist before touching anything (fresh database with stray file does nothing).
    const hasConversations = (await db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversations'",
    )) as { name?: string } | undefined;

    if (hasConversations === undefined) {
        return undefined;
    }

    // A database behind the plan (a restored backup) may hold these sessions live: never purge it from this plan.
    if ((await durableNextSeq(db)) < plan.nextSeq) {
        log?.(
            "Skipped the scheduled database purge: pocket.sqlite is older than the plan (restored from a backup?). Schedule it again.",
        );

        return undefined;
    }

    const groups = new Map<string, readonly number[]>(Object.entries(plan.groups));
    const beforeBytes = sqliteDiskBytes(dbPath);
    let purgedKeys: string[] = [];
    let purgedConversations: number[] = [];
    let keptKeys: string[] = [];
    let rowsDeleted = 0;
    let compacted = false;
    let afterBytes = beforeBytes;
    let freedBytes = 0;
    let errorMessage: string | undefined;

    try {
        if (groups.size > 0) {
            const result = await purgeConversationsFromSqlite(db, groups);

            purgedKeys = result.purgedKeys;
            purgedConversations = result.purgedConversations;
            keptKeys = result.keptKeys;
            rowsDeleted = result.rowsDeleted;
        }

        if (plan.compact) {
            const compactResult = await compactSqliteDatabase(db, dbPath);

            compacted = true;
            afterBytes = compactResult.afterBytes;
            freedBytes = compactResult.freedBytes;
        } else if (rowsDeleted > 0) {
            await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            afterBytes = sqliteDiskBytes(dbPath);
            freedBytes = Math.max(0, beforeBytes - afterBytes);
        }
    } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        afterBytes = sqliteDiskBytes(dbPath);
        log?.(`Startup database purge/compaction finished with an error: ${errorMessage}`);
    }

    const record: LastPurgeRecord = {
        version: 1,
        completedAt: Date.now(),
        purgedKeys,
        purgedConversations,
        keptKeys,
        rowsDeleted,
        compacted,
        beforeBytes,
        afterBytes,
        freedBytes,
        synced: purgedKeys.length === 0,
        ...(errorMessage === undefined ? {} : { error: errorMessage }),
    };

    writeLastPurge(dataDir, record);
    log?.(
        `Startup database maintenance complete: purged ${purgedKeys.length} session(s) (${rowsDeleted} rows)${compacted ? `, compacted (${formatMiB(freedBytes)} freed)` : ""}.`,
    );

    return record;
}
