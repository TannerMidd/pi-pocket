/**
 * The verified backup before a server starts (design §2.2 step 1, the owner's decision 2). The launcher runs it with the
 * server stopped: `pi-pocket backup --verify` copies the data folder, checks the copy, and writes the marker
 * `backup-verified.json` into the data folder. Once the marker is there, nothing runs again. Without one, a start after
 * an update of the app does not start the new version: the update goes back, and the version before starts. Any other
 * start goes on, and knots stay read-only until a backup is made. Only Node's own modules: an update cannot break the
 * launcher.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupMarker } from "../server/api/data.ts";

/** The marker's file in the data folder (`KNOT_STORE.backupMarker`). */
export const BACKUP_MARKER = "backup-verified.json";

/** How long the backup may take: a large data folder is copied and read again. */
export const BACKUP_LIMIT_MS = 60 * 60_000;

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** The verified backup marker of `data`, or undefined when there is none or it is not whole. */
export function verifiedBackup(data: string): BackupMarker | undefined {
    let marker: Partial<BackupMarker>;

    try {
        marker = JSON.parse(readFileSync(join(data, BACKUP_MARKER), "utf8"));
    } catch {
        return undefined;
    }

    const documents = marker?.documents;

    return marker !== null &&
        typeof marker === "object" &&
        marker.version === 1 &&
        typeof marker.path === "string" &&
        marker.path !== "" &&
        typeof marker.at === "string" &&
        isCount(marker.knots) &&
        isCount(marker.links) &&
        isCount(marker.grants) &&
        documents !== null &&
        typeof documents === "object" &&
        !Array.isArray(documents) &&
        Object.values(documents).every(
            (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
        )
        ? (marker as BackupMarker)
        : undefined;
}

/** The version in the app's `package.json`, or undefined. */
export function versionAt(appRoot: string): string | undefined {
    try {
        const version = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")).version;

        return typeof version === "string" ? version : undefined;
    } catch {
        return undefined;
    }
}

/** Run `pi-pocket backup --verify` of the app in `appRoot` for `data`. Resolves with its exit code. */
export function runBackup(
    appRoot: string,
    data: string,
    log: (line: string) => void,
    limitMs = BACKUP_LIMIT_MS,
): Promise<number | null> {
    return new Promise((resolve) => {
        const child = spawn(
            process.execPath,
            [join(appRoot, "bin", "pi-pocket.js"), "backup", "--verify", "--data", data],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        const timer = setTimeout(() => child.kill("SIGKILL"), limitMs);

        const lines = (chunk: Buffer) => {
            for (const line of chunk.toString("utf8").split(/\r?\n/)) {
                if (line.trim() !== "") {
                    log(`  backup: ${line}`);
                }
            }
        };

        child.stdout.on("data", lines);
        child.stderr.on("data", lines);
        child.on("error", (error) => log(`  backup: ${error.message}`));
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });
}

/** What the launcher does next. `line` says why, for its log. */
export type BackupStep =
    | { readonly start: true; readonly line?: string }
    | { readonly start: false; readonly line: string };

export interface BackupStepOptions {
    readonly appRoot: string;
    readonly data: string;
    /** `pi-pocket backup --verify`; resolves with its exit code. */
    readonly backup: () => Promise<number | null>;
    /** The update that waits to start, if any (`readPending` of `update-state.ts`). */
    readonly pending: () => { readonly toVersion?: string } | undefined;
    /** Put back the version before the update (`rollBackUpdate`): what was done, in words. */
    readonly rollBack: () => string | undefined;
}

/**
 * Before a server starts: a verified backup marker, or the backup that makes one. With no verified backup after an
 * update, the new version does not start: the update goes back, or, when it cannot, nothing starts.
 */
export async function backupBeforeStart(options: BackupStepOptions): Promise<BackupStep> {
    if (verifiedBackup(options.data) !== undefined) {
        return { start: true };
    }

    const code = await options.backup();
    const marker = verifiedBackup(options.data);

    if (marker !== undefined) {
        return {
            start: true,
            line: `Made and verified a backup of the data folder, in ${marker.path}.`,
        };
    }

    const why = `The backup of the data folder did not verify (${code === null ? "stopped" : `exit code ${code}`}).`;
    const pending = options.pending();

    if (pending === undefined) {
        return {
            start: true,
            line: `${why} Knots stay read-only until a backup is made: quit Pi Pocket, run \`pi-pocket backup --verify\`, and start it again.`,
        };
    }

    let undone: string | undefined;

    try {
        undone = options.rollBack();
    } catch (error) {
        undone = (error as Error).message;
    }

    // The new version must not start without a backup: only a version before it, back on disk, may.
    const now = versionAt(options.appRoot);

    if (
        options.pending() === undefined &&
        now !== undefined &&
        (pending.toVersion === undefined || now !== pending.toVersion)
    ) {
        return { start: true, line: `${why} The update does not start: ${undone ?? ""}`.trim() };
    }

    const name =
        pending.toVersion === undefined ? "The new version" : `Pi Pocket ${pending.toVersion}`;

    return {
        start: false,
        line: `${why} ${name} does not start without one, and the version before could not come back${undone ? ` (${undone})` : ""}. Run \`pi-pocket backup --verify\`, then start Pi Pocket again.`,
    };
}
