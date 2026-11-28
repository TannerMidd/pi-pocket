/**
 * True deletion of removed sessions from Pi Pocket's SQLite database (`pocket.sqlite`) and disk compaction (`VACUUM`).
 *
 * Pi Durable does not yet expose a conversation-purge API, so `session-cleanup.ts` records removed sessions in
 * `pocket.deleted` (`DeletedDoc`). Once a removed session's work is finished and no surviving conversation forks from
 * or owns any conversation in it, this module deletes its rows from Pi Durable's SQLite tables in one atomic
 * transaction serialized on the same `NodeSqliteDatabase` queue that `SqliteStorage` uses, then reclaims disk pages
 * with `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`.
 *
 * Safety invariants:
 * - Never touches `durable_metadata` (`next_id`, `next_seq` only ever move forward, so IDs are never reused),
 *   `durable_schema`, or `scope_kind = 'session'` documents.
 * - Never deletes any conversation with a non-terminal task or an active (`queued`/`placed`) submission.
 * - Never deletes any conversation still referenced (directly or transitively) via `parent.conversationId` or
 *   `owner_conversation_id` by any surviving conversation.
 */
import { statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** Maximum IDs per `json_each(?)` batch to keep statement payloads modest even for huge sessions. */
const CHUNK = 5_000;

/**
 * Only auto-VACUUM after session removal when the database is at most this size (256 MiB).
 * Larger databases still purge rows immediately (freeing internal pages for SQLite to reuse with no pause or extra
 * disk usage) and let the owner trigger manual compaction with an explicit disk-space check and pause warning.
 */
export const AUTO_VACUUM_MAX_BYTES = 256 * 1024 * 1024;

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
        largeDatabase: fileBytes > AUTO_VACUUM_MAX_BYTES,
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

/** Non-blocking passive checkpoint to keep WAL tidy without pausing readers when skipping full `VACUUM`. */
export async function checkpointPassive(db: NodeSqliteDatabase): Promise<void> {
    await db.exec("PRAGMA wal_checkpoint(PASSIVE)");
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
    const stats = await databaseStats(db, dbPath);
    const available = options.availableBytesOverride ?? availableDiskBytes(dirname(dbPath));
    const needed = stats.estimatedCompactBytes;

    if (available !== undefined && available < needed) {
        throw new Error(
            `Not enough free disk space to compact database (need about ${formatMiB(needed)} free, ${formatMiB(available)} available). Deleted sessions are already purged and SQLite will reuse their space automatically.`,
        );
    }

    const tempAvail = options.tempAvailableBytesOverride ?? availableDiskBytes(tmpdir());
    const tempNeeded = Math.max(0, stats.fileBytes - stats.freeBytes) + 32 * 1024 * 1024;

    if (tempAvail !== undefined && tempAvail < tempNeeded) {
        throw new Error(
            `Not enough free temporary space in ${tmpdir()} to compact database (need about ${formatMiB(tempNeeded)} free, ${formatMiB(tempAvail)} available). Deleted sessions are already purged and SQLite will reuse their space automatically.`,
        );
    }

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
