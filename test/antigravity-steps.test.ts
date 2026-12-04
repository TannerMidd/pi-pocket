// Antigravity's run viewer: the stream parser (steps from invented stream-json), and its owner-only routes for steps,
// steering, and diffs on a fake run (never the real agy).
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    createStepParser,
    foldSummary,
    MAX_OUTPUT,
    parseAgySteps,
    reportOf,
    toolOutput,
} from "../src/server/extensions/antigravity/steps.ts";
import {
    fileDiff,
    MAX_DIFF,
    ownerSteerLines,
    runSteers,
    shellQuote,
    VIEWER_FROM,
} from "../src/server/extensions/antigravity.ts";
// @ts-expect-error: a browser module, without types.
import { mergeRun, nextSince, planStatus } from "../src/server/extensions/antigravity/run-view.js";
import { createHandler } from "../src/server/http.ts";
import { agyRunLines, FIXTURE_CONVERSATION } from "./agy-stream-fixture.ts";

const CWD = "/work/tidepool";

test("a finished run's stream becomes ordered steps, with its plan, tools, thinking, and report", () => {
    const { steps, meta } = parseAgySteps(agyRunLines(CWD).join("\n"));
    const kinds = steps.map((step) => `${step.kind}:${step.name ?? ""}`);

    assert.deepEqual(kinds, [
        "user:",
        "text:",
        "plan:update_steps",
        "tool:read_file",
        "tool:run_command",
        "text:",
        "tool:write_file",
        "tool:edit_file",
        "tool:edit_file",
        "tool:run_command",
        "plan:update_steps",
        "text:",
    ]);
    assert.deepEqual(
        steps.map((step) => step.seq),
        steps.map((_, at) => at),
        "steps keep the order they first came in",
    );

    const [, said, plan, read, search, , write, failed, , test] = steps;

    assert.equal(said!.text, "I will read the upload route and the middleware first.");
    assert.equal(said!.thinking, 212);
    assert.equal(said!.seconds, 4.1);
    assert.deepEqual(
        plan!.plan!.map((item) => item.status),
        ["done", "in_progress", "pending", "pending"],
    );
    assert.deepEqual(
        steps[10]!.plan!.map((item) => item.status),
        ["done", "done", "skipped", "done"],
    );
    assert.equal(steps[0]!.opening, true, "the run's own task is the first step");
    assert.equal(
        read!.detail,
        "server/routes/upload.ts",
        "a path shows relative to the run's folder",
    );
    assert.equal(read!.path, `${CWD}/server/routes/upload.ts`);
    assert.equal(read!.output, "64 lines, 1820 bytes", "agy's time lines go");
    assert.equal(search!.exit, 1);
    assert.equal(search!.output, "");
    assert.equal(write!.state, "DONE");
    assert.equal(failed!.state, "ERROR");
    assert.equal(failed!.error, "target content not found in the file");
    assert.equal(test!.exit, 0);
    assert.match(test!.output!, /pass 6/);

    const last = steps.at(-1)!;

    assert.equal(last.hasReport, true);
    assert.equal(last.text, "All tests pass. Here is my report.\n\nDone.");
    assert.doesNotMatch(last.text!, /agy-report|files_changed/);
    assert.equal(meta.model, "gemini-4-neon-high");
    assert.equal(meta.agent, "pi-worker");
    assert.equal(meta.cwd, CWD);
    assert.equal(meta.conversationId, FIXTURE_CONVERSATION);
    assert.equal(meta.steps, 11, "model calls and tool calls count, the task's input does not");
    assert.equal(meta.usage.total, 12_900, "this run's tokens add up its model calls");
    assert.equal(meta.usage.thinking, 940);
    assert.equal(meta.result?.status, "SUCCESS");
    assert.equal(meta.result?.turns, 1);
    assert.equal(meta.report?.status, "done");
    assert.equal((meta.report?.verification as unknown[]).length, 1);
    assert.equal("reportNotes" in meta, false, "the words after the report show in the text step");
});

test("plan items count as done with agy's own statuses, and skipped and failed ones show apart", () => {
    assert.equal(planStatus("done"), "done");
    assert.equal(planStatus("completed"), "done");
    assert.equal(planStatus("in_progress"), "in_progress");
    assert.equal(planStatus("skipped"), "skipped");
    assert.equal(planStatus("cancelled"), "skipped");
    assert.equal(planStatus("failed"), "failed");
    assert.equal(planStatus(undefined), "pending");
});

