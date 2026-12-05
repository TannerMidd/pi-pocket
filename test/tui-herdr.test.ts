/**
 * Tests for Herdr agent lifecycle reporting (`src/tui/herdr.ts` + `RexBridge` + `Screen` + `bin/pocket-tui.js`).
 * Every test isolates `HERDR_*` and `POCKET_TUI_HERDR` explicitly and uses a temporary fake binary so the host's
 * real Herdr server is never touched even when tests run inside a Herdr pane.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { ApiError } from "../src/tui/client.ts";
import {
    buildHerdrReleaseArgv,
    buildHerdrReportArgv,
    detectHerdrConfig,
    HERDR_AGENT,
    HERDR_MAX_RESUME_ARGS,
    HERDR_MAX_RESUME_BYTES,
    HERDR_SOURCE,
    herdrChildEnv,
    HerdrReporter,
    isValidHerdrResumeArgv,
    MonotonicSeq,
} from "../src/tui/herdr.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

interface RecordedInvocation {
    argv: string[];
    env: Record<string, string | undefined>;
    pid: number;
    ts: number;
}

const tempDirs: string[] = [];

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function makeTempDir(prefix = "pt-herdr-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

/** Build a clean env with all Herdr/Pocket secret variables stripped, then apply overrides. */
function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        USER: process.env.USER ?? "tester",
    };

    for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) {
            delete env[k];
        } else {
            env[k] = v;
        }
    }

    return env;
}

