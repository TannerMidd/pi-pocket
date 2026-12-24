/**
 * What a session does while its folder does not answer (`folders.ts`): its request waits, one line in the session says
 * which folder, and it goes on by itself when the folder answers. Old instructions are never used in place of ones that
 * cannot be read. Only a person can say to go on without them: that counts for the message Pi works on, and for each
 * read of that folder that does not answer. What a folder that answers has wrong besides is asked about on its own.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import { FileUnread, folders, FolderSilent, type ReadName } from "./folders.ts";

/** The line a session shows. `path` is the folder, or the file that cannot be read; `left`: what it went on without. */
export type FolderWait = {
    path: string;
    reason: "silent" | "unread";
    detail?: string;
    left?: string[];
};

/** How soon a file that cannot be read is tried again. */
export const UNREAD_AGAIN = { ms: 5000 };
/** How long a folder that a person chose to go on without still gets for each read. */
export const SKIPPED_READ = { ms: 500 };

/** In place of what a read gives, when a person chose to go on without it. */
export const LEFT_OUT = Symbol("left out");

/** What a read is of, for the line that says what was left out. */
const PARTS: Partial<Record<ReadName, string>> = {
    prompt: "AGENTS.md and skills",
    designSystem: "the design system",
    designText: "the design system",
    projectFolder: "the project's lessons",
};

type Waiting = { shown: FolderWait; fault: string; choose: () => void };

/** What a person chose to go on without, for the message Pi works on. */
type Skipped = { path: string; reason: FolderWait["reason"]; left: Set<string>; by: User };

const faultOf = (error: FolderSilent | FileUnread, folder: string) =>
    error instanceof FolderSilent ? `silent\0${folder}` : `unread\0${error.path}`;

export class FolderWaits {
    readonly #waiting = new Map<ConversationId, Set<Waiting>>();
    readonly #skipped = new Map<ConversationId, Map<string, Skipped>>();
    readonly #changed: (id: ConversationId) => void;

    /** `changed` is called when a session's line comes or goes. */
    constructor(changed: (id: ConversationId) => void) {
        this.#changed = changed;
    }

    of(id: ConversationId): FolderWait | undefined {
        const [waiting] = this.#waiting.get(id) ?? [];

        if (waiting !== undefined) {
            return waiting.shown;
        }

        for (const { path, reason, left } of this.#skipped.get(id)?.values() ?? []) {
            if (left.size > 0) {
                return { path, reason, left: [...left] };
            }
        }

        return undefined;
    }

    /** Go on without what the session waits for now, as `by` chose. False when it does not wait. */
    skip(id: ConversationId, by: User): boolean {
        const [first] = this.#waiting.get(id) ?? [];

        if (first === undefined) {
            return false;
        }

        const skipped = this.#skipped.get(id) ?? new Map<string, Skipped>();

        skipped.set(first.fault, {
            path: first.shown.path,
            reason: first.shown.reason,
            left: new Set(),
            by,
        });
        this.#skipped.set(id, skipped);

        for (const each of [...this.#waiting.get(id)!]) {
            if (each.fault === first.fault) {
                each.choose();
            }
        }

        return true;
    }

    /** The run is over: the next message waits for the folder again. Gives what this one went on without. */
    runEnded(id: ConversationId): { by: User; path: string; left: string[] }[] {
        const skipped = [...(this.#skipped.get(id)?.values() ?? [])];

        if (this.#skipped.delete(id)) {
            this.#changed(id);
        }

        return skipped
            .filter(({ left }) => left.size > 0)
            .map(({ by, path, left }) => ({ by, path, left: [...left] }));
    }

    /**
     * What `attempt` gives, which reads `folder` with the read `name`; waits while the folder does not answer.
     * `LEFT_OUT` when a person chose to go on without it. Throws when `signal` stops it.
     */
    async run<T>(
        id: ConversationId,
        folder: string,
        name: ReadName,
        attempt: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T | typeof LEFT_OUT> {
        for (;;) {
            signal?.throwIfAborted();

            try {
                const silent = this.#skipped.get(id)?.has(`silent\0${folder}`) === true;

                return await untilAborted(silent ? briefly(attempt(), folder) : attempt(), signal);
            } catch (error) {
                if (!(error instanceof FolderSilent) && !(error instanceof FileUnread)) {
                    throw error;
                }

                const skipped = this.#skipped.get(id)?.get(faultOf(error, folder));

                if (skipped !== undefined) {
                    const part = PARTS[name] ?? "a part of it";

                    if (!skipped.left.has(part)) {
                        skipped.left.add(part);
                        this.#changed(id);
                    }

                    return LEFT_OUT;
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
        const waiting: Waiting = {
            shown:
                error instanceof FolderSilent
                    ? { path: error.folder, reason: "silent" }
                    : { path: error.path, reason: "unread", detail: error.message },
            fault: faultOf(error, folder),
            choose,
        };
        const all = this.#waiting.get(id) ?? new Set();

        all.add(waiting);
        this.#waiting.set(id, all);
        this.#changed(id);

        try {
            await untilAborted(Promise.race([back, chosen]), signal);
        } finally {
            clearTimeout(timer);
            all.delete(waiting);

            if (all.size === 0 && this.#waiting.get(id) === all) {
                this.#waiting.delete(id);
            }

            this.#changed(id);
        }
    }
}

/** `read`, which counts as silent soon: a person chose not to wait for this folder. */
function briefly<T>(read: Promise<T>, folder: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;

    return Promise.race([
        read,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new FolderSilent(folder)), SKIPPED_READ.ms);
        }),
    ]).finally(() => clearTimeout(timer));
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