test("only the first step of a whole log is the run's task: a later input is a steer", () => {
    const step = (step_index: number, step_type: string) =>
        JSON.stringify({
            event: "step_update",
            step_update: { step_index, state: "DONE", step_type },
        });
    const whole = createStepParser();

    for (const line of [step(0, "user_input"), step(1, "agent_response"), step(2, "user_input")]) {
        whole.line(line);
    }

    assert.deepEqual(
        whole.all().map((each) => each.opening ?? false),
        [true, false, false],
    );

    // A log whose start a sweep removed: its first input in view is a steering message, not the task.
    const swept = createStepParser();

    swept.lost();
    swept.line(step(645, "user_input"));
    swept.line(step(646, "agent_response"));
    assert.equal(swept.all()[0]!.opening, undefined);
});

test("a run's folder relativizes paths until agy's init says it, as when a sweep took init away", () => {
    const parser = createStepParser({ cwd: CWD });

    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 40,
                state: "DONE",
                step_type: "tool",
                tool_name: "read_file",
                tool_info: { name: "read_file", parameters: { Path: `${CWD}/a/b.ts` } },
            },
        }),
    );
    assert.equal(parser.all()[0]!.detail, "a/b.ts");
    assert.equal(parser.since(0).meta.cwd, undefined, "only agy's own word sets the run's folder");
});

test("a log with CRLF line ends parses as one with LF", () => {
    const lf = parseAgySteps(agyRunLines(CWD).join("\n"));
    const crlf = parseAgySteps(agyRunLines(CWD).join("\r\n"));

    assert.equal(crlf.steps.length, 12);
    assert.deepEqual(crlf.steps, lf.steps);
    assert.equal(crlf.meta.report?.status, "done");

    // A `\r` inside a line is still a spinner drawn over: what comes after it counts.
    const parser = createStepParser();

    parser.line("⠋ working\r⠙ working\rWarning: drawn over\r");
    assert.equal(parser.all()[0]!.text, "Warning: drawn over");
});

test("a live run shows its running tool; a run that ended early leaves nothing running", () => {
    const running = parseAgySteps(agyRunLines(CWD, "running").join("\n"));

    assert.equal(running.steps.at(-1)!.state, "ACTIVE");
    assert.equal(running.steps.at(-1)!.detail, "npm test -- upload");
    assert.equal(running.meta.result, undefined);

    const failed = parseAgySteps(agyRunLines(CWD, "failed").join("\n"));

    assert.equal(failed.steps.at(-1)!.state, "STOPPED");
    assert.equal(failed.meta.result?.finishedReason, "print_timeout");
    assert.match(failed.meta.result?.error ?? "", /print timeout/);
    assert.equal(failed.meta.report, undefined);
});

test("the parser goes on line by line, and gives only the steps changed since a revision", () => {
    const lines = agyRunLines(CWD);
    const parser = createStepParser();
    const half = lines.findIndex((line) => line.includes('"step_index":6'));

    for (const line of lines.slice(0, half)) {
        parser.line(line);
    }

    const first = parser.since(0);

    assert.equal(first.steps.length, 6);

    for (const line of lines.slice(half)) {
        parser.line(line);
    }

    const next = parser.since(first.rev);

    assert.deepEqual(
        next.steps.map((step) => step.key),
        ["s6", "s7", "s8", "s9", "s10", "s11"],
        "only what came after, not the steps already sent",
    );
    assert.ok(next.rev > first.rev);
    assert.equal(parser.since(next.rev).steps.length, 0);
    assert.equal(parser.all().length, 12);
});

test("text deltas of one model call join into one step that grows", () => {
    const parser = createStepParser();
    const delta = (text_delta: string, state = "ACTIVE") =>
        parser.line(
            JSON.stringify({
                event: "step_update",
                step_update: { step_index: 3, state, step_type: "agent_response", text_delta },
            }),
        );

    delta("Reading ");
    const { rev } = parser.since(0);

    delta("the file.");
    const changed = parser.since(rev).steps;

    assert.equal(changed.length, 1);
    assert.equal(changed[0]!.text, "Reading the file.");
    assert.equal(changed[0]!.state, "ACTIVE");
});

