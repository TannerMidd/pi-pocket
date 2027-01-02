/**
 * `host.background`: commands in the background of a session, for any module. Core decides whom a command is for,
 * judges it with Lancet Guard whatever the tool that starts it is called, and gives out copies, never the job service.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type {
    Background,
    BackgroundJob,
    BackgroundLimits,
    BackgroundStart,
    ToolCallRef,
    WebRequest,
} from "pi-pocket";
import type { PocketApp } from "../app.ts";
import { type BackgroundView, DEFAULT_BACKGROUND_LIMITS } from "../background.ts";
import { HttpError } from "../errors.ts";
import { readJobSupervision } from "../job-supervision.ts";
import { judgeCall } from "./guard-api.ts";
import { runningCall } from "./tool-call.ts";

/** A module's name for its own commands, before the `:` of their keys. */
const SOURCE = /^[a-z][a-z0-9-]{0,63}$/;
const MINUTE = 60_000;
const RANGES: Readonly<Record<keyof BackgroundLimits, readonly [number, number]>> = {
    running: [1, 50],
    commandQuietMs: [0, 1440 * MINUTE],
    taskQuietMs: [0, 10_080 * MINUTE],
    heavy: [1, 16],
};
/** How many calls that a person allowed are kept, for the command that each starts. */
const ALLOWED_KEPT = 200;

const callKey = (call: ToolCallRef) => `${call.conversationId}:${call.taskId}:${call.callId}`;

/** A job as modules see it: named fields only, as a stored one can hold more than this code knows. */
function jobOf(
    app: PocketApp,
    conversationId: ConversationId,
    item: BackgroundView,
): BackgroundJob {
    const optional = {
        jobId: item.jobId,
        attempt: item.attempt,
        key: item.key,
        queued: item.queued,
        endedAt: item.endedAt,
        code: item.code,
        logFailed: item.logFailed,
        why: item.why,
        by: item.by,
        left: item.left === undefined ? undefined : Object.freeze([...item.left]),
        processAlive: item.processAlive,
        lastOutputAt: item.lastOutputAt,
        requestedBy: item.requestedBy,
    };

    return Object.freeze({
        id: item.id,
        command: app.hidden.replace(item.command, conversationId),
        cwd: item.cwd,
        status: item.status,
        pid: item.pid,
        startedAt: item.startedAt,
        notify: item.notify,
        ...(Object.fromEntries(
            Object.entries(optional).filter(([, value]) => value !== undefined),
        ) as Partial<BackgroundJob>),
    });
}

