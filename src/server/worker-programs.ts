/**
 * The programs that were started in a linked worker's session, also by a person with `!`, and still run: with `&` or
 * `nohup`, or a browser whose script is gone.
 * Pi Pocket ends them once the worker works no more and none of its background jobs runs: then it is finished. A program
 * that is not surely the worker's stays.
 */
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { BackgroundView } from "./background.ts";
import { describe } from "./errors.ts";
import { type Program, programs } from "./processes.ts";

/** A command or a background job of the worker, or what one of them started (`seen`), and when it ran. */
export type Ran = { pid: number; at: number; ended?: number; seen?: true };

/** `ps` gives the start of a process in whole seconds. */
const START_MS = 1000;

type Started = Pick<Program, "pid" | "parent" | "start">;

const during = ({ start }: Started, { at, ended = Date.now() }: Ran) =>
    start >= at - START_MS && start <= ended + START_MS;

const runs = ({ status }: BackgroundView) => status === "running" || status === "starting";

const isOne = (each: Started, ran: Ran | undefined) =>
    ran?.pid === each.pid && Math.abs(each.start - ran.at) <= START_MS;

/** Note which of `ran` ended: before another program got its number, so that neither that one nor its children count. */
function noteEnded(all: readonly Started[], ran: readonly Ran[]): void {
    const there = new Map(all.map((each) => [each.pid, each]));

    for (const one of ran) {
        const each = there.get(one.pid);

        if (one.seen === true && (each === undefined || !isOne(each, one))) {
            one.ended = Math.min(
                one.ended ?? Date.now(),
                each === undefined ? Infinity : each.start - START_MS - 1,
            );
        }
    }
}

/** Add to `ran` what its programs started, while the parent of each is still there to tell. */
export function follow(all: readonly Started[], ran: Ran[]): void {
    noteEnded(all, ran);

    const byPid = new Map(ran.map((one) => [one.pid, one]));

    for (let before = -1; before !== ran.length;) {
        before = ran.length;

        for (const each of all) {
            const parent = byPid.get(each.parent);

            if (parent !== undefined && during(each, parent) && !isOne(each, byPid.get(each.pid))) {
                const one: Ran = { pid: each.pid, at: each.start, seen: true };

                ran.push(one);
                byPid.set(one.pid, one);
            }
        }
    }
}

/** Whether `text` has `value` with one of `before` (or nothing) in front of it, and one of `after` behind it. */
const holds = (text: string, value: string, before: string, after: string) =>
    new RegExp(`(^|[${before}])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[${after}])`).test(
        text,
    );

/** Those of `all` that belong to the worker with this scratch `folder`. Never one of `keep`, or what those come from. */
export function programsOf(
    all: readonly Program[],
    worker: { folder: string; ran: readonly Ran[] },
    keep: readonly number[],
    platform: NodeJS.Platform = process.platform,
): Program[] {
    const { folder, ran } = worker;

    noteEnded(all, ran);

    const byPid = new Map(all.map((each) => [each.pid, each]));
    const kept = new Set(keep);

    for (let up = byPid.get(process.pid); up !== undefined && up.pid > 1;) {
        kept.add(up.pid);
        up = kept.has(up.parent) ? undefined : byPid.get(up.parent);
    }

    // While anything is in a group, no other process gets its number: one from the time of the command proves the rest.
    const groups = new Set(
        ran
            .filter((each) => all.some((one) => one.group === each.pid && during(one, each)))
            .map(({ pid }) => pid),
    );

    const started = (each: Program) => {
        if (ran.some((one) => isOne(each, one))) {
            return true;
        }

        if (platform === "win32") {
            return ran.some((one) => one.pid === each.parent && during(each, one));
        }

        return (
            groups.has(each.group) || holds(each.env, `PI_POCKET_SCRATCH=${folder}`, "\0 ", "\0 ")
        );
    };

    /**
     * macOS hides the environment of some programs (Google Chrome), and Windows that of all. One that lost its parent then
     * shows by the worker's folder in its command line. An editor that a person opened on a file there has its parent
     * (Windows), or leads no session (macOS).
     */
    const orphaned = (each: Program) => {
        const parent = byPid.get(each.parent);

        return (
            (platform === "win32"
                ? parent === undefined || parent.start > each.start
                : platform === "darwin" && each.parent === 1 && each.leads) &&
            holds(each.command, folder, " \"'=", " \"'/\\\\") &&
            ran.some((one) => during(each, one))
        );
    };

    const found = new Map<number, Program>();

    for (const each of all) {
        if (!kept.has(each.pid) && (started(each) || orphaned(each))) {
            found.set(each.pid, each);
        }
    }

    for (let before = -1; before !== found.size;) {
        before = found.size;

        for (const each of all) {
            const parent = found.get(each.parent);

            if (parent !== undefined && each.start >= parent.start && !kept.has(each.pid)) {
                found.set(each.pid, each);
            }
        }
    }

    return [...found.values()];
}

