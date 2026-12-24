// A server whose thread stops (`watchdog.ts`): the log names the code, the process ends after a while so that the
// launcher starts it again, and an extension that did it twice is off then.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    blame,
    mayRestart,
    readStalls,
    settleStalls,
    stalledAtStart,
    type Stall,
    WATCHDOG_LIMITS,
    writeStalls,
} from "../src/server/watchdog.ts";
import { cleanUp, fakeTab, openApp, owner, root, scriptedModel, until } from "./helpers.ts";

after(cleanUp);

const LOOP = `// Loops
export default () => ({ name: "loop", hooks: [] });
export const hooks = { beforeTool(ms) { const end = Date.now() + ms; while (Date.now() < end); } };
`;

const dataWith = (files: Record<string, string>) => {
    const data = mkdtempSync(join(root, "watch-"));

    mkdirSync(join(data, "extensions"));

    for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(data, "extensions", name), text);
    }

    return data;
};

/** A process that starts the watchdog with short times, and then runs `code`. */
function watched(data: string, code: string, { restarts = true, ready = true } = {}) {
    const file = join(data, "run.ts");
    const watchdog = pathToFileURL(
        fileURLToPath(new URL("../src/server/watchdog.ts", import.meta.url)),
    ).href;

    writeFileSync(
        file,
        `import { startWatchdog, WATCHDOG_LIMITS } from ${JSON.stringify(watchdog)};
const dog = startWatchdog(${JSON.stringify(data)}, ${restarts}, { ...WATCHDOG_LIMITS, beatMs: 50, noteMs: 400, endMs: 2000 });
${ready ? "dog.ready();" : ""}
const { hooks } = await import(${JSON.stringify(pathToFileURL(join(data, "extensions", "loop.ts")).href)});
// The thread is up.
await new Promise((resolve) => setTimeout(resolve, 1500));
${code}
await new Promise((resolve) => setTimeout(resolve, 300));
await dog.stop();
console.log("went on");
`,
    );

    const child: ChildProcess = spawn(process.execPath, [file], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";

    child.stdout!.on("data", (chunk) => (text += chunk));
    child.stderr!.on("data", (chunk) => (text += chunk));

    return once(child, "close").then(([code, signal]) => ({
        code: code as number | null,
        signal: signal as string | null,
        text,
    }));
}

test("a loop without an end in an extension is named, kept, and ends the process", async () => {
    const data = dataWith({ "loop.ts": LOOP });
    const ran = await watched(data, "hooks.beforeTool(1e9);");

    assert.notEqual(ran.code, 0, ran.text);
    assert.doesNotMatch(ran.text, /went on/);
    assert.match(ran.text, /does not answer: in the extension loop\.ts, beforeTool\./);
    assert.match(ran.text, /did not answer for 2 s, in the extension loop\.ts.*starting it again/);
    const [stall, ...more] = readStalls(data);

    assert.equal(more.length, 0);
    assert.equal(stall!.extension, "loop.ts");
    assert.equal(stall!.hook, "beforeTool");
    assert.match(stall!.stack[0]!, /^beforeTool file:.*loop\.ts:\d+$/);
});

test("a short stop is only logged, and so is a long one with nobody to start the server again", async () => {
    const data = dataWith({ "loop.ts": LOOP });
    const short = await watched(data, "hooks.beforeTool(1000);");

    assert.equal(short.code, 0, short.text);
    assert.match(short.text, /does not answer: in the extension loop\.ts/);
    assert.match(short.text, /answers again after [\d.]+ s/);

    const alone = await watched(data, "hooks.beforeTool(3500);", { restarts: false });

    assert.equal(alone.code, 0, alone.text);
    assert.match(alone.text, /It is not started again/);
    assert.match(alone.text, /went on/);
    assert.deepEqual(readStalls(data), []);
});

test("a long step of the server's own start goes on; one of an extension does not", async () => {
    const data = dataWith({ "loop.ts": LOOP });
    const own = await watched(data, "const end = Date.now() + 3500; while (Date.now() < end);", {
        ready: false,
    });

    assert.equal(own.code, 0, own.text);
    assert.match(own.text, /went on/);

    const since = Date.now();

    assert.equal(stalledAtStart(data, since), undefined);
    const theirs = await watched(data, "hooks.beforeTool(1e9);", { ready: false });

    assert.notEqual(theirs.code, 0, theirs.text);
    assert.equal(readStalls(data)[0]!.extension, "loop.ts");
    assert.equal(stalledAtStart(data, since), "loop.ts");
    assert.equal(stalledAtStart(data, Date.now() + 1), undefined, "of an earlier start");

    // Once is enough there: it would hang again.
    const off: string[] = [];
    const { line } = settleStalls(data, { isOn: () => true, turnOff: (file) => off.push(file) });

    assert.deepEqual(off, ["loop.ts"]);
    assert.match(line!, /as it started, so it is off now/);
});

test("without stalls.json nothing counts the restarts, so there is none", async () => {
    const data = dataWith({ "loop.ts": LOOP });

    mkdirSync(join(data, "stalls.json.tmp"));
    const ran = await watched(data, "hooks.beforeTool(3500);");

    assert.equal(ran.code, 0, ran.text);
    assert.match(ran.text, /not started again, as stalls\.json cannot be written/);
    assert.match(ran.text, /went on/);
});

test("slow code of the server that an extension called is not the extension's", async () => {
    const data = dataWith({
        "loop.ts": LOOP.replace("(ms) {", "(ms) { if (ms.call) return ms();"),
    });
    const ran = await watched(data, "hooks.beforeTool(() => { for (;;); });");

    assert.notEqual(ran.code, 0, ran.text);
    assert.equal(readStalls(data).length, 1);
    assert.equal(readStalls(data)[0]!.extension, undefined);
});

test("the launcher starts the server again without an extension that hung as it started", async (t) => {
    const data = dataWith({});
    const port = 20_000 + (process.pid % 20_000);
    const launch = () =>
        spawn(
            process.execPath,
            [
                fileURLToPath(new URL("../bin/pi-pocket.js", import.meta.url)),
                ...["--access", "local", "--port", String(port), "--data", data, "--cwd", root],
            ],
            {
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, PI_CODING_AGENT_DIR: join(data, "agent") },
            },
        );

    const outputOf = (proc: ChildProcess) => {
        let text = "";

        proc.stdout!.on("data", (chunk) => (text += chunk));
        proc.stderr!.on("data", (chunk) => (text += chunk));

        return () => text;
    };

    const app = await openApp(scriptedModel(), data);

    // What the watchdog does after a minute, at once.
    writeFileSync(
        join(data, "extensions", "stuck.ts"),
        `import { writeFileSync } from "node:fs";
export default () => {
    writeFileSync(${JSON.stringify(join(data, "stalls.json"))}, JSON.stringify([
        { at: new Date().toISOString(), extension: "stuck.ts", starting: true, stack: [] },
    ]));
    process.kill(process.pid, "SIGKILL");
};
`,
    );
    app.config.setExtensionEnabled("stuck.ts", true);
    await app.close();

    const proc = launch();
    const output = outputOf(proc);

    t.after(() => proc.kill("SIGKILL"));
    await until(() => /● running/.test(output()) || proc.exitCode !== null, "the start", 60_000);
    assert.match(output(), /stuck\.ts hung as Pi Pocket started: starting without it/);
    assert.match(output(), /● running/);
    const closed = once(proc, "close");

    proc.kill("SIGTERM");
    await closed;
    assert.equal(readStalls(data)[0]!.off, true);
});

