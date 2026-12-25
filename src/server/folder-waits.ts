/**
 * What a session does while its folder does not answer (`folders.ts`): its request waits, one line in the session says
 * which folder, and it goes on by itself when the folder answers. Old instructions are never used in place of ones that
 * cannot be read. Only a person can say to go on without them: that counts for the message Pi works on, and for each
 * read of that folder that does not answer. What a folder that answers has wrong besides is asked about on its own.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { setTimeout as delay } from "node:timers/promises";
import type { User } from "./config.ts";
import { FileUnread, folders, FolderSilent, type ReadName } from "./folders.ts";

/**
 * The line a session shows. `path` is the folder, or the file that cannot be read; `left`: what it went on without.
 * `held`: a process from before a restart may still write there (`agent-process.ts`), so nobody can go on without it.
 */
export type FolderWait = {
    path: string;
    reason: "silent" | "unread" | "held";
    detail?: string;
    left?: string[];
    /** The process of `held`. */
    pid?: number;
};

/** How soon a file that cannot be read is tried again: the first time, then twice as long, up to 30 s. */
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

type Waiting = {
    shown: FolderWait;
    fault: string;
    chosen: Promise<typeof CHOSEN>;
    choose: () => void;
    /** Chosen already. */
    over: boolean;
};

const CHOSEN = Symbol("chosen");

/** What a person chose to go on without, for the message Pi works on. */
type Skipped = { path: string; reason: FolderWait["reason"]; left: Set<string>; by: User };

const faultOf = (error: FolderSilent | FileUnread, folder: string) =>
    error instanceof FolderSilent ? `silent\0${folder}` : `unread\0${error.path}`;

export class FolderWaits {
    readonly #waiting = new Map<ConversationId, Set<Waiting>>();
    readonly #skipped = new Map<ConversationId, Map<string, Skipped>>();
    readonly #tell: (id: ConversationId) => void;
    /** The line of each session, as last told. */
    readonly #told = new Map<ConversationId, string>();

    /** `changed` is called when a session's line comes, goes, or says something else: never for a new try. */
    constructor(changed: (id: ConversationId) => void) {
        this.#tell = changed;
    }

    #changed(id: ConversationId): void {
        const line = JSON.stringify(this.of(id));

        if (line === this.#told.get(id)) {
            return;
        }

        if (line === undefined) {
            this.#told.delete(id);
        } else {
            this.#told.set(id, line);
        }

        this.#tell(id);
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
        const first = [...(this.#waiting.get(id) ?? [])].find(
            ({ shown }) => shown.reason !== "held",
        );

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
        let waiting: Waiting | undefined;

        try {
            for (let tries = 0; ; tries++) {
                signal?.throwIfAborted();

                try {
                    const silent = this.#skipped.get(id)?.has(`silent\0${folder}`) === true;
                    const read = silent ? briefly(attempt(), folder) : attempt();
                    // The line stays during a new try, and a person can still choose.
                    const got = await untilAborted<T | typeof CHOSEN>(
                        waiting === undefined ? read : Promise.race([read, waiting.chosen]),
                        signal,
                    );

                    if (got !== CHOSEN) {
                        return got;
                    }
                } catch (error) {
                    if (!(error instanceof FolderSilent) && !(error instanceof FileUnread)) {
                        throw error;
                    }

                    const fault = faultOf(error, folder);
                    const skipped = this.#skipped.get(id)?.get(fault);

                    if (skipped !== undefined) {
                        const part = PARTS[name] ?? "a part of it";

                        if (!skipped.left.has(part)) {
                            skipped.left.add(part);
                            this.#changed(id);
                        }

                        return LEFT_OUT;
                    }

                    if (waiting?.fault !== fault) {
                        this.#over(id, waiting);
                        waiting = this.#wait(id, error, fault);
                    }

                    const again = new AbortController();
                    const back =
                        error instanceof FolderSilent
                            ? folders.back(folder, name, tries)
                            : delay(
                                  Math.min(UNREAD_AGAIN.ms * 2 ** Math.min(tries, 10), 30_000),
                                  undefined,
                                  { signal: again.signal },
                              ).catch(() => {});

                    try {
                        await untilAborted(Promise.race([back, waiting.chosen]), signal);
                    } finally {
                        again.abort();
                    }
                }

                if (waiting?.over === true) {
                    // What a person chose counts from here on: it is no longer waited for.
                    this.#over(id, waiting);
                    waiting = undefined;
                }
            }
        } finally {
            this.#over(id, waiting);
        }
    }

    /** Wait until the process `pid` writes in `path` no more, with the line. Fails when `signal` stops it. */
    async held(
        id: ConversationId,
        { path, pid }: { path: string; pid: number },
        gone: Promise<void>,
        signal: AbortSignal,
    ): Promise<void> {
        const waiting: Waiting = {
            shown: { path, reason: "held", pid },
            fault: `held\0${pid}`,
            chosen: new Promise(() => {}),
            choose: () => {},
            over: false,
        };

        this.#add(id, waiting);

        try {
            await untilAborted(gone, signal);
        } finally {
            this.#over(id, waiting);
        }
    }

    #add(id: ConversationId, waiting: Waiting): void {
        const all = this.#waiting.get(id) ?? new Set();

        all.add(waiting);
        this.#waiting.set(id, all);
        this.#changed(id);
    }

    #wait(id: ConversationId, error: FolderSilent | FileUnread, fault: string): Waiting {
        const { promise: chosen, resolve } = Promise.withResolvers<typeof CHOSEN>();
        const waiting: Waiting = {
            shown:
                error instanceof FolderSilent
                    ? { path: error.folder, reason: "silent" }
                    : { path: error.path, reason: "unread", detail: error.message },
            fault,
            chosen,
            choose: () => {
                waiting.over = true;
                resolve(CHOSEN);
            },
            over: false,
        };

        this.#add(id, waiting);

        return waiting;
    }

    #over(id: ConversationId, waiting: Waiting | undefined): void {
        const all = this.#waiting.get(id);

        if (waiting === undefined || all?.delete(waiting) !== true) {
            return;
        }

        if (all.size === 0) {
            this.#waiting.delete(id);
        }

        this.#changed(id);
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
