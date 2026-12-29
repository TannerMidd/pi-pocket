/**
 * `.status.json` in the drop-in folder: how each of the owner's drop-ins stands, for an agent (or a person) who writes
 * one. An agent cannot see the owner's notices, so without it an edit that does not load looks like one that does. The
 * loader writes it (`reload.ts`); nothing reads it back.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STATUS_FILE = ".status.json";
/** An error can quote what a module read: enough to mend it, not a page of it. */
const ERROR_LENGTH = 2000;

export interface DropInStatus {
    /**
     * `off`: the owner has not turned it on. `loaded`: its latest version runs. `kept`: the latest version did not load,
     * and the one before still runs. `failed`: it is on, and nothing of it runs.
     */
    state: "off" | "loaded" | "kept" | "failed";
    /** Why the latest version did not load. */
    error?: string;
    /** When Pi Pocket last tried to load it: compare it with when you saved the file. */
    triedAt?: string;
}

export function statusOf(module: {
    enabled: boolean;
    running: boolean;
    error?: string;
    triedAt?: number;
}): DropInStatus {
    const { enabled, running, error, triedAt } = module;

    if (!enabled) {
        return { state: "off" };
    }

    return {
        state: error === undefined && running ? "loaded" : running ? "kept" : "failed",
        ...(error === undefined ? {} : { error: error.slice(0, ERROR_LENGTH) }),
        ...(triedAt === undefined ? {} : { triedAt: new Date(triedAt).toISOString() }),
    };
}

/** Write the file whole, for its owner alone, when it says something new. A folder that takes no file has none. */
export function writeStatus(folder: string, extensions: Record<string, DropInStatus>): void {
    const target = join(folder, STATUS_FILE);
    const text = `${JSON.stringify({ about: "Written by Pi Pocket: how each drop-in here stands. Only the owner turns one on.", extensions }, null, 2)}\n`;
    const aside = join(folder, `${STATUS_FILE}.${randomUUID()}.tmp`);

    try {
        if (readFileSync(target, "utf8") === text) {
            return;
        }
    } catch {
        // Not there yet.
    }

    try {
        writeFileSync(aside, text, { mode: 0o600 });
        renameSync(aside, target);
    } catch {
        rmSync(aside, { force: true });
    }
}
