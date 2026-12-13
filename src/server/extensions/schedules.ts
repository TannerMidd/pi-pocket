/**
 * Scheduled messages go to Pi later, or on repeat: people set them up with /schedule, and Pi with its schedule tool,
 * to check back on something slow or for a regular job. While this is off, no scheduled message goes out; they wait
 * until it is on again.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import type { Schedule } from "../docs.ts";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import type { Pip } from "../pip.ts";
import { DEFAULT_SCHEDULE_LIMITS, SCHEDULED_PREFIX, SCHEDULES_EXTENSION } from "../schedules.ts";
import { describeMoment, describeRepeat, WHEN_HELP } from "../when.ts";

const GUIDE = `A message that starts with "${SCHEDULED_PREFIX.trim()}" was set up earlier. Nobody may be watching: do the work, then end with a short summary that stands on its own.`;

export default function createSchedules(host: PocketHost, web: ExtensionWeb) {
    const defaults = DEFAULT_SCHEDULE_LIMITS;

    web.settings([
        {
            name: "perSession",
            label: "Schedules per session",
            type: "number",
            default: defaults.perSession,
            min: 1,
            max: 1000,
        },
        {
            name: "chars",
            label: "Longest message (characters)",
            type: "number",
            default: defaults.chars,
            min: 100,
            max: 50000,
        },
        {
            name: "repeatMinutes",
            label: "Shortest repeat (minutes)",
            description: "Each repeat triggers a model call and counts toward spend.",
            type: "number",
            default: defaults.repeatMinutes,
            min: 1,
            max: 1440,
        },
        {
            name: "aheadDays",
            label: "Furthest ahead (days)",
            type: "number",
            default: defaults.aheadDays,
            min: 1,
            max: 3650,
        },
    ]);

    // A server from before the limits has none on its schedules until it restarts.
    const apply = () => {
        if (!("limits" in host.schedules)) {
            return;
        }

        const number = (name: keyof typeof defaults) => {
            const value = web.setting(name);

            return typeof value === "number" ? value : defaults[name];
        };

        Object.assign(host.schedules.limits, {
            perSession: number("perSession"),
            chars: number("chars"),
            repeatMinutes: number("repeatMinutes"),
            aheadDays: number("aheadDays"),
        });
    };

    apply();
    web.onSettings(apply);

    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const schedule = defineTool({
        name: "schedule",
        description:
            "Send yourself a message in this conversation later, or on repeat: to check back on something slow, or for a regular job. " +
            `Actions: add (when, message), list, cancel (id). ${WHEN_HELP} Clock times are in ${zone}.`,
        parameters: obj(
            {
                action: StringEnum(["add", "list", "cancel"] as const),
                when: opt(
                    str({
                        description:
                            "add: when it goes out, such as in 30m, tomorrow 9:00, or every weekday 8:00",
                    }),
                ),
                message: opt(
                    str({
                        description: "add: what you get then; write it so it stands on its own",
                    }),
                ),
                id: opt(str({ description: "cancel: the schedule's id, from add or list" })),
                compact_before: opt(
                    bool({
                        description:
                            "add: before each sending, summarize everything before its last message, so each run starts on the last run and what was said since. For a regular job whose state is kept in files",
                    }),
                ),
            },
            { open: true },
        ),
        // Safe to run again: an add finds the schedule this very call made, list only reads, and a cancel of a schedule
        // that is gone changes nothing.
        replay: "safe",
        execute: async (args, api, context) => {
            const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });
            const line = (item: Schedule) =>
                `${item.id}: ${item.paused !== undefined ? `paused by a person (only they or another person can resume it) · ${item.every === undefined ? "once" : describeRepeat(item.every)}` : item.every === undefined ? describeMoment(item.next, item.zone) : `${describeRepeat(item.every)}, next ${describeMoment(item.next, item.zone)}`}${item.compactBefore === true ? ", compacts first" : ""}${(item.skipped ?? 0) > 0 ? `, skipped ${String(item.skipped)}× (last ${describeMoment(item.skippedAt ?? item.next, item.zone)}): its last message still waits in the queue` : ""} · ${item.text}`;

            if (args.action === "list") {
                const items = await host.schedules.list(api.conversationId);

                return reply(
                    items.length === 0 ? "Nothing is scheduled." : items.map(line).join("\n"),
                );
            }

            if (args.action === "cancel") {
                if (args.id === undefined) {
                    throw new Error("cancel needs the schedule's id.");
                }

                return reply(
                    (await host.schedules.cancel(api.conversationId, args.id))
                        ? `Cancelled ${args.id}.`
                        : `There is no schedule ${args.id}.`,
                );
            }

            if (args.when === undefined || args.message === undefined) {
                throw new Error("add needs when and message.");
            }

            const requestedBy = host.requesterOf(api.conversationId);
            const key = `${api.taskId}:${api.callId}`;
            const request = {
                when: args.when,
                text: args.message,
                key,
                ...(requestedBy === undefined ? {} : { requestedBy }),
                ...(args.compact_before === true ? { compactBefore: true } : {}),
            };

            // A stopped call saves no schedule: checked now, and again by the commit, which takes the call's context.
            context.abortSignal?.throwIfAborted();
            const make = () => host.schedules.add(api.conversationId, request, context);
            // PiP's own schedules count toward its hourly actions. A server started before PiP counted them has no
            // countSchedule: it schedules as before until its restart.
            const pip = host.pip as Partial<Pick<Pip, "countSchedule">>;
            const added =
                typeof pip.countSchedule === "function"
                    ? await pip.countSchedule(api.conversationId, key, make)
                    : await make();

            return reply(`Scheduled ${line(added)}`);
        },
    });

    return defineExtension({
        name: SCHEDULES_EXTENSION,
        tasks: [host.schedules.task],
        tools: [schedule],
        sections: [
            section("schedules", async ({ agent, conversationId, shown }) => {
                if (
                    shown.schedules !== undefined ||
                    agent.tools.some((tool) => tool.name === "schedule") ||
                    agent.callable.some(
                        (tool) =>
                            tool.name === "schedule" && tool.callers?.includes("model") === false,
                    )
                ) {
                    return GUIDE;
                }

                const relevant = (
                    host.schedules as { relevant?: (id: typeof conversationId) => Promise<boolean> }
                ).relevant;

                if (typeof relevant === "function") {
                    return (await relevant.call(host.schedules, conversationId))
                        ? GUIDE
                        : undefined;
                }

                return (await host.schedules.list(conversationId)).length > 0 ? GUIDE : undefined;
            }),
        ],
    });
}
