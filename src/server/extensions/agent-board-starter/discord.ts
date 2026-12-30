/** Agent Board policy, separate from the host's verification of the active input. */
import { defineDoc, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import type { Host } from "pi-pocket";

// A tool retry or a second call for the same input must not post twice. Only one relay input can be active.
const Asked = defineDoc<{ key: string }>({
    kind: "x.agent-board-starter.asked",
    scope: "conversation",
    history: "latest",
    fork: "initial",
    version: 1,
    initial: () => ({ key: "" }),
    checkpointWhen: () => false,
});

// Check an explicit request in the sender's words, not a name, attachment, quoted relay header or model arguments.
const request =
    /^(?:(?:hey|hi)[, ]+)?(?:(?:can|could|would|will) you |(?:i(?:'d| would) like|i want) you to )?(?:please )?(?:ask|consult|talk to|check with|reach out to|send (?:a |this )?question to|post (?:a |this )?question (?:on|to)) (?:the )?(?:agent )?board\b/iu;

export async function boardAccess(
    host: Host,
    tx: Tx,
    api: ToolExecutionApi,
    args: { action: string; text?: string },
) {
    const access = await host.relay?.ownerInput?.(tx, api, { kind: "discord", pattern: request });

    if (!access) {
        throw new Error("Agent Board needs a private owner session and a verified request.");
    }

    if (access.source === "local") {
        return { question: undefined, check: access.check };
    }

    const question = args.text?.trim() ?? "";

    if (
        args.action !== "post" ||
        Object.keys(args).some((key) => key !== "action" && key !== "text") ||
        !/^[^?？]+[?？]$/u.test(question) ||
        question.length > 400 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>`@]|https?:\/\//iu.test(question)
    ) {
        throw new Error(
            "From Discord, use post with just one short plain-text question (400 characters). No links, mentions or private details.",
        );
    }

    const asked = await tx.doc(Asked, api.conversationId);

    if (asked.key === access.key) {
        throw new Error("Already asked Agent Board for this request.");
    }

    access.check();
    asked.key = access.key;

    return { question, check: access.check };
}