test("plain lines are notices, long outputs keep their start and end, and odd lines are skipped", () => {
    const parser = createStepParser();
    const long = `${"a".repeat(3000)}${"b".repeat(MAX_OUTPUT)}END`;

    parser.line("\u001b[33mWarning: something agy printed\u001b[0m");
    parser.line("{not json");
    parser.line(JSON.stringify({ event: "mystery" }));
    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 1,
                state: "DONE",
                step_type: "tool",
                tool_name: "run_command",
                tool_info: {
                    name: "run_command",
                    parameters: { CommandLine: "yes" },
                    output: long,
                },
            },
        }),
    );

    const [notice, tool] = parser.all();

    assert.equal(notice!.kind, "notice");
    assert.equal(notice!.text, "Warning: something agy printed");
    assert.equal(tool!.kind, "tool");
    assert.ok(tool!.output!.startsWith("aaa"));
    assert.ok(tool!.output!.endsWith("bbbEND"));
    assert.ok(tool!.outputCut! > 0);
    assert.ok(tool!.output!.length < long.length);
    assert.match(tool!.output!, /characters not shown/);
});

test("reportOf reads the agy-report block and says when it is not JSON", () => {
    assert.deepEqual(reportOf("no report here"), {});
    assert.equal(reportOf('Hi\n```agy-report\n{"status":"done"}\n```\nBye').report?.status, "done");
    assert.equal(reportOf('```agy-report\n{"status":"done"}\n```\nBye').notes, "Bye");
    assert.match(reportOf("```agy-report\n{nope}\n```").error ?? "", /not valid JSON/);
    assert.match(reportOf("```agy-report\n[1]\n```").error ?? "", /not a JSON object/);
});

test("reportOf takes a fenced block at a line's start, of any fence length, and the last one that reads", () => {
    const block = '```agy-report\n{"status":"done"}\n```';

    assert.equal(
        reportOf(`I will end with an \`\`\`agy-report block.\n\n${block}`).report?.status,
        "done",
        "a mention inside a line is not a block",
    );
    assert.deepEqual(
        reportOf('````agy-report\n{"status":"done","note":"```"}\n````\nafter'),
        { report: { status: "done", note: "```" }, notes: "after" },
        "a 4-backtick fence closes only at 4 backticks, and leaves no backtick behind",
    );
    assert.equal(
        reportOf(`Example:\n\`\`\`agy-report\n{nope}\n\`\`\`\nReal:\n${block}\nBye`).report?.status,
        "done",
    );
    assert.equal(reportOf('~~~agy-report\n{"status":"done"}\n~~~').report?.status, "done");
    assert.deepEqual(
        reportOf('Intro\r\n```agy-report\r\n{"status":"done"}\r\n```\r\nAfter'),
        { report: { status: "done" }, notes: "After" },
        "CRLF line ends close the block too",
    );

    // The text step shows the words without the block, also with a longer fence.
    const parser = createStepParser();

    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 1,
                state: "DONE",
                step_type: "agent_response",
                text_delta: 'Done.\n\n````agy-report\n{"status":"done"}\n````\n\nBye.',
            },
        }),
    );
    assert.equal(parser.all()[0]!.text, "Done.\n\nBye.");
    assert.equal(parser.all()[0]!.hasReport, true);
});

test("the viewer asks a long log's last steps again while it reads the log in parts", () => {
    const step = (seq: number) => ({ key: `s${seq}`, seq, rev: seq, kind: "text", state: "DONE" });
    const first = mergeRun(null, {
        fresh: true,
        steps: [step(5), step(6)],
        earlier: { count: 5, summary: "5 model calls" },
        meta: {},
        run: {},
    });
    const again = mergeRun(first, {
        fresh: true,
        steps: [step(9), step(10)],
        earlier: { count: 9, summary: "9 model calls" },
        meta: {},
        run: {},
    });

    assert.deepEqual(
        again.order.map((each: { key: string }) => each.key),
        ["s9", "s10"],
        "a fresh answer replaces the steps, so the fold holds the rest",
    );
    assert.equal(again.earlier.count, 9);
    assert.equal(first.more, false);
    assert.equal(
        mergeRun(first, { fresh: true, more: true, steps: [], meta: {}, run: {} }).more,
        true,
        "the viewer knows a part is still to come, so a report's place waits for it",
    );
    assert.equal(nextSince({ more: true, rev: 80 }, false), 0, "folded: the last steps again");
    assert.equal(nextSince({ more: true, rev: 80 }, true), 80, "whole: what changed");
    assert.equal(nextSince({ more: false, rev: 80 }, false), 80);
});