/** Create an executable fake `herdr` binary in a temp dir that logs `{ argv, env, pid, ts }` JSON lines. */
function createFakeHerdr(
    options: {
        delayMs?: number;
        hang?: boolean;
        exitCode?: number;
        stderrText?: string;
        logPath?: string;
    } = {},
): { dir: string; binPath: string; logPath: string } {
    const dir = makeTempDir();
    const binPath = join(dir, "fake-herdr");
    const logPath = options.logPath ?? join(dir, "calls.jsonl");
    const delayMs = options.delayMs ?? 0;
    const hang = options.hang === true;
    const exitCode = options.exitCode ?? 0;
    const stderrText = options.stderrText ?? "";
    const script = [
        `#!${process.execPath}`,
        `const fs = require("node:fs");`,
        `const entry = {`,
        `  argv: process.argv.slice(2),`,
        `  env: process.env,`,
        `  pid: process.pid,`,
        `  ts: Date.now(),`,
        `};`,
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + "\\n");`,
        stderrText === "" ? "" : `process.stderr.write(${JSON.stringify(stderrText)});`,
        hang
            ? `setInterval(() => {}, 10_000);`
            : delayMs > 0
              ? `setTimeout(() => process.exit(${exitCode}), ${delayMs});`
              : `process.exit(${exitCode});`,
    ]
        .filter((line) => line !== "")
        .join("\n");

    writeFileSync(binPath, `${script}\n`, { mode: 0o755 });
    chmodSync(binPath, 0o755);

    return { dir, binPath, logPath };
}

function readRecords(logPath: string): RecordedInvocation[] {
    if (!existsSync(logPath)) {
        return [];
    }

    const raw = readFileSync(logPath, "utf8").trim();

    if (raw === "") {
        return [];
    }

    return raw.split("\n").map((line) => JSON.parse(line) as RecordedInvocation);
}

async function waitForRecords(
    logPath: string,
    minCount: number,
    timeoutMs = 5_000,
): Promise<RecordedInvocation[]> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const records = readRecords(logPath);

        if (records.length >= minCount) {
            return records;
        }

        await new Promise((r) => setTimeout(r, 15));
    }

    const got = readRecords(logPath);

    assert.fail(
        `Expected at least ${minCount} fake-herdr calls within ${timeoutMs}ms, got ${got.length}`,
    );
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (!isProcessAlive(pid)) {
            return true;
        }

        await new Promise((r) => setTimeout(r, 20));
    }

    return !isProcessAlive(pid);
}

/** Extract `--seq` numeric value from a recorded argv. */
function seqOf(argv: readonly string[]): number {
    const idx = argv.indexOf("--seq");

    assert.ok(idx >= 0 && argv[idx + 1] !== undefined, `missing --seq in ${JSON.stringify(argv)}`);

    return Number(argv[idx + 1]);
}

// ─── 1. Detection guards ─────────────────────────────────────────────────────────────────────────────────────────────

test("outside herdr, missing variable, relative HERDR_BIN_PATH, or POCKET_TUI_HERDR=0 starts zero processes", async () => {
    const fake = createFakeHerdr();
    let spawnCount = 0;
    const countingSpawn = ((...args: unknown[]) => {
        spawnCount++;
        void args;

        throw new Error("spawn must not be called when disabled");
    }) as unknown as NonNullable<ConstructorParameters<typeof HerdrReporter>[0]>["spawn"];

    const inactiveEnvs: { label: string; env: NodeJS.ProcessEnv }[] = [
        {
            label: "HERDR_ENV unset",
            env: cleanEnv({ HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: fake.binPath }),
        },
        {
            label: "HERDR_ENV=0",
            env: cleanEnv({
                HERDR_ENV: "0",
                HERDR_PANE_ID: "w1:p1",
                HERDR_BIN_PATH: fake.binPath,
            }),
        },
        {
            label: "HERDR_PANE_ID missing",
            env: cleanEnv({ HERDR_ENV: "1", HERDR_BIN_PATH: fake.binPath }),
        },
        {
            label: "HERDR_PANE_ID blank",
            env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "   ", HERDR_BIN_PATH: fake.binPath }),
        },
        {
            label: "HERDR_BIN_PATH missing",
            env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }),
        },
        {
            label: "relative HERDR_BIN_PATH",
            env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "./herdr" }),
        },
        {
            label: "bare HERDR_BIN_PATH",
            env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "herdr" }),
        },
        {
            label: "POCKET_TUI_HERDR=0 disables inside herdr",
            env: cleanEnv({
                HERDR_ENV: "1",
                HERDR_PANE_ID: "w1:p1",
                HERDR_BIN_PATH: fake.binPath,
                POCKET_TUI_HERDR: "0",
            }),
        },
        {
            label: "POCKET_TUI_HERDR=1 does not force on outside herdr",
            env: cleanEnv({
                HERDR_PANE_ID: "w1:p1",
                HERDR_BIN_PATH: fake.binPath,
                POCKET_TUI_HERDR: "1",
            }),
        },
    ];

    for (const { label, env } of inactiveEnvs) {
        assert.equal(detectHerdrConfig(env), undefined, `${label}: config must be undefined`);
        const reporter = new HerdrReporter({ env, spawn: countingSpawn });

        assert.equal(reporter.enabled, false, `${label}: reporter must be disabled`);
        reporter.report({
            state: "working",
            sessionId: 1,
            resumeArgv: ["pocket-tui", "--url", "https://pocket.example", "--session", "1"],
        });
        await reporter.release();
    }

    assert.equal(spawnCount, 0, "zero processes must be started across all inactive cases");
    assert.deepEqual(readRecords(fake.logPath), [], "fake binary log must remain empty");
});

// ─── 2. Real Screen lifecycle: idle -> working -> blocked (approval & question) -> idle + signIn/disconnect ──────────

test("real Screen reports idle, working, blocked (approval & question & counts), back to idle, and idle on disconnect/401 with exact argv", async () => {
    const fake = createFakeHerdr();
    let clockMs = 1_750_000_000_000;
    const herdr = new HerdrReporter({
        env: cleanEnv({
            HERDR_ENV: "1",
            HERDR_PANE_ID: "w2:p3",
            HERDR_BIN_PATH: fake.binPath,
            HERDR_SOCKET_PATH: "/tmp/herdr-test.sock",
        }),
        now: () => clockMs,
    });
    const h = createScreenHarness({ herdr, base: "https://pocket.example" });

    try {
        // 1. Start in session 7 -> idle with --agent-session-id 7 and --session 7.
        h.start(7);
        h.emitHello();
        h.emitView(makeViewEvent(7, { title: "Build API", busy: false }));
        await h.flush();

        let records = await waitForRecords(fake.logPath, 1);

        assert.deepEqual(records[0]!.argv, [
            "pane",
            "report-agent",
            "w2:p3",
            "--source",
            HERDR_SOURCE,
            "--agent",
            HERDR_AGENT,
            "--state",
            "idle",
            "--seq",
            String(seqOf(records[0]!.argv)),
            "--agent-session-id",
            "7",
            "--",
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "7",
        ]);

        // 2. Pi works -> working.
        clockMs += 100;
        h.emitView(makeViewEvent(7, { title: "Build API", busy: true }));
        await h.flush();
        records = await waitForRecords(fake.logPath, 2);

        assert.deepEqual(records[1]!.argv, [
            "pane",
            "report-agent",
            "w2:p3",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--state",
            "working",
            "--seq",
            String(seqOf(records[1]!.argv)),
            "--agent-session-id",
            "7",
            "--",
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "7",
        ]);
        assert.match(h.statusWrites.at(-1) ?? "", /state=working/, "Rex status remains intact");

        // Duplicate identical state must not spawn another report.
        h.emitView(makeViewEvent(7, { title: "Build API", busy: true }));
        await h.flush();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(readRecords(fake.logPath).length, 2, "unchanged state must not re-report");

        // 3. One approval waiting -> blocked + "Approval waiting".
        clockMs += 100;
        h.emitView(
            makeViewEvent(7, {
                title: "Build API",
                busy: true,
                approvals: [
                    {
                        id: "a1",
                        tool: "bash",
                        subject: "npm test",
                        reason: "run suite",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();
        records = await waitForRecords(fake.logPath, 3);

        assert.deepEqual(records[2]!.argv, [
            "pane",
            "report-agent",
            "w2:p3",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--state",
            "blocked",
            "--message",
            "Approval waiting",
            "--seq",
            String(seqOf(records[2]!.argv)),
            "--agent-session-id",
            "7",
            "--",
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "7",
        ]);

        // 4. Two approvals waiting -> blocked + "2 approvals waiting".
        clockMs += 100;
        h.emitView(
            makeViewEvent(7, {
                title: "Build API",
                busy: true,
                approvals: [
                    { id: "a1", tool: "bash", subject: "npm test", reason: "", requestedBy: "u1" },
                    { id: "a2", tool: "write", subject: "foo.ts", reason: "", requestedBy: "u1" },
                ],
            }),
        );
        await h.flush();
        records = await waitForRecords(fake.logPath, 4);
        assert.equal(
            records[3]!.argv[records[3]!.argv.indexOf("--message") + 1],
            "2 approvals waiting",
        );

        // 5. One question waiting -> blocked + "Question waiting".
        clockMs += 100;
        h.emitView(
            makeViewEvent(7, {
                title: "Build API",
                busy: true,
                approvals: [
                    {
                        id: "q1",
                        tool: "ask",
                        subject: "",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Choose target",
                            fields: [{ name: "env", label: "Which environment?" }],
                            submit: "Send",
                        },
                    },
                ],
            }),
        );
        await h.flush();
        records = await waitForRecords(fake.logPath, 5);

        assert.deepEqual(records[4]!.argv, [
            "pane",
            "report-agent",
            "w2:p3",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--state",
            "blocked",
            "--message",
            "Question waiting",
            "--seq",
            String(seqOf(records[4]!.argv)),
            "--agent-session-id",
            "7",
            "--",
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "7",
        ]);

        // 5b. Two questions waiting -> "2 questions waiting"; mixed approval + question -> "2 waiting".
        clockMs += 100;
        h.emitView(
            makeViewEvent(7, {
                title: "Build API",
                busy: true,
                approvals: [
                    {
                        id: "q1",
                        tool: "ask",
                        subject: "",
                        reason: "",
                        requestedBy: "u1",
                        form: { title: "Q1", fields: [{ name: "a", label: "A?" }], submit: "Send" },
                    },
                    {
                        id: "q2",
                        tool: "ask",
                        subject: "",
                        reason: "",
                        requestedBy: "u1",
                        form: { title: "Q2", fields: [{ name: "b", label: "B?" }], submit: "Send" },
                    },
                ],
            }),
        );
        await h.flush();
        records = await waitForRecords(fake.logPath, 6);
        assert.equal(
            records[5]!.argv[records[5]!.argv.indexOf("--message") + 1],
            "2 questions waiting",
        );

        // 6. Back to idle when Pi finishes.
        clockMs += 100;
        h.emitView(makeViewEvent(7, { title: "Build API", busy: false, approvals: [] }));
        await h.flush();
        records = await waitForRecords(fake.logPath, 7);

        assert.deepEqual(records[6]!.argv, [
            "pane",
            "report-agent",
            "w2:p3",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--state",
            "idle",
            "--seq",
            String(seqOf(records[6]!.argv)),
            "--agent-session-id",
            "7",
            "--",
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "7",
        ]);

        // 7. Connection lost during working -> drops to idle and does not flap during reconnect retry.
        clockMs += 100;
        h.emitView(makeViewEvent(7, { title: "Build API", busy: true }));
        await h.flush();
        records = await waitForRecords(fake.logPath, 8);
        assert.equal(records[7]!.argv[records[7]!.argv.indexOf("--state") + 1], "working");

        clockMs += 100;
        h.client.endStream();
        await h.flush();
        records = await waitForRecords(fake.logPath, 9);
        assert.equal(records[8]!.argv[records[8]!.argv.indexOf("--state") + 1], "idle");

        // Advance into reconnect retry ("connecting" with stale view): must stay idle (no working flap).
        h.clock.advance(600);
        await h.flush();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
            readRecords(fake.logPath).length,
            9,
            "reconnect attempt must not flap to working",
        );

        // 8. Reconnect + working, then 401 signed out -> idle.
        clockMs += 100;
        h.emitHello();
        h.emitView(makeViewEvent(7, { title: "Build API", busy: true }));
        await h.flush();
        records = await waitForRecords(fake.logPath, 10);
        assert.equal(records[9]!.argv[records[9]!.argv.indexOf("--state") + 1], "working");

        clockMs += 100;
        h.client.failStream(new ApiError(401, "Sign in again."));
        await h.flush();
        records = await waitForRecords(fake.logPath, 11);
        assert.equal(records[10]!.argv[records[10]!.argv.indexOf("--state") + 1], "idle");
        assert.match(h.statusWrites.at(-1) ?? "", /state=blocked:app=pocket-tui:kind=auth/);

        // Strictly increasing --seq across every recorded report.
        for (let i = 1; i < records.length; i++) {
            assert.ok(
                seqOf(records[i]!.argv) > seqOf(records[i - 1]!.argv),
                `seq[${i}] must exceed seq[${i - 1}]`,
            );
        }
    } finally {
        h.stop();
    }
});

// ─── 3. Monotonic --seq with frozen and backwards clock ──────────────────────────────────────────────────────────────

test("--seq strictly increases when clock stands still or steps backward", async () => {
    const times = [
        1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_000, 1_699_999_000_000,
        1_699_999_500_000, 1_700_000_005_000,
    ];
    let idx = 0;
    const seq = new MonotonicSeq(() => times[Math.min(idx++, times.length - 1)]!);

    assert.deepEqual(
        [seq.next(), seq.next(), seq.next(), seq.next(), seq.next(), seq.next()],
        [
            1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002, 1_700_000_000_003,
            1_700_000_000_004, 1_700_000_005_000,
        ],
    );

    // Also verify end-to-end through HerdrReporter with a backwards clock.
    const fake = createFakeHerdr();
    let now = 1_750_000_000_000;
    const reporter = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: fake.binPath }),
        now: () => now,
    });

    try {
        reporter.report({ state: "idle" });
        await waitForRecords(fake.logPath, 1);

        // Same timestamp.
        reporter.report({ state: "working" });
        await waitForRecords(fake.logPath, 2);

        // Clock steps back by 60 seconds.
        now -= 60_000;
        reporter.report({ state: "blocked", message: "Approval waiting" });
        const records = await waitForRecords(fake.logPath, 3);

        assert.deepEqual(
            records.map((r) => seqOf(r.argv)),
            [1_750_000_000_000, 1_750_000_000_001, 1_750_000_000_002],
        );
    } finally {
        reporter.cancelPending();
    }
});

// ─── 4. Session switch and start screen ──────────────────────────────────────────────────────────────────────────────

test("start screen omits --session and --agent-session-id; session switches update both", async () => {
    const fake = createFakeHerdr();
    const herdr = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w3:p9", HERDR_BIN_PATH: fake.binPath }),
    });
    const h = createScreenHarness({ herdr, base: "https://pocket.example" });

    try {
        // Launch on start screen (no session).
        h.start(undefined);
        h.emitHello();
        h.emitSessions([
            { id: 10, title: "Alpha", cwd: "/repo/a", createdAt: 1000, updatedAt: 2000 },
            { id: 20, title: "Beta", cwd: "/repo/b", createdAt: 1000, updatedAt: 1500 },
        ]);
        await h.flush();

        let records = await waitForRecords(fake.logPath, 1);

        assert.ok(
            !records[0]!.argv.includes("--agent-session-id"),
            "start screen must omit --agent-session-id",
        );
        assert.ok(!records[0]!.argv.includes("--session"), "start screen must omit --session");
        assert.deepEqual(records[0]!.argv.slice(records[0]!.argv.indexOf("--") + 1), [
            "pocket-tui",
            "--url",
            "https://pocket.example",
        ]);

        // Press '1' to open session 10.
        h.feed("1");
        await h.flush();
        records = await waitForRecords(fake.logPath, 2);

        assert.equal(records[1]!.argv[records[1]!.argv.indexOf("--agent-session-id") + 1], "10");
        assert.deepEqual(records[1]!.argv.slice(records[1]!.argv.indexOf("--") + 1), [
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "10",
        ]);

        // Switch back to picker (Ctrl+O) -> drops --session and --agent-session-id.
        h.feed("\x0f");
        await h.flush();
        records = await waitForRecords(fake.logPath, 3);

        assert.ok(!records[2]!.argv.includes("--agent-session-id"));
        assert.ok(!records[2]!.argv.includes("--session"));

        // Open session 20 directly -> updates both --agent-session-id and --session.
        h.screen.openSession(20);
        await h.flush();
        records = await waitForRecords(fake.logPath, 4);

        assert.equal(records[3]!.argv[records[3]!.argv.indexOf("--agent-session-id") + 1], "20");
        assert.deepEqual(records[3]!.argv.slice(records[3]!.argv.indexOf("--") + 1), [
            "pocket-tui",
            "--url",
            "https://pocket.example",
            "--session",
            "20",
        ]);
    } finally {
        h.stop();
    }
});

// ─── 5. Resume argv validation ───────────────────────────────────────────────────────────────────────────────────────

test("invalid resume argv (apostrophe, control char, path program, >64 args, >8 KiB) sends state without resume command", async () => {
    // Pure validation boundary checks.
    assert.equal(
        isValidHerdrResumeArgv(["pocket-tui", "--url", "https://pocket.example", "--session", "1"]),
        true,
    );
    assert.equal(isValidHerdrResumeArgv(["/usr/bin/node", "/opt/pocket-tui.js"]), false);
    assert.equal(isValidHerdrResumeArgv(["./pocket-tui"]), false);
    assert.equal(isValidHerdrResumeArgv(["-pocket-tui"]), false);
    assert.equal(isValidHerdrResumeArgv(["pocket-tui", "--url", "https://o'brien.example"]), false);
    assert.equal(
        isValidHerdrResumeArgv(["pocket-tui", "--url", "https://pocket.example/\nfoo"]),
        false,
    );
    assert.equal(
        isValidHerdrResumeArgv(["pocket-tui", "--url", "https://pocket.example/\x07"]),
        false,
    );
    assert.equal(
        isValidHerdrResumeArgv([
            "pocket-tui",
            ...Array.from({ length: HERDR_MAX_RESUME_ARGS - 1 }, () => "x"),
        ]),
        true,
        "exactly 64 args is valid",
    );
    assert.equal(
        isValidHerdrResumeArgv([
            "pocket-tui",
            ...Array.from({ length: HERDR_MAX_RESUME_ARGS }, () => "x"),
        ]),
        false,
        "65 args exceeds limit",
    );
    assert.equal(
        isValidHerdrResumeArgv(["pocket-tui", "a".repeat(HERDR_MAX_RESUME_BYTES - 10)]),
        true,
        "exactly 8 KiB is valid",
    );
    assert.equal(
        isValidHerdrResumeArgv(["pocket-tui", "a".repeat(HERDR_MAX_RESUME_BYTES - 9)]),
        false,
        "8193 bytes exceeds 8 KiB limit",
    );

    // End-to-end through HerdrReporter + fake binary for all 4 invalid categories.
    const fake = createFakeHerdr();
    const reporter = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p4", HERDR_BIN_PATH: fake.binPath }),
    });

    try {
        const cases: {
            state: "idle" | "working" | "blocked";
            sessionId: number;
            resumeArgv: string[];
        }[] = [
            {
                state: "idle",
                sessionId: 1,
                resumeArgv: ["pocket-tui", "--url", "https://it's.example", "--session", "1"],
            },
            {
                state: "working",
                sessionId: 2,
                resumeArgv: [
                    "pocket-tui",
                    "--url",
                    "https://pocket.example/\x1b[31m",
                    "--session",
                    "2",
                ],
            },
            {
                state: "blocked",
                sessionId: 3,
                resumeArgv: ["pocket-tui", ...Array.from({ length: 64 }, (_, i) => `arg${i}`)],
            },
            {
                state: "idle",
                sessionId: 4,
                resumeArgv: ["pocket-tui", "--url", `https://pocket.example/${"x".repeat(8192)}`],
            },
        ];

        for (let i = 0; i < cases.length; i++) {
            const c = cases[i]!;

            reporter.report({
                state: c.state,
                ...(c.state === "blocked" ? { message: "Approval waiting" } : {}),
                sessionId: c.sessionId,
                resumeArgv: c.resumeArgv,
            });
            const records = await waitForRecords(fake.logPath, i + 1);
            const argv = records[i]!.argv;

            assert.ok(!argv.includes("--"), `case ${i}: invalid resume argv must be omitted`);
            assert.equal(
                argv[argv.indexOf("--state") + 1],
                c.state,
                `case ${i}: state must still be reported`,
            );
            assert.equal(
                argv[argv.indexOf("--agent-session-id") + 1],
                String(c.sessionId),
                `case ${i}: --agent-session-id remains present`,
            );
        }
    } finally {
        reporter.cancelPending();
    }

    // Pure builder sanity check.
    assert.deepEqual(
        buildHerdrReportArgv("w1:p1", { state: "idle", resumeArgv: ["pocket-tui", "a'b"] }, 9),
        [
            "pane",
            "report-agent",
            "w1:p1",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--state",
            "idle",
            "--seq",
            "9",
        ],
    );
    assert.deepEqual(buildHerdrReleaseArgv("w1:p1", 10), [
        "pane",
        "release-agent",
        "w1:p1",
        "--source",
        "pocket-tui",
        "--agent",
        "pocket-tui",
        "--seq",
        "10",
    ]);
});

