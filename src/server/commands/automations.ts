/**
 * What runs a session's work later or on a signal (`Commands` hands these on): scheduled messages, a pull request
 * watch, webhooks and repository watches, and a goal. Each checks who may, then hands the work to its subsystem, and
 * says what changed in the session's activity.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import type { Schedule } from "../docs.ts";
import { describe, HttpError, optionalFlag, optionalText } from "../errors.ts";
import { snippet } from "../projection.ts";
import { checkRepeat, describeMoment, describeRepeat, knownZone, type Repeat } from "../when.ts";

export class Automations {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Set up a message to Pi for later, or on repeat: `when` is when, then what it says (`in 2h check the deploy`). */
    async schedule(
        id: ConversationId,
        user: User,
        request: {
            when?: unknown;
            text?: unknown;
            next?: unknown;
            every?: unknown;
            zone?: unknown;
            compactBefore?: unknown;
        },
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const zone = optionalText(request.zone, "zone");
        const compactBefore = optionalFlag(request.compactBefore, "compactBefore");

        if (zone !== undefined && !knownZone(zone)) {
            throw new HttpError(400, `Unknown time zone ${zone}`);
        }

        // From the Schedules sheet's editor: the text, and when as data, instead of `when` typed in words.
        const given = request.next !== undefined || request.every !== undefined;
        const at = given ? this.#scheduleTime(request) : undefined;

        app.spend.check(user, id);
        const schedule = await app.schedules.add(id, {
            when: optionalText(request.when, "when") ?? "",
            ...(at === undefined ? {} : { at, text: optionalText(request.text, "text") ?? "" }),
            by: user,
            ...(zone === undefined ? {} : { zone }),
            ...(compactBefore === undefined ? {} : { compactBefore }),
        });
        const when =
            schedule.every === undefined
                ? `for ${describeMoment(schedule.next, schedule.zone)}`
                : describeRepeat(schedule.every);

        await app.collab.activity(id, user, `scheduled “${snippet(schedule.text, 60)}” ${when}`);

        return schedule;
    }

    /**
     * Change a scheduled message: its text, and when it goes out: `next` (a moment) for one that goes out once, `every`
     * for a repeat (with `next` its first time, for one every so many minutes), in `zone`.
     */
    async updateSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        request: {
            text?: unknown;
            next?: unknown;
            every?: unknown;
            zone?: unknown;
            version?: unknown;
            compactBefore?: unknown;
        },
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const zone = optionalText(request.zone, "zone");
        const version = optionalText(request.version, "version");
        const compactBefore = optionalFlag(request.compactBefore, "compactBefore");

        if (zone !== undefined && !knownZone(zone)) {
            throw new HttpError(400, `Unknown time zone ${zone}`);
        }

        const at = this.#scheduleTime(request);

        app.spend.check(user, id);
        const schedule = await app.schedules.update(id, scheduleId, {
            text: optionalText(request.text, "text") ?? "",
            ...at,
            ...(zone === undefined ? {} : { zone }),
            ...(version === undefined ? {} : { version }),
            ...(compactBefore === undefined ? {} : { compactBefore }),
            by: user,
        });
        const when =
            schedule.every === undefined
                ? `for ${describeMoment(schedule.next, schedule.zone)}`
                : describeRepeat(schedule.every);

        await app.collab.activity(
            id,
            user,
            `changed the scheduled “${snippet(schedule.text, 60)}” to ${when}`,
        );

        return schedule;
    }

    /** A schedule's time as the editor sends it, its repeat checked: `next` (a moment), `every` (a repeat), or both. */
    #scheduleTime(request: { next?: unknown; every?: unknown }): {
        next?: number;
        every?: Repeat;
    } {
        if (request.next !== undefined && typeof request.next !== "number") {
            throw new HttpError(400, "next must be a time in milliseconds");
        }

        try {
            return {
                ...(request.next === undefined ? {} : { next: request.next }),
                ...(request.every === undefined || request.every === null
                    ? {}
                    : {
                          every: checkRepeat(request.every, {
                              repeatMinutes: this.#app.schedules.limits.repeatMinutes,
                          }),
                      }),
            };
        } catch (error) {
            throw new HttpError(400, describe(error));
        }
    }

    /** Pause a scheduled message, or resume it: paused, it sends nothing until someone resumes it. */
    async pauseSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        paused: unknown,
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (typeof paused !== "boolean") {
            throw new HttpError(400, "paused must be true or false");
        }

        if (!paused) {
            app.spend.check(user, id);
        }

        const { schedule, changed } = await app.schedules.pause(id, scheduleId, paused, user);

        if (changed) {
            await app.collab.activity(
                id,
                user,
                `${paused ? "paused" : "resumed"} the scheduled “${snippet(schedule.text, 60)}”`,
            );
        }

        return schedule;
    }

    async cancelSchedule(id: ConversationId, user: User, scheduleId: string): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const schedule = await app.schedules.cancel(id, scheduleId);

        if (schedule === undefined) {
            throw new HttpError(404, "No such scheduled message");
        }

        await app.collab.activity(
            id,
            user,
            `cancelled the scheduled “${snippet(schedule.text, 60)}”`,
        );
    }

    /** Watch the session's pull request (its branch's, or `pr`): Pi hears of failed checks, conflicts, and reviews. */
    async watchPr(id: ConversationId, user: User, pr: unknown): Promise<{ number: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        app.spend.check(user, id);
        const asked = optionalText(pr, "pr");
        const watch = await app.watches.start(
            id,
            user.id,
            asked === undefined ? {} : { pr: asked },
        );

        await app.collab.activity(
            id,
            user,
            `started watching PR #${watch.number} “${snippet(watch.title, 60)}”`,
        );

        return { number: watch.number };
    }

    /** Stop watching the session's pull request, or clear a watch that ended. */
    async unwatchPr(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const watch = await app.watches.stop(id);

        if (watch?.status === "watching") {
            await app.collab.activity(id, user, `stopped watching PR #${watch.number}`);
        }
    }

    /**
     * The webhooks a person may manage, each with where it sends (a session's title, or PiP), and the address other
     * services reach this server at, when it has a public one.
     */
    async hooks(user: User) {
        const app = this.#app;
        const hooks = (await app.hooks.list(user)).map((hook) => {
            const target = hook.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...hook,
                // A session the person can no longer open keeps its title to itself.
                targetTitle:
                    meta?.pip !== undefined
                        ? "PiP"
                        : app.canSee(user, target)
                          ? (meta?.title ?? "New session")
                          : "a session you cannot open",
                pip: meta?.pip !== undefined,
            };
        });

        // Repository watches (`repo-watches.ts`), which PiP sets up: shown with the hooks, to see and remove.
        const repoWatches = (await app.repoWatches.list(user)).map((watch) => {
            const target = watch.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...watch,
                targetTitle:
                    meta?.pip !== undefined
                        ? "PiP"
                        : app.canSee(user, target)
                          ? (meta?.title ?? "New session")
                          : "a session you cannot open",
                pip: meta?.pip !== undefined,
            };
        });

        return { hooks, repoWatches, base: app.access?.url ?? null };
    }

    /** Make a webhook that messages a session (or PiP) for this person. */
    async addHook(
        user: User,
        body: {
            target?: unknown;
            name?: unknown;
            instructions?: unknown;
            signed?: unknown;
            anyone?: unknown;
        },
    ) {
        const app = this.#app;
        // "pip": this person's PiP, made now if they have none yet.
        const target =
            body.target === "pip" && app.pip.available(user)
                ? Number(await app.pip.ensure(user))
                : Number(body.target);

        if (!Number.isSafeInteger(target) || target < 0) {
            throw new HttpError(400, "Say which session the webhook messages.");
        }

        const id = target as unknown as ConversationId;
        const hook = await app.hooks.add(user, id, body);

        if (app.sessionMeta(id)?.pip === undefined) {
            await app.collab.activity(id, user, `made the webhook “${snippet(hook.name, 60)}”`);
        }

        return hook;
    }

    async removeHook(user: User, hookId: string): Promise<void> {
        const app = this.#app;
        const hook = await app.hooks.remove(user, hookId);
        const target = hook.target as unknown as ConversationId;

        // No line where the remover can no longer go.
        if (
            app.sessionMeta(target) !== undefined &&
            app.sessionMeta(target)?.pip === undefined &&
            app.canSee(user, target)
        ) {
            await app.collab.activity(
                target,
                user,
                `removed the webhook “${snippet(hook.name, 60)}”`,
            );
        }
    }

    /** Pi keeps working until `command` passes, checked after each of its answers. */
    async setGoal(id: ConversationId, user: User, command: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions can have a goal");
        }

        const goal = await app.goals.set(id, user.id, optionalText(command, "command") ?? "");

        await app.collab.activity(
            id,
            user,
            `set a goal: keep going until \`${snippet(goal.command, 80)}\` passes`,
        );
    }

    /** Drop the goal: Pi stops checking. Anyone who can steer may, as with stopping a run. */
    async clearGoal(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteerIn(id, user);
        const goal = await app.goals.get(id);

        if (!(await app.goals.clear(id)) || goal === undefined) {
            return;
        }

        if (goal.status === "working") {
            await app.collab.activity(
                id,
                user,
                `dropped the goal \`${snippet(goal.command, 80)}\``,
            );
        }
    }
}
