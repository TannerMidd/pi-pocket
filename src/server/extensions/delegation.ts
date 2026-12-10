/** Delegation manages Step 2 confirmation plans, strict note confirmation settings, and authoritative request ref inspection. */
import { arr, bool, obj, opt, str, union } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { literal } from "../tool-schema.ts";

const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });

const slotSchema = obj({
    slot: str({
        description: "Short unique lowercase slug for this worker (1-40 chars, a-z, 0-9, -)",
    }),
    target: union([literal("team"), literal("antigravity"), literal("session")], {
        description: 'Handoff target tool: "team", "antigravity", or "session" (PiP)',
    }),
    title: str({ description: "Short human-readable worker title (1-80 characters)" }),
    request: opt(
        arr(str(), {
            description: "Exact [ref: mN] or lead:mN refs to attach verbatim (omit or [] if none)",
        }),
    ),
    notes: opt(
        str({
            description:
                "Exact factual notes this worker will receive (<= 6,000 chars; shown whole to the person before approval)",
        }),
    ),
    dependsOn: opt(
        arr(str(), {
            description:
                "Prerequisite slot slugs that must reach finished state before this slot starts",
        }),
    ),
    on: opt(
        str({
            description:
                "Optional paired peer machine name for a remote team or session worker (owner-only)",
        }),
    ),
    model: opt(str({ description: "Optional model id for this worker" })),
    thinking: opt(str({ description: "Optional thinking level for this worker" })),
    folder: opt(
        str({
            description:
                "Optional working directory (or B-approved folder label when 'on' is set) for this worker",
        }),
    ),
    worktree: opt(bool({ description: "Optional git worktree flag for parallel edits" })),
});

