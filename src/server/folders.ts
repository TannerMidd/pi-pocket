/**
 * Reads of a project's folder, in a process of their own (`folder-helper.ts`). A folder in iCloud, on a network, or on
 * a disk that went away can hold a read for minutes, and a synchronous read holds everything in its process: in the
 * server, every session. So the server never reads such a folder itself. It asks here (`folder-reads.ts` has the
 * reads), and a read that takes too long ends with its process while the server goes on.
 *
 * Three rules hold for everything here:
 *
 * 1. Each wait has an end: for a turn, for a process to start, for an answer, and for an ended process to be gone.
 * 2. Each repeat has a growing pause before it, and is only for someone who still waits.
 * 3. Each queue has a limit, and what is past it fails at once.
 *
 * - One read at a time in each process, and two at most for one folder and what is below it. Folders that hang near each
 *   other hold half of the processes at most, so one that answers always gets its turn.
 * - A read past its time limit fails with `FolderSilent`, and the same read fails at once after that: the ones a session
 *   waits for (`WAITED`) until a new try got its answer, which `back` waits for, the others for a while (`restMs`).
 *   New tries leave at least one process to the reads that are asked for the first time.
 * - A write, and a change of what Pi trusts, drops every answer that was read before it.
 * - A read whose process ended by itself runs once more in another one. One that writes (`WRITES`) never does, and the
 *   writes of one folder take turns.
 *
 * `PI_POCKET_FOLDER_HELPER=0` turns this off: the reads then run in the server, as before 0.37.
 */
import { type ChildProcess, fork } from "node:child_process";
import { sep } from "node:path";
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
    /** How long the answer of a new try is there for those who waited for it. */
    keepMs: 30_000,
    /** How long a read that nobody waits for is not made again after it took too long. */
    restMs: 10_000,
    /** The pause before a repeat: at first, twice as long each time, and at most. */
    againMs: 250,
    longestAgainMs: 5000,
    /** Reads that may wait for a process, and writes that may wait for the ones before them in one folder. */
    queue: 1000,
    writes: 50,
    /** A helper more than the first ends after this long with nothing to do. */
    idleMs: 60_000,
    helpers: 8,
    /** Ended helpers that the system still holds in a read. With so many, only two new ones run at a time. */
    held: 16,
    /** New tries that may run at once, and never in the last helper: the rest stay free for folders that answer. */
    retries: 3,
    /** Reads at once in one folder and what is below it. */
    perFolder: 2,
    /** Reads at once in folders beside each other, as on one disk that went away. */
    perPlace: 4,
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
export class FileUnread extends HttpError {
    readonly path: string;

    constructor(path: string, message: string) {
        super(409, message);
        this.path = path;
    }
}

/** The reads that a session, or a view that looks again and again, waits for. */
const WAITED: ReadonlySet<ReadName> = new Set<ReadName>([
    "prompt",
    "trustChanged",
    "projectFolder",
    "designSystem",
    "designText",
    "headIn",
]);

/** The ones that change something: never twice, nor two at once in a folder. */
const WRITES: ReadonlySet<ReadName> = new Set<ReadName>([
    "saveProjectTrust",
    "writeDesignSystem",
    "writeDesignText",
    "relinkWorktree",
    "makeFolder",
    "makeManagedRoot",
    "dropManagedRoot",
    "copyToWorktree",
    "newFile",
    "renameFile",
    "removeFile",
    "writeExport",
    "relayFolder",
]);

/**
 * The ones after which no older answer counts, whatever its folder is called: what Pi trusts holds in every folder, and
 * a folder that was read through a link has another name than the one that was written.
 */
const ANYWHERE: ReadonlySet<ReadName> = new Set<ReadName>([
    "saveProjectTrust",
    "writeDesignSystem",
    "writeDesignText",
]);

/** The ones that check what is there now: each looks itself, and never takes the answer of one that began before it. */
const FRESH: ReadonlySet<ReadName> = new Set<ReadName>(["managedRoot"]);

/** The ones that may take `longestMs` at once: they copy files. */
const LONG: ReadonlySet<ReadName> = new Set<ReadName>(["copyToWorktree"]);

/** The pause before repeat number `tries` (from 0). */
export const pauseMs = (tries: number) =>
    Math.min(FOLDER_LIMITS.againMs * 2 ** Math.min(tries, 20), FOLDER_LIMITS.longestAgainMs);

