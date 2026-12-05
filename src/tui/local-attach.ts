/**
 * Pure helpers extracted from `session-controller.ts`: local attachment path resolution & bounded async reader
 *, paging trigger (`shouldLoadEarlier`), full-entry fetch selection (`fullEntryIdsToFetch`), and
 * session user-message history extraction (`userHistoryMessages`).
 */
import { constants as fsConstants } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ClientEntry } from "../server/projection.ts";
import type { ScreenMode } from "./status-tracker.ts";
import { loadedFrom, type SessionView } from "./state.ts";
import type { Row } from "./row-helpers.ts";

/**
 * Determine whether the active session should load the next page of earlier entries.
 * Returns the `before` entry id to request, or `undefined` when no load is needed.
 */
export function shouldLoadEarlier(
    mode: ScreenMode,
    view: SessionView | undefined,
    loadingSession: number | undefined,
    scrollTop: number,
    selectedIndex: number,
): number | undefined {
    if (mode !== "session" || view === undefined || loadingSession === view.id) {
        return undefined;
    }

    const start = loadedFrom(view);

    if (start <= 0) {
        return undefined;
    }

    const nearTop = scrollTop <= 6;
    const selectingTop = selectedIndex >= 0 && selectedIndex <= 3;

    if (!nearTop && !selectingTop) {
        return undefined;
    }

    return view.order[start];
}

/** Return the entry ids that must be fetched in full when `row` is expanded, viewed in detail, or copied. */
export function fullEntryIdsToFetch(row: Row): number[] {
    if (row.kind === "activity") {
        if (row.loneThought && row.steps[0] !== undefined) {
            return fullEntryIdsToFetch(row.steps[0]);
        }

        return [];
    }

    const ids: number[] = [];

    if (row.kind === "thinking" && row.partial === true && row.entryId !== undefined) {
        ids.push(row.entryId);
    } else if (row.kind === "call") {
        if ((row.partial === true || row.argsClipped !== undefined) && row.entryId !== undefined) {
            ids.push(row.entryId);
        }

        if (
            (row.partial === true || row.resultClipped !== undefined) &&
            row.resultEntryId !== undefined
        ) {
            ids.push(row.resultEntryId);
        }
    } else if (row.kind === "note" && row.truncated !== undefined && row.entryId !== undefined) {
        ids.push(row.entryId);
    }

    return ids;
}

/** Maximum local attachment size (matches the server's 50 MiB upload limit). */
export const MAX_ATTACH_BYTES = 50 * 1024 * 1024;

/** Resolve a user-entered local attachment path against `~` and the local launch directory. */
export function resolveLocalAttachPath(
    rawPath: string,
    localCwd: string,
    home = homedir(),
): string {
    const expanded = rawPath.startsWith("~/")
        ? resolve(home, rawPath.slice(2))
        : rawPath === "~"
          ? home
          : rawPath;

    return isAbsolute(expanded) ? expanded : resolve(localCwd, expanded);
}

/**
 * Read a local file asynchronously with a strict byte cap, accepting only regular files and supporting cancellation
 *. Uses `O_NONBLOCK` on POSIX so opening a FIFO or special device cannot block the TUI event loop.
 */
export async function readLocalFileBounded(
    fullPath: string,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
    const maxBytes = options.maxBytes ?? MAX_ATTACH_BYTES;
    const signal = options.signal;

    if (signal?.aborted) {
        const err = new Error("Attachment cancelled.");

        err.name = "AbortError";

        throw err;
    }

    const flags =
        fsConstants.O_RDONLY |
        (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
    const handle = await openFile(fullPath, flags);

    try {
        const stat = await handle.stat();

        if (!stat.isFile()) {
            throw new Error("Only regular files can be attached.");
        }

        if (stat.size > maxBytes) {
            throw new Error(
                `File is too large (${Math.ceil(stat.size / (1024 * 1024))} MiB; limit is ${Math.floor(maxBytes / (1024 * 1024))} MiB).`,
            );
        }

        const chunkSize = Math.min(64 * 1024, Math.max(4096, maxBytes));
        const chunks: Buffer[] = [];
        let total = 0;

        while (true) {
            if (signal?.aborted) {
                const err = new Error("Attachment cancelled.");

                err.name = "AbortError";

                throw err;
            }

            const buf = Buffer.allocUnsafe(chunkSize);
            const { bytesRead } = await handle.read(buf, 0, chunkSize, null);

            if (bytesRead === 0) {
                break;
            }

            total += bytesRead;

            if (total > maxBytes) {
                throw new Error(
                    `File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB attachment limit.`,
                );
            }

            chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
        }

        return Buffer.concat(chunks, total);
    } finally {
        await handle.close().catch(() => {});
    }
}

/** Extract the user's own previous messages from `view` for composer ↑ history seeding. */
export function userHistoryMessages(view: SessionView, me: string | undefined): string[] {
    return view.order
        .map((id) => view.entries.get(id))
        .filter(
            (entry): entry is Extract<ClientEntry, { kind: "user" }> =>
                entry?.kind === "user" && (entry.from === undefined || entry.from === me),
        )
        .map((entry) => entry.text);
}
