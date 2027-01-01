/** Ledger's agent facet: a read-only tool that reads through the module's RPC. */
export default function ledgerFacet(ctx: { serverCall(method: string): Promise<unknown> }) {
    return {
        tools: [
            {
                name: "ledger_spend",
                description: "How many calls the ledger holds.",
                parameters: { type: "object", properties: {} },
                replay: "safe",
                async execute() {
                    return { output: JSON.stringify(await ctx.serverCall("spend")) };
                },
            },
        ],
    };
}
