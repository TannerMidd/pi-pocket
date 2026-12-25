/**
 * The programs that a linked worker started and left running: with `&` or `nohup`, or a browser whose script is gone.
 * Pi Pocket ends them once the worker works no more and none of its background jobs runs: then it is finished. A program
 * that is not surely the worker's stays.
 */
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { PERSON_MARKER } from "./agent-frames.ts";
import { describe } from "./errors.ts";
import { type Program, programs, run } from "./processes.ts";

/** A command or a background job of the worker, and when it ran. */
export type Ran = { pid: number; at: number; ended?: number };

/** `ps` gives the start of a process in whole seconds. */
const START_MS = 1000;

const during = ({ start }: Program, { at, ended = Date.now() }: Ran) =>
    start >= at - START_MS && start <= ended + START_MS;

/** Whether `text` has `value` with one of `before` (or nothing) in front of it, and one of `after` behind it. */
function holds(text: string, value: string, before: string, after: string): boolean {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
        const end = at + value.length;

        if (
            (at === 0 || before.includes(text[at - 1]!)) &&
            (end === text.length || after.includes(text[end]!))
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Those of `all` that belong to the worker with this scratch `folder`. Never one of `keep`, or what those come from.
 * `from`: since when the commands of a person in its chat are known, and `person`: when the first of them ran.
 */
export function programsOf(
    all: readonly Program[],
    worker: { folder: string; ran: readonly Ran[]; from?: number; person?: number | undefined },
    keep: readonly number[],
    platform: NodeJS.Platform = process.platform,
): Program[] {
    const { folder, ran, from = 0, person = Infinity } = worker;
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
        if (platform === "win32") {
            return ran.some((one) => one.pid === each.parent && during(each, one));
        }

        return (
            groups.has(each.group) ||
            (holds(each.env, `PI_POCKET_SCRATCH=${folder}`, "\0 ", "\0 ") &&
                !holds(each.env, `${PERSON_MARKER}=1`, "\0 ", "\0 "))
        );
    };

    /**
     * macOS hides the environment of some programs (Google Chrome), and Windows that of all. One that lost its parent then
     * shows by the worker's folder in its command line. An editor that a person opened on a file there has its parent
     * (Windows), or leads no session (macOS). One from after a command of a person can be that person's, so it stays.
     */
    const orphaned = (each: Program) => {
        const parent = byPid.get(each.parent);

        return (
            (platform === "win32"
                ? parent === undefined || parent.start > each.start
                : platform === "darwin" && each.parent === 1 && each.leads) &&
            each.start > from - START_MS &&
            each.start < person - START_MS &&
            holds(each.command, folder, " \"'=", " \"'/\\") &&
            ran.some((one) => during(each, one))
        );
    };

    const found = new Map<number, Program>();

    // Parents come before what they started.
    for (const each of [...all].sort((a, b) => a.start - b.start || a.pid - b.pid)) {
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
    /** When a person first ran a command in the chat of each worker, since this start of Pi Pocket. */
    readonly #person = new Map<ConversationId, number>();
    readonly #from = Date.now();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** A command of the agent `name` started or ended (`agent-process.ts`). */
    heard(name: string, pid: number, on: boolean, person: boolean): void {
        const id = this.#app.rootOf(Number(name) as unknown as ConversationId);

        if (this.#app.sessionMeta(id)?.linkedFrom === undefined) {
            return;
        }

        if (person) {
            this.#person.set(id, this.#person.get(id) ?? Date.now());

            return;
        }

        const ran = this.#ran.get(id) ?? [];

        this.#ran.set(id, ran);

        if (on) {
            ran.push({ pid, at: Date.now() });
        } else {
            const last = ran.findLast((each) => each.pid === pid && each.ended === undefined);

            if (last !== undefined) {
                last.ended = Date.now();
            }
        }
    }

    /** Whether a background job of this session or of its subagents runs. */
    jobRuns(id: ConversationId): boolean {
        return this.#app.conversationsOf(id).some((each) => this.#app.hasRunningBackground(each));
    }

    /** Whether something that the session started still works: a background job, or a subagent. */
    helped(id: ConversationId): boolean {
        return (
            this.jobRuns(id) ||
            this.#app.conversationsOf(id).some((each) => each !== id && this.#app.isBusy(each))
        );
    }

    /** Whether the session or a subagent of it works, or a job of theirs runs. */
    works(id: ConversationId): boolean {
        return this.#app.isBusy(id) || this.helped(id);
    }

    /** What of a worker still runs, by command: its background jobs, else what the system does not end (`close`). */
    async left(id: ConversationId): Promise<string[]> {
        if (!this.jobRuns(id)) {
            return this.close(id);
        }

        return (await this.#jobs(id))
            .filter(({ status }) => status === "running" || status === "starting")
            .map(({ command }) => command);
    }

    async #jobs(id: ConversationId) {
        const app = this.#app;

        return (
            await Promise.all(app.conversationsOf(id).map((each) => app.background.list(each)))
        ).flat();
    }

    /** End what a worker left running, unless it works. Gives the commands of what the system does not end. */
    async close(id: ConversationId): Promise<string[]> {
        const app = this.#app;
        const folder = app.workerSpace.folder(id);

        // Its first command makes the folder.
        if (app.sessionMeta(id)?.linkedFrom === undefined || !existsSync(folder)) {
            return [];
        }

        let left: Program[] = [];

        try {
            for (let tries = 0; tries < 20; tries++) {
                if (this.works(id)) {
                    return [];
                }

                // The stop of a job does not end each one: macOS hides the environment of its own programs.
                const jobs = (await this.#jobs(id))
                    .filter(({ pid }) => pid > 0)
                    .map(({ pid, startedAt, endedAt }) => ({ pid, at: startedAt, ended: endedAt }));
                const all = await programs();

                if (this.works(id)) {
                    return [];
                }

                left = programsOf(
                    all,
                    {
                        // Pi Pocket itself can have this environment, when a command of the worker started it.
                        folder: process.env["PI_POCKET_SCRATCH"] === folder ? "\0" : folder,
                        ran: [...(this.#ran.get(id) ?? []), ...jobs],
                        from: this.#from,
                        person: this.#person.get(id),
                    },
                    app.agentProcesses.pids,
                );

                if (left.length === 0) {
                    this.#ran.delete(id);

                    return [];
                }

                if (process.platform === "win32") {
                    await run("taskkill", [
                        "/F",
                        ...left.flatMap(({ pid }) => ["/PID", String(pid)]),
                    ]).catch(() => {});
                } else {
                    for (const { pid } of left) {
                        try {
                            process.kill(pid, "SIGKILL");
                        } catch {
                            // It ended.
                        }
                    }
                }

                await delay(50);
            }

            app.log(`session ${String(id)}: a program that this worker left does not end`);
        } catch (error) {
            app.log(
                `session ${String(id)}: could not end what this worker left: ${describe(error)}`,
            );
        }

        return left.map(({ command }) => command);
    }
}
