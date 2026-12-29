/**
 * `host.guard`: Lancet Guard's verdict on a call, for the modules that check calls. Core finds the session's folder, and
 * nothing of the guard itself (its settings, model, and rules) is within a module's reach.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Guard, GuardVerdict } from "pi-pocket";
import type { PocketApp } from "../app.ts";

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
