/**
 * `host.guard`: Lancet Guard's verdict on a call, for the modules that check calls. Core finds the session's folder, and
 * nothing of the guard itself (its settings, model, and rules) is within a module's reach.
 */
import type { ConversationId, ToolHooks } from "@earendil-works/pi-durable";
import type { Guard, GuardVerdict } from "pi-pocket";
import { guardTool } from "../api/approvals.ts";
import type { PocketApp } from "../app.ts";
import { toolApprovalsFor } from "../extension-approvals.ts";
import { PIP_EXTENSION } from "../pip.ts";

/**
 * Neither PiP nor Freehand inherits arbitrary extensions from a provider of `guard`. Keep the same core check there
 * without trusting that provider with the restricted session. Look at this call's actual selection, not the next
 * registry version: when the reserved stock hook runs, it alone judges the call and requests any approval.
 */
export function scopedGuard(app: PocketApp): ToolHooks["beforeTool"] {
    const check = guardTool({
        guard: guardApi(app),
        approvals: toolApprovalsFor(app),
        requesterOf: (id) => app.attribution.requesterOf(id),
        canSteer: (id, by) => app.steeringUser(id, by) !== undefined,
    });

    return async (call, api, context) => {
        const { extensions } = await api.agent(context);

        if (
            !extensions.some(({ name }) => name === PIP_EXTENSION || name === "pocket-freehand") ||
            extensions.some(({ name }) => name === "pocket-guard") ||
            !app.guardOn()
        ) {
            return undefined;
        }

        return check(call, api, context);
    };
}

/** Judge a call as Pi's own calls are judged. */
export async function judgeCall(
    app: PocketApp,
    conversationId: ConversationId,
    name: string,
    args: Readonly<Record<string, unknown>>,
): Promise<GuardVerdict | undefined> {
    const judged = await app.guard.judge(name, { ...args }, app.cwdOf(conversationId));

    if (judged === undefined) {
        return undefined;
    }

    const { action, reason, score } = judged.decision;

    return Object.freeze({
        action,
        subject: judged.subject,
        reason,
        ...(typeof score === "number" ? { score } : {}),
    });
}

export function guardApi(app: PocketApp): Guard {
    return Object.freeze({
        judge: (
            call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
            where: { readonly conversationId: ConversationId },
        ) => {
            // An older module passes the tool's name alone: it must not read "the guard does not apply".
            if (typeof call?.name !== "string" || where?.conversationId === undefined) {
                return Promise.reject(
                    new TypeError("host.guard.judge needs a call and its conversationId"),
                );
            }

            return judgeCall(app, where.conversationId, call.name, call.arguments ?? {});
        },
    });
}