test("a call to the system that does not return ends the process too", async () => {
    const data = dataWith({ "loop.ts": LOOP });
    const ran = await watched(
        data,
        `(await import("node:child_process")).spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 8000)"]);`,
    );

    assert.notEqual(ran.code, 0, ran.text);
    assert.match(ran.text, /in a call to the system/);
    assert.equal(readStalls(data)[0]!.extension, undefined);
});

test("the extension is the innermost one, also in the folder beside its file", () => {
    const folder = realpathSync(join(dataWith({ "a.ts": "", "b.ts": "" }), "extensions"));

    const frame = (name: string, path: string) => ({
        name,
        url: `${pathToFileURL(join(folder, path)).href}?v=1`,
        line: 1,
    });
    const core = { name: "run", url: "file:///elsewhere/app.ts", line: 1 };

    assert.deepEqual(
        blame(
            [frame("", "a/deep/x.ts"), frame("tool", "a.ts"), core, frame("hook", "b.ts")],
            [folder],
        ),
        { extension: "a.ts", hook: "tool" },
    );
    // A package that an extension uses is no extension.
    assert.deepEqual(
        blame([frame("parse", "node_modules/x/i.js"), frame("go", "b.ts")], [folder]),
        {
            extension: "b.ts",
            hook: "go",
        },
    );
    // The server's own code, or a database, that an extension called is not the extension's fault.
    assert.equal(blame([core, frame("tool", "a.ts")], [folder]), undefined);
    assert.deepEqual(
        blame([{ name: "wait", url: "node:internal/x", line: 1 }, frame("tool", "a.ts")], [folder]),
        { extension: "a.ts", hook: "tool" },
    );
    assert.equal(blame([], [folder]), undefined);
});

