// Pi's schedule tool cut off by a crash right after its add, and the server back after the time (scratch).
// Parent: node tear/replay-crash.ts. Child (spawned): node tear/replay-crash.ts child <dataDir> <clock>.
import {
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    newSession,
    openApp,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ScheduleDoc } from "../../../src/server/docs.ts";
import { allRawEntries, entryText } from "../../recall-helpers.ts";

void home;
void work;

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text.includes("remind yourself")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("schedule", {
                    action: "add",
                    when: "in 10m",
                    message: "look at the deploy again",
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${role} ${text.slice(0, 40)}`)]);
};

const [mode, dataDirArg, clockArg] = process.argv.slice(2);

if (mode === "child") {
    const clock = Number(clockArg);
    const app = await openApp(scriptedModel(route), dataDirArg, () => clock);
    const id = await newSession(app);

    await loadTools(app, id, "schedule");
    const pip = app.pip as unknown as {
        countSchedule: (c: unknown, k: string, make: () => Promise<unknown>) => Promise<unknown>;
    };

    // The crash comes right after the add's commit, before the tool's result is stored.
    pip.countSchedule = async (_c, _k, make) => {
        await make();
        // SETTLE_MS: the schedule's task reaches its sleep (phase send) before the crash.
        await new Promise((r) => setTimeout(r, Number(process.env.SETTLE_MS ?? 0)));
        process.stdout.write(`added ${String(id)}\n`);

        return new Promise(() => {});
    };

    await app.commands.submit(
        id,
        app.config.users.find((u) => u.role === "owner")!,
        { text: "remind yourself", requestId: "req-1" },
    );
    setInterval(() => {}, 1000);
} else {
    const dataDir = join(root, "data");
    const start = Date.UTC(2026, 5, 4, 12, 0);
    const child = spawn(process.execPath, [import.meta.filename, "child", dataDir, String(start)], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env, TMPDIR: root },
    });
    const id = await new Promise<string>((resolve) => {
        child.stdout.on("data", (d: Buffer) => {
            process.stderr.write(`child: ${d.toString()}`);
            const match = /added (\S+)/.exec(d.toString());

            if (match !== null) {
                resolve(Number(match[1]!) as never);
            }
        });
    });

    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    // The server is back 11 minutes later: the schedule is due, and the cut tool call runs again.
    const app = await openApp(scriptedModel(route), dataDir, () => start + 11 * 60_000);

    await new Promise((r) => setTimeout(r, 3000));
    const texts = (await allRawEntries(app, id as never))
        .filter((e) => e.kind === "pi.user")
        .map(entryText);
    const items = Object.values(
        (await app.harness.snapshot(ScheduleDoc, id as never, context))?.items ?? {},
    );

    for (const e of await allRawEntries(app, id as never)) {
        console.log("ENTRY", e.kind, entryText(e).slice(0, 160).replace(/\n/g, " "));
    }

    console.log("scheduled messages sent:", texts.filter((t) => t.includes("[scheduled]")).length);
    console.log(
        "schedules left:",
        items.map((i) => `${i.id} next ${new Date(i.next).toISOString()} key ${String(i.key)}`),
    );
    await app.close();
    cleanUp();
    process.exit(0);
}
