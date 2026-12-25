/**
 * The scratch folder of a linked worker, `scratch/<session id>/` in the data folder: for its temporary files, test
 * copies, clones, and build output. It goes after an accept or an archive, with the worktree if there is one.
 */
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { CommandRun } from "./hidden.ts";
import { workspaceScheme } from "./paths.ts";
import { forgetInnerWorktrees, saveInnerWorktrees, unsafeRepository } from "./worktree-save.ts";

/** A longer `TMPDIR` leaves too little of the 103 characters that macOS gives the path of a socket. */
const MAX_TMP_PATH = 60;
/** In each scratch folder that Pi Pocket made: it deletes no other. */
const MARKER = ".pi-pocket-scratch";

export class WorkerSpace {
    readonly #app: PocketApp;
    readonly #removals = new Map<ConversationId, Promise<void>>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    folder(id: ConversationId): string {
        return join(this.#app.canonicalDataDir, "scratch", String(id));
    }

    /** What a worker's commands get in their environment. */
    async env({ conversationId, cwd }: CommandRun): Promise<Record<string, string> | undefined> {
        const app = this.#app;
        const id = app.rootOf(conversationId as unknown as ConversationId);
        const meta = app.sessionMeta(id);

        if (
            meta?.linkedFrom === undefined ||
            meta.worktreeReleased !== undefined ||
            workspaceScheme(cwd) !== undefined ||
            app.isIsolatedConversation(id)
        ) {
            return undefined;
        }

        await this.#removals.get(id)?.catch(() => {});
        const scratch = this.folder(id);
        const tmp = join(scratch, "t");
        const windows = process.platform === "win32";

        // The first folder that this makes: the scratch folder itself, unless it was there.
        if ((await mkdir(scratch, { recursive: true, mode: 0o700 })) !== undefined) {
            await writeFile(join(scratch, MARKER), "").catch(async (error: unknown) => {
                await rm(scratch, { recursive: true, force: true });

                throw error;
            });
        }

        await mkdir(tmp, { recursive: true, mode: 0o700 });

        return {
            PI_POCKET_SCRATCH: scratch,
            ...(!windows && tmp.length > MAX_TMP_PATH ? {} : { TMPDIR: tmp }),
            ...(windows ? { TEMP: tmp, TMP: tmp } : {}),
        };
    }

    /**
     * Delete a worker's scratch folder, with all that is in it. The work of another Git worktree in it is saved on its
     * branch first. `check` throws when the worker works again. `careful`: throws while a repository in it has work that
     * is on no remote, for a person who did not force the removal.
     */
    remove(id: ConversationId, check: () => void = () => {}, careful = false): Promise<void> {
        const work = this.#remove(this.folder(id), check, careful).finally(() =>
            this.#removals.delete(id),
        );

        // A command that starts now waits, then has a new folder.
        this.#removals.set(id, work);

        return work;
    }

    async #remove(folder: string, check: () => void, careful: boolean): Promise<void> {
        const isThere = (path: string) =>
            lstat(path).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                    if (error.code === "ENOENT") {
                        return false;
                    }

                    throw error;
                },
            );

        if (!(await isThere(folder))) {
            return;
        }

        if ((await realpath(folder)) !== folder || !(await isThere(join(folder, MARKER)))) {
            throw new Error(`Pi Pocket did not make its scratch folder ${folder}.`);
        }

        const unsafe = careful ? await unsafeRepository(folder) : undefined;

        if (unsafe !== undefined) {
            throw new Error(
                `The Git repository at ${join(folder, unsafe)} has work that is on no remote, or its remote does not answer.`,
            );
        }

        const inner = await saveInnerWorktrees(folder, {
            name: basename(folder),
            at: this.#app.now(),
            again: false,
        });

        check();
        await rm(folder, { recursive: true, force: true, maxRetries: 3 });
        await forgetInnerWorktrees(inner, (line) => this.#app.log(line));
    }
}