test("the second stop turns the extension off, once; turned on again, it starts from none", () => {
    const data = dataWith({});
    const stall = (extension?: string): Stall => ({
        at: new Date().toISOString(),
        ...(extension === undefined ? {} : { extension, hook: "beforeTool" }),
        stack: [],
    });
    const on = new Set(["a.ts", "b.ts"]);
    const settle = () =>
        settleStalls(data, { isOn: (file) => on.has(file), turnOff: (file) => on.delete(file) });

    assert.deepEqual(settle(), { off: new Map() });
    writeStalls(data, [stall("a.ts")]);
    assert.match(settle().line!, /a\.ts \(beforeTool\) stopped Pi Pocket for a minute/);
    assert.equal(settle().line, undefined, "said once");
    writeStalls(data, [...readStalls(data), stall("b.ts")]);
    settle();
    assert.equal(on.size, 2);
    writeStalls(data, [...readStalls(data), stall("a.ts")]);

    const { line, off } = settle();

    assert.match(line!, /a\.ts \(beforeTool\) stopped Pi Pocket twice, so it is off now/);
    assert.deepEqual([...on], ["b.ts"]);
    assert.deepEqual([...off.keys()], ["a.ts"]);
    // The list still says why after the next start.
    assert.deepEqual([...settle().off.keys()], ["a.ts"]);

    on.add("a.ts");
    writeStalls(data, [...readStalls(data), stall("a.ts")]);
    assert.match(settle().line!, /for a minute/);
    assert.equal(on.has("a.ts"), true);

    // One of the day before no longer counts.
    writeStalls(data, [
        { ...stall("b.ts"), at: new Date(Date.now() - 25 * 3_600_000).toISOString() },
        stall("b.ts"),
    ]);
    assert.match(settle().line!, /for a minute/);
    assert.equal(on.has("b.ts"), true);
});

test("after three restarts in an hour, one more does not help", () => {
    const now = Date.now();
    const at = (minutes: number) => ({
        at: new Date(now - minutes * 60_000).toISOString(),
        stack: [],
    });

    assert.equal(mayRestart([at(90), at(50), at(10)], now), true);
    assert.equal(mayRestart([at(50), at(10), at(1)], now), false);
    assert.ok(WATCHDOG_LIMITS.endMs === 60_000);
});

test("at the start an extension that did it twice stays out, and the owner reads why", async () => {
    const data = dataWith({ "loop.ts": LOOP });
    const twice = [1, 2].map(() => ({
        at: new Date().toISOString(),
        extension: "loop.ts",
        hook: "beforeTool",
        stack: [],
    }));
    const first = await openApp(scriptedModel(), data);

    await first.setExtensionEnabled(owner(first), "loop.ts", true);
    assert.equal(first.loader.enabled("loop.ts"), true);
    await first.close();
    writeStalls(data, twice);

    const app = await openApp(scriptedModel(), data);

    try {
        const module = app.loader.list().find((each) => each.file === "loop.ts")!;

        assert.equal(module.enabled, false);
        assert.match(module.error!, /stopped Pi Pocket twice/);
        const tab = fakeTab(undefined, owner(app));

        await app.attach(tab.client);
        assert.match(
            (tab.last("notice") as { message: string }).message,
            /loop\.ts \(beforeTool\) stopped Pi Pocket twice/,
        );
        await app.setExtensionEnabled(owner(app), "loop.ts", true);
        assert.equal(app.loader.list().find((each) => each.file === "loop.ts")!.error, undefined);
    } finally {
        await app.close();
    }

    // Guard, plan mode, and sandboxes hold work back: only a person turns them off.
    writeStalls(
        data,
        twice.map((each) => ({ ...each, extension: "plan.ts" })),
    );
    const guarded = await openApp(scriptedModel(), data);

    try {
        assert.equal(guarded.loader.enabled("plan.ts"), true);
    } finally {
        await guarded.close();
        rmSync(data, { recursive: true, force: true });
    }
});
