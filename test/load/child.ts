/** What an agent's process would load, for its memory and start time: `level` 0 is Node alone. */
import { enableCompileCache } from "node:module";

const level = Number(process.argv[2]);

if (process.env.CHILD_CACHE) {
    enableCompileCache(process.env.CHILD_CACHE);
}

if (level >= 1) {
    const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
    const { createCodingTools } = await import("@earendil-works/pi-durable/tools");

    void [new NodeExecutionEnv({ cwd: "/tmp" }), createCodingTools];
}

if (level >= 2) {
    await import("../../node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js");
}

if (level >= 3) {
    await (
        await import("@earendil-works/pi-coding-agent")
    ).ModelRuntime.create({ refreshOnCreate: false } as never);
}

process.on("message", (message: { at?: number; text?: string }) => {
    if (message === ("spin" as never)) {
        for (;;) {}
    }

    process.send!({ got: message.text?.length });
});
process.send!("ready");
