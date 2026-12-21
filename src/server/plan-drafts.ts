/** Session-local Markdown. Only the main conversation can read or replace its draft. */
import {
    defineDoc,
    defineExtension,
    defineTool,
    hook,
    ToolTask,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import { compile, int, obj, opt, str, type JsonSchema } from "@earendil-works/pi-schema";
import { PlanDraftDoc, TurnsDoc } from "./docs.ts";
import type { PocketHost } from "./host.ts";
import { teamToolPolicy } from "./team-tool-policy.ts";

// Even 6 bytes per escaped code point plus the JSON envelope fit Durable's 50 KiB tool output.
const PAGE = 8000;
const REQUESTER = "pocket.plan.requester";
const REFUSAL = "Only the main session can manage its plan draft.";

// One task can make several calls from a script. A replay after another save still finds its own result.
const Saves = defineDoc<{ calls: Record<string, number> }>({
    kind: "pocket.plan-saves",
    version: 1,
    scope: "task",
    initial: () => ({ calls: {} }),
    checkpointWhen: () => false,
});

/** Do not let the tool validator coerce a non-string into Markdown or a non-number into a revision. */
function strict<S extends JsonSchema>(parameters: S) {
    const validator = compile(parameters);

    return {
        parameters,
        prepareArguments(args: unknown) {
            const result = validator.validate(args);

            if (!result.ok) {
                throw new Error(
                    result.errors.map((error) => `${error.path}: ${error.message}`).join("; "),
                );
            }

            return result.value;
        },
    };
}

function page(rev: number, text: string, offset = 0, limit = PAGE) {
    let totalChars = 0;
    let start = 0;
    let end = 0;

    for (const point of text) {
        if (totalChars < offset) {
            start += point.length;
        }

        if (totalChars < offset + limit) {
            end += point.length;
        }

        totalChars++;
    }

    return { rev, text: text.slice(start, end), totalChars, offset, truncated: end < text.length };
}

const reply = (value: unknown) => ({
    output: [{ type: "text" as const, text: JSON.stringify(value) }],
});

export function planDrafts(host: PocketHost) {
    const restricted = (id: ConversationId) => !host.canDraftPlan?.(id);
    const drafts = (name: string) => name === "read_plan" || name === "write_plan";
    const policy = teamToolPolicy({
        active: restricted,
        allowed: ({ name }) => !drafts(name),
        reason: REFUSAL,
        guide: "plan_mode",
        hiddenSections: [],
    });

    async function authorize(tx: Tx, id: ConversationId, by: string | undefined) {
        const turns = await tx.doc(TurnsDoc, id);

        if (restricted(id)) {
            throw new Error(REFUSAL);
        }

        if (
            !by ||
            by !== host.requesterOf(id) ||
            !host.canSteer(id, by) ||
            (turns.on && turns.driver !== by)
        ) {
            throw new Error("The original requester cannot steer this session now.");
        }

        return by;
    }

    const read = defineTool({
        name: "read_plan",
        description:
            "Read this session's Markdown draft and revision (0 if none). Zero-based offset in Unicode code points; limit defaults to 8000.",
        ...strict(
            obj({
                offset: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
                limit: opt(int({ minimum: 1, maximum: PAGE })),
            }),
        ),
        replay: "safe",
        execute: async ({ offset, limit }, api, context) => {
            const id = api.conversationId;
            const by = await api.memo<string>(REQUESTER, context);
            const { text, rev } = await api.commit(async (tx) => {
                const doc = await tx.doc(PlanDraftDoc, id);

                await authorize(tx, id, by);

                return { text: doc.text, rev: doc.rev };
            }, context);

            return reply(page(rev, host.redactHidden?.(text, id) ?? text, offset, limit));
        },
    });
    const write = defineTool({
        name: "write_plan",
        description:
            "Replace this session's Markdown plan draft. Use the last read revision, 0 to create. Does not change files, Plan mode or approval.",
        ...strict(
            obj({
                text: str({ minLength: 1 }),
                expectedRev: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
            }),
        ),
        replay: "safe",
        execute: async ({ text, expectedRev }, api, context) => {
            if (!text.trim()) {
                throw new Error("Give a nonempty Markdown plan.");
            }

            const id = api.conversationId;
            const requester = await api.memo<string>(REQUESTER, context);
            const key = `call:${api.callId}`;
            const rev = await api.commit(async (tx) => {
                const saved = await tx.doc(Saves, api.taskId);
                const doc = await tx.doc(PlanDraftDoc, id);
                const by = await authorize(tx, id, requester);

                if (saved.calls[key] !== undefined) {
                    return saved.calls[key];
                }

                if (doc.rev !== expectedRev) {
                    throw new Error(
                        `Plan changed to revision ${doc.rev}. Read it again before replacing it.`,
                    );
                }

                doc.text = host.redactHidden?.(text, id) ?? text;
                doc.rev++;
                doc.by = by;
                doc.at = Date.now();
                saved.calls[key] = doc.rev;

                return doc.rev;
            }, context);

            return reply({ rev, saved: true });
        },
    });

    return defineExtension({
        name: "pocket-plan-drafts",
        tools: [read, write],
        wraps: policy.wraps,
        hooks: [
            ...policy.hooks,
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    if (drafts(call.name)) {
                        // A restart can resume execute without running the hook again.
                        await api.memo(
                            REQUESTER,
                            host.requesterOf(api.conversationId) ?? "",
                            context,
                        );
                    }
                },
            }),
        ],
    });
}
