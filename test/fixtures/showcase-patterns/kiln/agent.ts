/** Kiln's agent facet: a tool that reads through the module's RPC. */
export default function kilnFacet(ctx: { serverCall(method: string): Promise<unknown> }) {
    return {
        tools: [
            {
                name: "kiln_status",
                description: "How many firings Kiln has done.",
                parameters: { type: "object", properties: {} },
                replay: "safe",
                async execute() {
                    return { output: JSON.stringify(await ctx.serverCall("status")) };
                },
            },
        ],
    };
}
