/**
 * Reads of a project's folder, in a process of their own (`folder-helper.ts`). A folder in iCloud, on a network, or on
 * a disk that went away can hold a read for minutes, and a synchronous read holds everything in its process: in the
 * server, every session. So the server never reads such a folder itself. It asks here (`folder-reads.ts` has the
 * reads), and a read that takes too long ends with its process while the server goes on.
 *
 * - One read at a time in each process, and two at most for one folder, so a folder that hangs never holds the others.
 * - A read past its time limit fails with `FolderSilent`. The ones that sessions wait for (`WAITED`) are tried again
 *   until the folder answers; until then the same read fails at once (`back` says when it is worth asking again).
 *
 * `PI_POCKET_FOLDER_HELPER=0` turns this off: the reads then run in the server, as before 0.37.
 */
import { type ChildProcess, fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { APP_ROOT } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { reads } from "./folder-reads.ts";

type Reads = typeof reads;
export type ReadName = keyof Reads;
export type ReadArgs<Name extends ReadName> = Parameters<Reads[Name]>;
export type ReadResult<Name extends ReadName> = Awaited<ReturnType<Reads[Name]>>;

/** What the server sends a helper, and what comes back: `started` once the code of the read is loaded. */
export type Ask = { id: number; name: ReadName; args: unknown[] };
export type Answer =
    | { id: number; started: true }
    | { id: number; value: unknown }
    | { id: number; error: { message: string; status?: number; unread?: string; more: object } };

/** Times and counts; tests make them small. */
export const FOLDER_LIMITS = {
    /** How long a read may take before its folder counts as not answering. */
    readMs: 10_000,
    /** Each new try gets twice the time of the one before, up to this: a slow folder still gets its answer. */
    longestMs: 60_000,
    /** How long a helper may take to load the code of a read. */
    startMs: 60_000,
    /** A read nobody asked for in this time is not tried again until someone does. */
    forgetMs: 5 * 60_000,
    /** A helper more than the first ends after this long with nothing to do. */
    idleMs: 60_000,
    helpers: 8,
    /** New tries that may run at once: the rest of the helpers stay free for folders that answer. */
    retries: 3,
    perFolder: 2,
    /** How long the helpers at work must be busy before another one starts: most reads end sooner. */
    spreadMs: 100,
};

/** A folder that did not answer in time. */
export class FolderSilent extends HttpError {
    readonly folder: string;

    constructor(folder: string) {
        super(409, `This folder does not answer: ${folder}. Try again when it does.`);
        this.folder = folder;
    }
}

/** What could not be read, though its folder answers, where going on without it must be a person's choice. */
export class FileUnread extends Error {
    readonly path: string;

    constructor(path: string, message: string) {
        super(message);
        this.path = path;
    }
}

/** The reads that a session, or a view that looks again and again, waits for. Never one that writes. */
const WAITED: ReadonlySet<ReadName> = new Set<ReadName>([
    "prompt",
    "trustChanged",
    "projectFolder",
    "designSystem",
    "designText",
    "headIn",
]);

type Job = {
    id: number;
    folder: string;
    lane: string;
    name: ReadName;
    args: unknown[];
    limitMs: number;
    retry: boolean;
    done: (value: unknown) => void;
    fail: (error: unknown) => void;
};

type Helper = {
    proc: ChildProcess;
    job: Job | undefined;
    since: number;
    timer: NodeJS.Timeout | undefined;
};

/** The read that a job's process was ended for; `gone` resolves once that process is. */
class TimedOut extends FolderSilent {
    readonly gone: Promise<void>;

    constructor(folder: string, gone: Promise<void>) {
        super(folder);
        this.gone = gone;
    }
}

export class Folders {
    readonly #helpers = new Set<Helper>();
    readonly #queue: Job[] = [];
    /** Reads under way, so that sessions that ask the same at once share one. */
    readonly #shared = new Map<string, Promise<unknown>>();
    /** The reads whose folder does not answer now, by lane, and when each was last asked for. */
    readonly #silent = new Map<string, { asked: number; back: Promise<void> }>();
    #ids = 0;
    #spread: NodeJS.Timeout | undefined;

    /** Whether reads run in the helper: read on each use, so a test can turn it off. */
    get on(): boolean {
        return process.env.PI_POCKET_FOLDER_HELPER !== "0";
    }

    /**
     * Run one of `reads` for `folder`. Fails with `FolderSilent` when the folder does not answer in time, and at once
     * while the same read of it is known not to.
     */
    read<Name extends ReadName>(
        folder: string,
        name: Name,
        ...args: ReadArgs<Name>
    ): Promise<ReadResult<Name>> {
        if (!this.on) {
            return import("./folder-reads.ts").then(async ({ loadRead }) =>
                (await loadRead(name))(...args),
            ) as Promise<ReadResult<Name>>;
        }

        const lane = laneOf(folder, name);
        const silent = this.#silent.get(lane);

        if (silent !== undefined) {
            silent.asked = Date.now();

            return Promise.reject(new FolderSilent(folder));
        }

        const key = JSON.stringify([lane, args]);
        let shared = this.#shared.get(key);

        if (shared === undefined) {
            shared = this.#once(folder, name, args).finally(() => this.#shared.delete(key));
            this.#shared.set(key, shared);
        }

        return shared as Promise<ReadResult<Name>>;
    }

    /** Resolves when a read that failed with `FolderSilent` is worth asking again. */
    back(folder: string, name: ReadName): Promise<void> {
        const silent = this.#silent.get(laneOf(folder, name));

        if (silent === undefined) {
            return Promise.resolve();
        }

        silent.asked = Date.now();

        return silent.back;
    }

    async #once(folder: string, name: ReadName, args: unknown[]): Promise<unknown> {
        try {
            return await this.#run(folder, name, args, FOLDER_LIMITS.readMs, false);
        } catch (error) {
            if (error instanceof TimedOut && WAITED.has(name)) {
                const lane = laneOf(folder, name);

                // Another read of the lane may have marked it already: one of them tries again.
                if (!this.#silent.has(lane)) {
                    const state = { asked: Date.now(), back: Promise.resolve() };

                    this.#silent.set(lane, state);
                    state.back = this.#retry(folder, name, args, error.gone, state).finally(() =>
                        this.#silent.delete(lane),
                    );
                }
            }

            throw error;
        }
    }

    /** Read again until the folder answers, or until nobody has asked for a while. */
    async #retry(
        folder: string,
        name: ReadName,
        args: unknown[],
        gone: Promise<void>,
        state: { asked: number },
    ): Promise<void> {
        let limit = FOLDER_LIMITS.readMs;
        let patience = FOLDER_LIMITS.longestMs;

        while (Date.now() - state.asked < FOLDER_LIMITS.forgetMs) {
            // A process that the system still holds in a read has not ended, and a second one would only be held as
            // well. Not without an end, as nothing says that the first one ever goes, but longer each time.
            const wait = new AbortController();

            if (
                (await Promise.race([
                    gone,
                    delay(patience, "late", { signal: wait.signal, ref: false }).catch(() => {}),
                ])) === "late"
            ) {
                patience *= 2;
            }

            wait.abort();
            limit = Math.min(limit * 2, FOLDER_LIMITS.longestMs);

            try {
                await this.#run(folder, name, args, limit, true);

                return;
            } catch (error) {
                if (!(error instanceof TimedOut)) {
                    // It answered, if only with an error: the next read says which.
                    return;
                }

                gone = error.gone;
            }
        }
    }

    #run(
        folder: string,
        name: ReadName,
        args: unknown[],
        limitMs: number,
        retry: boolean,
    ): Promise<unknown> {
        return new Promise((done, fail) => {
            this.#queue.push({
                id: ++this.#ids,
                folder,
                lane: laneOf(folder, name),
                name,
                args,
                limitMs,
                retry,
                done,
                fail,
            });
            this.#next();
        });
    }

    /** Give each job that may run now a helper. */
    #next(): void {
        for (let at = 0; at < this.#queue.length;) {
            const job = this.#queue[at]!;
            const running = [...this.#helpers].flatMap((each) => each.job ?? []);
            const held =
                running.filter((each) => each.folder === job.folder).length >=
                    FOLDER_LIMITS.perFolder ||
                (job.retry && running.filter((each) => each.retry).length >= FOLDER_LIMITS.retries);
            const helper = held
                ? undefined
                : ([...this.#helpers].find((each) => each.job === undefined) ?? this.#start());

            if (helper === undefined) {
                at++;
                continue;
            }

            this.#queue.splice(at, 1);
            this.#give(helper, job);
        }
    }

    #start(): Helper | undefined {
        if (this.#helpers.size >= FOLDER_LIMITS.helpers) {
            return undefined;
        }

        // The newest read at work says how long until every helper counts as busy.
        const newest = Math.max(0, ...[...this.#helpers].map((each) => each.since));
        const early = newest + FOLDER_LIMITS.spreadMs - Date.now();

        if (early > 0) {
            this.#spread ??= setTimeout(() => {
                this.#spread = undefined;
                this.#next();
            }, early);

            return undefined;
        }

        const proc = fork(fileURLToPath(new URL("./folder-helper.ts", import.meta.url)), [], {
            // Not the server's own folder, which may be the project that does not answer.
            cwd: APP_ROOT,
            // Not the server's own, as its memory limit.
            execArgv: ["--disable-warning=ExperimentalWarning"],
            serialization: "advanced",
            windowsHide: true,
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        const helper: Helper = { proc, job: undefined, since: 0, timer: undefined };

        // It never keeps the server running: `#give` holds the channel while an answer is due.
        proc.unref();
        proc.channel?.unref();
        proc.on("message", (answer: Answer) => this.#answer(helper, answer));
        proc.once("error", () => this.#lost(helper));
        proc.once("exit", () => this.#lost(helper));
        this.#helpers.add(helper);

        return helper;
    }

    #give(helper: Helper, job: Job): void {
        clearTimeout(helper.timer);
        helper.job = job;
        helper.since = Date.now();
        helper.proc.channel?.ref();
        helper.timer = setTimeout(() => {
            this.#end(helper);
            job.fail(
                new FileUnread(job.folder, "The process that reads folders did not start in time."),
            );
        }, FOLDER_LIMITS.startMs);
        helper.proc.send({ id: job.id, name: job.name, args: job.args } satisfies Ask, () => {
            // A helper that is gone says so with its exit.
        });
    }

    #answer(helper: Helper, answer: Answer): void {
        const { job } = helper;

        if (job === undefined || job.id !== answer.id) {
            return;
        }

        clearTimeout(helper.timer);

        if ("started" in answer) {
            helper.timer = setTimeout(() => {
                const gone = this.#end(helper);

                job.fail(new TimedOut(job.folder, gone));
            }, job.limitMs);

            return;
        }

        helper.job = undefined;
        helper.proc.channel?.unref();

        if ("error" in answer) {
            job.fail(errorOf(answer.error));
        } else {
            job.done(answer.value);
        }

        helper.timer = setTimeout(() => {
            if (this.#helpers.size > 1) {
                this.#end(helper);
            }
        }, FOLDER_LIMITS.idleMs);
        helper.timer.unref();
        this.#next();
    }

    /** End a helper. Resolves when its process is gone, which can take as long as the system holds it in a read. */
    #end(helper: Helper): Promise<void> {
        const { proc } = helper;

        clearTimeout(helper.timer);
        helper.job = undefined;
        this.#helpers.delete(helper);

        const gone = new Promise<void>((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) {
                resolve();
            } else {
                proc.once("exit", () => resolve());
            }
        });

        proc.channel?.unref();
        proc.kill("SIGKILL");
        this.#next();

        return gone;
    }

    /** A helper ended by itself, or never started. */
    #lost(helper: Helper): void {
        if (!this.#helpers.has(helper)) {
            return;
        }

        const { job } = helper;

        void this.#end(helper);
        job?.fail(
            new FileUnread(
                job.folder,
                `The process that reads folders ended during a read of ${job.folder}.`,
            ),
        );
    }

    /** The helpers' process ids, for tests. */
    pids(): number[] {
        return [...this.#helpers].flatMap((each) => each.proc.pid ?? []);
    }
}

/** Reads of one kind in one folder: one that hangs says nothing of the others, as a file alone can be the cause. */
const laneOf = (folder: string, name: ReadName) => `${name}\0${folder}`;

function errorOf({ message, status, unread, more }: Extract<Answer, { error: object }>["error"]) {
    if (unread !== undefined) {
        return new FileUnread(unread, message);
    }

    return status === undefined
        ? Object.assign(new Error(message), more)
        : new HttpError(status, message);
}

/** The server's one set of helpers. */
export const folders = new Folders();
