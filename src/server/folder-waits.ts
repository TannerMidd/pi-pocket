/**
 * What a session does while its folder does not answer (`folders.ts`): its request waits, one line in the session says
 * which folder, and it goes on by itself when the folder answers. Old instructions are never used in place of ones that
 * do not come. An error is an answer: only a folder that says nothing is waited for.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { folders, FolderSilent, type ReadName } from "./folders.ts";

/** The line a session shows. `path` is the folder. */
export type FolderWait = { path: string };

export class FolderWaits {
    readonly #waiting = new Map<ConversationId, Set<FolderWait>>();
    readonly #tell: (id: ConversationId) => void;
    /** The folder in the line of each session, as last told. */
    readonly #told = new Map<ConversationId, string>();

    /** `changed` is called when a session's line comes, goes, or names another folder: never for a new try. */
    constructor(changed: (id: ConversationId) => void) {
        this.#tell = changed;
    }

    #changed(id: ConversationId): void {
        const path = this.of(id)?.path;

        if (path === this.#told.get(id)) {
            return;
        }

        if (path === undefined) {
            this.#told.delete(id);
        } else {
            this.#told.set(id, path);
        }

        this.#tell(id);
    }

    of(id: ConversationId): FolderWait | undefined {
        const [first] = this.#waiting.get(id) ?? [];

        return first;
    }

    /**
     * What `attempt` gives, which reads `folder` with the read `name`; waits while the folder does not answer. Throws
     * when `signal` stops it, and each other error of the read.
     */
    async run<T>(
        id: ConversationId,
        folder: string,
        name: ReadName,
        attempt: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const waiting: FolderWait = { path: folder };

        try {
            for (let tries = 0; ; tries++) {
                signal?.throwIfAborted();

                try {
                    // The line stays during a new try.
                    return await untilAborted(attempt(), signal);
                } catch (error) {
                    if (!(error instanceof FolderSilent)) {
                        throw error;
                    }
                }

                this.#waiting.set(id, (this.#waiting.get(id) ?? new Set()).add(waiting));
                this.#changed(id);
                await untilAborted(folders.back(folder, name, tries), signal);
            }
        } finally {
            const all = this.#waiting.get(id);

            if (all?.delete(waiting) === true) {
                if (all.size === 0) {
                    this.#waiting.delete(id);
                }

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