// ─── 6. Coalescing 20 quick changes while slow fake binary runs ──────────────────────────────────────────────────────

test("coalescing: 20 rapid state changes while a slow fake binary runs sends only the first and the latest", async () => {
    const fake = createFakeHerdr({ delayMs: 180 });
    const reporter = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w4:p1", HERDR_BIN_PATH: fake.binPath }),
    });

    try {
        for (let i = 1; i <= 20; i++) {
            reporter.report({
                state: i % 2 === 1 ? "working" : "blocked",
                ...(i % 2 === 0 ? { message: `Step ${i}` } : {}),
                sessionId: i,
                resumeArgv: [
                    "pocket-tui",
                    "--url",
                    "https://pocket.example",
                    "--session",
                    String(i),
                ],
            });
        }

        const records = await waitForRecords(fake.logPath, 2, 4_000);

        // Give time for any stray extra processes that shouldn't exist.
        await new Promise((r) => setTimeout(r, 300));
        const finalRecords = readRecords(fake.logPath);

        assert.equal(
            finalRecords.length,
            2,
            `expected exactly 2 spawns (first and latest), got ${finalRecords.length}`,
        );
        assert.equal(
            records[0]!.argv[records[0]!.argv.indexOf("--agent-session-id") + 1],
            "1",
            "first report must be change #1",
        );
        assert.equal(
            records[1]!.argv[records[1]!.argv.indexOf("--agent-session-id") + 1],
            "20",
            "second report must be latest change #20",
        );
        assert.equal(records[1]!.argv[records[1]!.argv.indexOf("--message") + 1], "Step 20");
        assert.ok(seqOf(records[1]!.argv) > seqOf(records[0]!.argv));
    } finally {
        reporter.cancelPending();
    }
});