export function backgroundApi(app: PocketApp): Background {
    const background = app.background;

    /**
     * Calls that a person allowed on an approval's card, and for whom Pi asked. In memory: a call that a restart cut off
     * between the answer and its start asks again.
     */
    const allowed = new Map<
        string,
        { requestedBy: string | undefined; subject: string; reason: string; command?: string }
    >();

    app.approvals.observe((change) => {
        const { request } = change;

        // An answered question (`host.ask`) allows nothing, and a customization's card is only about that.
        if (
            change.event !== "resolved" ||
            change.outcome !== "allowed" ||
            request.callId === undefined ||
            request.form !== undefined ||
            request.customization !== undefined
        ) {
            return;
        }

        const key = callKey({ ...request, callId: request.callId });

        allowed.delete(key);
        allowed.set(key, {
            requestedBy: request.requestedBy,
            subject: request.subject,
            reason: request.reason,
        });

        if (allowed.size > ALLOWED_KEPT) {
            allowed.delete(allowed.keys().next().value!);
        }
    });

    /**
     * Whether a person allowed this call on a card that told what the guard asks about: the command, or the guard's own
     * reason. It counts for one command, the first.
     */
    const covered = (call: ToolCallRef, command: string, reason: string) => {
        const approval = allowed.get(callKey(call));

        if (
            approval === undefined ||
            (approval.command !== undefined && approval.command !== command) ||
            (approval.subject !== command && (reason === "" || !approval.reason.includes(reason)))
        ) {
            return false;
        }

        approval.command = command;

        return true;
    };

    /** Lancet Guard's word on the command, and a person's where it asks. */
    const check = async (
        call: ToolCallRef,
        command: string,
        context: Context,
        requester?: string,
    ) => {
        if (!app.guardOn()) {
            return;
        }

        const { conversationId } = call;
        const verdict = await judgeCall(app, conversationId, "background", {
            action: "start",
            command,
        });

        if (verdict === undefined || verdict.action === "allow") {
            return;
        }

        const reason = `${verdict.reason}${verdict.score === undefined ? "" : ` (score ${verdict.score.toFixed(2)})`}`;

        if (verdict.action === "block") {
            throw new HttpError(403, `Lancet Guard blocked this command: ${reason}.`);
        }

        if (covered(call, command, verdict.reason)) {
            return;
        }

        const by = app.attribution.requesterOf(conversationId);

        if (requester !== undefined && requester !== by) {
            throw new HttpError(403, "Pi works for someone else in this session now.");
        }

        if (app.steeringUser(conversationId, by) === undefined) {
            throw new HttpError(
                403,
                "This approval needs its original requester to be able to steer here.",
            );
        }

        const answer = await app.approvals.request(
            {
                id: `${call.taskId}:${call.callId}:background`,
                conversationId,
                taskId: call.taskId,
                callId: call.callId,
                tool: "background",
                // A different verdict on an edited command (or a restart) can require another review.
                // A launch pinned to the owner must not expose that command or its decision to a guest.
                ...(requester !== undefined && app.config.userById(requester)?.role === "owner"
                    ? { ownerOnly: true }
                    : {}),
                subject: command,
                reason,
                ...(verdict.score === undefined ? {} : { score: verdict.score }),
                createdAt: Date.now(),
            },
            context,
        );

        if (!answer.allow || !covered(call, command, verdict.reason)) {
            throw new HttpError(
                403,
                `${answer.by} denied this command after Lancet Guard asked (${reason}).`,
            );
        }
    };

    const start = async (given: ToolCallRef, request: BackgroundStart, context: Context) => {
        const call = await runningCall(app, given);
        const { conversationId } = call;
        const { source, resume, requester } = request;

        if (typeof request.command !== "string") {
            throw new HttpError(400, "Say what command to run.");
        }

        if (source !== undefined && !SOURCE.test(source)) {
            throw new HttpError(
                400,
                "A source has up to 64 lowercase letters, digits, and hyphens, and starts with a letter.",
            );
        }

        const command = request.command.trim();
        const key = `${source === undefined ? "" : `${source}:`}${call.taskId}:${call.callId}`;
        // A call run again finds what it started: nothing starts, so nobody is asked again.
        const again = (await background.list(conversationId)).some((item) => item.key === key);

        if (!again && command !== "") {
            await check(call, command, context, requester);
        }

        // Whom Pi worked for when it asked: someone who writes while the card waits does not get the command.
        const requestedBy =
            allowed.get(callKey(call))?.requestedBy ?? app.attribution.requesterOf(conversationId);

        if (requester !== undefined && requester !== requestedBy) {
            throw new HttpError(403, "Pi works for someone else in this session now.");
        }

        const wanted = {
            command,
            key,
            ...(request.notify === undefined ? {} : { notify: request.notify === true }),
            ...(typeof request.quietMinutes === "number" && Number.isFinite(request.quietMinutes)
                ? { quietMinutes: request.quietMinutes }
                : {}),
            ...(request.heavy === true ? { heavy: true } : {}),
            ...(request.server === true ? { server: true } : {}),
        };
        const item =
            resume === undefined
                ? await background.start(
                      conversationId,
                      { ...wanted, ...(requestedBy === undefined ? {} : { requestedBy }) },
                      context.abortSignal,
                  )
                : await background.controlJob(
                      conversationId,
                      {
                          action: "start",
                          ...wanted,
                          jobId: resume.jobId,
                          expectedAttempt: resume.expectedAttempt,
                      },
                      context.abortSignal,
                  );

        return jobOf(app, conversationId, item);
    };

    async function stop(
        call: ToolCallRef,
        id: string,
        context: Context,
    ): Promise<BackgroundJob | undefined>;
    async function stop(
        call: ToolCallRef,
        attempt: { readonly jobId: string; readonly expectedAttempt: string },
        context: Context,
    ): Promise<BackgroundJob>;

    async function stop(
        call: ToolCallRef,
        what: string | { readonly jobId: string; readonly expectedAttempt: string },
        context: Context,
    ): Promise<BackgroundJob | undefined> {
        const { conversationId } = await runningCall(app, call);
        const item =
            typeof what === "string"
                ? await background.stop(conversationId, what, "pi")
                : await background.controlJob(
                      conversationId,
                      {
                          action: "stop",
                          jobId: what.jobId,
                          expectedAttempt: what.expectedAttempt,
                      },
                      context.abortSignal,
                  );

        return item && jobOf(app, conversationId, item);
    }

    /** A read's answer, with its job as modules see it. */
    const shown = <T extends { item: BackgroundView }>(
        conversationId: ConversationId,
        read: T | undefined,
    ) => read && { ...read, item: jobOf(app, conversationId, read.item) };

    return Object.freeze({
        get running() {
            return background.running;
        },
        task: background.task,
        get limits() {
            return Object.freeze({ ...background.limits });
        },
        setLimits: (limits: Partial<BackgroundLimits>) => {
            for (const name of Object.keys(RANGES) as (keyof BackgroundLimits)[]) {
                const value = limits[name];
                const [least, most] = RANGES[name];

                background.limits[name] =
                    typeof value === "number" && Number.isFinite(value)
                        ? Math.min(most, Math.max(least, value))
                        : DEFAULT_BACKGROUND_LIMITS[name];
            }
        },
        takesTurns: () => background.takesTurns(),
        start,
        stop,
        stopFor: async (request: WebRequest, conversationId: ConversationId, id: string) => {
            const user = app.webs.request(request, "steer");

            app.requireSee(user, conversationId);
            app.requireSteer(user);
            const item = await background.stop(conversationId, id, "person");

            return item && jobOf(app, conversationId, item);
        },
        list: async (conversationId: ConversationId) =>
            (await background.list(conversationId)).map((item) => jobOf(app, conversationId, item)),
        jobs: (conversationId: ConversationId, after?: string) =>
            readJobSupervision(app, conversationId, undefined, after),
        heavyTurns: (conversationId: ConversationId) =>
            background.heavyTurns(conversationId, app.attribution.requesterOf(conversationId)),
        read: async (call: ToolCallRef, id: string, pin?: Parameters<Background["read"]>[2]) => {
            const { conversationId } = await runningCall(app, call);

            return shown(conversationId, await background.read(conversationId, id, pin));
        },
        head: async (conversationId: ConversationId, id: string, bytes?: number) =>
            shown(conversationId, await background.head(conversationId, id, bytes)),
        lines: async (conversationId: ConversationId, id: string, from: number, bytes?: number) =>
            shown(conversationId, await background.lines(conversationId, id, from, bytes)),
        output: async (
            conversationId: ConversationId,
            id: string,
            options?: { from?: number; chars?: number },
        ) => shown(conversationId, await background.output(conversationId, id, options)),
        summarizeEnd: (source: string, summarize: Parameters<Background["summarizeEnd"]>[1]) => {
            if (typeof source !== "string" || !SOURCE.test(source)) {
                throw new Error("host.background.summarizeEnd needs the source of its commands");
            }

            return background.summarizeEnd(`${source}:`, (tail, _id, item, conversationId) =>
                summarize(tail, jobOf(app, conversationId, item), conversationId),
            );
        },
    });
}
