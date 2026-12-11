// A Pocket server in a child process that does one worktree action and stops dead (the parent kills it with SIGKILL)
// right after a chosen git command. Env: DATA, CWD, HOME_DIR, OP (create|fork|linked|remove|cleanup), AT (a git verb
// to stop after, such as "worktree add"), SESSION (for remove).
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { git as runGit } from "../../../src/server/git.ts";
import { setWorktreeGitForTest } from "../../../src/server/worktrees.ts";

const { PocketApp } = await import("../../../src/server/app.ts");
const faux = fauxProvider({
    provider: "faux",
    tokensPerSecond: 1_000_000,
    models: [{ id: "faux-1" }],
});

faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage([fauxText("ok")])));
const at = process.env.AT ?? "";

setWorktreeGitForTest(async (cwd, args, options) => {
    const out = await runGit(cwd, args, options);

    if (at !== "" && args.join(" ").startsWith(at)) {
        process.stdout.write(`HIT ${args.join(" ")}\n`);
        await new Promise(() => {});
    }

    return out;
});

const app = await PocketApp.open({
    dataDir: process.env.DATA!,
    defaultCwd: process.env.CWD!,
    supervised: false,
    log: () => {},
    configureModels: (models) => models.registerNativeProvider(faux.provider),
    home: process.env.HOME_DIR!,
});
const owner = app.config.users.find((u) => u.role === "owner")!;

app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
process.stdout.write("OPEN\n");

try {
    switch (process.env.OP) {
        case "create":
            await app.commands.createSession(owner, { cwd: process.env.CWD!, worktree: true });
            break;

        case "linked": {
            const lead = Number(process.env.SESSION) as never;

            await app.linkedSessions.start(lead, { message: "TASK", worktree: true }, "crash-key");
            break;
        }

        case "remove":
            await app.commands.removeWorktree(Number(process.env.SESSION) as never, owner, true);
            break;
    }

    process.stdout.write("DONE\n");
} catch (error) {
    process.stdout.write(`ERR ${String((error as Error).message)}\n`);
}

void BACKGROUND_CONTEXT;
await new Promise(() => {});
