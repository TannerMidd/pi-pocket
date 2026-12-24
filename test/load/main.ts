/**
 * The load test: `node test/load/main.ts <data folder made by seed.ts> [phase,…]`. A real server with the real HTTP layer,
 * agents on a fake model server, tabs on event streams, and a probe in another process that asks for `/api/me` all the
 * time. For each phase it prints the probe's times, the blocks of the main thread, and the code that they came from.
 */
import { cleanUp, context, openApp, owner, root, scriptedModel, until, work } from "../helpers.ts";
import { fork, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../src/server/http.ts";
import { Blocks } from "./profile.ts";

const dataDir = process.argv[2]!;
const only = process.argv[3]?.split(",");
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
writeFileSync(
    join(work, "sample.txt"),
    "a line of a sample file with some text in it\n".repeat(900),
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

await blocks.start();
let started = performance.now();
const app = await openApp(scriptedModel(), dataDir);

await report("open", performance.now() - started);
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

for (const id of [long, ...busy]) {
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
