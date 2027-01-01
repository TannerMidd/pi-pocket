/**
 * The owner's restore of an owned store from one of its snapshots (Tier B). A preview says what the restore does and
 * gives a confirmation; the restore needs it back, so the owner confirms exactly what they saw (as record
 * recovery does, `record-recovery.ts`). The restore holds the store's exclusive turn: it closes the store, removes the
 * `-wal` and `-shm` files, puts the verified snapshot in place, opens it again, and reconciles its intents with the
 * host-only 4-case rule, so that no Durable op is applied twice. No module code runs.
 *
 * Conversation history and other Durable documents stay as they are: a Durable document that points at store rows
 * must take a missing row as deleted (a weak reference).
 */
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { OwnedStoreRestoreResult } from "./api/owned-store.ts";
import { HttpError } from "./errors.ts";
import { storedVersions } from "./owned-store-disclosure.ts";
import { storeFile } from "./owned-store-paths.ts";
import type { CheckedStoreSpec, OwnedStoreRegistry } from "./owned-store-registry.ts";
import type { OwnedStoreSnapshots } from "./owned-store-snapshot.ts";

/** What a restore of a snapshot would do. */
export interface OwnedStoreRestorePreview {
    readonly module: string;
    readonly snapshotId: string;
    readonly createdAt: number;
    readonly bytes: number;
    /** Table versions now, and in the snapshot. */
    readonly tablesNow: Readonly<Record<string, number>>;
    readonly tablesThen: Readonly<Record<string, number>>;
    /** Commits of the store since the snapshot, which the restore discards; null when the file cannot tell. */
    readonly discardsCommits: number | null;
    readonly pendingIntents: number;
    readonly notice: string;
    /** Send it back to restore (`restore(module, snapshotId, confirm)`). */
    readonly confirm: string;
}

/** Restores snapshots of an app's stores. */
export class OwnedStoreRecovery {
    readonly #registry: OwnedStoreRegistry;
    readonly #snapshots: OwnedStoreSnapshots;
    /** The spec the module's live version serves, if it is on. */
    readonly #liveSpec: (module: string) => CheckedStoreSpec | undefined;
    /** Revisions bind this process only: a restart asks again. */
    readonly #secret = randomBytes(32);

    constructor(
        registry: OwnedStoreRegistry,
        snapshots: OwnedStoreSnapshots,
        liveSpec: (module: string) => CheckedStoreSpec | undefined,
    ) {
        this.#registry = registry;
        this.#snapshots = snapshots;
        this.#liveSpec = liveSpec;
    }

    async preview(module: string, snapshotId: string): Promise<OwnedStoreRestorePreview> {
        const { manifest } = await this.#snapshots.verified(module, snapshotId);
        const entry = this.#registry.get(module);

        // Ops whose Durable commit is done finish their step 3 first: it commits too, and would make the preview stale.
        if (entry?.open) {
            await entry.journal.drain(2000);
        }

        const now = entry?.open
            ? { lastSeq: entry.lastSeq, tables: entry.tableVersions() }
            : this.#offline(module);
        const tablesNow = now?.tables ?? {};

        this.#compatible(module, manifest.tableVersionsBefore);

        const discards =
            now === undefined ? undefined : Math.max(0, now.lastSeq - manifest.storeLastSeq);
        const when = new Date(manifest.createdAt).toISOString();
        const body = {
            module,
            snapshotId,
            createdAt: manifest.createdAt,
            bytes: manifest.bytes,
            tablesNow,
            tablesThen: manifest.tableVersionsBefore,
            discardsCommits: discards ?? null,
            pendingIntents: manifest.pendingIntentOps.length,
            notice:
                discards === undefined
                    ? `Restoring puts the store of ${module} back as it was on ${when}: every store change saved after it is discarded (Pi Pocket cannot count them now). Conversation history stays as it is.`
                    : `Restoring puts the store of ${module} back as it was on ${when}: every store change saved after it is discarded. Conversation history stays as it is.`,
        };

        // Every commit moves the store's seq, and each open of a closed store counts: a write after the preview makes
        // its confirmation stale.
        return {
            ...body,
            confirm: this.#revision([
                module,
                snapshotId,
                manifest.sha256,
                entry?.open ?? false,
                entry?.opens ?? 0,
                now?.lastSeq ?? null,
                tablesNow,
                body.tablesThen,
            ]),
        };
    }

    /** Restores after the owner sent back `confirm` from `preview`. */
    async restore(
        module: string,
        snapshotId: string,
        confirm: string,
    ): Promise<OwnedStoreRestoreResult> {
        const entry = this.#registry.entry(module);

        return entry.gate.exclusive(async () => {
            const preview = await this.preview(module, snapshotId);

            if (typeof confirm !== "string" || preview.confirm !== confirm) {
                throw new HttpError(
                    409,
                    "The store or the snapshot changed since the preview. Review the restore again.",
                );
            }

            const { file } = await this.#snapshots.verified(module, snapshotId);
            const report = await entry.swapIn(file, this.#liveSpec(module));

            return {
                restored: true,
                snapshotId,
                rolledForwardOps: report.rolledForwardOps,
                alreadyAppliedOps: report.alreadyAppliedOps,
                skippedAgedOutOps: report.skippedAgedOutOps,
            };
        });
    }

    /**
     * A live version serves its own table versions: a snapshot at other versions would migrate again as it opens (with
     * no snapshot before it). Turn the module off first, or take back its staged change.
     */
    #compatible(module: string, then: Readonly<Record<string, number>>): void {
        const spec = this.#liveSpec(module);

        if (spec === undefined) {
            return;
        }

        for (const table of spec.tables) {
            if (then[table.name] !== undefined && then[table.name] !== table.version) {
                throw new HttpError(
                    409,
                    `The snapshot has version ${then[table.name]} of table ${table.name}, and ${module} runs version ${table.version}. Turn ${module} off first, or take back its staged change.`,
                );
            }
        }
    }

    /**
     * The last seq and table versions of a closed store, read from its file on a read-only connection: none with no
     * file (the restore discards nothing), undefined when the file cannot be read.
     */
    #offline(module: string): { lastSeq: number; tables: Record<string, number> } | undefined {
        const { dataDir } = this.#registry.options;
        let db: DatabaseSync | undefined;

        try {
            const path = this.#registry.get(module)?.path ?? storeFile(dataDir, module);

            if (!existsSync(path)) {
                return { lastSeq: 0, tables: {} };
            }

            db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });

            const meta = db.prepare("SELECT last_seq FROM chord_meta").get() as
                { last_seq: number | bigint } | undefined;

            if (meta === undefined) {
                return undefined;
            }

            return { lastSeq: Number(meta.last_seq), tables: storedVersions(dataDir, module) };
        } catch {
            return undefined;
        } finally {
            db?.close();
        }
    }

    #revision(facts: unknown): string {
        return createHmac("sha256", this.#secret).update(JSON.stringify(facts)).digest("hex");
    }
}