// ─── 7. Hanging fake binary killed after timeout + screen remains responsive ─────────────────────────────────────────

test("hanging fake binary is killed after timeout while screen input and rendering stay responsive", async () => {
    const fake = createFakeHerdr({ hang: true });
    const herdr = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w5:p2", HERDR_BIN_PATH: fake.binPath }),
        reportTimeoutMs: 250,
    });
    const h = createScreenHarness({ herdr, base: "https://pocket.example" });

    try {
        h.start(5);
        h.emitHello();
        h.emitView(makeViewEvent(5, { title: "Hang Test", busy: false }));
        await h.flush();

        const started = await waitForRecords(fake.logPath, 1);
        const hungPid = started[0]!.pid;

        assert.equal(
            isProcessAlive(hungPid),
            true,
            "hanging fake binary should initially be alive",
        );

        // While the binary is hanging, typing into the screen must remain immediately responsive.
        h.type("typing during hang");
        const duringHang = await h.flush();

        assert.match(
            duringHang.text,
            /typing during hang/,
            "screen input and rendering must stay responsive while fake binary hangs",
        );

        // After the 250 ms timeout, the hanging child process must be killed.
        const exited = await waitForProcessExit(hungPid, 2_500);

        assert.equal(
            exited,
            true,
            `hanging fake binary (pid ${hungPid}) must be killed after timeout`,
        );

        // A hanging release-agent also resolves within its bounded timeout and kills the child.
        const releaseStart = Date.now();
        const hangingRelease = new HerdrReporter({
            env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w5:p3", HERDR_BIN_PATH: fake.binPath }),
            releaseTimeoutMs: 200,
        });

        await hangingRelease.release();
        const elapsed = Date.now() - releaseStart;

        assert.ok(
            elapsed < 1_500,
            `release() must resolve promptly after timeout (took ${elapsed}ms)`,
        );
        const releaseRecords = await waitForRecords(fake.logPath, 2);
        const releasePid = releaseRecords[1]!.pid;

        assert.equal(
            await waitForProcessExit(releasePid, 2_000),
            true,
            `hanging release-agent (pid ${releasePid}) must be killed after timeout`,
        );
    } finally {
        h.stop();
    }
});

