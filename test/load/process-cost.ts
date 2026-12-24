/** Memory, start time, and message cost of one process for each agent: `node test/load/process-cost.ts`. */
import { type ChildProcess, execFileSync, fork } from "node:child_process";
import { join } from "node:path";

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const once = (child: ChildProcess) => new Promise((resolve) => child.once("message", resolve));

const footprint = (pid: number) => {
    try {
        return /phys_footprint:\s*([\d.]+ \w+)|Footprint:\s*([\d.]+ \w+)/i
            .exec(execFileSync("/usr/bin/footprint", ["-p", String(pid)], { encoding: "utf8" }))
            ?.slice(1)
            .find(Boolean);
    } catch {
        return "?";
    }
};

const start = async (level: number, cache = "") => {
    const at = performance.now();
    const child = fork(join(import.meta.dirname, "child.ts"), [String(level)], {
        serialization: "advanced",
        env: { ...process.env, CHILD_CACHE: cache },
    });
    const forked = performance.now() - at;

    await once(child);

    return { child, forked, ready: performance.now() - at };
};

for (const level of [0, 1, 2, 3]) {
    for (const cache of ["", "/tmp/ppap/tmp/cache"]) {
        const runs = [];
        let last: ChildProcess | undefined;

        for (let each = 0; each < 5; each++) {
            last?.kill("SIGKILL");
            const run = await start(level, cache);

            runs.push(run);
            last = run.child;
        }

        await new Promise((resolve) => setTimeout(resolve, 500));
        const rss =
            Number(
                execFileSync("ps", ["-o", "rss=", "-p", String(last!.pid)], { encoding: "utf8" }),
            ) / 1024;

        console.log(
            `level ${level}${cache ? " with a compile cache" : ""}: ready in ${Math.round(median(runs.map((run) => run.ready)))} ms, fork blocks ${Math.round(median(runs.map((run) => run.forked)) * 10) / 10} ms, rss ${Math.round(rss)} MB, footprint ${footprint(last!.pid!)}`,
        );
        last!.kill("SIGKILL");
    }
}

const { child } = await start(2);

for (const size of [0.02e6, 1e6, 4e6]) {
    const parts = Array.from({ length: size / 8000 }, (_, n) => ({
        role: "user",
        content: [{ type: "text", text: `${n} `.repeat(4000).slice(0, 8000) }],
    }));
    const at = performance.now();

    child.send({ text: "x", parts });
    const sent = performance.now() - at;

    await once(child);
    console.log(
        `a message of ${size / 1e6} MB: ${Math.round(sent * 10) / 10} ms on the server's thread, answered after ${Math.round(performance.now() - at)} ms`,
    );
}

child.send("spin");
await new Promise((resolve) => setTimeout(resolve, 300));
const at = performance.now();
const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal)));

child.kill("SIGKILL");
console.log(
    `a process in an endless loop: ${await ended} after ${Math.round(performance.now() - at)} ms`,
);
