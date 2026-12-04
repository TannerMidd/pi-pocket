// Antigravity's run viewer: the stream parser (steps from invented stream-json), and its owner-only routes for steps,
// steering, and diffs on a fake run (never the real agy).
import {
    type App,
    cleanUp,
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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { shellQuote } from "../src/server/extensions/antigravity.ts";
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
        ["completed", "in_progress", "pending", "pending"],
    );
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
    assert.equal(meta.reportNotes, "Done.");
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