// ─── 8. Missing or failing binary: no error on screen, no crash ──────────────────────────────────────────────────────

test("missing or failing fake binary produces no crash and no error on screen", async () => {
    // Part A: missing binary.
    const missingBin = join(makeTempDir(), "does-not-exist-herdr");
    const missingHerdr = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w6:p1", HERDR_BIN_PATH: missingBin }),
    });
    const hMissing = createScreenHarness({ herdr: missingHerdr, base: "https://pocket.example" });

    try {
        hMissing.start(1);
        hMissing.emitHello();
        hMissing.emitView(makeViewEvent(1, { title: "Clean Screen", busy: true }));
        await hMissing.flush();
        await new Promise((r) => setTimeout(r, 80));

        const frame = await hMissing.flush();

        assert.match(frame.text, /Clean Screen/);
        assert.doesNotMatch(frame.text, /ENOENT|does-not-exist|herdr/i);
    } finally {
        hMissing.stop();
    }

    // Part B: failing binary (exit code 42 + loud stderr).
    const failing = createFakeHerdr({
        exitCode: 42,
        stderrText: "HERDR_FATAL_STDERR_MARKER\n",
    });
    const failingHerdr = new HerdrReporter({
        env: cleanEnv({ HERDR_ENV: "1", HERDR_PANE_ID: "w6:p2", HERDR_BIN_PATH: failing.binPath }),
    });
    const hFailing = createScreenHarness({ herdr: failingHerdr, base: "https://pocket.example" });

    try {
        hFailing.start(2);
        hFailing.emitHello();
        hFailing.emitView(makeViewEvent(2, { title: "Quiet Failure", busy: true }));
        await hFailing.flush();
        await waitForRecords(failing.logPath, 1);

        // Next state transition still works after a failed invocation.
        hFailing.emitView(makeViewEvent(2, { title: "Quiet Failure", busy: false }));
        await hFailing.flush();
        await waitForRecords(failing.logPath, 2);

        const frame = await hFailing.flush();

        assert.match(frame.text, /Quiet Failure/);
        assert.doesNotMatch(frame.text, /HERDR_FATAL_STDERR_MARKER|exit 42|error/i);
    } finally {
        hFailing.stop();
    }
});

