import {
    type App,
    cleanUp,
    context,
    loadTools,
    modelTexts,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import {
    appendFileSync,
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ChatDoc } from "../src/server/docs.ts";
import {
    AuditLog,
    type AuditRecord,
    MAX_AUDIT_LIMIT,
    MAX_AUDIT_SUBJECT_CHARS,
} from "../src/server/extensions/remote-machines/audit.ts";
import { createHandler } from "../src/server/http.ts";
import { findProcessesByMarker, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

after(async () => {
    await fixture?.stop();
    cleanUp();
});

async function openHttpApp(
    dataDir: string,
    model: ReturnType<typeof scriptedModel>,
): Promise<{
    app: App;
    server: Server;
    base: string;
    ownerToken: string;
    call: (
        token: string,
        path: string,
        options?: { method?: string; body?: unknown },
    ) => Promise<{ status: number; data: unknown }>;
    close: () => Promise<void>;
}> {
    const app = await openApp(model, dataDir);
    const ownerUser = owner(app);
    const ownerToken = app.config.ownerToken;
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    assert.ok(address !== null && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    await app.setExtensionEnabled(ownerUser, "remote-machines.ts", true);

    const call = async (
        token: string,
        path: string,
        options: { method?: string; body?: unknown } = {},
    ) => {
        const method = options.method ?? (options.body === undefined ? "GET" : "POST");
        const response = await fetch(`${base}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                ...(options.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response body.
        }

        return { status: response.status, data };
    };

    return {
        app,
        server,
        base,
        ownerToken,
        call,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        },
    };
}

/** Scripted model that turns `CALL:<tool>:<json>` prompts into a single tool call. */
function directiveModel(
    extra?: (text: string) => ReturnType<typeof fauxAssistantMessage> | undefined,
) {
    return scriptedModel((request) => {
        const last = request.messages.findLast((message) => message.role !== "system");

        if (last?.role === "toolResult") {
            return fauxAssistantMessage([fauxText("done")]);
        }

        if (last?.role === "user") {
            const text =
                typeof last.content === "string"
                    ? last.content
                    : last.content
                          .filter((block) => block.type === "text")
                          .map((block) => block.text)
                          .join("\n");
            const custom = extra?.(text);

            if (custom !== undefined) {
                return custom;
            }

            const helperTask = /<helper-task>\n([\s\S]*?)\n<\/helper-task>/.exec(text);
            const match = /CALL:([a-z_]+):([^\n]+)/.exec(helperTask?.[1] ?? text);

            if (match !== null) {
                const toolName = match[1]!;
                const args = JSON.parse(match[2]!) as Parameters<typeof fauxToolCall>[1];

                return fauxAssistantMessage([fauxToolCall(toolName, args)], {
                    stopReason: "toolUse",
                });
            }
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
}

test(
    "rule 30: full machine lifecycle records exact sequence with one record per event, one per bash, and none for read",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "audit-lifecycle-data");
        const workDir = join(sshd.home, "audit-work");

        mkdirSync(workDir, { recursive: true });

        const ctx = await openHttpApp(dataDir, directiveModel());
        const ownerUser = owner(ctx.app);

        try {
            // 1. Add
            const added = await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines", {
                method: "POST",
                body: {
                    id: "box",
                    name: "Audit Box",
                    host: "127.0.0.1",
                    port: sshd.port,
                    user: currentUser,
                    identityFile: sshd.userKeyFile,
                },
            });

            assert.equal(added.status, 200);

            // 2. Scan + 3. Accept
            const scanned = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/scan",
                { method: "POST", body: {} },
            );

            assert.equal(scanned.status, 200);
            const scanToken = (scanned.data as { token: string }).token;
            const accepted = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/accept",
                { method: "POST", body: { token: scanToken } },
            );

            assert.equal(accepted.status, 200);

            // 4. Test (triggers daemon-deploy, connect, test ok)
            const tested = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/test",
                { method: "POST", body: {} },
            );

            assert.equal(tested.status, 200);
            assert.equal((tested.data as { ok: boolean }).ok, true);

            // 5. Start a session
            const started = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/sessions",
                { method: "POST", body: { path: workDir, title: "Audit Session" } },
            );

            assert.equal(started.status, 200);
            const sessionId = (started.data as { id: number }).id as unknown as ConversationId;

            ctx.app.config.lastModel ??= {
                provider: "faux",
                modelId: "faux-1",
                thinkingLevel: "off",
            };
            await ctx.app.commands.configure(sessionId, ownerUser, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            // 6. bash (exit 0) -> exactly 1 tool record
            await say(ctx.app, sessionId, `CALL:bash:${JSON.stringify({ command: "echo hello" })}`);

            // 7. write -> 1 tool record
            await say(
                ctx.app,
                sessionId,
                `CALL:write:${JSON.stringify({ path: "note.txt", content: "alpha\n" })}`,
            );

            // 8. edit -> 1 tool record
            await say(
                ctx.app,
                sessionId,
                `CALL:edit:${JSON.stringify({ path: "note.txt", oldText: "alpha", newText: "beta" })}`,
            );

            // 9. read -> 0 records
            await say(ctx.app, sessionId, `CALL:read:${JSON.stringify({ path: "note.txt" })}`);

            // 10. ! command -> 1 exec record (no by)
            await ctx.app.shell.start(sessionId, ownerUser, { command: "echo bang_marker_ok" });
            await until(
                async () =>
                    (await modelTexts(ctx.app, sessionId)).some((text) =>
                        text.includes("bang_marker_ok"),
                    ),
                "! command finished",
            );

            // 11. failed bash (exit 3) -> 1 tool record with exitCode 3
            await say(ctx.app, sessionId, `CALL:bash:${JSON.stringify({ command: "exit 3" })}`);

            // 12. bash cut off by killed ssh -> disconnect(lost) + tool(error)
            const killMarker = `audit_kill_${Date.now()}`;
            const runningPromise = say(
                ctx.app,
                sessionId,
                `CALL:bash:${JSON.stringify({ command: `sleep 60; echo ${killMarker}` })}`,
            );
            const knownHostsPath = join(dataDir, "x.pocket-remote", "known_hosts");

            await until(
                () =>
                    findProcessesByMarker(killMarker).length > 0 &&
                    findProcessesByMarker(knownHostsPath).length > 0,
                "remote sleep running over ssh",
            );

            for (const pid of findProcessesByMarker(knownHostsPath)) {
                try {
                    process.kill(pid, "SIGKILL");
                } catch {
                    // Process already exited.
                }
            }

            await runningPromise;

            // 13. Rotate key and run 3 failed calls -> key-changed-seen ONCE
            await sshd.rotateHostKey();

            for (let attempt = 0; attempt < 3; attempt += 1) {
                const failedTest = await ctx.call(
                    ctx.ownerToken,
                    "/api/x/remote-machines/machines/box/test",
                    { method: "POST", body: {} },
                );

                assert.equal(failedTest.status, 200);
                assert.equal((failedTest.data as { kind: string }).kind, "host-key-changed");
            }

            // 14. Forget -> key-forget
            const forgot = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/forget",
                { method: "POST", body: {} },
            );

            assert.equal(forgot.status, 200);

            // 15. Scan + accept again -> key-accept
            const scanned2 = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/scan",
                { method: "POST", body: {} },
            );

            assert.equal(scanned2.status, 200);
            const accepted2 = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/accept",
                {
                    method: "POST",
                    body: { token: (scanned2.data as { token: string }).token },
                },
            );

            assert.equal(accepted2.status, 200);

            // 16. Disable -> disable
            const disabled = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/enabled",
                { method: "POST", body: { on: false } },
            );

            assert.equal(disabled.status, 200);

            // 17. Enable -> enable
            const enabled = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/box/enabled",
                { method: "POST", body: { on: true } },
            );

            assert.equal(enabled.status, 200);

            // 18. Edit -> edit
            const edited = await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/box", {
                method: "PUT",
                body: { name: "Audit Box Renamed" },
            });

            assert.equal(edited.status, 200);

            // 19. Remove -> remove
            const removed = await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/box", {
                method: "DELETE",
            });

            assert.equal(removed.status, 200);

            // Read audit via GET audit (newest first) and reverse to verify exact chronological sequence.
            const auditRes = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/audit?limit=100",
            );

            assert.equal(auditRes.status, 200);
            const newestFirst = (auditRes.data as { records: AuditRecord[] }).records;
            const chronological = [...newestFirst].reverse();
            const kinds = chronological.map((record) => record.kind);

            assert.deepEqual(kinds, [
                "add",
                "key-accept",
                "daemon-deploy",
                "connect",
                "test",
                "session-start",
                "tool", // bash echo hello
                "tool", // write note.txt
                "tool", // edit note.txt
                "exec", // ! echo bang_marker_ok
                "tool", // bash exit 3
                "disconnect", // killed ssh
                "tool", // bash sleep 60 failed with lost connection
                "key-changed-seen", // ONCE across 3 failed calls
                "test", // failed test #1
                "test", // failed test #2
                "test", // failed test #3
                "key-forget",
                "key-accept",
                "disable",
                "enable",
                "edit",
                "remove",
            ]);

            const expectedBy = { id: ownerUser.id, name: ownerUser.name };

            for (const record of chronological) {
                assert.equal(record.machine, "box");
                assert.ok(
                    !Number.isNaN(Date.parse(record.at)),
                    `valid ISO timestamp: ${record.at}`,
                );
            }

            // Spot-check exact fields on each event type.
            assert.deepEqual(chronological[0]!.by, expectedBy); // add
            assert.match(chronological[1]!.detail ?? "", /SHA256:/); // key-accept
            assert.deepEqual(chronological[1]!.by, expectedBy);
            assert.equal(chronological[4]!.detail, "ok"); // test
            assert.equal(chronological[5]!.conversation, Number(sessionId)); // session-start
            assert.equal(chronological[5]!.folder, workDir);
            assert.deepEqual(chronological[5]!.by, expectedBy);

            const bashOk = chronological[6]!;

            assert.deepEqual(bashOk.by, expectedBy);
            assert.equal(bashOk.conversation, Number(sessionId));
            assert.equal(bashOk.folder, workDir);
            assert.equal(bashOk.subject, "bash echo hello");
            assert.equal(bashOk.exitCode, 0);
            assert.equal(bashOk.error, undefined);

            assert.equal(chronological[7]!.subject, "write note.txt");
            assert.equal(chronological[8]!.subject, "edit note.txt");

            // No read record anywhere.
            assert.equal(
                chronological.some((record) => record.subject?.startsWith("read")),
                false,
                "read must leave no audit record",
            );

            // ! command: kind=exec, no by, exact subject and exitCode.
            const bang = chronological[9]!;

            assert.equal(bang.kind, "exec");
            assert.equal(bang.by, undefined);
            assert.equal(bang.subject, "echo bang_marker_ok");
            assert.equal(bang.exitCode, 0);

            // Failed bash exit 3: exitCode 3, no error.
            const bashFail = chronological[10]!;

            assert.equal(bashFail.subject, "bash exit 3");
            assert.equal(bashFail.exitCode, 3);
            assert.equal(bashFail.error, undefined);

            // Killed ssh: disconnect(lost) + tool(error, no exitCode).
            assert.equal(chronological[11]!.detail, "lost");
            assert.equal(chronological[12]!.exitCode, undefined);
            assert.ok((chronological[12]!.error ?? "").length > 0);

            // Key changed seen once.
            assert.equal(
                chronological.filter((record) => record.kind === "key-changed-seen").length,
                1,
            );

            // Edit names changed field.
            assert.equal(chronological[21]!.detail, "fields: name");
            assert.deepEqual(chronological[21]!.by, expectedBy);
            assert.deepEqual(chronological[22]!.by, expectedBy);

            // Modes 0700 and 0600 on POSIX, plus core secret guard blocks audit.jsonl.
            const remoteDir = join(dataDir, "x.pocket-remote");
            const auditFile = join(remoteDir, "audit.jsonl");

            if (process.platform !== "win32") {
                assert.equal(statSync(remoteDir).mode & 0o777, 0o700);
                assert.equal(statSync(auditFile).mode & 0o777, 0o600);
            }

            assert.notEqual(
                ctx.app.secrets.blocked("read", { path: auditFile }, work),
                undefined,
                "core secret guard must block Pi from reading x.pocket-remote/audit.jsonl",
            );

            // Removing the session and machine keeps all their audit records intact.
            await ctx.app.commands.updateSession(sessionId, ownerUser, { archived: true });
            const [cleanupOutcome] = await ctx.app.sessionCleanup.remove(ownerUser.id, [sessionId]);

            assert.equal(cleanupOutcome?.done, true);

            const afterRemoval = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/audit?machine=box&limit=100",
            );

            assert.equal(afterRemoval.status, 200);
            assert.equal(
                (afterRemoval.data as { records: AuditRecord[] }).records.length,
                newestFirst.length,
                "records for removed session and removed machine stay readable",
            );
        } finally {
            await ctx.close();
        }
    },
);

test(
    "redaction, escape stripping, 500-char cap, tool-blocked, subagent attribution, and disconnect reasons",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "audit-redact-data");
        const workDir = join(sshd.home, "audit-redact-work");

        mkdirSync(workDir, { recursive: true });

        const secretValue = "SUPER_SECRET_AUDIT_TOKEN_9911";
        const dirtyCmd = `echo \x1b[31m${secretValue}\x1b[0m`;
        const ctx = await openHttpApp(
            dataDir,
            directiveModel((text) => {
                if (text.includes("TRIGGER_DIRTY_BASH")) {
                    return fauxAssistantMessage([fauxToolCall("bash", { command: dirtyCmd })], {
                        stopReason: "toolUse",
                    });
                }

                return undefined;
            }),
        );
        const ownerUser = owner(ctx.app);
        const unhide = ctx.app.hidden.add({ value: secretValue, label: "secret API_KEY" });

        try {
            await ctx.app.allowSubagentModel(ownerUser, "faux/faux-1", true);

            // Setup machine + accept + test + session
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines", {
                method: "POST",
                body: {
                    id: "secbox",
                    name: "Sec Box",
                    host: "127.0.0.1",
                    port: sshd.port,
                    user: currentUser,
                    identityFile: sshd.userKeyFile,
                },
            });
            const scanned = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/secbox/scan",
                { method: "POST", body: {} },
            );

            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/secbox/accept", {
                method: "POST",
                body: { token: (scanned.data as { token: string }).token },
            });
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/secbox/test", {
                method: "POST",
                body: {},
            });

            const started = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/secbox/sessions",
                { method: "POST", body: { path: workDir } },
            );
            const sessionId = (started.data as { id: number }).id as unknown as ConversationId;

            ctx.app.config.lastModel ??= {
                provider: "faux",
                modelId: "faux-1",
                thinkingLevel: "off",
            };
            await ctx.app.commands.configure(sessionId, ownerUser, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            // 1. Command with hidden value + ANSI escape sequence (emitted directly by model)
            await say(ctx.app, sessionId, "TRIGGER_DIRTY_BASH");

            // 2. 5,000-character command -> cut at 500
            const longCmd = `echo ${"A".repeat(5_000)}`;

            await say(ctx.app, sessionId, `CALL:bash:${JSON.stringify({ command: longCmd })}`);

            // 3. Blocked tool call (plan mode blocks mutating bash call via beforeTool) -> tool-blocked
            await ctx.app.commands.setPlan(sessionId, ownerUser, true);
            await say(
                ctx.app,
                sessionId,
                `CALL:bash:${JSON.stringify({ command: "rm -f should_not_run" })}`,
            );
            await ctx.app.commands.setPlan(sessionId, ownerUser, false);

            // 4. Subagent bash call -> recorded with root session's person and subagent's conversation id
            await loadTools(ctx.app, sessionId, "subagent");
            await say(
                ctx.app,
                sessionId,
                `CALL:subagent:${JSON.stringify({
                    action: "spawn",
                    name: "helper",
                    message: `CALL:bash:${JSON.stringify({ command: "echo from_subagent" })}`,
                    model: "faux/faux-1",
                })}`,
            );

            await until(async () => {
                const res = await ctx.call(
                    ctx.ownerToken,
                    "/api/x/remote-machines/audit?machine=secbox&limit=50",
                );
                const list = (res.data as { records: AuditRecord[] }).records;

                return list.some(
                    (record) =>
                        record.kind === "tool" && record.subject === "bash echo from_subagent",
                );
            }, "subagent bash audit record");

            // 5. Disable while connected -> disconnect("turned off")
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/secbox/enabled", {
                method: "POST",
                body: { on: false },
            });

            const auditRes = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/audit?machine=secbox&limit=50",
            );

            assert.equal(auditRes.status, 200);
            const records = (auditRes.data as { records: AuditRecord[] }).records;

            // Verify hidden value redacted and ANSI escape stripped.
            const redactedRec = records.find(
                (record) => record.kind === "tool" && record.subject?.includes("[secret API_KEY]"),
            );

            assert.ok(
                redactedRec !== undefined,
                "expected redacted bash record with [secret API_KEY]",
            );
            assert.equal(redactedRec.subject!.includes(secretValue), false);
            assert.equal(redactedRec.subject!.includes("\x1b"), false);

            // Also verify raw audit.jsonl on disk never holds the raw secret.
            const rawDisk = readFileSync(join(dataDir, "x.pocket-remote", "audit.jsonl"), "utf8");

            assert.equal(
                rawDisk.includes(secretValue),
                false,
                "secret must never be written to audit.jsonl",
            );

            // Verify 5,000-char command cut at 500 characters.
            const longRec = records.find(
                (record) => record.kind === "tool" && record.subject?.startsWith("bash echo AAAA"),
            );

            assert.ok(longRec !== undefined, "expected long bash record");
            assert.equal(longRec.subject!.length, MAX_AUDIT_SUBJECT_CHARS);

            // Verify blocked call recorded as tool-blocked.
            const blockedRec = records.find((record) => record.kind === "tool-blocked");

            assert.ok(
                blockedRec !== undefined,
                "expected tool-blocked record for plan-blocked bash",
            );
            assert.equal(blockedRec.subject, "bash rm -f should_not_run");
            assert.deepEqual(blockedRec.by, { id: ownerUser.id, name: ownerUser.name });

            // Verify subagent bash call has root session's person and subagent's own conversation id.
            const subRec = records.find(
                (record) => record.kind === "tool" && record.subject === "bash echo from_subagent",
            );

            assert.ok(subRec !== undefined, "expected subagent bash audit record");
            assert.deepEqual(subRec.by, { id: ownerUser.id, name: ownerUser.name });
            assert.notEqual(
                subRec.conversation,
                Number(sessionId),
                "subagent record carries subagent's own conversation id",
            );

            // Verify disconnect reason "turned off" when disabled while connected.
            const disconnectRec = records.find(
                (record) => record.kind === "disconnect" && record.detail === "turned off",
            );

            assert.ok(disconnectRec !== undefined, "expected disconnect(turned off) record");
        } finally {
            unhide();
            await ctx.close();
        }
    },
);

test("rotation at limit keeps one old generation (.1), replaces it on second rotation, and reads current file", async () => {
    const folder = join(root, "audit-rotation-unit");
    const audit = new AuditLog({ folder, maxFileBytes: 900 });

    // Batch 1 -> triggers first rotation into audit.jsonl.1
    for (let i = 0; i < 12; i += 1) {
        await audit.record({
            kind: "exec",
            machine: "rot",
            subject: `batch1-cmd-${i}-${"x".repeat(40)}`,
            exitCode: 0,
        });
    }

    assert.equal(existsSync(audit.file), true);
    assert.equal(
        existsSync(audit.rotatedFile),
        true,
        "audit.jsonl.1 must exist after first rotation",
    );
    const firstRotatedContent = readFileSync(audit.rotatedFile, "utf8");

    assert.ok(firstRotatedContent.includes("batch1-cmd-0"));

    // Batch 2 -> triggers second rotation replacing audit.jsonl.1
    for (let i = 0; i < 12; i += 1) {
        await audit.record({
            kind: "exec",
            machine: "rot",
            subject: `batch2-cmd-${i}-${"y".repeat(40)}`,
            exitCode: 0,
        });
    }

    const secondRotatedContent = readFileSync(audit.rotatedFile, "utf8");

    assert.notEqual(
        secondRotatedContent,
        firstRotatedContent,
        "second rotation replaces audit.jsonl.1",
    );
    assert.ok(secondRotatedContent.includes("batch2-cmd-"));

    // Reader returns newest records from current file only, newest first.
    const currentLines = readFileSync(audit.file, "utf8").trim().split("\n");
    const records = await audit.read({ limit: 50 });

    assert.equal(records.length, currentLines.length);
    assert.ok(records[0]!.subject!.startsWith("batch2-cmd-11-"));
});

test("tail reader skips a broken last line, caps limit at 1,000, filters by machine, and spans >64 KB blocks", async () => {
    const folder = join(root, "audit-reader-unit");
    const audit = new AuditLog({ folder, maxFileBytes: 20 * 1024 * 1024 });

    // Write 1,100 records (> 100 KB, spanning multiple 64 KB tail blocks) across two machines.
    for (let i = 0; i < 1_100; i += 1) {
        await audit.record({
            kind: "exec",
            machine: i % 2 === 0 ? "alpha" : "beta",
            subject: `cmd-${i} café ${"z".repeat(40)}`,
            exitCode: 0,
        });
    }

    // Append a truncated/broken last line without newline.
    appendFileSync(audit.file, '{"at":"2026-01-01T00:00:00.000Z","kind":"exec","trunc');

    // Limit capped at MAX_AUDIT_LIMIT (1,000), broken last line skipped, newest first.
    const capped = await audit.read({ limit: 5_000 });

    assert.equal(capped.length, MAX_AUDIT_LIMIT);
    assert.ok(capped[0]!.subject!.startsWith("cmd-1099 café"));
    assert.ok(capped[capped.length - 1]!.subject!.startsWith("cmd-100 café"));

    // Machine filter returns only matching machine, newest first.
    const alphaOnly = await audit.read({ machine: "alpha", limit: 10 });

    assert.equal(alphaOnly.length, 10);
    assert.ok(alphaOnly.every((record) => record.machine === "alpha"));
    assert.ok(alphaOnly[0]!.subject!.startsWith("cmd-1098 café"));
});

test("GET audit denies guests, viewers, and one-session users", async () => {
    const dataDir = join(root, "audit-auth-data");
    const ctx = await openHttpApp(dataDir, directiveModel());

    try {
        const gale = ctx.app.config.addUser("Gale", "guest");
        const vic = ctx.app.config.addUser("Vic", "viewer");
        const ownerUser = owner(ctx.app);
        const localSession = await ctx.app.commands.createSession(ownerUser, { cwd: work });
        const sid = ctx.app.config.addUser("Sid", "guest", [String(localSession.id)]);

        for (const added of [gale, vic, sid]) {
            const res = await ctx.call(added.token, "/api/x/remote-machines/audit");

            assert.ok(
                res.status === 403 || res.status === 404,
                `${added.user.name} (${added.user.role}) got ${res.status} on GET audit`,
            );
        }

        const ownerRes = await ctx.call(ctx.ownerToken, "/api/x/remote-machines/audit");

        assert.equal(ownerRes.status, 200);
        assert.deepEqual(ownerRes.data, { records: [] });

        const badMachineRes = await ctx.call(
            ctx.ownerToken,
            "/api/x/remote-machines/audit?machine=../etc",
        );

        assert.equal(badMachineRes.status, 400);
    } finally {
        await ctx.close();
    }
});

test(
    "append failure in read-only folder does not fail the command and reports one notice",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
        const folder = join(root, "audit-readonly-unit");
        const notices: string[] = [];
        const audit = new AuditLog({
            folder,
            onWriteError: (message) => notices.push(message),
        });

        mkdirSync(folder, { recursive: true, mode: 0o700 });
        writeFileSync(audit.file, "", { mode: 0o400 });
        chmodSync(folder, 0o500);

        try {
            // Multiple appends fail silently (never reject) and trigger exactly one notice.
            await audit.record({ kind: "exec", machine: "ro", subject: "echo 1", exitCode: 0 });
            await audit.record({ kind: "exec", machine: "ro", subject: "echo 2", exitCode: 0 });
            await audit.record({ kind: "exec", machine: "ro", subject: "echo 3", exitCode: 0 });

            assert.equal(notices.length, 1, `expected exactly 1 notice, got ${notices.length}`);
            assert.match(notices[0]!, /audit log could not be written/i);
        } finally {
            chmodSync(folder, 0o700);
            chmodSync(audit.file, 0o600);
        }
    },
);

test(
    "append failure through the app does not fail a remote bash command and emits one host.notice",
    { skip: skip || process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "audit-ro-app-data");
        const workDir = join(sshd.home, "audit-ro-work");

        mkdirSync(workDir, { recursive: true });

        const ctx = await openHttpApp(dataDir, directiveModel());
        const ownerUser = owner(ctx.app);
        const notices: { level: string; message: string }[] = [];
        const origNotice = ctx.app.notice.bind(ctx.app);

        ctx.app.notice = (level, message, conversationId) => {
            notices.push({ level, message });
            origNotice(level, message, conversationId);
        };

        const remoteDir = join(dataDir, "x.pocket-remote");
        const auditFile = join(remoteDir, "audit.jsonl");

        try {
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines", {
                method: "POST",
                body: {
                    id: "robox",
                    name: "RO Box",
                    host: "127.0.0.1",
                    port: sshd.port,
                    user: currentUser,
                    identityFile: sshd.userKeyFile,
                },
            });
            const scanned = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/robox/scan",
                { method: "POST", body: {} },
            );

            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/robox/accept", {
                method: "POST",
                body: { token: (scanned.data as { token: string }).token },
            });
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/robox/test", {
                method: "POST",
                body: {},
            });
            const started = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/robox/sessions",
                { method: "POST", body: { path: workDir } },
            );
            const sessionId = (started.data as { id: number }).id as unknown as ConversationId;

            ctx.app.config.lastModel ??= {
                provider: "faux",
                modelId: "faux-1",
                thinkingLevel: "off",
            };
            await ctx.app.commands.configure(sessionId, ownerUser, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            // Lock audit.jsonl and its parent folder read-only, then run two remote bash commands.
            chmodSync(auditFile, 0o400);
            chmodSync(remoteDir, 0o500);

            await say(
                ctx.app,
                sessionId,
                `CALL:bash:${JSON.stringify({ command: "echo still_works_1 > ok1.txt" })}`,
            );
            await say(
                ctx.app,
                sessionId,
                `CALL:bash:${JSON.stringify({ command: "echo still_works_2 > ok2.txt" })}`,
            );

            assert.equal(readFileSync(join(workDir, "ok1.txt"), "utf8").trim(), "still_works_1");
            assert.equal(readFileSync(join(workDir, "ok2.txt"), "utf8").trim(), "still_works_2");

            const auditNotices = notices.filter((entry) =>
                /audit log could not be written/i.test(entry.message),
            );

            assert.equal(
                auditNotices.length,
                1,
                `expected 1 audit notice, got ${auditNotices.length}`,
            );
        } finally {
            chmodSync(remoteDir, 0o700);
            chmodSync(auditFile, 0o600);
            await ctx.close();
        }
    },
);

test(
    "machine events post activity lines to up to 20 newest unarchived sessions on that machine",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "activity-lines-data");
        const workDir = join(sshd.home, "activity-work");

        mkdirSync(workDir, { recursive: true });

        const ctx = await openHttpApp(dataDir, directiveModel());
        const ownerUser = owner(ctx.app);

        try {
            await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines", {
                method: "POST",
                body: {
                    id: "actbox",
                    name: "Activity Box",
                    host: "127.0.0.1",
                    port: sshd.port,
                    user: currentUser,
                    identityFile: sshd.userKeyFile,
                },
            });
            const scanned = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/actbox/scan",
                { method: "POST", body: {} },
            );

            assert.equal(scanned.status, 200);
            const accepted = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/actbox/accept",
                {
                    method: "POST",
                    body: { token: (scanned.data as { token: string }).token },
                },
            );

            assert.equal(accepted.status, 200);
            const tested = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/actbox/test",
                { method: "POST", body: {} },
            );

            assert.equal(tested.status, 200);

            // Create 1 archived session and 22 unarchived sessions on actbox (total 23).
            const createdIds: ConversationId[] = [];

            for (let i = 0; i < 23; i += 1) {
                const res = await ctx.call(
                    ctx.ownerToken,
                    "/api/x/remote-machines/machines/actbox/sessions",
                    { method: "POST", body: { path: workDir, title: `Session ${i}` } },
                );

                assert.equal(res.status, 200);
                createdIds.push((res.data as { id: number }).id as unknown as ConversationId);
                // Ensure strictly increasing updatedAt across sessions.
                await new Promise((resolve) => setTimeout(resolve, 2));
            }

            const archivedId = createdIds[0]!;
            const oldestUnarchived = createdIds[1]!;
            const secondOldestUnarchived = createdIds[2]!;
            const newest20 = createdIds.slice(3);

            assert.equal(newest20.length, 20);
            await ctx.app.commands.updateSession(archivedId, ownerUser, { archived: true });

            const newestSession = newest20[newest20.length - 1]!;
            const readEvents = async (id: ConversationId) =>
                ((await ctx.app.harness.snapshot(ChatDoc, id, context))?.messages ?? []).filter(
                    (m) => m.kind === "event",
                );

            // Trigger disable -> enable -> key-changed-seen -> key-forget -> key-accept -> remove.
            assert.equal(
                (
                    await ctx.call(
                        ctx.ownerToken,
                        "/api/x/remote-machines/machines/actbox/enabled",
                        {
                            method: "POST",
                            body: { on: false },
                        },
                    )
                ).status,
                200,
            );
            assert.equal(
                (
                    await ctx.call(
                        ctx.ownerToken,
                        "/api/x/remote-machines/machines/actbox/enabled",
                        {
                            method: "POST",
                            body: { on: true },
                        },
                    )
                ).status,
                200,
            );

            // Rotate fixture host key and test -> triggers key-changed-seen (the app's own line, no `by`).
            await sshd.rotateHostKey();
            const changedTest = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/actbox/test",
                { method: "POST", body: {} },
            );

            assert.equal(changedTest.status, 200);
            assert.equal((changedTest.data as { kind: string }).kind, "host-key-changed");

            await until(
                async () =>
                    (await readEvents(newestSession)).some((event) =>
                        /host key of Activity Box changed/i.test(event.text),
                    ),
                "key-changed-seen activity line",
            );

            // Forget host key -> key-forget
            assert.equal(
                (
                    await ctx.call(
                        ctx.ownerToken,
                        "/api/x/remote-machines/machines/actbox/forget",
                        {
                            method: "POST",
                            body: {},
                        },
                    )
                ).status,
                200,
            );

            // Scan + accept new host key -> key-accept
            const scanned2 = await ctx.call(
                ctx.ownerToken,
                "/api/x/remote-machines/machines/actbox/scan",
                { method: "POST", body: {} },
            );

            assert.equal(scanned2.status, 200);
            assert.equal(
                (
                    await ctx.call(
                        ctx.ownerToken,
                        "/api/x/remote-machines/machines/actbox/accept",
                        {
                            method: "POST",
                            body: { token: (scanned2.data as { token: string }).token },
                        },
                    )
                ).status,
                200,
            );

            // Remove machine -> remove
            assert.equal(
                (
                    await ctx.call(ctx.ownerToken, "/api/x/remote-machines/machines/actbox", {
                        method: "DELETE",
                    })
                ).status,
                200,
            );

            // Newest 20 unarchived sessions received all 6 activity lines.
            const newestEvents = await readEvents(newestSession);
            const texts = newestEvents.map((e) => e.text);

            assert.equal(texts.length, 6, `expected 6 activity lines, got: ${texts.join(" | ")}`);
            assert.equal(newestEvents[0]!.userId, ownerUser.id);
            assert.match(texts[0]!, /turned Activity Box off/i);
            assert.equal(newestEvents[1]!.userId, ownerUser.id);
            assert.match(texts[1]!, /turned Activity Box on/i);
            assert.equal(newestEvents[2]!.userId, "pi");
            assert.equal(newestEvents[2]!.name, "Pi Pocket");
            assert.match(texts[2]!, /Host key of Activity Box changed/i);
            assert.equal(newestEvents[3]!.userId, ownerUser.id);
            assert.match(texts[3]!, /forgot the host key for Activity Box/i);
            assert.equal(newestEvents[4]!.userId, ownerUser.id);
            assert.match(texts[4]!, /accepted the host key for Activity Box/i);
            assert.equal(newestEvents[5]!.userId, ownerUser.id);
            assert.match(texts[5]!, /removed Activity Box/i);

            // All 20 newest unarchived sessions received the lines.
            for (const id of newest20) {
                const count = (await readEvents(id)).length;

                assert.equal(count, 6, `session ${id} should have 6 activity lines`);
            }

            // Archived session only has its own "archived the session" line and zero machine-event lines;
            // the 2 oldest unarchived sessions beyond the cap of 20 got none.
            const archivedEvents = await readEvents(archivedId);

            assert.ok(
                archivedEvents.every((event) => !/Activity Box/.test(event.text)),
                `archived session should get no machine activity lines, got: ${archivedEvents.map((e) => e.text).join(" | ")}`,
            );
            assert.equal((await readEvents(oldestUnarchived)).length, 0);
            assert.equal((await readEvents(secondOldestUnarchived)).length, 0);
        } finally {
            await ctx.close();
        }
    },
);
