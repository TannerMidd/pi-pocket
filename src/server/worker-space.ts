/**
 * The space that workers (linked sessions) take. Each gets a scratch folder, `scratch/<session id>/` in the data folder,
 * for its temporary files, test copies, clones, and build output. The folder goes with its worktree
 * (`worktree-auto-cleanup.ts`). This also measures what workers hold, and warns when the disk is almost full. A process
 * of its own does the slow work on files (`worker-space-helper.js`), so a drive that does not answer never stops the
 * server.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    lstat,
    mkdir,
    readdir,
    readFile,
    realpath,
    rename,
    statfs,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { APP_ROOT } from "./config.ts";
import type { SessionMeta } from "./docs.ts";
import { NOTE_ENTRY } from "./entry-format.ts";
import { describe, HttpError } from "./errors.ts";
import type { CommandRun } from "./hidden.ts";
import { workspaceScheme } from "./paths.ts";
import { ignoredIn, isUntracked, neededElsewhere, unsafeRepositories } from "./worktree-save.ts";

const HELPER = fileURLToPath(new URL("./worker-space-helper.js", import.meta.url));
const GB = 1024 ** 3;
const STAYS_MS = 6 * 60 * 60 * 1000;
const LOOK_MS = 10 * 60 * 1000;
const SIZES_MS = 2 * 60 * 1000;
/** For what the list had no time to measure. */
const MEASURE_MS = 10 * 60 * 1000;
const READ_MS = 10_000;
const USER_MS = 30_000;
const REMOVE_MS = 30 * 60 * 1000;
/** A longer `TMPDIR` leaves too little of the 103 characters that macOS gives the path of a socket. */
const MAX_TMP_PATH = 60;
/** What was said of a disk that is almost full, until it has room again. */
const DISK_FILE = "disk-space.json";
/** The scratch folders that Pi Pocket made, by name, and for whom: it deletes no other. */
const FOLDERS_FILE = "scratch-folders.json";

type Job =
    | { do: "sizes"; parents: string[]; ms: number }
    | { do: "user"; path: string }
    | { do: "remove"; path: string; keep: string[]; ignored: string[] }
    | { do: "read"; paths: string[] };

export type Size = { bytes: number; truncated: boolean };

/** `folder` tells it from another at the same place. `worker`: when its session was made, as a number can come again. */
type OwnFolder = { folder: string; worker: number };

/** `at`: when it was measured. */
type Measured = Size & { at: number };

type DiskState = { low?: true; told?: true; closed?: true };

export type DiskNotice = {
    free: number;
    /** Those that are finished, and what they hold: **Clean up now** takes them. */
    finished: { count: number; bytes: number };
};

/** Below how many free bytes a disk of this size is almost full. */
export const lowDiskLimit = (size: number): number =>
    Math.min(Math.max(size / 10, 15 * GB), 50 * GB, size / 4);

const gigabytes = (bytes: number) =>
    bytes >= 10 * GB
        ? `${String(Math.round(bytes / GB))} GB`
        : bytes >= GB / 10
          ? `${(bytes / GB).toFixed(1)} GB`
          : `${String(Math.ceil(bytes / 1024 ** 2))} MB`;

async function identityOf(folder: string): Promise<string | undefined> {
    const info = await lstat(folder, { bigint: true }).catch(() => undefined);

    return info?.isDirectory() === true
        ? `${String(info.ino)}:${String(info.birthtimeNs)}`
        : undefined;
}

/** Put a note of Pi Pocket in a session's transcript, for its agent, without a run. */
export async function noteTo(
    app: PocketApp,
    id: ConversationId,
    text: string,
    requestId: string,
): Promise<void> {
    try {
        await (
            await app.conversation(id)
        ).submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: { text, by: "pocket", name: "Pi Pocket" },
                    model: [
                        {
                            role: "user",
                            content: [{ type: "text", text: `[note] Pi Pocket ${text}` }],
                            timestamp: Date.now(),
                        },
                    ],
                },
                requestId,
            },
            BACKGROUND_CONTEXT,
        );
    } catch (error) {
        app.log(`session ${String(id)}: note: ${describe(error)}`);
    }
}