// ─── 9. Child env sanitizer unit test + Real-process PTY quit vs SIGTERM vs SIGHUP + no token leak ───────────────────

test("herdrChildEnv keeps Herdr variables and strips tokens, credentials path, and unrelated secrets", () => {
    const cleaned = herdrChildEnv({
        PATH: "/usr/bin",
        HOME: "/home/owner",
        XDG_RUNTIME_DIR: "/run/user/1000",
        XDG_CONFIG_HOME: "/tmp/secret-credentials-dir",
        PI_POCKET_TOKEN: "secret-pocket-token",
        PI_POCKET_URL: "https://pocket.example",
        OSC7577_TOKEN: "0123456789abcdef0123456789abcdef",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        HERDR_ENV: "1",
        HERDR_PANE_ID: "w1:p1",
        HERDR_BIN_PATH: "/usr/bin/herdr",
        HERDR_SOCKET_PATH: "/run/user/1000/herdr.sock",
    });

    assert.equal(cleaned.HERDR_ENV, "1");
    assert.equal(cleaned.HERDR_PANE_ID, "w1:p1");
    assert.equal(cleaned.HERDR_BIN_PATH, "/usr/bin/herdr");
    assert.equal(cleaned.HERDR_SOCKET_PATH, "/run/user/1000/herdr.sock");
    assert.equal(cleaned.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(cleaned.PI_POCKET_TOKEN, undefined);
    assert.equal(cleaned.PI_POCKET_URL, undefined);
    assert.equal(cleaned.OSC7577_TOKEN, undefined);
    assert.equal(cleaned.XDG_CONFIG_HOME, undefined);
    assert.equal(cleaned.ANTHROPIC_API_KEY, undefined);
});

/** Start a tiny loopback SSE server on a port in 18800..18849 for real-process PTY tests. */
async function startMockPocketServer(port: number): Promise<{ server: Server; url: string }> {
    const server = createServer((req, res) => {
        if (req.url?.startsWith("/api/events")) {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            });

            const send = (event: string, data: unknown) => {
                res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            };

            send("hello", {
                user: { id: "u1", name: "Owner", role: "owner" },
                users: [{ id: "u1", name: "Owner", role: "owner" }],
                models: [],
                server: { home: "/tmp", defaultCwd: "/tmp", now: Date.now() },
                folderFavorites: [],
            });
            send("sessions", [
                { id: 1, title: "PTY Session", cwd: "/tmp", createdAt: 1000, updatedAt: 2000 },
            ]);
            req.on("close", () => res.end());

            return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, "127.0.0.1", () => resolveListen());
    });

    return { server, url: `http://127.0.0.1:${port}` };
}

