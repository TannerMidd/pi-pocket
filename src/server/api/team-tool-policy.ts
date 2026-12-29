/** Apply a role's tool policy without changing the stored agent a session inherits. */
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import {
    GenerationTask,
    hook,
    ToolTask,
    wrapSection,
    wrapTool,
    type Agent,
    type ConversationId,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
type ToolPolicy = {
    active(id: ConversationId): boolean;
    allowed(tool: { name: string }): boolean;
    reason: string;
    guide: string;
    hiddenSections: string[];
};

const restrictedAgent = (agent: Agent, { allowed }: ToolPolicy): Agent => ({
    ...agent,
    tools: agent.tools.filter(allowed),
    callable: agent.callable.filter(allowed),
    deferred: agent.deferred.filter(allowed),
});

/** Fold stale guides only through the switch. Leave later section and tool deltas at their original positions. */
function restrictedMessages(
    messages: readonly Message[],
    { allowed, reason, guide: key }: ToolPolicy,
): Message[] {
    let through = -1;
    let restricted = false;

    for (const [index, message] of messages.entries()) {
        const guide = message.role === "system" ? message.sections?.[key] : undefined;

        if (guide !== undefined) {
            const active = guide?.includes(reason) === true;

            if (active && !restricted) {
                through = index;
            }

            restricted = active;
        }
    }

    const head = through > 0 ? getCurrentSystemMessage(messages.slice(0, through + 1)) : undefined;
    const replay = head
        ? [head, ...messages.filter((m, i) => i > through || m.role !== "system")]
        : messages;

    return replay.map((message) =>
        message.role !== "system"
            ? message
            : {
                  ...message,
                  ...(message.toolsAdded && { toolsAdded: message.toolsAdded.filter(allowed) }),
                  ...(message.toolsRemoved && {
                      toolsRemoved: message.toolsRemoved.filter(allowed),
                  }),
              },
    );
}

export function teamToolPolicy(policy: ToolPolicy) {
    const { active, allowed, reason, hiddenSections } = policy;

    return {
        hooks: [
            hook(ToolTask, {
                beforeTool: (call, api) =>
                    !allowed(call) && active(api.conversationId) ? { block: reason } : undefined,
            }),
            hook(GenerationTask, {
                beforeRequest: (request, api) =>
                    active(api.conversationId)
                        ? { messages: restrictedMessages(request.messages, policy) }
                        : undefined,
            }),
        ],
        wraps: [
            ...["tool_search", "codemode", "subagent"].map((name) =>
                wrapTool({ name } as ToolRegistration, (tool) => ({
                    ...tool,
                    execute: (args, api, context) =>
                        tool.execute(
                            args,
                            active(api.conversationId)
                                ? {
                                      ...api,
                                      agent: async (ctx) =>
                                          restrictedAgent(await api.agent(ctx), policy),
                                  }
                                : api,
                            context,
                        ),
                })),
            ),
            ...["deferred_tools", "codemode", ...hiddenSections].map((key) =>
                wrapSection(key, (inner) => ({
                    ...inner,
                    render: (input, context) => {
                        if (!active(input.conversationId)) {
                            return inner.render(input, context);
                        }

                        return hiddenSections.includes(key)
                            ? undefined
                            : inner.render(
                                  { ...input, agent: restrictedAgent(input.agent, policy) },
                                  context,
                              );
                    },
                })),
            ),
        ],
    };
}