type Job = {
    id: number;
    folder: string;
    name: ReadName;
    args: unknown[];
    limitMs: number;
    retry: boolean;
    /** Its process ended by itself once already. */
    again: boolean;
    queuedAt: number;
    startedAt: number;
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

/** One folder is the other, or below it. */
const related = (a: string, b: string) => {
    const under = (path: string, folder: string) =>
        path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

    return a === b || under(a, b) || under(b, a);
};

/** Whether `work` is over within `ms`. */
export async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
    const end = new AbortController();

    try {
        return await Promise.race([
            work.then(() => true),
            delay(ms, false, { signal: end.signal, ref: false }).catch(() => false),
        ]);
    } finally {
        end.abort();
    }
}

/** The folder that two folders beside each other share. */
const placeOf = (folder: string) => folder.slice(0, Math.max(1, folder.lastIndexOf(sep)));

/** A read whose folder does not answer now. `stale`: a write came after the new try under way began. */
type Silent = { folder: string; asked: number; stale: boolean; back: Promise<void> };

/** Every helper there is. One that hangs does not see that the server is gone, so the server ends them as it goes. */
const procs = new Set<ChildProcess>();

process.once("exit", () => {
    for (const proc of procs) {
        proc.kill("SIGKILL");
    }
});

export class Folders {
    readonly #helpers = new Set<Helper>();
    /** Ended helpers whose process is still there, by the folder of their read. */
    readonly #held = new Map<Helper, string>();
    readonly #queue: Job[] = [];
    /** Reads under way, so that sessions that ask the same at once share one. */
    readonly #shared = new Map<string, { folder: string; answer: Promise<unknown> }>();
    /** The reads whose folder does not answer now, by lane, and when each was last asked for. */
    readonly #silent = new Map<string, Silent>();
    /** What a new try gave, for those who waited: a folder that needs longer than a first try may take. */
    readonly #late = new Map<string, { folder: string; until: number; value: unknown }>();
    /** The writes of each folder: how many there are, and when the last one is over. */
    readonly #writes = new Map<string, { count: number; over: Promise<void> }>();
    #ids = 0;
    #wake: NodeJS.Timeout | undefined;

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
        const work = WRITES.has(name)
            ? this.#inTurn(folder, name, args)
            : this.#ask(folder, name, args);