function runPocketTuiInPty(options: {
    url: string;
    fakeBinPath: string;
    logPath: string;
    xdgConfigHome: string;
    action: "quit" | "SIGTERM" | "SIGHUP";
    token: string;
    osc7577Token: string;
}): number {
    const cliPath = resolve("bin/pocket-tui.js");
    const script = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
env = {
    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
    "HOME": os.environ.get("HOME", "/tmp"),
    "TERM": "xterm-256color",
    "XDG_CONFIG_HOME": sys.argv[2],
    "PI_POCKET_URL": sys.argv[3],
    "PI_POCKET_TOKEN": sys.argv[4],
    "OSC7577_TOKEN": sys.argv[5],
    "POCKET_TUI_STATUS": "0",
    "HERDR_ENV": "1",
    "HERDR_PANE_ID": "w9:p1",
    "HERDR_BIN_PATH": sys.argv[6],
    "HERDR_SOCKET_PATH": "/tmp/fake-herdr-pty.sock",
}
proc = subprocess.Popen(
    ["node", sys.argv[1], "--url", sys.argv[3]],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
)
os.close(slave)

def drain(timeout):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(master, 65536)
            if not chunk:
                break
        except OSError:
            break

# Wait until at least one report-agent call has been recorded by the fake binary.
log_path = sys.argv[7]
deadline = time.time() + 8.0
while time.time() < deadline:
    drain(0.08)
    if os.path.exists(log_path) and os.path.getsize(log_path) > 0:
        break

action = sys.argv[8]
if action == "quit":
    os.write(master, b"q")
elif action == "SIGTERM":
    proc.send_signal(signal.SIGTERM)
elif action == "SIGHUP":
    proc.send_signal(signal.SIGHUP)

end = time.time() + 5.0
while time.time() < end and proc.poll() is None:
    drain(0.05)

if proc.poll() is None:
    proc.kill()
    proc.wait()

os.close(master)
sys.exit(proc.returncode if proc.returncode is not None else 99)
`;
    const run = spawnSync(
        "python3",
        [
            "-c",
            script,
            cliPath,
            options.xdgConfigHome,
            options.url,
            options.token,
            options.osc7577Token,
            options.fakeBinPath,
            options.logPath,
            options.action,
        ],
        { encoding: "utf8", timeout: 20_000 },
    );

    assert.equal(run.error, undefined, `PTY runner error: ${String(run.error)}`);

    return run.status ?? -1;
}

test("real process: intentional quit sends release-agent; SIGTERM and SIGHUP do not; child env and argv contain no secrets", async () => {
    const port = 18831;
    const mock = await startMockPocketServer(port);
    const xdgDir = makeTempDir("pt-herdr-xdg-");
    const secretToken = "super-secret-pocket-token-herdr-test";
    const oscToken = "0123456789abcdef0123456789abcdef";

    try {
        // 1. Intentional quit (`q` on start screen) -> sends release-agent with higher --seq, no secrets leaked.
        const quitFake = createFakeHerdr();
        const quitCode = runPocketTuiInPty({
            url: mock.url,
            fakeBinPath: quitFake.binPath,
            logPath: quitFake.logPath,
            xdgConfigHome: xdgDir,
            action: "quit",
            token: secretToken,
            osc7577Token: oscToken,
        });

        assert.equal(quitCode, 0, "intentional quit must exit cleanly with status 0");
        const quitRecords = readRecords(quitFake.logPath);
        const quitReports = quitRecords.filter((r) => r.argv[1] === "report-agent");
        const quitReleases = quitRecords.filter((r) => r.argv[1] === "release-agent");

        assert.ok(quitReports.length >= 1, "expected at least one report-agent before quit");
        assert.equal(quitReleases.length, 1, "intentional quit must send release-agent once");
        assert.deepEqual(quitReleases[0]!.argv, [
            "pane",
            "release-agent",
            "w9:p1",
            "--source",
            "pocket-tui",
            "--agent",
            "pocket-tui",
            "--seq",
            String(seqOf(quitReleases[0]!.argv)),
        ]);
        assert.ok(
            seqOf(quitReleases[0]!.argv) > seqOf(quitReports.at(-1)!.argv),
            "release --seq must exceed last report --seq",
        );

        // Verify zero token/credentials leakage in every child argv and env.
        for (const rec of quitRecords) {
            const joinedArgv = rec.argv.join(" ");
            const joinedEnv = JSON.stringify(rec.env);

            assert.ok(!joinedArgv.includes(secretToken), "argv must never contain PI_POCKET_TOKEN");
            assert.ok(!joinedArgv.includes(oscToken), "argv must never contain OSC7577_TOKEN");
            assert.ok(!joinedArgv.includes(xdgDir), "argv must never contain credentials path");
            assert.equal(
                rec.env.PI_POCKET_TOKEN,
                undefined,
                "child env must not have PI_POCKET_TOKEN",
            );
            assert.equal(rec.env.OSC7577_TOKEN, undefined, "child env must not have OSC7577_TOKEN");
            assert.equal(
                rec.env.XDG_CONFIG_HOME,
                undefined,
                "child env must not have XDG_CONFIG_HOME",
            );
            assert.ok(!joinedEnv.includes(secretToken), "child env must not contain token value");
            assert.ok(
                !joinedEnv.includes(oscToken),
                "child env must not contain OSC7577 token value",
            );
            assert.ok(!joinedEnv.includes(xdgDir), "child env must not contain credentials dir");
            assert.equal(rec.env.HERDR_SOCKET_PATH, "/tmp/fake-herdr-pty.sock");
        }

        // 2. SIGTERM -> must NOT send release-agent.
        const termFake = createFakeHerdr();
        const termCode = runPocketTuiInPty({
            url: mock.url,
            fakeBinPath: termFake.binPath,
            logPath: termFake.logPath,
            xdgConfigHome: xdgDir,
            action: "SIGTERM",
            token: secretToken,
            osc7577Token: oscToken,
        });

        assert.equal(termCode, 0, "SIGTERM handler exits cleanly");
        const termRecords = readRecords(termFake.logPath);

        assert.ok(
            termRecords.some((r) => r.argv[1] === "report-agent"),
            "SIGTERM run must have reported state first",
        );
        assert.equal(
            termRecords.filter((r) => r.argv[1] === "release-agent").length,
            0,
            "SIGTERM must NOT send release-agent",
        );

        // 3. SIGHUP -> must NOT send release-agent.
        const hupFake = createFakeHerdr();
        const hupCode = runPocketTuiInPty({
            url: mock.url,
            fakeBinPath: hupFake.binPath,
            logPath: hupFake.logPath,
            xdgConfigHome: xdgDir,
            action: "SIGHUP",
            token: secretToken,
            osc7577Token: oscToken,
        });

        assert.equal(hupCode, 0, "SIGHUP handler exits cleanly");
        const hupRecords = readRecords(hupFake.logPath);

        assert.ok(
            hupRecords.some((r) => r.argv[1] === "report-agent"),
            "SIGHUP run must have reported state first",
        );
        assert.equal(
            hupRecords.filter((r) => r.argv[1] === "release-agent").length,
            0,
            "SIGHUP must NOT send release-agent",
        );
    } finally {
        mock.server.close();
    }
});
