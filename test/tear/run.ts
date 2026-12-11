// Runs the tear suite: `npm run test:tear` (every area) or `npm run test:tear -- <area> [<area>/<file>]`.
// Knobs: RUNS (plans for each property, default 10), WIDTH (actions in a round), PBT_REPLAY (a token, for one file),
// TEAR_LOG_DIR (default .tear-logs). It prints the time of each area and, for a failure, the shrunk plan and its token.
import { spawn } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const here = import.meta.dirname;
const repo = join(here, "..", "..");
const AREAS = [
    "queue",
    "recall",
    "compaction",
    "teams",
    "background",
    "schedules",
    "worktrees",
] as const;

/** The test files of an area, or of one file in it (`teams/subagents`): its property tests, then its crash tests. */
function filesOf(selector: string): string[] {
    const [area, only] = selector.split("/");

    if (!AREAS.includes(area as never)) {
        throw new Error(`unknown area "${selector}": use one of ${AREAS.join(", ")}`);
    }

    const files = readdirSync(join(here, area!))
        .filter((name) => name.endsWith(".test.ts"))
        .filter((name) => only === undefined || name.startsWith(`${only}.`))
        .sort(
            (a, b) =>
                Number(a.includes("crash")) - Number(b.includes("crash")) || a.localeCompare(b),
        );

    if (files.length === 0) {
        throw new Error(`no test file for "${selector}"`);
    }

    return files.map((name) => relative(repo, join(here, area!, name)));
}

/** The failure blocks of a log: the property, the shrunk plan, and the replay token. */
function failures(log: string): string[] {
    const blocks: string[] = [];

    for (const match of log.matchAll(
        /✗ (.+?) › [\s\S]*?\n\s*Error:\s+(.+)\n[\s\S]*?Minimal counterexample:\n([\s\S]*?)\n\s*\n[\s\S]*?(PBT_REPLAY=\S+)/g,
    )) {
        blocks.push(`${match[1]!}\n${match[2]!}\n${match[3]!.replace(/^\s+/gm, "")}\n${match[4]!}`);
    }

    for (const match of log.matchAll(/^not ok \d+ - (.+)$|^✖ (.+?) \(\d/gm)) {
        const name = match[1] ?? match[2]!;

        if (!name.startsWith("test/") && !blocks.some((block) => block.startsWith(name))) {
            blocks.push(name);
        }
    }

    return [...new Set(blocks)];
}

async function runArea(
    selector: string,
    logDir: string,
): Promise<{ ok: boolean; seconds: number; log: string }> {
    const files = filesOf(selector);
    const logPath = join(logDir, `${selector.replace("/", "-")}.log`);
    const logFile = createWriteStream(logPath);
    const started = Date.now();
    let log = "";
    const child = spawn(
        process.execPath,
        ["--test", "--test-concurrency=1", "--test-timeout=3600000", ...files],
        {
            cwd: repo,
            env: { ...process.env, RUNS: process.env.RUNS ?? "10" },
            stdio: ["ignore", "pipe", "pipe"],
        },
    );

    for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
            log += String(chunk);
            logFile.write(chunk);
            process.stdout.write(chunk);
        });
    }

    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));

    await new Promise((resolve) => logFile.end(resolve));

    return { ok: code === 0, seconds: (Date.now() - started) / 1000, log };
}

const selectors = process.argv.slice(2);

if (
    process.env.PBT_REPLAY !== undefined &&
    (selectors.length !== 1 || filesOf(selectors[0]!).length !== 1)
) {
    throw new Error(
        "PBT_REPLAY replays one property: name one file, such as teams/subagents or queue",
    );
}

const logDir = process.env.TEAR_LOG_DIR ?? join(repo, ".tear-logs");

mkdirSync(logDir, { recursive: true });
const results: { selector: string; ok: boolean; seconds: number; found: string[] }[] = [];

for (const selector of selectors.length === 0 ? AREAS : selectors) {
    const { ok, seconds, log } = await runArea(selector, logDir);

    results.push({ selector, ok, seconds, found: ok ? [] : failures(log) });
}

const table = [
    "| Area | Result | Seconds |",
    "| --- | --- | --- |",
    ...results.map(
        (r) => `| ${r.selector} | ${r.ok ? "pass" : "FAIL"} | ${r.seconds.toFixed(0)} |`,
    ),
].join("\n");
const failed = results.filter((r) => !r.ok);
const report = [
    `## Tear (RUNS=${process.env.RUNS ?? "10"}${process.env.WIDTH === undefined ? "" : `, WIDTH=${process.env.WIDTH}`})`,
    "",
    table,
    ...failed.flatMap((r) => [
        "",
        `### ${r.selector}`,
        "",
        "```",
        ...(r.found.length === 0 ? ["(no shrunk plan in the log: see the uploaded log)"] : r.found),
        "```",
    ]),
    "",
    `Logs: ${relative(repo, logDir).startsWith("..") ? logDir : relative(repo, logDir)}`,
].join("\n");

console.log(`\n${report}`);

if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

process.exit(failed.length === 0 ? 0 : 1);
