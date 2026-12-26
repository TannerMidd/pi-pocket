/**
 * The load test: `node test/load/main.ts <data folder made by seed.ts> [phase,…]`. A real server with the real HTTP layer,
 * agents on a fake model server, tabs on event streams, and a probe in another process that asks for `/api/me` all the
 * time. For each phase it prints the probe's times, the blocks of the main thread, and the code that they came from.
 */
import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../helpers.ts";
import { fork, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../src/server/http.ts";
import { Blocks } from "./profile.ts";

const dataDir = process.argv[2]!;
const only = process.argv[3]?.split(",");
/** Of what a call says whose process ended. */
const LOST = "It is not known if it finished";
const agents = Number(process.env.LOAD_AGENTS ?? 10);
const turns = Number(process.env.LOAD_TURNS ?? 6);
const { long, busy } = JSON.parse(readFileSync(join(dataDir, "load.json"), "utf8")) as {
    long: number;
    busy: number[];
};
const fake = spawn(process.execPath, [join(import.meta.dirname, "fake-model.ts")], {
    stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise<string>((resolve) =>
    fake.stdout.once("data", (data) => resolve(String(data).trim().split(" ")[1]!)),
);

mkdirSync(join(root, "agent"), { recursive: true });
writeFileSync(
    join(root, "agent", "models.json"),
    JSON.stringify({
        providers: {
            load: {
                api: "anthropic-messages",
                baseUrl: `http://127.0.0.1:${port}`,
                apiKey: "none",
                models: [
                    {
                        id: "load-1",
                        name: "Load",
                        contextWindow: 2_000_000,
                        maxTokens: 16_000,
                        input: ["text"],
                        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
                    },
                ],
            },
        },
    }),
);

if (process.env.LOAD_STORE === "thread") {
    const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
    const { openStorageThread } = await import("./storage-thread.ts");

    SqliteStorage.open = (() => openStorageThread(join(dataDir, "pocket.sqlite"))) as never;
}

const blocks = new Blocks();
const mb = () => Math.round(process.memoryUsage.rss() / 1e6);

const report = async (phase: string, tookMs: number, probe?: unknown) => {
    const { blocks: found, top } = await blocks.stop();

    console.log(
        `\n## ${phase}: ${Math.round(tookMs)} ms, server ${mb()} MB\nprobe ${JSON.stringify(probe)}\nblocks ${JSON.stringify(found)}\n${top.join("\n")}`,
    );
};

// The proof has a folder that stops to answer: for the helpers that read folders (`slow-fs.mjs`).
const far = join(realpathSync(root), "far");
const hangs = join(root, "hangs");

mkdirSync(far);
Object.assign(process.env, {
    SLOW_FOLDER: far,
    SLOW_FLAG: hangs,
    NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "slow-fs.mjs")).href}`,
});

await blocks.start();
let started = performance.now();
const app = await openApp(scriptedModel(), dataDir);

await report("open", performance.now() - started);
// The seeded sessions work in a folder of the run that seeded them.
const folders = [...new Set([work, far, ...busy.map((id) => app.cwdOf(id as never))])];

for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "sample.txt"),
        "a line of a sample file with some text in it\n".repeat(900),
    );
}

await app.models.getAvailable();
const server = createServer(
    createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
);

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = String((server.address() as { port: number }).port);
const token = app.config.ownerToken;
const probe = fork(join(import.meta.dirname, "probe.ts"), [address, token]);
const take = () =>
    new Promise((resolve) => {
        probe.once("message", resolve);
        probe.send("take");
    });
const tab = (id: number) =>
    get(
        {
            host: "127.0.0.1",
            port: address,
            path: `/api/events?c=${id}&p=6`,
            headers: { authorization: `Bearer ${token}` },
        },
        (response) => response.resume(),
    );

const phase = async (name: string, run: () => Promise<unknown>) => {
    if (only !== undefined && !only.includes(name)) {
        return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1500));
    await blocks.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await take();
    started = performance.now();
    await run();
    const took = performance.now() - started;

    await report(name, took, await take());
};

const send = async (id: ConversationId, text: string) => {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });
    const settled = await (await app.harness.submission(submissionId, context))!.wait(context);

    if (settled.status !== "done") {
        console.log(`${id}: ${JSON.stringify(settled).slice(0, 300)}`);
    }
};

const useModel = async (id: number) => {
    await app.commands.configure(id as never, owner(app), {
        model: { provider: "load", modelId: "load-1" },
        thinkingLevel: "off",
    });
    await (
        await app.conversation(id as never)
    ).configure(
        { modelTools: { remove: [], add: [{ name: "transcript_search" }] } } as never,
        context,
    );
};

for (const id of [long, ...busy]) {
    await useModel(id);
}

await phase("quiet", () => new Promise((resolve) => setTimeout(resolve, 5000)));
await phase("open-long-session", async () => {
    const one = tab(busy[0]!);

    await new Promise((resolve) => setTimeout(resolve, 3000));
    one.destroy();
});
await phase("one-agent", () => send(busy[0]! as never, `[turns=${turns}] go`));

const tabs = [tab(busy[1]!), tab(busy[2]!)];

await phase("agents", () =>
    Promise.all(busy.slice(0, agents).map((id) => send(id as never, `[turns=${turns}] go`))),
);
await phase("search", async () => {
    await send(long as never, "[turns=5] search");

    for (const query of ["zebra needle", "nothing like this"]) {
        const result = await app.transcriptRecall
            .search?.(long as never, { query } as never, context as never)
            .catch((error: unknown) => String(error));

        console.log(JSON.stringify(result)?.slice(0, 200));
    }
});
await phase("compact", async () => {
    await Promise.all(
        busy.slice(0, 3).map(async (id) => {
            const task = await (await app.conversation(id as never)).compact(undefined, context);

            await app.harness.waitForTask(task, context);
        }),
    );
});

/**
 * The proof: with all the busy agents, one whose process hangs without an end, one whose process is killed, and one in a
 * folder that does not answer. The server answers all the time, Stop works, the others finish, and nothing runs twice.
 */
await phase("proof", async () => {
    const [hung, killed, away] = [
        Number(await newSession(app)),
        Number(await newSession(app)),
        Number(await newSession(app, far)),
    ];

    for (const id of [hung, killed, away]) {
        await useModel(id);
    }

    writeFileSync(hangs, "");
    const began = performance.now();

    const done = async (id: number, text: string) => {
        await send(id as never, text);
        console.log(`${id} ended after ${Math.round((performance.now() - began) / 1000)} s`);
    };

    const others = Promise.all(busy.slice(0, agents).map((id) => done(id, `[turns=${turns}] go`)));
    const stuck = done(hung, "[turns=2] [run=kill -STOP $PPID; sleep 600] go");
    const lost = done(killed, `[turns=${turns}] [run=kill -9 $PPID; sleep 600] go`);
    const waits = done(away, "[turns=1] go");

    await until(
        async () => app.isBusy(hung as never) && app.agentProcesses.pids.length > 1,
        "the agents to work",
        60_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const at = performance.now();

    await app.commands.abort(hung as never, owner(app));
    await stuck;
    console.log(`Stop of the agent that hangs: ${Math.round(performance.now() - at)} ms`);
    await Promise.all([others, lost]);
    // It says so after the time limit of a read.
    await until(
        () => app.folderWaits.of(away as never) !== undefined,
        "the session that waits for its folder",
        60_000,
    );
    console.log(
        `the one in a folder that does not answer waits: ${JSON.stringify(app.folderWaits.of(away as never))}`,
    );

    const told = (await (await app.conversation(killed as never)).context(context)).messages.filter(
        (each) => each.role === "toolResult" && JSON.stringify(each.content).includes(LOST),
    );

    console.log(`calls of the killed process that say so: ${told.length}`);
    rmSync(hangs);
    await waits;

    const ran = folders.flatMap((folder) =>
        existsSync(join(folder, "ran.txt"))
            ? readFileSync(join(folder, "ran.txt"), "utf8").trim().split("\n")
            : [],
    );

    console.log(`${ran.length} commands, ${ran.length - new Set(ran).size} of them ran twice`);
});
tabs.forEach((each) => each.destroy());
await until(() => true, "end");
probe.kill();
fake.kill();
server.closeAllConnections();
server.close();
await blocks.start();
started = performance.now();
await app.close();
await report("close", performance.now() - started);
cleanUp();
process.exit(0);
