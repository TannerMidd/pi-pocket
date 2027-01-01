/** Pi's tool: the notes that are not done. It reads only what `agent.reads` declares. */
import type { AgentFacetContext } from "pi-pocket/api/agent-facet";

export default (ctx: AgentFacetContext) => ({
    tools: [
        {
            name: "open_notes",
            description: "List the notes that are not done.",
            parameters: { type: "object", properties: {} },
            replay: "safe",
            async execute() {
                const { rows } = await ctx.data!.table("notes").query({ where: { done: false } });

                return {
                    output: rows.map((row) => `- ${row.title}`).join("\n") || "No open notes.",
                };
            },
        },
    ],
});
