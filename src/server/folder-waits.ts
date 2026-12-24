/**
 * What a session does while its folder does not answer (`folders.ts`): its request waits, one line in the session says
 * which folder, and it goes on by itself when the folder answers. Old instructions are never used in place of ones that
 * cannot be read; only a person can say to go on without them, for as long as they cannot be read.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { FileUnread, folders, FolderSilent, type ReadName } from "./folders.ts";

/** The line a session shows while it waits. `path` is the folder, or the file that cannot be read. */
export type FolderWait = { path: string; reason: "silent" | "unread"; detail?: string };

/** How soon a file that cannot be read is tried again. */
export const UNREAD_AGAIN = { ms: 5000 };

export class FolderWaits {
    readonly #waiting = new Map<ConversationId, { shown: FolderWait; skip: () => void }>();
    /** What a session goes on without, as a person chose: the read that failed, by folder. */
    readonly #skipped = new Map<ConversationId, Map<string, ReadName>>();
    readonly #changed: (id: ConversationId) => void;

    /** `changed` is called when a session's line comes or goes. */
    constructor(changed: (id: ConversationId) => void) {
        this.#changed = changed;
    }

    of(id: ConversationId): FolderWait | undefined {
        return this.#waiting.get(id)?.shown;
    }

    /** Whether anyone goes on without this folder's files now, so that the prompt can say so. */
    without(id: ConversationId, folder: string): boolean {
        return this.#skipped.get(id)?.has(folder) === true;
    }

    /** Go on without what the session waits for. False when it does not wait. */
    skip(id: ConversationId): boolean {
        const waiting = this.#waiting.get(id);

        waiting?.skip();

        return waiting !== undefined;
    }

    /**
     * What `attempt` gives, which reads `folder` with the read `name`; waits while the folder does not answer. Undefined
     * when a person chose to go on without it. Throws when `signal` stops it.
     */
    async run<T>(
        id: ConversationId,
        folder: string,
        name: ReadName,
        attempt: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T | undefined> {
        for (;;) {
            signal?.throwIfAborted();

            try {
                const value = await untilAborted(attempt(), signal);
                const skipped = this.#skipped.get(id);

                // The read that failed works again: what it reads counts from now on.
                if (skipped?.get(folder) === name) {
                    skipped.delete(folder);
                }

                return value;
            } catch (error) {
                if (!(error instanceof FolderSilent) && !(error instanceof FileUnread)) {
                    throw error;
                }

                if (this.without(id, folder)) {
                    return undefined;
                }

                await this.#wait(id, folder, name, error, signal);
            }
        }
    }

    async #wait(
        id: ConversationId,
        folder: string,
        name: ReadName,
        error: FolderSilent | FileUnread,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        const { promise: chosen, resolve: choose } = Promise.withResolvers<void>();
        let timer: NodeJS.Timeout | undefined;
        const back =
            error instanceof FolderSilent
                ? folders.back(folder, name)
                : new Promise<void>((resolve) => {
                      timer = setTimeout(resolve, UNREAD_AGAIN.ms);
                  });
        const waiting = {
            shown:
                error instanceof FolderSilent
                    ? ({ path: error.folder, reason: "silent" } as const)
                    : ({ path: error.path, reason: "unread", detail: error.message } as const),
            skip: () => {
                const skipped = this.#skipped.get(id) ?? new Map<string, ReadName>();

                skipped.set(folder, name);
                this.#skipped.set(id, skipped);
                choose();
            },
        };

        this.#waiting.set(id, waiting);
        this.#changed(id);

        try {
            await untilAborted(Promise.race([back, chosen]), signal);
        } finally {
            clearTimeout(timer);

            if (this.#waiting.get(id) === waiting) {
                this.#waiting.delete(id);
                this.#changed(id);
            }
        }
    }
}

/** `work`, or the signal's reason when it aborts first: a Stop never waits for a folder. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) {
        return work;
    }

    return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason as Error);

        if (signal.aborted) {
            stop();
        } else {
            signal.addEventListener("abort", stop, { once: true });
        }

        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
}
