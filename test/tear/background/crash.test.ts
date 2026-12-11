// Real crashes: a child server starts jobs and is killed with SIGKILL at a crash point; the next server must recover
// them. Each job ends, each is told once (a stop Pi made itself is not told), and no process of the data folder survives.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { context, home, newSession, owner, root, work } from "../../helpers.ts";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BackgroundDoc } from "../../../src/server/docs.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function open(dataDir: string) {
    const { PocketApp } = await import("../../../src/server/app.ts");
    const faux = fauxProvider({
        provider: "faux",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-1" }],
    });

    faux.setResponses(
        Array.from({ length: 500 }, () => (() => fauxAssistantMessage([fauxText("ok")])) as never),
    );
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (m) => m.registerNativeProvider(faux.provider),
        home,
    });

    app.background.timing = { look: 50, grace: 400, starting: 2000, sweep: 60_000 };

    return app;
}

function marked(dataDir: string): number[] {
    return readdirSync("/proc")
        .filter((n) => /^\d+$/.test(n))
        .filter((n) => {
            try {
                return (
                    readFileSync(`/proc/${n}/environ`, "latin1").includes(
                        `PI_POCKET_BACKGROUND=${dataDir}#`,
                    ) && !/\) Z /.test(readFileSync(`/proc/${n}/stat`, "utf8"))
                );
            } catch {
                return false;
            }
        })
        .map(Number);
}

const CRASH_POINTS = ["after-start", "mid-stop", "after-stop"] as const;

if (process.env.CHILD !== undefined) {
    const at = process.env.CRASH_AT ?? "after-start";
    const dataDir = process.env.CHILD;
    const app = await open(dataDir);
    const id = await newSession(app, work);
    const by = owner(app).id;

    process.stdout.write(`SESSION ${String(id)}\n`);
    // A job that ends while the server is down, one that runs on, one stopped by a person just before the crash, a heavy one queued.
    await app.background.start(id, {
        command: "sleep 0.6; echo ended-while-down",
        notify: true,
        requestedBy: by,
        key: "a",
    });
    await app.background.start(id, {
        command: "sleep 4; echo ran-on",
        notify: true,
        requestedBy: by,
        key: "b",
        quietMinutes: 0,
    });
    const c = await app.background.start(id, {
        command: "sleep 30",
        notify: true,
        requestedBy: by,
        key: "c",
        quietMinutes: 0,
    });

    await app.background.start(id, {
        command: "sleep 1; echo heavy1",
        notify: true,
        requestedBy: by,
        key: "h1",
        heavy: true,
        quietMinutes: 0,
    });
    await app.background.start(id, {
        command: "sleep 0.5; echo heavy2",
        notify: true,
        requestedBy: by,
        key: "h2",
        heavy: true,
        quietMinutes: 0,
    });

    if (at === "after-stop") {
        await app.background.stop(id, c.id, "person");
        await sleep(30);
    } else if (at === "mid-stop") {
        void app.background.stop(id, c.id, "person");
        await sleep(30);
    } else {
        await sleep(200);
    }

    process.stdout.write("READY\n");
    await sleep(60_000);
} else if (process.env.RECOVER !== undefined) {
    // One crash point, in a process of its own: an app opened before in the same process would share its state.
    const at = process.env.RECOVER;

    await (async () => {
        const dataDir = join(root, `crash-${at}`);
        const child = spawn(process.execPath, [import.meta.filename], {
            env: { ...process.env, CHILD: dataDir, CRASH_AT: at },
            stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";

        child.stdout.on("data", (d: Buffer) => (out += String(d)));

        while (!out.includes("READY")) {
            await sleep(20);
        }

        child.kill("SIGKILL");
        await new Promise((r) => child.once("exit", r));
        const id = Number(/SESSION (\d+)/.exec(out)![1]) as unknown as ConversationId;

        await sleep(1500);
        const app = await open(dataDir);

        try {
            const until = Date.now() + 20_000;
            let rows: Record<
                string,
                { status: string; toldAt?: number; untold?: true; command: string; by?: string }
            > = {};

            while (Date.now() < until) {
                rows = ((await app.harness.snapshot(BackgroundDoc, id, context))?.items ??
                    {}) as never;

                if (
                    Object.values(rows).every(
                        (r) => r.status !== "running" && r.status !== "starting",
                    ) &&
                    !app.isBusy(id)
                ) {
                    break;
                }

                if (
                    Object.values(rows).find((r) => r.command === "sleep 30")?.status ===
                        "running" &&
                    at === "after-start"
                ) {
                    await app.background.stop(
                        id,
                        Object.entries(rows).find(([, r]) => r.command === "sleep 30")![0],
                        "pi",
                    );
                }

                await sleep(100);
            }

            await sleep(1500);
            const conv = (await app.harness.conversation(id, context))!;
            const texts = (await conv.entries({}, 500, undefined, context)).items
                .filter((e) => e.kind === "pi.user")
                .map((e) => JSON.stringify(e.model));

            for (const [rid, r] of Object.entries(rows)) {
                const told = texts.filter((t) => t.includes(`Task ${rid} `)).length;

                const what = `${rid} (${r.command.slice(0, 40)}) after a crash ${at}: ${r.status}, by ${String(r.by)}`;

                assert.ok(r.status !== "running" && r.status !== "starting", `${what} still runs`);
                // "sleep 30": a person stopped it before the crash (mid-stop, after-stop), or Pi stopped it after the restart
                // (after-start). A person's stop is told once and keeps "by person"; Pi's own stop is not told. Any other end is told once.
                const personStop = r.command === "sleep 30" && at !== "after-start";
                const piStop = r.command === "sleep 30" && at === "after-start";

                if (personStop) {
                    assert.equal(r.status, "stopped", what);
                    assert.equal(r.by, "person", what);
                }

                assert.equal(told, piStop ? 0 : 1, `${what}, told ${String(told)} times`);
            }

            assert.deepEqual(marked(dataDir), [], `processes survive the crash ${at}`);
        } finally {
            await app.close();

            for (const pid of marked(dataDir)) {
                try {
                    process.kill(pid, "SIGKILL");
                } catch {
                    // Gone.
                }
            }

            rmSync(dataDir, { recursive: true, force: true });
        }
    })();
    process.exit(0);
} else {
    for (const at of CRASH_POINTS) {
        test(`background jobs survive a crash ${at}`, { timeout: 120_000 }, () => {
            const run = spawnSync(process.execPath, [import.meta.filename], {
                env: { ...process.env, RECOVER: at },
                encoding: "utf8",
                timeout: 110_000,
            });

            assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        });
    }
}