export class WorkerSpace {
    readonly #app: PocketApp;
    #sizes = new Map<string, Measured>();
    #measuring = false;
    readonly #removals = new Map<number, Promise<void>>();
    /** Clones that keep a scratch folder: each look asks their remotes, so not at each sweep. */
    readonly #stays = new Map<number, { why: string; again: number }>();
    readonly #stop = new AbortController();
    #timer: NodeJS.Timeout | undefined;
    #sweeping: Promise<void> = Promise.resolve();
    #disk: DiskState = {};
    #folders: Promise<Map<string, OwnFolder>> | undefined;
    #writing: Promise<void> = Promise.resolve();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    get root(): string {
        return join(this.#app.canonicalDataDir, "scratch");
    }

    /** The scratch folder of a session, not of a subagent: that one works in its session's. */
    folder(id: ConversationId | number): string {
        return join(this.root, String(id));
    }

    /** What a worker's commands get in their environment. */
    async env({ conversationId, cwd }: CommandRun): Promise<Record<string, string> | undefined> {
        const app = this.#app;
        const root = app.rootOf(conversationId as unknown as ConversationId);

        if (
            app.sessionMeta(root)?.linkedFrom === undefined ||
            workspaceScheme(cwd) !== undefined ||
            app.isIsolatedConversation(root)
        ) {
            return undefined;
        }

        while (this.#removals.has(Number(root))) {
            await this.#removals.get(Number(root));
        }

        // The worker works in it again.
        this.#stays.delete(Number(root));
        const scratch = this.folder(root);
        const tmp = join(scratch, "t");
        const windows = process.platform === "win32";

        await this.#make(root, scratch);
        await mkdir(tmp, { recursive: true, mode: 0o700 });

        return {
            PI_POCKET_SCRATCH: scratch,
            ...(!windows && tmp.length > MAX_TMP_PATH ? {} : { TMPDIR: tmp }),
            ...(windows ? { TEMP: tmp, TMP: tmp } : {}),
        };
    }

    /** What a crash in the middle leaves has no record, and stays. */
    async #make(root: ConversationId, scratch: string): Promise<void> {
        await mkdir(this.root, { recursive: true, mode: 0o700 });

        try {
            await mkdir(scratch, { mode: 0o700 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }

            return;
        }

        const folder = await identityOf(scratch);
        const worker = this.#app.sessionMeta(root)?.createdAt;

        if (folder !== undefined && worker !== undefined) {
            await this.#record(String(root), { folder, worker });
        }
    }

    #ownFolders(): Promise<Map<string, OwnFolder>> {
        this.#folders ??= readFile(join(this.#app.dataDir, FOLDERS_FILE), "utf8")
            .then((text) => new Map(Object.entries(JSON.parse(text) as Record<string, OwnFolder>)))
            .catch(() => new Map<string, OwnFolder>());

