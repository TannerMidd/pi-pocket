/** Words and defaults for background commands (`host.background`): how long one took, and how it ended. */
import type { BackgroundJob, BackgroundLimits } from "pi-pocket";

/** The limits that `host.background.setLimits` puts in place of one that is left out. */
export const DEFAULT_BACKGROUND_LIMITS: Readonly<BackgroundLimits> = Object.freeze({
    running: 10,
    /** Long enough for a slow step of a build, short enough to free a stuck helper. */
    commandQuietMs: 15 * 60_000,
    /** Longer, as a watcher or a test run can be quiet a while. A quiet server starts with `quietMinutes: 0`. */
    taskQuietMs: 60 * 60_000,
    heavy: 1,
});

/** How a background command's message to Pi starts, so Pi (and people reading along) know where it came from. */
export const BACKGROUND_PREFIX = "[background] ";

/** A length of time in words: 45s, 3m 12s, 3m 05s, 2h 05m. */
export function duration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    }

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

/** The facts of a command that its outcome tells. */
export type BackgroundOutcome = Pick<BackgroundJob, "status" | "pid"> &
    Partial<Pick<BackgroundJob, "queued" | "by" | "why" | "code" | "logFailed" | "left">>;

/** How a command ended, in words, with what it left running. */
export function outcome(item: BackgroundOutcome): string {
    const left = item.left?.length ?? 0;

    return left === 0
        ? ending(item)
        : `${ending(item)}; ${left === 1 ? "1 process it started still runs" : `${left} processes it started still run`} outside it (a daemon: pid ${item.left!.join(", ")}), which a stop ends`;
}

function ending(item: BackgroundOutcome): string {
    switch (item.status) {
        case "starting":
            return "starting";
        case "running":
            return item.queued ? "queued: it waits for a turn among the heavy tasks" : "running";
        case "stopped":
            if (item.by === "person") {
                return "stopped by a person";
            }

            return item.why === undefined ? "stopped" : `stopped by Pi Pocket: ${item.why}`;
        case "lost":
            return item.pid === 0
                ? "has an unknown outcome: a restart cut its start off, and no process or exit code of it was found (it may have run and ended, or never started)"
                : "ended without an exit code (killed by a signal, or the machine restarted)";
        default:
            return item.logFailed === undefined
                ? `exited with code ${item.code ?? "?"}`
                : `exited with code ${item.code ?? "?"}, but its log failed (split exited with code ${item.logFailed}; a full disk?), so its output may stop short`;
    }
}
