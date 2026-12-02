#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PI_WORKER = join(HERE, "pi-worker");
const PATCH_JSON = join(PI_WORKER, "patch-json.mjs");
const SCHEMA_FILE = join(PI_WORKER, "report.schema.json");

function runHook(scriptName, stdinPayload, envOverrides = {}) {
    const script = join(PI_WORKER, scriptName);
    const input = typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload);
    const env = { ...process.env };

    delete env.PI_POCKET_AGY_INBOX;

    for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) {
            delete env[k];
        } else {
            env[k] = v;
        }
    }

    const result = spawnSync(process.execPath, [script], {
        cwd: PI_WORKER,
        input,
        env,
        encoding: "utf8",
        timeout: 5000,
    });

    assert.equal(result.status, 0, `${scriptName} exited ${result.status}: ${result.stderr}`);

    const trimmed = result.stdout.trim();

    return trimmed === "" ? null : JSON.parse(trimmed);
}

function runPatchJson(args) {
    return spawnSync(process.execPath, [PATCH_JSON, ...args], {
        encoding: "utf8",
        timeout: 5000,
    });
}

const tests = [];

function test(name, fn) {
    tests.push({ name, fn });
}

const CID = "11111111-2222-3333-4444-555555555555";
const OTHER_CID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test("report.schema.json is valid JSON object schema with cost and next_check", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));

    assert.equal(schema.type, "object");
    assert.ok(schema.properties.cost);
    assert.ok(schema.properties.next_check);
    assert.ok(schema.required.includes("verification"));
    assert.ok(schema.required.includes("launch_requests"));
});

test("pi-worker/hooks.json is valid JSON referencing existing scripts", () => {
    const hooks = JSON.parse(readFileSync(join(PI_WORKER, "hooks.json"), "utf8"));

    assert.ok(hooks["pi-worker-steering"].PreInvocation.length === 1);
    assert.ok(hooks["pi-worker-steering"].Stop.length === 1);
    assert.ok(hooks["pi-worker-guards"].PreToolUse.length === 1);
    assert.ok(existsSync(join(PI_WORKER, "pre-invocation.mjs")));
    assert.ok(existsSync(join(PI_WORKER, "stop.mjs")));
    assert.ok(existsSync(join(PI_WORKER, "pre-tool-use.mjs")));
});

test("pre-invocation: no env var returns {}", () => {
    const out = runHook("pre-invocation.mjs", { conversationId: CID, invocationNum: 0 });

    assert.deepEqual(out, {});
});