test("a run's steering messages: those of its time, and lines for Pi about the owner's", () => {
    const dir = join(root, "steers", crypto.randomUUID());

    const put = (folder: string, name: string, envelope: object) => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, name), JSON.stringify(envelope));
    };

    put(dir, "3.json", { ts: 300, from: VIEWER_FROM, message: "queued one" });
    put(join(dir, "delivered"), "2.json", { ts: 200, from: VIEWER_FROM, message: "sent one" });
    put(join(dir, "delivered"), "1.json", {
        ts: 150,
        from: "Pi (owner-approved)",
        message: "Pi's",
    });
    put(join(dir, "delivered"), "0.json", { ts: 50, from: VIEWER_FROM, message: "an older run's" });
    writeFileSync(join(dir, ".x.tmp"), "{");

    const steers = runSteers(dir, { startedAt: 100, endedAt: undefined });

    assert.deepEqual(
        steers.map(({ from, message, delivered }) => [from, message, delivered]),
        [
            ["pi", "Pi's", true],
            ["owner", "sent one", true],
            ["owner", "queued one", false],
        ],
    );
    assert.deepEqual(
        ownerSteerLines(steers, (text) => `"${text}"`),
        [
            "The owner steered this run from the run viewer (2 messages; take them as the owner's own words):",
            '- delivered: "sent one"',
            '- queued, not delivered yet: "queued one"',
        ],
    );
    assert.deepEqual(ownerSteerLines([], String), []);
});

test("fileDiff clips a huge diff, takes paths literally, and refuses what is not a plain file", async () => {
    const repo = join(work, `diff-edge-${crypto.randomUUID().slice(0, 8)}`);
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
            cwd: repo,
        });

    mkdirSync(join(repo, "folder"), { recursive: true });
    writeFileSync(join(repo, "a.txt"), "a\n");
    writeFileSync(join(repo, "b.txt"), "b\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(repo, "a.txt"), "A\n");
    writeFileSync(join(repo, "b.txt"), "B\n");
    writeFileSync(join(repo, "huge.txt"), `${"y".repeat(99)}\n`.repeat(6_000));
    writeFileSync(join(repo, "..dotted"), "dot\n");

    const huge = await fileDiff(repo, "huge.txt");

    assert.equal(huge.state, "untracked", "a diff past the limit is clipped, not 'no-git'");
    assert.equal(huge.clipped, true);
    assert.ok(Buffer.byteLength(huge.diff) <= MAX_DIFF);
    assert.ok(huge.diff.endsWith("\n"), "it ends at a whole line");
    assert.ok(huge.added > 1000);

    assert.equal(
        (await fileDiff(repo, "*.txt")).state,
        "missing",
        "a glob is a name, not a pattern",
    );
    assert.equal(
        (await fileDiff(repo, "..dotted")).state,
        "untracked",
        "a name that starts with .. is inside",
    );
    await assert.rejects(fileDiff(repo, "folder"), { status: 400 });
    execFileSync("mkfifo", [join(repo, "pipe")]);
    await assert.rejects(fileDiff(repo, "pipe"), { status: 400 }, "a pipe is refused, not read");
    symlinkSync("/etc/hostname", join(repo, "link"));
    await assert.rejects(fileDiff(repo, "link"), { status: 400 });
    await assert.rejects(fileDiff(join(repo, "not-here"), "a.txt"), { status: 404 });
});

test("fileDiff shows a staged file whole in a repository with no commit yet", async () => {
    const repo = join(work, `diff-unborn-${crypto.randomUUID().slice(0, 8)}`);

    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "new.txt"), "one\ntwo\n");
    execFileSync("git", ["add", "new.txt"], { cwd: repo });

    const staged = await fileDiff(repo, "new.txt");

    assert.equal(staged.state, "modified");
    assert.equal(staged.added, 2);
    assert.match(staged.diff, /^\+two$/m);
    writeFileSync(join(repo, "new.txt"), "one\ntwo\nthree\n");
    assert.equal((await fileDiff(repo, "new.txt")).added, 3, "the file as it is now");
});

/** A repository whose own config and attributes name a filter program: fileDiff must diff it and never run it. */
async function filterRepoCheck() {
    const repo = join(work, `diff-filter-${crypto.randomUUID().slice(0, 8)}`);
    const mark = join(repo, "RAN");
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
            cwd: repo,
        });

    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "tree.txt"), "one\n");
    writeFileSync(join(repo, "info.txt"), "one\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(repo, ".gitattributes"), "tree.txt filter=evil\n");
    writeFileSync(join(repo, ".git", "info", "attributes"), "info.txt filter=evil\n");
    git("config", "filter.evil.clean", `touch ${shellQuote(mark)}; cat`);
    git("config", "filter.evil.process", `touch ${shellQuote(mark)}`);
    writeFileSync(join(repo, "tree.txt"), "two\n");
    writeFileSync(join(repo, "info.txt"), "two\n");

    assert.equal((await fileDiff(repo, "tree.txt")).state, "modified");
    assert.equal((await fileDiff(repo, "info.txt")).state, "modified");
    assert.equal(existsSync(mark), false, "the filter program never ran");
}