        return work as Promise<ReadResult<Name>>;
    }

    /**
     * Resolves when a read that failed with `FolderSilent` is worth asking again, for the `tries`th time in a row. When
     * it did not get its turn behind other reads, that is once one of those answers, or after a pause that grows.
     */
    async back(folder: string, name: ReadName, tries = 0): Promise<void> {
        const own = this.#silent.get(laneOf(folder, name));

        if (own !== undefined) {
            own.asked = Date.now();

            return own.back;
        }

        const pause = delay(pauseMs(tries), undefined, { ref: false });
        const ahead = [...this.#silent.values()].filter((each) => related(each.folder, folder));

        // Never at once, also when the one ahead is back already: that would be a loop without an end.
        await delay(FOLDER_LIMITS.againMs, undefined, { ref: false });
        await Promise.race([pause, ...ahead.map((each) => each.back)]);
    }

    /** Drop what was read before a change in `folder`, or anywhere: nobody who asks from now on gets it. */
    changed(folder?: string): void {
        const old = (each: { folder: string }) =>
            folder === undefined || related(each.folder, folder);

        for (const map of [this.#late, this.#shared]) {
            for (const [key, each] of map) {
                if (old(each)) {
                    map.delete(key);
                }
            }
        }

        for (const each of this.#silent.values()) {
            each.stale ||= old(each);
        }
    }

    #ask(folder: string, name: ReadName, args: unknown[]): Promise<unknown> {
        if (!this.on) {
            return import("./folder-reads.ts").then(async ({ loadRead }) =>
                (await loadRead(name))(...args),
            );
        }

        const limit = LONG.has(name) ? FOLDER_LIMITS.longestMs : FOLDER_LIMITS.readMs;

        if (WRITES.has(name)) {
            return this.#run(folder, name, args, limit, false);
        }

        const lane = laneOf(folder, name);
        const key = JSON.stringify([lane, args]);
        const late = this.#late.get(key);

        if (late !== undefined) {
            if (Date.now() < late.until) {
                return Promise.resolve(late.value);
            }

            this.#late.delete(key);
        }

        const silent = this.#silent.get(lane);

        if (silent !== undefined) {
            silent.asked = Date.now();

            return Promise.reject(new FolderSilent(folder));
        }

        if (FRESH.has(name)) {
            return this.#once(folder, name, args, key);
        }

        const shared = this.#shared.get(key);

        if (shared !== undefined) {
            return shared.answer;
        }

        const mine = {
            folder,
            answer: this.#once(folder, name, args, key).finally(() => {
                if (this.#shared.get(key) === mine) {
                    this.#shared.delete(key);
                }
            }),
        };

        this.#shared.set(key, mine);

        return mine.answer;
    }

    /** One write at a time in a folder, whatever name it is asked by: each reads what the one before it wrote. */
    async #inTurn(folder: string, name: ReadName, args: unknown[]): Promise<unknown> {
        const place = (await this.#ask(folder, "real", [folder])) as string;
        const line = this.#writes.get(place) ?? { count: 0, over: Promise.resolve() };

        if (line.count >= FOLDER_LIMITS.writes) {
            throw new FolderSilent(folder);
        }

        line.count++;
        this.#writes.set(place, line);

        const changed = () => {
            if (ANYWHERE.has(name)) {
                this.changed();
            } else {
                this.changed(folder);
                this.changed(place);
            }
        };

        let gaveUp = false;
        let timer: NodeJS.Timeout | undefined;
        const mine = line.over.then(async () => {
            clearTimeout(timer);

            if (gaveUp) {
                throw new FolderSilent(folder);
            }

            try {
                return await this.#ask(folder, name, args);
            } finally {
                changed();
            }
        });

        line.over = mine
            .then(
                () => {},
                async (error: unknown) => {
                    // Its process may still be about to write.
                    if (error instanceof TimedOut) {
                        await within(error.gone, FOLDER_LIMITS.longestMs);
                        changed();
                    }
                },
            )
            .finally(() => {
                if (--line.count === 0) {
                    this.#writes.delete(place);
                }
            });

        return Promise.race([
            mine,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    gaveUp = true;
                    reject(new FolderSilent(folder));
                }, FOLDER_LIMITS.longestMs);
            }),
        ]);
    }

    async #once(folder: string, name: ReadName, args: unknown[], key: string): Promise<unknown> {
        try {
            return await this.#run(folder, name, args, FOLDER_LIMITS.readMs, false);
        } catch (error) {
            const lane = laneOf(folder, name);

            // Another read of the lane may have marked it already: one of them tries again.
            if (error instanceof TimedOut && !this.#silent.has(lane)) {
                const state: Silent = {
                    folder,
                    asked: Date.now(),
                    stale: false,
                    back: Promise.resolve(),
                };

                this.#silent.set(lane, state);
                state.back = (
                    WAITED.has(name)
                        ? this.#retry(folder, name, args, key, error.gone, state)
                        : delay(FOLDER_LIMITS.restMs, undefined, { ref: false })
                ).finally(() => this.#silent.delete(lane));
            }

            throw error;
        }
    }

    /** Read again until the folder answers, or until nobody has asked for a while. The answer is kept for `#ask`. */
    async #retry(
        folder: string,
        name: ReadName,
        args: unknown[],
        key: string,
        gone: Promise<void>,
        state: Silent,
    ): Promise<void> {
        let limit = FOLDER_LIMITS.readMs;
        let patience = FOLDER_LIMITS.longestMs;

        for (let tries = 0; Date.now() - state.asked < FOLDER_LIMITS.forgetMs; tries++) {
            await delay(pauseMs(tries), undefined, { ref: false });

            // A process that the system still holds in a read has not ended, and a second one would only be held as
            // well. Not without an end, as nothing says that the first one ever goes, but longer each time.
            if (!(await within(gone, patience))) {
                patience *= 2;
            }

            limit = Math.min(limit * 2, FOLDER_LIMITS.longestMs);
            state.stale = false;

            try {
                const value = await this.#run(folder, name, args, limit, true);

                // `changed` sets it meanwhile.
                if (state.stale as boolean) {
                    gone = Promise.resolve();
                    continue;
                }

                const late = { folder, until: Date.now() + FOLDER_LIMITS.keepMs, value };

                this.#late.set(key, late);
                setTimeout(() => {
                    if (this.#late.get(key) === late) {
                        this.#late.delete(key);
                    }
                }, FOLDER_LIMITS.keepMs).unref();

                return;
            } catch (error) {
                if (!(error instanceof FolderSilent)) {
                    // It answered, if only with an error: the next read says which.
                    return;
                }

                gone = error instanceof TimedOut ? error.gone : Promise.resolve();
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
        if (this.#queue.length >= FOLDER_LIMITS.queue) {
            return Promise.reject(new FolderSilent(folder));
        }

        return new Promise((done, fail) => {
            this.#queue.push({
                id: ++this.#ids,
                folder,
                name,
                args,
                limitMs,
                retry,
                again: false,
                queuedAt: Date.now(),
                startedAt: 0,
                done,
                fail,
            });
            this.#next();
        });
    }

    /** Whether as many reads as may run at once do so in this folder, or in the ones beside it. */
    #blocked(job: Job): "folder" | "place" | undefined {
        const running = [...this.#helpers].flatMap((each) => each.job ?? []);
        const place = placeOf(job.folder);

        if (
            running.filter((each) => related(each.folder, job.folder)).length +
                [...this.#held.values()].filter((folder) => related(folder, job.folder)).length >=
            FOLDER_LIMITS.perFolder
        ) {
            return "folder";
        }

        return running.filter((each) => placeOf(each.folder) === place).length >=
            FOLDER_LIMITS.perPlace
            ? "place"
            : undefined;
    }

    /** Whether the system still holds the ended processes of as many reads as may run in this folder. */
    #stuck(job: Job): boolean {
        return (
            [...this.#held].filter(
                ([helper, folder]) =>
                    related(folder, job.folder) && helper.since < Date.now() - 5000,
            ).length >= FOLDER_LIMITS.perFolder
        );
    }

    /** How many helpers may be there now. */
    #most(): number {
        return this.#held.size < FOLDER_LIMITS.held ? FOLDER_LIMITS.helpers : 2;
    }

    /** Give each job that may run now a helper, and end the wait of each that waited for as long as it may take. */
    #next(): void {
        let soonest = Number.POSITIVE_INFINITY;

        for (let at = 0; at < this.#queue.length;) {
            const job = this.#queue[at]!;
            const blocked = this.#blocked(job);
            const left = job.queuedAt + job.limitMs - Date.now();

            // The folder does not answer the reads before it: this one says so too, and does not wait for each of them.
            if (left <= 0 || (blocked === "folder" && this.#stuck(job))) {
                this.#queue.splice(at, 1);
                job.fail(new FolderSilent(job.folder));
                continue;
            }

            const helpers = [...this.#helpers];
            const retries = helpers.filter((each) => each.job?.retry === true).length;
            const may =
                blocked === undefined &&
                (!job.retry || retries < Math.min(FOLDER_LIMITS.retries, this.#most() - 1));
            const helper = may
                ? (helpers.find((each) => each.job === undefined) ?? this.#start())
                : undefined;

            if (helper === undefined) {
                // Each end of a read looks again as well: this is for what only time changes.
                const starts = may && helpers.length < this.#most();

                soonest = Math.min(soonest, left, starts ? FOLDER_LIMITS.spreadMs : 1000);
                at++;
                continue;
            }

            this.#queue.splice(at, 1);
            this.#give(helper, job);
        }

        clearTimeout(this.#wake);
        this.#wake =
            soonest === Number.POSITIVE_INFINITY
                ? undefined
                : setTimeout(() => this.#next(), Math.max(1, soonest)).unref();
    }

    #start(): Helper | undefined {
        // Most reads end at once: another process starts only when every one has been busy for a moment.
        const newest = Math.max(0, ...[...this.#helpers].map((each) => each.since));

        if (this.#helpers.size >= this.#most() || Date.now() < newest + FOLDER_LIMITS.spreadMs) {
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
        proc.once("exit", () => {
            procs.delete(proc);
            this.#lost(helper);
        });
        procs.add(proc);
        this.#helpers.add(helper);

        return helper;
    }

    #give(helper: Helper, job: Job): void {
        clearTimeout(helper.timer);
        helper.job = job;
        helper.since = Date.now();
        job.startedAt = Date.now();
        helper.proc.channel?.ref();
        helper.timer = setTimeout(() => {
            void this.#end(helper);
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
                void this.#end(helper);
            }
        }, FOLDER_LIMITS.idleMs);
        helper.timer.unref();
        this.#next();
    }

    /** End a helper. Resolves when its process is gone, which can take as long as the system holds it in a read. */
    #end(helper: Helper): Promise<void> {
        const { proc, job } = helper;

        clearTimeout(helper.timer);
        helper.job = undefined;
        this.#helpers.delete(helper);

        const ended = proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined;

        if (!ended && job !== undefined) {
            this.#held.set(helper, job.folder);
        }

        const gone = new Promise<void>((resolve) => {
            if (ended) {
                resolve();

                return;
            }

            proc.once("exit", () => {
                this.#held.delete(helper);
                resolve();
                this.#next();
            });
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

        if (job === undefined) {
            return;
        }

        if (!job.again && !WRITES.has(job.name)) {
            job.again = true;
            this.#queue.unshift(job);
            this.#next();

            return;
        }

        job.fail(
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