test("pre-invocation: empty inbox returns {}", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-preinv-empty-"));

    try {
        const out = runHook(
            "pre-invocation.mjs",
            { conversationId: CID, invocationNum: 0 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(out, {});
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pre-invocation: delivers queued message from per-run dir, moves to delivered/, ignores .tmp", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-preinv-one-"));

    try {
        writeFileSync(join(dir, "0001.json.tmp"), JSON.stringify({ message: "half written" }));
        writeFileSync(
            join(dir, "0002.json"),
            JSON.stringify({ seq: 1, mode: "steer", message: "Switch to Colab A100." }),
        );

        const first = runHook(
            "pre-invocation.mjs",
            { conversationId: CID, invocationNum: 1 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.equal(first.injectSteps.length, 1);
        assert.match(
            first.injectSteps[0].userMessage,
            /\[Mid-run update from Pi \(owner-approved\)\]/,
        );
        assert.match(first.injectSteps[0].userMessage, /Switch to Colab A100\./);
        assert.equal(existsSync(join(dir, "0002.json")), false);
        assert.equal(existsSync(join(dir, "delivered", "0002.json")), true);
        assert.equal(existsSync(join(dir, "0001.json.tmp")), true);

        const second = runHook(
            "pre-invocation.mjs",
            { conversationId: CID, invocationNum: 2 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(second, {});
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pre-invocation: supports per-conversation subdir and wrap_up mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-preinv-conv-"));

    try {
        const convDir = join(dir, CID);

        mkdirSync(convDir, { recursive: true });
        writeFileSync(
            join(convDir, "0001.json"),
            JSON.stringify({ mode: "wrap_up", message: "Budget reached; stop cleanly." }),
        );

        // Other conversation should not consume CID's message.
        const other = runHook(
            "pre-invocation.mjs",
            { conversationId: OTHER_CID, invocationNum: 1 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(other, {});

        const out = runHook(
            "pre-invocation.mjs",
            { conversationId: CID, invocationNum: 1 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.equal(out.injectSteps.length, 1);
        assert.match(out.injectSteps[0].userMessage, /WRAP UP/);
        assert.match(out.injectSteps[0].userMessage, /Budget reached; stop cleanly\./);
        assert.equal(existsSync(join(convDir, "delivered", "0001.json")), true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pre-invocation: fails open ({}) on malformed stdin and corrupt inbox JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-preinv-err-"));

    try {
        writeFileSync(join(dir, "bad.json"), "{not valid json");
        const badStdin = runHook("pre-invocation.mjs", "<<<not json>>>", {
            PI_POCKET_AGY_INBOX: dir,
        });

        assert.deepEqual(badStdin, {});

        const badInbox = runHook(
            "pre-invocation.mjs",
            { conversationId: CID, invocationNum: 0 },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(badInbox, {});
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("stop: drains message once when continuationActive is false, skips when true", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-stop-"));

    try {
        writeFileSync(
            join(dir, "0001.json"),
            JSON.stringify({ mode: "steer", message: "Check milestone 3 before exit." }),
        );

        // When continuationActive is true, never loop or consume.
        const skipped = runHook(
            "stop.mjs",
            { conversationId: CID, continuationActive: true },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(skipped, {});
        assert.equal(existsSync(join(dir, "0001.json")), true);

        // When continuationActive is false, consume and continue.
        const cont = runHook(
            "stop.mjs",
            { conversationId: CID, continuationActive: false },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.equal(cont.decision, "continue");
        assert.match(cont.reason, /Check milestone 3 before exit\./);
        assert.equal(existsSync(join(dir, "delivered", "0001.json")), true);

        // Empty now.
        const done = runHook(
            "stop.mjs",
            { conversationId: CID, continuationActive: false },
            { PI_POCKET_AGY_INBOX: dir },
        );

        assert.deepEqual(done, {});
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pre-tool-use: denies wholesale write and shell overwrite on protected files, allows normal & patch-json", () => {
    const ws = mkdtempSync(join(tmpdir(), "agy-test-ptu-"));

    try {
        mkdirSync(join(ws, ".agents"), { recursive: true });
        mkdirSync(join(ws, "runs"), { recursive: true });
        writeFileSync(
            join(ws, ".agents", "protected-files.json"),
            JSON.stringify({ files: ["runs/milestones.json", "runs/*/dashboard.json"] }),
        );

        // Deny write_file on exact match
        const denyExact = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "write_file",
                args: { Path: join(ws, "runs", "milestones.json"), Overwrite: true },
            },
        });

        assert.equal(denyExact.decision, "deny");
        assert.match(denyExact.reason, /patch-json\.mjs/);

        // Deny write_to_file on glob match
        const denyGlob = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "write_to_file",
                args: { TargetFile: "runs/v2/dashboard.json" },
            },
        });

        assert.equal(denyGlob.decision, "deny");

        // Allow write_file on unprotected file (empty stdout passthrough)
        const allowNormal = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "write_file",
                args: { Path: join(ws, "runs", "notes.md") },
            },
        });

        assert.equal(allowNormal, null);

        // Deny shell redirection overwrite onto protected file
        const denyRedir = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "run_command",
                args: { CommandLine: "echo '{}' > runs/milestones.json" },
            },
        });

        assert.equal(denyRedir.decision, "deny");

        // Allow read & patch-json.mjs on protected file (empty stdout passthrough)
        const allowRead = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "run_command",
                args: { CommandLine: "cat runs/milestones.json" },
            },
        });

        assert.equal(allowRead, null);

        const allowPatch = runHook("pre-tool-use.mjs", {
            cwd: ws,
            workspacePaths: [ws],
            toolCall: {
                name: "run_command",
                args: {
                    CommandLine:
                        "node tools/agy-flow/assets/patch-json.mjs runs/milestones.json --set latest=3",
                },
            },
        });

        assert.equal(allowPatch, null);

        // Quoted targets, fd redirections, and a mention of patch-json.mjs do not escape the check.
        for (const cmd of [
            `echo '{}' | tee "runs/milestones.json"`,
            "echo '{}' | tee -a 'runs/milestones.json'",
            "echo '{}' > runs/milestones.json # use patch-json.mjs later",
            "python3 report.py 2> runs/milestones.json",
            "python3 report.py &> runs/milestones.json",
            'echo "{}" >"runs/milestones.json"',
            "cd runs && printf '{}' > milestones.json",
            "cd runs; cd ..; cd runs && echo x | tee milestones.json",
            "pushd runs && echo '{}' > milestones.json",
            'echo "{}" > "$OUT"',
            "cd \"$DIR\" && echo '{}' > milestones.json",
            "echo '{}' > runs/*.json",
        ]) {
            const res = runHook("pre-tool-use.mjs", {
                cwd: ws,
                workspacePaths: [ws],
                toolCall: { name: "run_command", args: { CommandLine: cmd } },
            });

            assert.equal(res?.decision, "deny", `Expected deny for: ${cmd}`);
        }

        // Text that only prints an example, and a redirection to another stream, pass through.
        for (const cmd of [
            'echo "write with: cat x > runs/milestones.json"',
            "python3 report.py >&2",
            "python3 report.py 2>&1 | tee runs/report.log",
            "cd runs && echo '{}' > notes.json",
            "(cd runs && make) && echo '{}' > milestones.json",
            "python3 report.py 2>/dev/null > /tmp/report.txt",
            "echo x > 'app/blog/[slug]/page.tsx'",
            'echo x | tee "app/[id]/route.ts"',
            "echo x > app/\\[slug\\]/page.tsx",
            "cd 'app/[slug]' && echo x > page.tsx",
        ]) {
            const res = runHook("pre-tool-use.mjs", {
                cwd: ws,
                workspacePaths: [ws],
                toolCall: { name: "run_command", args: { CommandLine: cmd } },
            });

            assert.equal(res, null, `Expected passthrough for: ${cmd}`);
        }
    } finally {
        rmSync(ws, { recursive: true, force: true });
    }
});

test("pre-tool-use: denies setsid, nohup ... &, and disown; allows quoted mentions", () => {
    const ws = mkdtempSync(join(tmpdir(), "agy-test-daemon-"));

    try {
        for (const cmd of [
            "setsid python3 train.py > train.log 2>&1 &",
            "cd /tmp && env FOO=1 setsid ./run.sh",
            "nohup python3 train.py > train.log 2>&1 &",
            "python3 train.py & disown",
            "/usr/bin/setsid python3 train.py",
            "/usr/bin/nohup python3 train.py &",
            "nohup python3 train.py | tee train.log &",
            "nohup python3 train.py 2>&1 | grep -v warn | tee train.log &",
            "exec /usr/bin/setsid -f ./run.sh",
        ]) {
            const res = runHook("pre-tool-use.mjs", {
                cwd: ws,
                toolCall: { name: "run_command", args: { CommandLine: cmd } },
            });

            assert.equal(res.decision, "deny", `Expected deny for: ${cmd}`);
            assert.match(res.reason, /launch_requests/);
        }

        for (const cmd of [
            'grep -n "setsid" src/server/background.ts',
            "echo 'do not use nohup or disown'",
            "python3 train.py --steps 3 # no setsid here",
            "nohup python3 train.py --steps 3",
            "nohup python3 train.py --steps 3 | tee smoke.log",
            "nohup python3 train.py --steps 3 | tee smoke.log; sleep 1 &",
        ]) {
            const res = runHook("pre-tool-use.mjs", {
                cwd: ws,
                toolCall: { name: "run_command", args: { CommandLine: cmd } },
            });

            assert.equal(res, null, `Expected passthrough (empty stdout) for: ${cmd}`);
        }
    } finally {
        rmSync(ws, { recursive: true, force: true });
    }
});

test("pre-tool-use: fails open (empty stdout passthrough) on malformed stdin", () => {
    const out = runHook("pre-tool-use.mjs", "not json");

    assert.equal(out, null);
});

test("patch-json: deep-merges, keeps unknown keys, validates --require, cleans lockfile", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-test-patch-"));

    try {
        const file = join(dir, "milestones.json");

        writeFileSync(
            file,
            JSON.stringify(
                {
                    dashboard: { title: "Hush", keepMe: true, columns: ["loss", "wer"] },
                    runs: { r1: { wer: 0.12, note: "baseline" } },
                    ownerMeta: "preserve-this",
                },
                null,
                2,
            ),
        );

        // Deep merge + --set + --set-string + --require
        const ok = runPatchJson([
            file,
            "--merge",
            '{"runs":{"r1":{"steps":500},"r2":{"wer":0.09}}}',
            "--set",
            "dashboard.updated=true",
            "--set-string",
            "latestRun=r2",
            "--require",
            "dashboard.keepMe",
            "--require",
            "ownerMeta",
        ]);

        assert.equal(ok.status, 0, ok.stderr);
        assert.equal(existsSync(`${file}.lock`), false);

        const updated = JSON.parse(readFileSync(file, "utf8"));

        assert.equal(updated.ownerMeta, "preserve-this");
        assert.equal(updated.dashboard.title, "Hush");
        assert.equal(updated.dashboard.keepMe, true);
        assert.deepEqual(updated.dashboard.columns, ["loss", "wer"]);
        assert.equal(updated.dashboard.updated, true);
        assert.equal(updated.runs.r1.wer, 0.12);
        assert.equal(updated.runs.r1.note, "baseline");
        assert.equal(updated.runs.r1.steps, 500);
        assert.equal(updated.runs.r2.wer, 0.09);
        assert.equal(updated.latestRun, "r2");

        // Missing required key fails without modifying file
        const beforeFail = readFileSync(file, "utf8");
        const failReq = runPatchJson([
            file,
            "--delete",
            "dashboard.keepMe",
            "--require",
            "dashboard.keepMe",
        ]);

        assert.notEqual(failReq.status, 0);
        assert.match(failReq.stderr, /Required key\(s\) missing/);
        assert.equal(readFileSync(file, "utf8"), beforeFail);
        assert.equal(existsSync(`${file}.lock`), false);

        // --create initializes new file
        const createdFile = join(dir, "sub", "new.json");
        const created = runPatchJson([createdFile, "--create", "--set", "ok=true"]);

        assert.equal(created.status, 0, created.stderr);
        assert.deepEqual(JSON.parse(readFileSync(createdFile, "utf8")), { ok: true });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

let passed = 0;

for (const entry of tests) {
    try {
        entry.fn();
        passed += 1;
        process.stdout.write(`PASS ${entry.name}\n`);
    } catch (error) {
        process.stderr.write(`FAIL ${entry.name}\n${error?.stack ?? error}\n`);
        process.exitCode = 1;
    }
}

process.stdout.write(`\n${passed}/${tests.length} tests passed.\n`);