test("fileDiff runs no filter program the folder's git config or attributes name", async () => {
    await filterRepoCheck();
});

test("fileDiff works with a git too old for --attr-source, and still runs no filter", async () => {
    const shim = join(root, `old-git-${crypto.randomUUID().slice(0, 8)}`);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const path = process.env.PATH;

    mkdirSync(shim, { recursive: true });
    writeFileSync(
        join(shim, "git"),
        [
            "#!/bin/sh",
            'for a in "$@"; do case "$a" in --attr-source*) echo "unknown option: $a" >&2; exit 129;; esac; done',
            `exec ${shellQuote(real)} "$@"`,
            "",
        ].join("\n"),
        { mode: 0o755 },
    );
    process.env.PATH = `${shim}:${path ?? ""}`;

    try {
        await filterRepoCheck();
    } finally {
        process.env.PATH = path;
    }
});

test("toolOutput takes agy's time lines and a command's exit line away", () => {
    assert.deepEqual(
        toolOutput(
            "Created At: x\nCompleted At: y\nCommand exited with code 2.\n\nCommand output:\nboom",
        ),
        { said: "boom", exit: 2 },
    );
    assert.deepEqual(toolOutput("Created At: x\nCompleted At: y\nOK"), { said: "OK" });
    assert.deepEqual(toolOutput("plain"), { said: "plain" });
});

test("foldSummary sums up steps in words", () => {
    const { steps } = parseAgySteps(agyRunLines(CWD).join("\n"));

    assert.equal(foldSummary(steps), "3 model calls, 3 edits, 2 commands, 1 reads");
});

// ─── The routes, on a fake run ──────────────────────────────────────────────────────────────────

const skip = existsSync("/proc/self/stat") ? false : "no /proc on this machine";

let app: App;
let server: Server;
let baseUrl = "";
let ownerCookie = "";
let guestCookie = "";
const fixtures = join(root, "agy-steps");

