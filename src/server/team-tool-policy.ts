/** The worker-card rule is always installed by core, including when a team plugin is off. */
import {
    section,
    wrapTool,
    type ConversationId,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { teamToolPolicy } from "./api/team-tool-policy.ts";
import type { PocketApp } from "./app.ts";
import { AskRequester } from "./extension-points.ts";
import type { AgentTeams } from "./extensions/agent-teams.ts";

export { teamToolPolicy };

const reason =
    "Report questions and blockers to your lead, not the person. Only the lead can ask the person or show cards. If blocked, put the question in your final report and stop.";

function restricted(app: PocketApp, id: ConversationId): boolean {
    if (app.parentOf(id) !== undefined) {
        return true;
    }

    if (app.sessionMeta(id)?.linkedFrom === undefined) {
        return false;
    }

    const teams = app.webs.serviceOf("agent-teams") as AgentTeams | undefined;

    return teams?.leadOnlyCards?.() !== false;
}

/** Use at admission, after separately checking a parked tool that is resuming. */
export function assertCanShowCard(app: PocketApp, id: ConversationId): void {
    if (restricted(app, id)) {
        throw new Error(reason);
    }
}

/** Gondolin and other extensions can start workers without Agent Teams. Only an active team can opt out. */
export function workerCardPolicy(app: PocketApp) {
    const guide = "worker_cards";
    const active = (id: ConversationId) => restricted(app, id);
    const cards = ["ask", "ui"];
    const policy = teamToolPolicy({
        active,
        allowed: (tool) => !cards.includes(tool.name),
        hiddenSections: ["ask", "surfaces"],
        guide,
        reason,
    });

    return {
        hooks: policy.hooks,
        sections: [
            section(guide, ({ conversationId }) => (active(conversationId) ? reason : undefined)),
        ],
        wraps: [
            ...policy.wraps,
            // Recovery can resume after beforeTool. Let a surface already parked finish its wait.
            ...cards.map((name) =>
                wrapTool({ name } as ToolRegistration, (tool) => ({
                    ...tool,
                    execute: async (args, api, context) => {
                        if (api.checkpoint === undefined && active(api.conversationId)) {
                            // Ask waits in Approvals, not a Durable park. Its task pins the requester before showing the card.
                            const waiting =
                                name === "ask" &&
                                (await api.snapshot(AskRequester, api.taskId, context))?.at !==
                                    undefined;

                            if (!waiting) {
                                throw new Error(reason);
                            }
                        }

                        return tool.execute(args, api, context);
                    },
                })),
            ),
        ],
    };
}