        return this.#folders;
    }

    async #record(name: string, own: OwnFolder | undefined): Promise<void> {
        const folders = await this.#ownFolders();

        if (own === undefined) {
            folders.delete(name);
        } else {
            folders.set(name, own);
        }

        const file = join(this.#app.dataDir, FOLDERS_FILE);
        const write = this.#writing.then(async () => {
            await writeFile(`${file}.new`, JSON.stringify(Object.fromEntries(folders)), {
                mode: 0o600,
            });
            await rename(`${file}.new`, file);
        });

        // A full disk must not stop a command, or a removal that makes room. At worst a folder stays after a restart.
        this.#writing = write.catch((error: unknown) =>
            this.#app.log(`The list of scratch folders could not be written: ${describe(error)}`),
        );
        await this.#writing;
    }

    /** Whether Pi Pocket made the folder with this name in `scratch/`, for the worker with this number. */
    async isOurs(name: number | string): Promise<boolean> {
        const own = (await this.#ownFolders()).get(String(name));
        const made = this.#app.sessionMeta(Number(name) as unknown as ConversationId)?.createdAt;

        return (
            own !== undefined &&
            (made === undefined || made === own.worker) &&
            (await identityOf(join(this.root, String(name)))) === own.folder
        );
    }

    start(): void {
        if (this.#stop.signal.aborted || this.#timer !== undefined) {
            return;
        }

        this.#timer = setInterval(() => void this.sweep(), LOOK_MS);
        this.#timer.unref();
        void readFile(join(this.#app.dataDir, DISK_FILE), "utf8")
            .then((text) => {
                this.#disk = JSON.parse(text) as DiskState;
            })
            .catch(() => {})
            .then(() => this.sweep());
    }

    async close(): Promise<void> {
        clearInterval(this.#timer);
        this.#stop.abort();
        await this.#sweeping;
    }

    /** Give a job to the helper. It has `ms`: then this ends, even when the system cannot end the helper. */
    #run<T>(
        job: Job,
        ms: number,
        signal?: AbortSignal,
        onResult?: (result: T) => void,
    ): Promise<T[]> {
        const stop = AbortSignal.any([
            this.#stop.signal,
            AbortSignal.timeout(ms),
            ...(signal === undefined ? [] : [signal]),
        ]);

        return new Promise((resolve, reject) => {
            stop.throwIfAborted();
            // Not in the server's own folder, which may be a project that does not answer.
            const child = spawn(process.execPath, [HELPER], { cwd: APP_ROOT, windowsHide: true });
            const results: T[] = [];
            let out = "";
            let problem = "";

            const end = () => {
                child.kill("SIGKILL");
                child.unref();
                child.stdout.destroy();
                child.stderr.destroy();
                reject(new Error("the disk does not answer in time"));
            };

            stop.addEventListener("abort", end, { once: true });
            child.stdout.setEncoding("utf8").on("data", (text: string) => {
                const lines = (out + text).split("\n");

                out = lines.pop()!;

                for (const line of lines) {
                    const result = JSON.parse(line) as T;

                    results.push(result);
                    onResult?.(result);
                }
            });
            child.stderr.setEncoding("utf8").on("data", (text: string) => (problem += text));
            child.once("error", reject);
            // It may end before it has read the job: its exit says so.
            child.stdin.on("error", () => {}).end(JSON.stringify(job));
            child.once("close", (code) => {
                stop.removeEventListener("abort", end);

                if (code === 0) {
                    resolve(results);
                } else {
                    reject(new Error(/^\w*Error: .*$/m.exec(problem)?.[0] ?? "the helper failed"));
                }
            });
        });
    }

    /** Whether these places answer. One that is not there does. */
    answers(paths: (string | undefined)[], signal?: AbortSignal): Promise<boolean> {
        const job: Job = { do: "read", paths: paths.filter((path) => path !== undefined) };

        return this.#run(job, READ_MS, signal).then(
            () => true,
            () => false,
        );
    }

    /**
     * The size of each folder in `parents`, and of each scratch folder. One not measured in time is "at least", and is
     * measured on after this.
     */
    async sizes(parents: string[], ms: number, signal?: AbortSignal): Promise<Map<string, Size>> {
        const job: Job = { do: "sizes", parents: [this.root, ...parents], ms };
        const found = await this.#run<Size & { path: string }>(job, ms + 5000, signal).catch(
            () => undefined,
        );

        if (found !== undefined) {
            this.#sizes = new Map(found.map((size) => [size.path, this.#better(size)]));
        }

        if (
            ms < MEASURE_MS &&
            !this.#measuring &&
            !this.#stop.signal.aborted &&
            (found === undefined || [...this.#sizes.values()].some((size) => size.truncated))
        ) {
            this.#measuring = true;
            void this.#run<Size & { path: string }>(
                { ...job, ms: MEASURE_MS },
                MEASURE_MS + 5000,
                undefined,
                (size) => this.#sizes.set(size.path, this.#better(size)),
            )
                .catch(() => {})
                .finally(() => (this.#measuring = false));
        }

        return this.#sizes;
    }

    /** A measure that was cut off says less than one from a short time before it, but an older one says nothing now. */
    #better({ path, bytes, truncated }: Size & { path: string }): Measured {
        const before = this.#sizes.get(path);
        const at = this.#app.now();

        return truncated &&
            before !== undefined &&
            before.bytes >= bytes &&
            at - before.at < LOOK_MS
            ? before
            : { bytes, truncated, at };
    }

    /** Why the scratch folder of this worker is still there after its time. */
    staysBecause(id: number): string | undefined {
        return this.#stays.get(id)?.why;
    }

    /**
     * Delete the scratch folder of a worker that nothing uses, or throw who uses it. A clone with work that is only
     * there stays (`staysBecause`), but not what git ignores in it. `all`: a person deletes that work too.
     */
    async remove(id: number, check: () => Promise<void>, all = false): Promise<void> {
        const folder = this.folder(id);
        const { signal } = this.#stop;

        if ((await lstat(folder).catch(() => undefined)) === undefined) {
            return;
        }

        const requireOwn = async () => {
            if (!(await lstat(folder)).isDirectory() || (await realpath(folder)) !== folder) {
                throw new Error("It is a link, or not a folder, so Pi Pocket does not touch it.");
            }

            if (!(await this.isOurs(id))) {
                throw new Error("Pi Pocket did not make it.");
            }
        };

        await requireOwn();
        await check();
        const [{ user } = {}] = await this.#run<{ user?: string }>(
            { do: "user", path: folder },
            USER_MS,
        );

        if (user !== undefined) {
            throw new Error(`A program (${user}) still uses its scratch folder.`);
        }

        const { path, gitDir } =
            this.#app.sessionMeta(id as unknown as ConversationId)?.worktreeReleased ?? {};
        const moved =
            path === undefined || gitDir === undefined ? undefined : { from: path, to: gitDir };
        const why = (path: string) => `Another folder uses this one: ${path}`;

        // Checked once more below: a person's click must not break another folder.
        const requireUnneeded = async () => {
            const path = all ? await neededElsewhere(folder, signal) : undefined;

            if (path !== undefined) {
                throw new HttpError(409, why(path));
            }
        };

        await requireUnneeded();
        const keep = all
            ? []
            : (await unsafeRepositories(folder, signal, moved)).map((each) =>
                  each === "" ? folder : join(folder, each),
              );
        const ignored: string[] = [];

        for (const each of keep) {
            // One that git cannot read stays whole.
            ignored.push(...(await ignoredIn(each, signal).catch(() => [])));

            // The folder for temporary files is no work of a repository that the worker made around it.
            if (each === folder && (await isUntracked(folder, "t", signal).catch(() => false))) {
                ignored.push(join(folder, "t"));
            }
        }

        const name = `.gone-${String(id)}-${randomBytes(4).toString("hex")}`;
        const gone = join(this.root, name);
        const { promise, resolve } = Promise.withResolvers<void>();

        // A command that starts now waits, then has what stays, or a new folder. One from before shows in the check.
        this.#removals.set(id, promise);

        try {
            await check();
            await requireOwn();
            await requireUnneeded();

            if (keep.length > 0) {
                await this.#run({ do: "remove", path: folder, keep, ignored }, REMOVE_MS);

                const path = await neededElsewhere(folder, signal).catch(() => undefined);

                this.#sizes.delete(folder);
                this.#stays.set(id, {
                    why:
                        path === undefined
                            ? `The Git repository at ${keep[0]!} has work that is on no remote, or its remote does not answer.`
                            : why(path),
                    again: Date.now() + STAYS_MS,
                });

                return;
            }

            this.#stays.delete(id);
            await this.#record(name, (await this.#ownFolders()).get(String(id)));
            await rename(folder, gone);
        } finally {
            this.#removals.delete(id);
            resolve();
        }

        this.#sizes.delete(folder);
        await this.#run({ do: "remove", path: gone, keep: [], ignored: [] }, REMOVE_MS);
        await this.#record(name, undefined);

        // Not when a command made a new one meanwhile.
        if (!(await this.isOurs(id)) && (await identityOf(folder)) === undefined) {
            await this.#record(String(id), undefined);
        }
    }

    /** Delete what stayed of a scratch folder, with the work in it, for the owner who saw it in the list. */
    deleteKept(userId: string, id: unknown): Promise<void> {
        this.#requireOwner(userId);
        const work = this.#sweeping.then(async () => {
            const changed = () =>
                new HttpError(409, "The worker may use its folder again. Look at the list again.");

            if (typeof id !== "number" || !this.#stays.has(id)) {
                throw changed();
            }

            await this.#app.sessionCleanup.autoWorktreeCleanup.removeScratch(id, true, true);

            if ((await lstat(this.folder(id)).catch(() => undefined)) !== undefined) {
                throw changed();
            }
        });

        this.#sweeping = work.catch(() => {});

        return work;
    }

    /** Delete the scratch folders whose time ended, then look at the disk. `now`: do not wait for their time. */
    sweep(now = false): Promise<void> {
        this.#sweeping = this.#sweeping.then(async () => {
            const names = await readdir(this.root).catch(() => []);

            for (const name of names) {
                if (this.#stop.signal.aborted) {
                    return;
                }

                try {
                    if (/^\.gone-\d+-[0-9a-f]{8}$/.test(name)) {
                        if (!(await this.isOurs(name))) {
                            continue;
                        }

                        const job: Job = {
                            do: "remove",
                            path: join(this.root, name),
                            keep: [],
                            ignored: [],
                        };

                        await this.#run(job, REMOVE_MS);
                        await this.#record(name, undefined);
                    } else if (
                        String(Number(name)) === name &&
                        (now || (this.#stays.get(Number(name))?.again ?? 0) <= Date.now())
                    ) {
                        await this.#app.sessionCleanup.autoWorktreeCleanup.removeScratch(
                            Number(name),
                            now,
                        );
                    }
                } catch (error) {
                    this.#app.log(`scratch folder ${name} stays: ${describe(error)}`);
                }
            }

            await this.#lookAtDisk().catch((error: unknown) =>
                this.#app.log(`The free space could not be read: ${describe(error)}`),
            );
        });

        return this.#sweeping;
    }

    async #space(): Promise<{ free: number; size: number }> {
        const { dataDir, worktreeFsOps } = this.#app;
        const { bavail, blocks, bsize } =
            worktreeFsOps?.statfsSync?.(dataDir) ?? (await statfs(dataDir));

        return {
            free: Number(bavail) * Number(bsize),
            size: Number(blocks) * Number(bsize),
        };
    }

    async #saveDisk(disk: DiskState): Promise<void> {
        this.#disk = disk;
        await writeFile(join(this.#app.dataDir, DISK_FILE), JSON.stringify(disk), { mode: 0o600 });
    }

    async #lookAtDisk(): Promise<void> {
        const { free, size } = await this.#space();
        const limit = lowDiskLimit(size);

        if (free >= limit) {
            // Not at once: a disk at the limit would bring the warning again and again.
            if (this.#disk.low === true && free > limit * 1.25) {
                await this.#saveDisk({});
            }

            return;
        }

        await this.sizes(await this.#worktreeRoots(), SIZES_MS);

        if (this.#disk.told === true) {
            return;
        }

        await this.#saveDisk({ ...this.#disk, low: true, told: true });
        const leads = new Map<number, string[]>();

        for (const worker of this.#workers().slice(0, 10)) {
            const lead = this.#app.sessionMeta(worker.id as unknown as ConversationId)?.linkedFrom;

            if (lead !== undefined && worker.bytes > 0) {
                const line = `"${worker.title}" ${gigabytes(worker.bytes)}`;

                leads.set(lead.id, [...(leads.get(lead.id) ?? []), line]);
            }
        }

        for (const [lead, held] of leads) {
            const id = lead as unknown as ConversationId;

            const meta = this.#app.sessionMeta(id);

            if (meta !== undefined && meta.archived !== true) {
                await noteTo(
                    this.#app,
                    id,
                    `says: the disk is almost full, with ${gigabytes(free)} free. Your workers hold ${held.join(", ")}. Accept or archive those that you no longer need.`,
                    `pocket-disk-${String(lead)}-${randomBytes(6).toString("hex")}`,
                );
            }
        }
    }

    /** What these workers hold together. */
    async heldBy(ids: number[]): Promise<number> {
        if (ids.length > 0 && this.#sizes.size === 0) {
            await this.sizes(await this.#worktreeRoots(), READ_MS);
        }

        return this.#workers()
            .filter((worker) => ids.includes(worker.id))
            .reduce((sum, worker) => sum + worker.bytes, 0);
    }

    async #worktreeRoots(): Promise<string[]> {
        await this.#app.managedStorage.look();

        return this.#app.managedStorage
            .worktreeRoots()
            .filter((root) => root.state === "verified")
            .map((root) => root.path);
    }

    /** What each worker holds, as last measured, the largest first. */
    #workers(): { id: number; title: string; bytes: number; finished: boolean }[] {
        const app = this.#app;
        const held = (path: string | undefined) =>
            (path === undefined ? undefined : this.#sizes.get(path)?.bytes) ?? 0;

        return app
            .sessions()
            .flatMap(({ id }) => {
                const { autoWorktreeCleanup } = app.sessionCleanup;
                const meta: SessionMeta | undefined = app.sessionMeta(
                    id as unknown as ConversationId,
                );

                return meta?.linkedFrom === undefined
                    ? []
                    : [
                          {
                              id,
                              title: meta.title ?? "New session",
                              bytes: held(meta.worktree?.path) + held(this.folder(id)),
                              finished: autoWorktreeCleanup.goesByItself(meta),
                          },
                      ];
            })
            .sort((a, b) => b.bytes - a.bytes);
    }

    #requireOwner(userId: string): void {
        if (this.#app.config.userById(userId)?.role !== "owner") {
            throw new HttpError(403, "Only the owner can see the space of all workers.");
        }
    }

    /** The warning for the owner while the disk is almost full, until they close it. */
    async notice(userId: string): Promise<DiskNotice | undefined> {
        this.#requireOwner(userId);

        if (this.#disk.low !== true || this.#disk.closed === true) {
            return undefined;
        }

        const { free, size } = await this.#space();

        if (free >= lowDiskLimit(size)) {
            return undefined;
        }

        const finished = this.#workers().filter((worker) => worker.finished && worker.bytes > 0);

        return {
            free,
            finished: {
                count: finished.length,
                bytes: finished.reduce((sum, worker) => sum + worker.bytes, 0),
            },
        };
    }

    async closeNotice(userId: string): Promise<void> {
        this.#requireOwner(userId);
        await this.#saveDisk({ ...this.#disk, closed: true });
    }

    /** Remove the folders of the finished workers now, with the same checks as at their time. */
    async cleanNow(userId: string): Promise<void> {
        this.#requireOwner(userId);
        await this.#app.sessionCleanup.autoWorktreeCleanup.releaseNow();
        void this.sweep(true);
    }
}