export default function createDelegation(host: PocketHost, web: ExtensionWeb) {
    web.settings([
        {
            name: "confirmNotes",
            type: "boolean",
            label: "Confirm every handoff that has notes",
            description:
                "When on, any unconfirmed handoff where the agent adds notes waits for your confirmation plan first.",
            default: false,
        },
    ]);

    const syncSetting = () => {
        host.delegation.setConfirmNotes(web.setting("confirmNotes") === true);
    };

    syncSetting();
    web.onSettings(syncSetting);

    const delegation = defineTool({
        name: "delegation",
        description:
            "Propose, inspect, or cancel a delegation plan, or list authoritative human message refs ([ref: mN] / lead:mN). Propose creates a structured plan: active immediately for owner requests with refs (when confirm is false and strict confirmNotes is off), or pending confirmation for confirm: true, request: [], strict confirmNotes, or guest requests.",
        parameters: obj({
            action: union(
                [literal("propose"), literal("status"), literal("cancel"), literal("sources")],
                {
                    description:
                        "propose: create a structured plan (active immediately for owner requests with refs unless confirm: true or strict confirmNotes, otherwise pending confirmation); status: inspect active handoffs and plans; cancel: cancel a pending or approved plan; sources: list authoritative refs.",
                },
            ),
            summary: opt(
                str({
                    description: "Short summary of the plan (1-400 chars, required for propose)",
                }),
            ),
            slots: opt(
                arr(slotSchema, {
                    description: "Ordered worker slots (at least 1, required for propose)",
                }),
            ),
            confirm: opt(
                bool({
                    description:
                        "Wait for explicit human confirmation before starting workers (automatically required for request: [], strict confirmNotes, or guest requests)",
                }),
            ),
            plan: opt(str({ description: "Plan id (e.g. p1) for cancel or filtered status" })),
        }),
        replay: "safe",
        execute: async (args, api) => {
            const id = api.conversationId;

            if (args.action === "sources") {
                const refs = await host.delegation.listRefs(id);

                if (refs.length === 0) {
                    return reply(
                        "No authoritative human message refs are recorded in this session yet.",
                    );
                }

                const lines = refs.map((item) => {
                    const via = item.connector ?? item.channel;

                    return `- ${item.ref} (${item.from}, ${item.role}, ${via}): ${item.preview}`;
                });

                return reply(`Authoritative message refs:\n${lines.join("\n")}`);
            }

            if (args.action === "status") {
                const state = await host.delegation.status(id);
                const filterPlan = args.plan?.trim();
                const plans =
                    filterPlan !== undefined && filterPlan !== ""
                        ? state.plans.filter((each) => each.id === filterPlan)
                        : state.plans.slice(0, 8);
                const running = state.handoffs.filter((each) => each.status === "running");
                const lines: string[] = [
                    `Strict note confirmation: ${state.confirmNotes ? "on" : "off"}`,
                    `Running handoffs: ${String(running.length)}`,
                ];

                for (const each of running) {
                    lines.push(
                        `  - ${each.target}:${each.workerId} (${each.planId === undefined ? "unconfirmed" : `plan ${each.planId}/${each.slot ?? "?"}`})`,
                    );
                }

                if (plans.length === 0) {
                    lines.push("Plans: none.");
                } else {
                    lines.push("Plans:");

                    for (const plan of plans) {
                        const slotSummary = plan.slots
                            .map((slot) => `${slot.slot}=${slot.status}`)
                            .join(", ");

                        lines.push(
                            `  - ${plan.id} [${plan.status}] ${plan.summary} (${slotSummary})`,
                        );
                    }
                }

                return reply(lines.join("\n"));
            }

            if (args.action === "cancel") {
                const planId = args.plan?.trim() ?? "";

                if (planId === "") {
                    throw new Error('delegation(action: "cancel") requires plan (e.g. "p1").');
                }

                const actorId = host.requesterOf(id) ?? "agent";
                const cancelled = await host.delegation.cancelPlanByAgent(id, planId, actorId);

                return reply(
                    `Cancelled delegation plan ${cancelled.id}. Unstarted slots can no longer start.`,
                );
            }

            const summary = args.summary?.trim() ?? "";
            const slots = args.slots ?? [];
            const requestedBy = host.requesterOf(id);

            if (requestedBy === undefined) {
                throw new Error("A delegation plan requires an active requester in this session.");
            }

            const callKey = `${String(api.taskId)}:${api.callId}`;
            const proposed = await host.delegation.proposePlan(id, {
                callKey,
                summary,
                slots: slots.map((slot) => ({
                    slot: slot.slot,
                    target: slot.target,
                    title: slot.title,
                    ...(slot.request === undefined ? {} : { request: [...slot.request] }),
                    ...(slot.notes === undefined ? {} : { notes: slot.notes }),
                    ...(slot.dependsOn === undefined ? {} : { dependsOn: [...slot.dependsOn] }),
                    ...(slot.on === undefined ? {} : { on: slot.on }),
                    ...(slot.model === undefined ? {} : { model: slot.model }),
                    ...(slot.thinking === undefined ? {} : { thinking: slot.thinking }),
                    ...(slot.folder === undefined ? {} : { folder: slot.folder }),
                    ...(slot.worktree === true ? { worktree: true } : {}),
                })),
                requestedBy,
                ...(args.confirm === true ? { requireConfirmation: true } : {}),
            });
            const warning =
                proposed.plan.duplicateWarning === undefined
                    ? ""
                    : `\n${proposed.plan.duplicateWarning}`;

            if (proposed.plan.status === "approved") {
                return reply(
                    `Delegation plan ${proposed.plan.id} (${String(proposed.plan.slots.length)} slot(s), status: approved from attached owner request).${warning}\n` +
                        `Dispatch slots using plan: "${proposed.plan.id}" and each slot name (the owner can cancel unstarted slots at any time).`,
                );
            }

            return reply(
                `Proposed delegation plan ${proposed.plan.id} (${String(proposed.plan.slots.length)} slot(s), status: pending).${warning}\n` +
                    `The full uncut plan is shown in the Pi Pocket app for confirmation. In a relay session, send it whole with relay_reply(plan: "${proposed.plan.id}", text: ""). Wait for confirmation before starting workers.`,
            );
        },
    });

    return defineExtension({
        name: "pocket-delegation",
        tools: [delegation],
    });
}