export class WorkerPrograms {
    readonly #app: PocketApp;
    /** The commands of each worker since it was last finished. */
    readonly #ran = new Map<ConversationId, Ran[]>();
    /** The commands of what a worker left and what did not end; empty when the system did not say what runs. */
    readonly stuck = new Map<ConversationId, string[]>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** A command of the agent `name` started or ended (`agent-process.ts`), or a background job of a session. */
    heard(name: string, pid: number, on: boolean, at = Date.now()): void {
        const id = this.#app.rootOf(Number(name) as unknown as ConversationId);

        if (this.#app.sessionMeta(id)?.linkedFrom === undefined) {
            return;
        }

        const ran = this.#ran.get(id) ?? [];

        this.#ran.set(id, ran);

        if (on) {
            const one: Ran = { pid, at };

            ran.push(one);
            void this.#follow(one, ran);
        } else {
            for (const each of ran.filter((one) => one.pid === pid)) {
                each.ended ??= Date.now();
            }
        }
    }

    /** While a command or a job runs, see what it starts: later, a program without a parent or an environment tells nothing. */
    async #follow(one: Ran, ran: Ran[]): Promise<void> {
        while (one.ended === undefined) {
            await delay(Math.min(Math.max(Date.now() - one.at, 100), 1000), undefined, {
                ref: false,
            });

            const all =
                one.ended === undefined
                    ? await this.#app.background.allProcesses().catch(() => undefined)
                    : undefined;

            if (all !== undefined) {
                follow(all, ran);
            }
        }
    }

    /** Whether a background job of the session or of a subagent runs, or a subagent works. */
    #helped(id: ConversationId): boolean {
        const app = this.#app;

        return app
            .conversationsOf(id)
            .some((each) => app.hasRunningBackground(each) || (each !== id && app.isBusy(each)));
    }

    /** Whether something that was started in the session still runs. */
    unfinished(id: ConversationId): boolean {
        return this.stuck.has(id) || this.#helped(id);
    }

    /** The commands of what still runs there, as far as they are known; none when the session is finished. */
    async left(id: ConversationId): Promise<string[] | undefined> {
        if (!this.unfinished(id)) {
            return undefined;
        }

        const jobs = (await this.#jobs(id)).filter(runs);

        return [...jobs.map(({ command }) => command), ...(this.stuck.get(id) ?? [])];
    }

    async #jobs(id: ConversationId) {
        const app = this.#app;

        return (
            await Promise.all(app.conversationsOf(id).map((each) => app.background.list(each)))
        ).flat();
    }

    /** Stop the servers of an idle worker, once nothing else of it runs. */
    async #closeServers(id: ConversationId): Promise<void> {
        const app = this.#app;
        const all = await app.background.list(id);
        const jobs = all.filter(runs);
        // A job that ended and is still to be told wakes the worker.
        const busy =
            app.conversationsOf(id).some((each) => app.isBusy(each)) ||
            all.some(({ untold }) => untold);

        if (app.sessionMeta(id)?.linkedFrom && !busy && jobs.every(({ server }) => server)) {
            await Promise.all(jobs.map((job) => app.background.stop(id, job.id)));
        }
    }

    /** End what an idle worker left running. Gives whether it is finished. */
    async close(id: ConversationId): Promise<boolean> {
        const app = this.#app;
        const folder = app.workerSpace.folder(id);
        const works = () => app.isBusy(id) || this.#helped(id);
        let left: string[] = [];
        let why = "a program that this worker left does not end";

        try {
            await this.#closeServers(id);

            for (let tries = 0; tries < 20; tries++) {
                if (works()) {
                    return false;
                }

                // Its first command makes the folder.
                const found =
                    app.sessionMeta(id)?.linkedFrom === undefined || !existsSync(folder)
                        ? []
                        : await this.#find(id, folder);

                if (works()) {
                    return false;
                }

                if (found.length === 0) {
                    this.#ran.delete(id);

                    if (this.stuck.delete(id)) {
                        app.scheduleSessions();
                    }

                    return true;
                }

                left = found.map(({ command }) => command);

                for (const { pid } of found) {
                    try {
                        process.kill(pid, "SIGKILL");
                    } catch {
                        // It ended.
                    }
                }

                await delay(50);
            }
        } catch (error) {
            why = `could not end what this worker left: ${describe(error)}`;
        }

        if (!this.stuck.has(id)) {
            app.log(`session ${String(id)}: ${why}`);
        }

        this.stuck.set(id, left);
        app.scheduleSessions();

        return false;
    }

    async #find(id: ConversationId, folder: string): Promise<Program[]> {
        // The stop of a job does not end each one: macOS hides the environment of its own programs.
        const jobs = (await this.#jobs(id))
            .filter(({ pid }) => pid > 0)
            .map(({ pid, startedAt, endedAt }) => ({ pid, at: startedAt, ended: endedAt }));

        return programsOf(
            await programs(),
            {
                // Pi Pocket itself can have this environment, when a command of the worker started it.
                folder: process.env["PI_POCKET_SCRATCH"] === folder ? "\0" : folder,
                ran: [...(this.#ran.get(id) ?? []), ...jobs],
            },
            this.#app.agentProcesses.pids,
        );
    }
}
