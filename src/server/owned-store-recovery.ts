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
import type { OwnedStoreRestoreResult } from "./api/owned-store.ts";
import { HttpError } from "./errors.ts";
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
    /** Commits of the store since the snapshot, which the restore discards. */
    readonly discardsCommits: number;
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
        const tablesNow = entry?.open ? entry.tableVersions() : {};
        const lastSeq = entry?.open ? entry.lastSeq : manifest.storeLastSeq;

        this.#compatible(module, manifest.tableVersionsBefore);

        const body = {
            module,
            snapshotId,
            createdAt: manifest.createdAt,
            bytes: manifest.bytes,
            tablesNow,
            tablesThen: manifest.tableVersionsBefore,
            discardsCommits: Math.max(0, lastSeq - manifest.storeLastSeq),
            pendingIntents: manifest.pendingIntentOps.length,
            notice: `Restoring puts the store of ${module} back as it was on ${new Date(
                manifest.createdAt,
            ).toISOString()}: every store change saved after it is discarded. Conversation history stays as it is.`,
        };

        // Not the store's seq: steps 3 of the intent journal move it on their own while the owner reads.
        return {
            ...body,
            confirm: this.#revision([
                module,
                snapshotId,
                manifest.sha256,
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

    #revision(facts: unknown): string {
        return createHmac("sha256", this.#secret).update(JSON.stringify(facts)).digest("hex");
    }
}