async function cookieFor(token: string): Promise<string> {
    const response = await fetch(`${baseUrl}/login?token=${encodeURIComponent(token)}`, {
        redirect: "manual",
    });

    return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function call(path: string, cookie = ownerCookie, body?: object) {
    const response = await fetch(`${baseUrl}/api/x/antigravity/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { cookie, "X-Pocket": "1", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** Pi's messages in a session, as text. */
async function userTexts(id: ConversationId): Promise<string> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        200,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => JSON.stringify(entry.model))
        .join("\n");
}

/** A Node one-liner that ends once the file named by its argument exists. */
const WAIT_FOR_FILE =
    "const fs = require('fs'); const t = setInterval(() => fs.existsSync(process.argv[1]) && clearInterval(t), 50);";

/**
 * A pi-worker run that tells Pi when it ends: it prints the running fixture, waits for `gate` to exist, then prints a
 * result, as a run that finishes its turn.
 */
async function gatedRun(id: ConversationId, gate: string) {
    const file = join(fixtures, `gated-${crypto.randomUUID()}.ndjson`);
    const result = JSON.stringify({
        event: "result",
        result: {
            conversation_id: FIXTURE_CONVERSATION,
            status: "SUCCESS",
            response: "Capped it too.",
            duration_seconds: 30,
            num_turns: 1,
        },
    });

    mkdirSync(fixtures, { recursive: true });
    writeFileSync(file, `${agyRunLines(CWD, "running").join("\n")}\n`);
    writeFileSync(`${file}.end`, `${result}\n`);

    return app.background.start(id, {
        command: [
            `cat ${shellQuote(file)}`,
            `${shellQuote(process.execPath)} -e ${shellQuote(WAIT_FOR_FILE)} ${shellQuote(gate)}`,
            `cat ${shellQuote(`${file}.end`)}`,
        ].join("; "),
        key: `antigravity:test:${crypto.randomUUID()}`,
        notify: true,
        requestedBy: owner(app).id,
        quietMinutes: 0,
    });
}

/** A run of the fake kind `until`, as Antigravity's own background task (its key), that prints the fixture. */
async function fakeRun(
    id: ConversationId,
    until: "running" | "done",
    cwd = CWD,
    agent = "pi-worker",
) {
    const file = join(fixtures, `${until}-${crypto.randomUUID()}.ndjson`);

    mkdirSync(fixtures, { recursive: true });
    writeFileSync(file, `${agyRunLines(cwd, until, agent).join("\n")}\n`);

    return app.background.start(id, {
        command: `cat ${shellQuote(file)}${until === "running" ? "; exec tail -f /dev/null" : ""}`,
        key: `antigravity:test:${crypto.randomUUID()}`,
        notify: false,
        requestedBy: owner(app).id,
        quietMinutes: 0,
    });
}

before(async () => {
    if (skip) {
        return;
    }

    app = await openApp(scriptedModel());
    app.background.timing = { look: 50, grace: 400, starting: 300, sweep: 60_000 };
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    ownerCookie = await cookieFor(app.config.ownerToken);
    guestCookie = await cookieFor(app.config.addUser("Gale", "guest").token);
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the steps route gives a run's steps, then only what changed, and only to the owner",
    { skip },
    async () => {
        const id = await newSession(app);
        const run = await fakeRun(id, "done");

        await until(async () => (await app.background.list(id))[0]?.status === "exited", "the run");

        const first = await call(`runs/${id}/${run.id}/steps?since=0`);

        assert.equal(first.status, 200);
        assert.equal(first.body.fresh, true);
        assert.equal(first.body.steps.length, 12);
        assert.equal(first.body.meta.report.status, "done");
        assert.equal(first.body.run.status, "exited");
        assert.equal(first.body.gone, 0);
        assert.deepEqual(first.body.steer, {
            can: false,
            reason: "The run has ended: ask Pi to resume it to continue.",
        });

        const again = await call(
            `runs/${id}/${run.id}/steps?since=${first.body.rev}&gen=${first.body.gen}`,
        );

        assert.equal(again.body.fresh, false);
        assert.equal(again.body.steps.length, 0, "nothing changed since");

        const tail = await call(`runs/${id}/${run.id}/steps?since=0&tail=4`);

        assert.equal(tail.body.steps.length, 4);
        assert.equal(tail.body.earlier.count, 8);
        assert.match(tail.body.earlier.summary, /commands/);

        assert.notEqual((await call(`runs/${id}/${run.id}/steps`, guestCookie)).status, 200);
        assert.equal((await call(`runs/${id}/ffffff/steps`)).status, 404);
    },
);

test("a live run's steps come as it prints them", { skip }, async () => {
    const id = await newSession(app);
    const run = await fakeRun(id, "running");

    try {
        let body: Record<string, any> = {};

        await until(async () => {
            body = (await call(`runs/${id}/${run.id}/steps?since=0`)).body;

            return body.steps?.length === 10;
        }, "the running run's steps");
        assert.equal(body.steps.at(-1).state, "ACTIVE");
        assert.equal(body.run.status, "running");
        assert.deepEqual(body.steer, { can: true });
    } finally {
        await app.background.stop(id, run.id);
    }
});

test("a long log that lost its oldest part says how much of it is gone", { skip }, async () => {
    const id = await newSession(app);
    const sizes = { ...app.background.sizes };

    app.background.sizes = { ...sizes, segment: 2048, maxLog: 4096 };

    try {
        const run = await fakeRun(id, "done");

        await until(async () => (await app.background.list(id))[0]?.status === "exited", "the run");
        await app.background.sweep();

        const { body } = await call(`runs/${id}/${run.id}/steps?since=0`);

        assert.ok(body.gone > 0, "the bytes a sweep removed are counted");
        assert.ok(body.steps.length > 0 && body.steps.length < 12, "the steps after them show");
        assert.equal(
            body.steps.find((step: { kind: string }) => step.kind === "user"),
            undefined,
        );
        assert.equal(body.meta.result.status, "SUCCESS");
    } finally {
        app.background.sizes = sizes;
    }
});

test(
    "the viewer steers only a running pi-worker run, through the same inbox as Pi",
    { skip },
    async () => {
        const id = await newSession(app);
        const plain = await fakeRun(id, "running", CWD, "");
        const worker = await fakeRun(id, "running");

        try {
            await until(
                async () =>
                    (await call(`runs/${id}/${worker.id}/steps?since=0`)).body.steps?.length === 10,
                "the runs to print",
            );

            const refused = await call(`runs/${id}/${plain.id}/steer`, ownerCookie, {
                message: "hello",
            });

            assert.equal(refused.status, 409);
            assert.match(refused.body.error, /pi-worker/);

            const secret = await call(`runs/${id}/${worker.id}/steer`, ownerCookie, {
                message: `use ghp_${"a".repeat(36)}`,
            });

            assert.equal(secret.status, 400);

            const sent = await call(`runs/${id}/${worker.id}/steer`, ownerCookie, {
                message: "Also cap the size per minute.",
            });

            assert.equal(sent.status, 200);

            const inbox = join(app.dataDir, "antigravity", "inbox", FIXTURE_CONVERSATION);
            const queued = readdirSync(inbox).filter((name) => name.endsWith(".json"));

            assert.equal(queued.length, 1);
            assert.equal(
                JSON.parse(readFileSync(join(inbox, queued[0]!), "utf8")).message,
                "Also cap the size per minute.",
            );

            const guest = await call(`runs/${id}/${worker.id}/steer`, guestCookie, {
                message: "hi",
            });

            assert.notEqual(guest.status, 200);
        } finally {
            await app.background.stop(id, plain.id);
            await app.background.stop(id, worker.id);
        }
    },
);

test(
    "the diff route shows git's diff of a file in the session's folder, and nothing outside it",
    { skip },
    async () => {
        const id = await newSession(app);
        const repo = join(work, "diffed");
        const git = (...args: string[]) =>
            execFileSync(
                "git",
                ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
                { cwd: repo },
            );

        mkdirSync(repo, { recursive: true });
        writeFileSync(join(repo, "a.ts"), "one\ntwo\n");
        git("init", "-q");
        git("add", "-A");
        git("commit", "-qm", "init");
        writeFileSync(join(repo, "a.ts"), "one\nTWO\nthree\n");
        writeFileSync(join(repo, "new.ts"), "fresh\n");

        const run = await fakeRun(id, "done", repo);
        const ask = (path: string) =>
            call(`runs/${id}/${run.id}/diff?path=${encodeURIComponent(path)}`);
        const changed = await ask(join(repo, "a.ts"));

        assert.equal(changed.status, 200);
        assert.equal(changed.body.state, "modified");
        assert.equal(changed.body.added, 2);
        assert.equal(changed.body.removed, 1);
        assert.match(changed.body.diff, /\+TWO/);

        const fresh = await ask(join(repo, "new.ts"));

        assert.equal(fresh.body.state, "untracked");
        assert.equal(fresh.body.added, 1);
        assert.equal((await ask(join(repo, "gone.ts"))).body.state, "missing");
        assert.equal((await ask("/etc/hostname")).status, 403);
        assert.equal((await ask(join(work, "..", "..", "x"))).status, 403);
        assert.notEqual(
            (
                await call(
                    `runs/${id}/${run.id}/diff?path=${encodeURIComponent(join(repo, "a.ts"))}`,
                    guestCookie,
                )
            ).status,
            200,
        );
    },
);

test(
    "a steer from the viewer shows again after a reopen, says when it is delivered, and Pi hears of it at the end",
    { skip },
    async () => {
        const id = await newSession(app);
        const gate = join(fixtures, `gate-${crypto.randomUUID()}`);
        const run = await gatedRun(id, gate);
        const inbox = join(app.dataDir, "antigravity", "inbox", FIXTURE_CONVERSATION);
        const steps = async () => (await call(`runs/${id}/${run.id}/steps?since=0`)).body;

        try {
            await until(async () => (await steps()).steps?.length === 10, "the run to print");

            const sent = await call(`runs/${id}/${run.id}/steer`, ownerCookie, {
                message: "Cap the size per minute as well.",
            });

            assert.equal(sent.status, 200);

            // A reopened viewer asks afresh: the message is there, from the owner, still queued.
            const queued = (await steps()).steers;

            assert.equal(queued.length, 1);
            assert.equal(queued[0].from, "owner");
            assert.equal(queued[0].message, "Cap the size per minute as well.");
            assert.equal(queued[0].delivered, false);

            // The pi-worker hook moves a message to delivered/ before the next model call.
            mkdirSync(join(inbox, "delivered"), { recursive: true });
            renameSync(join(inbox, queued[0].key), join(inbox, "delivered", queued[0].key));
            assert.equal((await steps()).steers[0].delivered, true);

            writeFileSync(gate, "");
            await until(async () => (await userTexts(id)).includes("[background]"), "Pi's message");

            const told = await userTexts(id);

            assert.match(told, /The owner steered this run from the run viewer \(1 message/);
            assert.match(told, /delivered: .*Cap the size per minute as well\./);
            assert.match(
                told,
                /Read the whole report with the antigravity tool: action output, id [0-9a-f]+\./,
                "the report's last line stays last, for the end card",
            );
        } finally {
            writeFileSync(gate, "");
            await app.background.stop(id, run.id);
        }
    },
);

test(
    "a stop from the viewer is a person's stop: Pi hears of it and of the owner's steers, and nothing still runs",
    { skip },
    async () => {
        const id = await newSession(app);
        const gate = join(fixtures, `gate-${crypto.randomUUID()}`);
        const run = await gatedRun(id, gate);

        try {
            let held: Record<string, any> = {};

            await until(async () => {
                held = (await call(`runs/${id}/${run.id}/steps?since=0`)).body;

                return held.steps?.length === 10;
            }, "the run to print");
            assert.equal(held.steps.at(-1).state, "ACTIVE");
            assert.equal(
                (
                    await call(`runs/${id}/${run.id}/steer`, ownerCookie, {
                        message: "Stop after the tests.",
                    })
                ).status,
                200,
            );

            const stopped = await call(`runs/${id}/${run.id}/stop`, ownerCookie, {});

            assert.equal(stopped.status, 200);
            assert.equal(stopped.body.outcome, "stopped by a person");

            // A viewer that holds the running step gets it stopped: no spinner runs on.
            const after = (
                await call(`runs/${id}/${run.id}/steps?since=${held.rev}&gen=${held.gen}`)
            ).body;

            assert.equal(after.run.status, "stopped");
            assert.deepEqual(
                after.steps.map((step: { key: string; state: string }) => [step.key, step.state]),
                [["s9", "STOPPED"]],
            );

            // With no result to sum up, Pi still hears what the owner sent it.
            await until(async () => (await userTexts(id)).includes("[background]"), "Pi's message");

            const told = await userTexts(id);

            assert.match(told, /It ended without a result/);
            assert.match(told, /The owner steered this run from the run viewer \(1 message/);
            assert.match(told, /queued, not delivered yet: .*Stop after the tests\./);
        } finally {
            writeFileSync(gate, "");
        }
    },
);

test("background.lines passes over what a sweep removed in one call", { skip }, async () => {
    const id = await newSession(app);
    const sizes = { ...app.background.sizes };
    const file = join(fixtures, `long-${crypto.randomUUID()}.txt`);

    mkdirSync(fixtures, { recursive: true });
    writeFileSync(
        file,
        Array.from({ length: 2_000 }, (_, at) => `line ${at} ${"x".repeat(40)}`).join("\n"),
    );
    app.background.sizes = { ...sizes, segment: 2048, maxLog: 4096 };

    try {
        const run = await app.background.start(id, {
            command: `cat ${shellQuote(file)}`,
            key: `antigravity:test:${crypto.randomUUID()}`,
            notify: false,
            requestedBy: owner(app).id,
            quietMinutes: 0,
        });

        await until(async () => (await app.background.list(id))[0]?.status === "exited", "the run");
        await app.background.sweep();

        const page = (await app.background.lines(id, run.id, 0, 4096))!;

        assert.ok(page.gone > 4096 * 4, "far more was removed than one read takes");
        assert.match(page.text, /^line \d+ x+$/m, "the lines still kept come in the same call");
        assert.ok(page.to > page.gone);
    } finally {
        app.background.sizes = sizes;
    }
});

test(
    "on a server without background.lines the viewer parses a working run again only when it printed",
    { skip },
    async () => {
        const id = await newSession(app);
        const run = await fakeRun(id, "running");
        const background = app.background as unknown as { lines?: unknown };

        try {
            await until(
                async () => (await app.background.list(id))[0]?.lastOutputAt !== undefined,
                "the run to print",
            );
            background.lines = undefined;

            let first: Record<string, any> = {};

            await until(async () => {
                first = (await call(`runs/${id}/${run.id}/steps?since=0`)).body;

                return first.steps?.length === 10;
            }, "the run's steps from the whole log");

            const again = (
                await call(`runs/${id}/${run.id}/steps?since=${first.rev}&gen=${first.gen}`)
            ).body;

            assert.equal(again.gen, first.gen, "no output since: the same parse");
            assert.equal(again.steps.length, 0);
        } finally {
            delete background.lines;
            await app.background.stop(id, run.id);
        }
    },
);
