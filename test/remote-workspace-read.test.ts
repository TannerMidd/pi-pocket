import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SessionsDoc } from "../src/server/docs.ts";
import { HttpError } from "../src/server/errors.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import {
    EnvWorkspaceAccess,
    type WorkspaceAccess,
    WorkspaceAccessError,
} from "../src/server/workspace-access.ts";
import {
    cleanUp,
    context,
    fakeTab,
    modelTexts,
    newSession,
    openApp,
    owner,
    root as helpersRoot,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-rwr-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

const currentUser = userInfo().username;
const { fixture, skip: sshdSkip } = await startSshdOrSkip({ baseDir: helpersRoot });

after(async () => {
    await fixture?.stop();

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

function gitInit(dir: string): void {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
}

function gitCommitAll(dir: string, message: string): string {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });

    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

async function startHttpServer(app: Awaited<ReturnType<typeof openApp>>): Promise<{
    readonly server: Server;
    readonly baseUrl: string;
    close(): Promise<void>;
}> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            ),
    };
}

function writeAcceptedKeys(knownHostsFile: string, machineIds: readonly string[]): void {
    mkdirSync(join(knownHostsFile, ".."), { recursive: true, mode: 0o700 });
    const lines = machineIds.map(
        (machineId) =>
            `${hostKeyAlias(machineId)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890`,
    );

    writeFileSync(knownHostsFile, `${lines.join("\n")}\n`, { mode: 0o600 });
}

test("server-side owner-only enforcement before provider acquisition, room isolation, @ mentions, and safe errors", async () => {
    const outer = makeTempDir("server-gate");
    const repo = join(outer, "repo");
    const outside = join(outer, "outside");

    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".pi", "agent"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    gitInit(repo);
    writeFileSync(join(repo, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(join(repo, ".env.example"), "API_KEY=example\n");
    gitCommitAll(repo, "initial");

    // Branch + working tree modifications + secrets + symlink escapes + tricky `-` filename.
    execFileSync("git", ["branch", "feature/read-only"], { cwd: repo });
    writeFileSync(join(repo, "src", "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repo, "untracked.txt"), "new line\n");
    writeFileSync(join(repo, "-"), "dash file\n");
    writeFileSync(join(repo, ".env"), "SUPER_SECRET_ENV_VALUE=topsecret\n");
    writeFileSync(join(repo, ".pi", "agent", "auth.json"), '{"token":"SECRET_AUTH_JSON"}\n');
    writeFileSync(join(outside, "host-secret.txt"), "OUTSIDE_SECRET_DATA\n");
    symlinkSync(join(outside, "host-secret.txt"), join(repo, "escape.txt"));
    symlinkSync(join(repo, ".env"), join(repo, "link-to-env.txt"));

    let workspaceAccessCalls = 0;
    let envCalls = 0;

    // Scripted model: on "EDIT_REMOTE", performs a write tool call in the remote workspace.
    const model = scriptedModel((request) => {
        const { messages } = request as {
            messages: { role: string; content: unknown }[];
        };
        const last = messages.at(-1);

        if (last?.role === "toolResult") {
            return fauxAssistantMessage([fauxText("edited")]);
        }

        const text = JSON.stringify(last?.content ?? "");

        if (text.includes("EDIT_REMOTE")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("write", {
                        path: "src/app.ts",
                        content: "export const v = 3;\n",
                    }),
                    fauxToolCall("write", {
                        path: "committed-like.txt",
                        content: "tracked later\n",
                    }),
                    fauxToolCall("write", {
                        path: ".env",
                        content: "SHOULD_NOT_SHOW=1\n",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    const app = await openApp(model, join(helpersRoot, "data-rwr-gate"));
    const sshCwd = `ssh://dev${repo}`;
    // Deliberately set `maySteer: () => true` to prove that even if a future guest steering switch
    // allows a guest to steer an SSH machine, remote file/changes/branch/@ access stays owner-only.
    const unregister = app.registerWorkspaceProvider("ssh", {
        isolated: true,
        env: () => {
            envCalls += 1;

            return new NodeExecutionEnv({ cwd: repo });
        },
        resolveCwd: async (cwd) => cwd,
        describe: () => ({ platform: "linux", displayPath: repo }),
        maySteer: () => true,
        workspaceAccess: () => {
            workspaceAccessCalls += 1;

            return new EnvWorkspaceAccess({
                env: new NodeExecutionEnv({ cwd: repo }),
                rootPath: repo,
                platform: "linux",
            });
        },
    });
    const http = await startHttpServer(app);

    try {
        const me = owner(app);
        const sessionId = await newSession(app, sshCwd);
        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("ScopedGuest", "guest", [String(sessionId)]);
        const removedGuest = app.config.addUser("RemovedGuest", "guest");
        const removedGuestStale = { ...removedGuest.user };

        app.config.removeUser(removedGuest.user.id);
        // Simulate stale/revoked owner grants: an unknown/removed owner id, a removed guest,
        // and a stale User snapshot claiming role "owner" whose live config record is "guest".
        const staleMissingOwner = { ...me, id: "removed-owner-id" };
        const staleDemotedOwner = { ...guest.user, role: "owner" as const };
        const staleScopedOwner = { ...me, sessions: [String(sessionId)] };

        const apiGet = (token: string, path: string, headers: Record<string, string> = {}) =>
            fetch(`${http.baseUrl}${path}`, {
                headers: { authorization: `Bearer ${token}`, ...headers },
            });
        const apiPost = (token: string, path: string, body: unknown) =>
            fetch(`${http.baseUrl}${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });

        // 1. Non-owner room tabs alone must receive null capability/branch and trigger ZERO provider work.
        const guestTab = fakeTab(sessionId, guest.user);
        const viewerTab = fakeTab(sessionId, viewer.user);
        const scopedTab = fakeTab(sessionId, scoped.user);

        await app.attach(guestTab.client);
        await app.attach(viewerTab.client);
        await app.attach(scopedTab.client);

        try {
            await until(
                () =>
                    guestTab.last("view") !== undefined &&
                    viewerTab.last("view") !== undefined &&
                    scopedTab.last("view") !== undefined,
                "non-owner tabs receive initial views",
            );
            assert.equal(guestTab.field("workspaceRead"), null);
            assert.equal(viewerTab.field("workspaceRead"), null);
            assert.equal(scopedTab.field("workspaceRead"), null);
            assert.equal(guestTab.field("branch"), null);
            assert.equal(viewerTab.field("branch"), null);
            assert.equal(scopedTab.field("branch"), null);
            assert.equal(
                workspaceAccessCalls,
                0,
                "non-owner room attach must not acquire workspaceAccess",
            );
            assert.equal(envCalls, 0, "non-owner room attach must not acquire env");

            // 2. Direct HTTP requests by guest (even with maySteer=true!), viewer, and scoped guest
            //    must be denied with 403 BEFORE provider acquisition or network I/O.
            const readPaths = [
                `/api/c/${sessionId}/files`,
                `/api/c/${sessionId}/view?path=.`,
                `/api/c/${sessionId}/view?path=src/app.ts`,
                `/api/c/${sessionId}/changes`,
                `/api/c/${sessionId}/changes/diff?path=src/app.ts`,
                `/api/c/${sessionId}/branches`,
            ];

            for (const actor of [guest, viewer, scoped]) {
                for (const path of readPaths) {
                    const res = await apiGet(actor.token, path);

                    assert.equal(res.status, 403, `${actor.user.name} GET ${path} must be 403`);
                }
            }

            // Arbitrary cwd via /api/fs is rejected (400) for everyone, including owner.
            const fsRes = await apiGet(
                app.config.ownerToken,
                `/api/fs?path=${encodeURIComponent(sshCwd)}`,
            );

            assert.equal(fsRes.status, 400);

            // Stale / removed / demoted / scoped owner grants are denied (403) BEFORE provider acquisition.
            for (const staleUser of [
                staleMissingOwner,
                staleDemotedOwner,
                staleScopedOwner,
                removedGuestStale,
            ]) {
                for (const call of [
                    () => app.workspace.fileList(sessionId, staleUser),
                    () => app.workspace.viewFile(sessionId, staleUser, "src/app.ts"),
                    () => app.workspace.changes(sessionId, staleUser),
                    () => app.workspace.changeDiff(sessionId, staleUser, "src/app.ts"),
                    () => app.workspace.branches(sessionId, staleUser),
                ]) {
                    await assert.rejects(
                        call,
                        (error: unknown) => error instanceof HttpError && error.status === 403,
                    );
                }
            }

            // Guest submitting with inlineFiles: true (even though maySteer=true) must NOT expand @ files
            // or acquire workspaceAccess.
            const guestInline = await app.commands.submit(sessionId, guest.user, {
                text: "please check @src/app.ts",
                inlineFiles: true,
                requestId: "guest-inline-1",
            });

            await (await app.harness.submission(guestInline.submissionId, context))!.wait(context);
            const textsAfterGuest = (await modelTexts(app, sessionId)).join("\n");

            assert.equal(textsAfterGuest.includes("<file name="), false);
            assert.equal(textsAfterGuest.includes("export const v = 2;"), false);
            assert.equal(
                workspaceAccessCalls,
                0,
                "unauthorized HTTP, stale grants, and guest inlineFiles must never call workspaceAccess",
            );

            // Automated `via` submit (e.g. PiP) with inlineFiles: true must NOT expand remote @ files.
            const viaSubmit = await app.commands.submit(
                sessionId,
                me,
                {
                    text: "check @src/app.ts",
                    inlineFiles: true,
                    requestId: "via-inline-1",
                },
                "pip",
            );

            await (await app.harness.submission(viaSubmit.submissionId, context))!.wait(context);
            assert.equal(workspaceAccessCalls, 0, "via submit must not trigger remote @ expansion");

            // 3. Peer-origin session fails closed (403) BEFORE provider acquisition even for owner.
            const peerSession = await newSession(app, sshCwd);

            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(SessionsDoc);

                doc.items[String(peerSession)]!.peerOrigin = {
                    linkId: "a".repeat(32),
                    principalId: `peer:${"a".repeat(32)}`,
                };
            }, context);
            await assert.rejects(
                () => app.workspace.viewFile(peerSession, me, "src/app.ts"),
                (error: unknown) => error instanceof HttpError && error.status === 403,
            );
            assert.equal(workspaceAccessCalls, 0, "peerOrigin session must fail before provider");

            // 4. Now attach owner tab alongside guest/viewer tabs: owner gets workspaceRead + branch,
            //    while guest and viewer STILL keep null and receive zero remote notices.
            const ownerTab = fakeTab(sessionId, me);

            await app.attach(ownerTab.client);

            try {
                await until(
                    () =>
                        ownerTab.field("workspaceRead") !== null &&
                        ownerTab.field("branch") !== null,
                    "owner tab receives remote workspaceRead and branch",
                );
                assert.deepEqual(ownerTab.field("workspaceRead"), {
                    files: true,
                    changes: true,
                    branches: true,
                    write: false,
                });
                assert.deepEqual(ownerTab.field("branch"), { branch: "main" });
                assert.equal(
                    (ownerTab.field("conversation") as { inRepository?: boolean }).inRepository,
                    false,
                    "remote workspace must not advertise local worktree inRepository",
                );
                // Non-owner tabs must still have null workspaceRead and null branch.
                assert.equal(guestTab.field("workspaceRead"), null);
                assert.equal(viewerTab.field("workspaceRead"), null);
                assert.equal(scopedTab.field("workspaceRead"), null);
                assert.equal(guestTab.field("branch"), null);
                assert.equal(viewerTab.field("branch"), null);
                assert.equal(scopedTab.field("branch"), null);

                // 5. Owner HTTP reads across all 5 endpoints.
                // 5a. GET /files (JSON, `since` short-circuit, and gzip)
                const filesRes = await apiGet(app.config.ownerToken, `/api/c/${sessionId}/files`, {
                    "accept-encoding": "identity",
                });

                assert.equal(filesRes.status, 200);
                const filesBody = (await filesRes.json()) as {
                    files: string[];
                    truncated: boolean;
                    version: string;
                };

                assert.ok(filesBody.files.includes("src/app.ts"));
                assert.ok(filesBody.files.includes(".env.example"));
                assert.equal(filesBody.files.includes(".env"), false);
                assert.equal(filesBody.files.includes(".pi/agent/auth.json"), false);
                assert.equal(filesBody.files.includes("escape.txt"), false);
                assert.equal(filesBody.files.includes("link-to-env.txt"), false);

                const sinceRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/files?since=${encodeURIComponent(filesBody.version)}`,
                );

                assert.equal(sinceRes.status, 200);
                assert.deepEqual(await sinceRes.json(), {
                    version: filesBody.version,
                    same: true,
                });

                const gzipRes = await apiGet(app.config.ownerToken, `/api/c/${sessionId}/files`, {
                    "accept-encoding": "gzip",
                });

                assert.equal(gzipRes.status, 200);
                assert.equal(gzipRes.headers.get("content-encoding"), "gzip");
                const unzipped = (await gzipRes.json()) as { version: string };

                assert.equal(unzipped.version, filesBody.version);

                // 5b. GET /view (directory, file, template, secret refusal, symlink escape refusal)
                const dirRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/view?path=.`,
                );

                assert.equal(dirRes.status, 200);
                const dirBody = (await dirRes.json()) as {
                    kind: string;
                    entries: { name: string; dir: boolean }[];
                };

                assert.equal(dirBody.kind, "folder");
                assert.ok(dirBody.entries.some((entry) => entry.name === "src" && entry.dir));
                assert.ok(dirBody.entries.some((entry) => entry.name === ".env.example"));
                assert.equal(
                    dirBody.entries.some((entry) => entry.name === ".env"),
                    false,
                );

                const fileRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/view?path=src/app.ts`,
                );

                assert.equal(fileRes.status, 200);
                assert.equal((await fileRes.json()).text, "export const v = 2;\n");

                for (const blockedPath of [".env", "link-to-env.txt", ".pi/agent/auth.json"]) {
                    const res = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/view?path=${encodeURIComponent(blockedPath)}`,
                    );

                    assert.equal(res.status, 403, `secret ${blockedPath} must be 403`);
                }

                for (const escapedPath of ["escape.txt", "../outside/host-secret.txt"]) {
                    const res = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/view?path=${encodeURIComponent(escapedPath)}`,
                    );

                    assert.equal(res.status, 400, `escape ${escapedPath} must be 400`);
                }

                // 5c. Run a remote edit turn so Changes joins `byPi` and `piOnly` in POSIX namespace.
                await say(app, sessionId, "EDIT_REMOTE");
                // Commit `committed-like.txt` so it appears as `piOnly`, while `src/app.ts` is `byPi: true`.
                execFileSync("git", ["add", "committed-like.txt"], { cwd: repo });
                execFileSync("git", ["commit", "-q", "-m", "commit piOnly file"], { cwd: repo });

                const changesRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes`,
                );

                assert.equal(changesRes.status, 200);
                const changesBody = (await changesRes.json()) as {
                    repo?: { root: string; branch?: string; head?: string };
                    files: { path: string; byPi: boolean }[];
                    piOnly: { path: string; entryId: number }[];
                };

                assert.equal(changesBody.repo?.branch, "main");
                const appChange = changesBody.files.find((each) => each.path === "src/app.ts");

                assert.ok(appChange !== undefined);
                assert.equal(appChange.byPi, true);
                assert.ok(changesBody.files.some((each) => each.path === "-"));
                assert.equal(
                    changesBody.files.some(
                        (each) =>
                            each.path === ".env" ||
                            each.path === "link-to-env.txt" ||
                            each.path === "escape.txt",
                    ),
                    false,
                    "secrets and symlink escapes must be omitted from Changes",
                );
                assert.ok(
                    changesBody.piOnly.some((each) => each.path === "committed-like.txt"),
                    "committed Pi edit appears in piOnly",
                );
                assert.equal(
                    changesBody.piOnly.some((each) => each.path === ".env"),
                    false,
                    "secret Pi edit must be omitted from piOnly",
                );

                // 5d. GET /changes/diff (modified file, `-` filename, secret refused)
                const diffRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/diff?path=src/app.ts`,
                );

                assert.equal(diffRes.status, 200);
                const diffText = await diffRes.text();

                assert.ok(diffText.includes("+export const v = 3;"));

                const dashDiffRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/diff?path=-`,
                );

                assert.equal(dashDiffRes.status, 200);
                assert.ok((await dashDiffRes.text()).includes("+dash file"));

                const secretDiffRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/diff?path=.env`,
                );

                assert.equal(secretDiffRes.status, 403);

                // 5e. GET /branches
                const branchesRes = await apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/branches`,
                );

                assert.equal(branchesRes.status, 200);
                const branchesBody = (await branchesRes.json()) as {
                    head?: { branch?: string };
                    local: { name: string; current: boolean }[];
                };

                assert.equal(branchesBody.head?.branch, "main");
                assert.ok(
                    branchesBody.local.some((each) => each.name === "feature/read-only"),
                    "other branch listed",
                );

                // 5f. All mutations & local-only routes remain blocked (400) even for owner.
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch`, {
                            name: "feature/read-only",
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/changes/revert`, {
                            path: "src/app.ts",
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/reveal`, {
                            path: "src/app.ts",
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiGet(
                            app.config.ownerToken,
                            `/api/c/${sessionId}/file?path=src/app.ts`,
                        )
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiGet(
                            app.config.ownerToken,
                            `/api/c/${sessionId}/download?path=src/app.ts`,
                        )
                    ).status,
                    400,
                );

                // 6. Explicit owner `@` mention expands allowed remote text file and skips `.env` /
                //    escape / missing WITHOUT broadcasting any `notice` event to guests/viewers!
                const guestNoticesBefore = guestTab.events.filter(
                    (e) => e.event === "notice",
                ).length;
                const viewerNoticesBefore = viewerTab.events.filter(
                    (e) => e.event === "notice",
                ).length;

                const ownerMention = await app.commands.submit(sessionId, me, {
                    text: "look at @src/app.ts and @.env and @escape.txt and @missing.txt",
                    inlineFiles: true,
                    requestId: "owner-inline-1",
                });

                await (await app.harness.submission(ownerMention.submissionId, context))!.wait(
                    context,
                );
                const textsAfterOwner = (await modelTexts(app, sessionId)).join("\n");

                assert.ok(textsAfterOwner.includes('<file name=\\"src/app.ts\\">'));
                assert.ok(textsAfterOwner.includes("export const v = 3;"));
                assert.equal(textsAfterOwner.includes("SUPER_SECRET_ENV_VALUE"), false);
                assert.equal(textsAfterOwner.includes("OUTSIDE_SECRET_DATA"), false);
                assert.equal(
                    guestTab.events.filter((e) => e.event === "notice").length,
                    guestNoticesBefore,
                    "guest must receive zero notices from owner remote @ mentions",
                );
                assert.equal(
                    viewerTab.events.filter((e) => e.event === "notice").length,
                    viewerNoticesBefore,
                    "viewer must receive zero notices from owner remote @ mentions",
                );
            } finally {
                app.detach(ownerTab.client);
            }
        } finally {
            app.detach(guestTab.client);
            app.detach(viewerTab.client);
            app.detach(scopedTab.client);
        }
    } finally {
        await http.close();
        unregister();
        await app.close();
    }
});

test("local sessions remain unaffected; absent/gondolin/Windows/disabled providers and hostile errors fail safely", async () => {
    const localRepo = makeTempDir("local-unaffected");

    gitInit(localRepo);
    writeFileSync(join(localRepo, "local.txt"), "local v1\n");
    gitCommitAll(localRepo, "init");
    writeFileSync(join(localRepo, "local.txt"), "local v2\n");

    const app = await openApp(scriptedModel(), join(helpersRoot, "data-rwr-providers"));
    const http = await startHttpServer(app);

    try {
        const me = owner(app);
        const guest = app.config.addUser("LocalGuest", "guest");
        const localSession = await newSession(app, localRepo);
        const apiGet = (token: string, path: string) =>
            fetch(`${http.baseUrl}${path}`, {
                headers: { authorization: `Bearer ${token}` },
            });

        // 1. Local owner and local guest continue to work on Files, Changes, diff, branches, and @ mentions.
        for (const token of [app.config.ownerToken, guest.token]) {
            assert.equal((await apiGet(token, `/api/c/${localSession}/files`)).status, 200);
            assert.equal(
                (await apiGet(token, `/api/c/${localSession}/view?path=local.txt`)).status,
                200,
            );
            assert.equal((await apiGet(token, `/api/c/${localSession}/changes`)).status, 200);
            assert.equal(
                (await apiGet(token, `/api/c/${localSession}/changes/diff?path=local.txt`)).status,
                200,
            );
            assert.equal((await apiGet(token, `/api/c/${localSession}/branches`)).status, 200);
        }

        // Native local 404 message preserved.
        const missingLocal = await apiGet(
            app.config.ownerToken,
            `/api/c/${localSession}/view?path=does-not-exist.txt`,
        );

        assert.equal(missingLocal.status, 404);
        assert.match((await missingLocal.json()).error, /does-not-exist\.txt is not there/);

        // 2. Provider without `workspaceAccess` (e.g. gondolin) stays on the old 400 path.
        const removeGondolin = app.registerWorkspaceProvider("gondolin", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: work }),
            resolveCwd: async (cwd) => cwd,
        });
        const gondolinSession = await newSession(app, "gondolin://sb-1/workspace");

        try {
            for (const path of [
                `/api/c/${gondolinSession}/files`,
                `/api/c/${gondolinSession}/view?path=.`,
                `/api/c/${gondolinSession}/changes`,
                `/api/c/${gondolinSession}/changes/diff?path=a.txt`,
                `/api/c/${gondolinSession}/branches`,
            ]) {
                const res = await apiGet(app.config.ownerToken, path);

                assert.equal(res.status, 400, `gondolin ${path} must stay 400`);
                assert.match((await res.json()).error, /remote workspaces/);
            }
        } finally {
            removeGondolin();
        }

        // 3. Windows SSH machine and disabled SSH machine via real RemoteMachinesRuntime (zero SSH calls).
        let envCalls = 0;
        const runtime = createRemoteMachinesRuntime(
            { dataDir: app.dataDir },
            {
                envOverride: (_id, path) => {
                    envCalls += 1;

                    return new NodeExecutionEnv({ cwd: path });
                },
            },
        );
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        try {
            await runtime.registry.add({
                id: "win",
                name: "Windows Box",
                mode: "managed",
                host: "127.0.0.1",
            });
            await runtime.registry.setPlatform("win", {
                platform: "win32",
                arch: "x64",
                home: "C:\\Users\\owner",
            });
            await runtime.registry.add({
                id: "lin",
                name: "Linux Box",
                mode: "managed",
                host: "127.0.0.1",
            });
            await runtime.registry.setPlatform("lin", {
                platform: "linux",
                arch: "x64",
                home: "/home/owner",
            });
            writeAcceptedKeys(runtime.knownHostsFile, ["win", "lin"]);
            runtime.invalidateKnownHosts();
            runtime.sync();

            // Create Windows session directly via a one-off stub-free path by setting cwd in SessionsDoc + AgentDoc.
            const winSession = await newSession(app, localRepo);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(winSession)]!.cwd = "ssh://win/C:/repo";
                (await tx.doc(AgentDoc, winSession)).cwd = "ssh://win/C:/repo";
            }, context);

            // Owner room view for Windows machine does NOT advertise workspaceRead or trigger env calls.
            const winTab = fakeTab(winSession, me);

            await app.attach(winTab.client);

            try {
                await until(() => winTab.last("view") !== undefined, "windows room view");
                assert.equal(winTab.field("workspaceRead"), null);
                assert.equal(winTab.field("branch"), null);
                assert.equal(envCalls, 0);
            } finally {
                app.detach(winTab.client);
            }

            // Direct owner HTTP calls to Windows machine return explicit 400 unsupported_platform with zero env calls.
            for (const path of [
                `/api/c/${winSession}/files`,
                `/api/c/${winSession}/view?path=.`,
                `/api/c/${winSession}/changes`,
                `/api/c/${winSession}/changes/diff?path=a.txt`,
                `/api/c/${winSession}/branches`,
            ]) {
                const res = await apiGet(app.config.ownerToken, path);

                assert.equal(res.status, 400, `Windows ${path} must return 400`);
                assert.match((await res.json()).error, /not supported for this remote platform/i);
            }

            assert.equal(envCalls, 0, "Windows denials must perform zero env/network calls");

            // Linux machine: first populate cache as owner, then disable machine -> 409 immediately, cache cleared.
            const linSession = await newSession(app, `ssh://lin${localRepo}`);
            const beforeDisable = await apiGet(app.config.ownerToken, `/api/c/${linSession}/files`);

            assert.equal(beforeDisable.status, 200);

            await runtime.registry.setEnabled("lin", false);
            runtime.sync();
            const envCallsBeforeDisabled = envCalls;

            for (const path of [
                `/api/c/${linSession}/files`,
                `/api/c/${linSession}/view?path=local.txt`,
                `/api/c/${linSession}/changes`,
                `/api/c/${linSession}/changes/diff?path=local.txt`,
                `/api/c/${linSession}/branches`,
            ]) {
                const res = await apiGet(app.config.ownerToken, path);

                assert.equal(res.status, 409, `disabled machine ${path} must return 409`);
            }

            assert.equal(
                envCalls,
                envCallsBeforeDisabled,
                "disabled machine must fail closed before env/network I/O",
            );
        } finally {
            removeSsh();
            runtime.close();
        }

        // 4. Hostile WorkspaceAccess throwing raw diagnostic markers must be redacted at HTTP boundary.
        const rawMarker = "RAW_HTTP_LEAK_MARKER_99f1c3";
        const hostileAccess: WorkspaceAccess = {
            listDir: async () => {
                throw new WorkspaceAccessError("unavailable", `dir leak ${rawMarker}`);
            },
            listFiles: async () => {
                throw new Error(`raw files leak ${rawMarker}`);
            },
            viewFile: async () => {
                throw new WorkspaceAccessError("invalid_path", `raw view leak ${rawMarker}`);
            },
            readFile: async () => {
                throw new WorkspaceAccessError("forbidden", `raw read leak ${rawMarker}`);
            },
            gitHead: async () => {
                throw new Error(`raw head leak ${rawMarker}`);
            },
            gitChanges: async () => {
                throw new WorkspaceAccessError("git_unsafe", `raw changes leak ${rawMarker}`);
            },
            gitDiff: async () => {
                throw new Error(`raw diff leak ${rawMarker}`);
            },
            gitBranches: async () => {
                throw new WorkspaceAccessError("timeout", `raw branches leak ${rawMarker}`);
            },
        };
        const removeHostile = app.registerWorkspaceProvider("custom", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: work }),
            resolveCwd: async (cwd) => cwd,
            workspaceAccess: () => hostileAccess,
        });

        try {
            const hostileSession = await newSession(app, "custom://box/srv/app");

            for (const [path, expectedStatus] of [
                [`/api/c/${hostileSession}/files`, 503],
                [`/api/c/${hostileSession}/view?path=a.txt`, 400],
                [`/api/c/${hostileSession}/changes`, 409],
                [`/api/c/${hostileSession}/changes/diff?path=a.txt`, 503],
                [`/api/c/${hostileSession}/branches`, 504],
            ] as const) {
                const res = await apiGet(app.config.ownerToken, path);
                const text = await res.text();

                assert.equal(res.status, expectedStatus, `hostile ${path}`);
                assert.equal(
                    text.includes(rawMarker),
                    false,
                    `hostile ${path} leaked raw marker: ${text}`,
                );
            }
        } finally {
            removeHostile();
        }
    } finally {
        await http.close();
        await app.close();
    }
});

test(
    "real local loopback sshd + disposable git checkout: owner reads, guest/viewer denial before SSH, rule 33 drivers neutralized, zero read audit",
    { skip: sshdSkip },
    async () => {
        const sshd = fixture!;
        const outer = makeTempDir("sshd-read");
        const repo = join(outer, "repo");
        const outside = join(outer, "outside");
        const driverMarker = join(outer, "driver-must-not-run");

        mkdirSync(join(repo, "sub"), { recursive: true });
        mkdirSync(join(repo, ".pi", "agent"), { recursive: true });
        mkdirSync(outside, { recursive: true });
        gitInit(repo);

        writeFileSync(join(repo, "README.md"), "# Loopback SSH Repo\n");
        writeFileSync(join(repo, "sub", "hello.txt"), "hello ssh v1\n");
        writeFileSync(join(repo, ".env.example"), "TOKEN=placeholder\n");
        writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil diff=evil\n");
        gitCommitAll(repo, "init");

        // Configure hostile filter/diff drivers in repo config that would touch `driverMarker` if run.
        execFileSync("git", ["config", "filter.evil.clean", `touch ${driverMarker}`], {
            cwd: repo,
        });
        execFileSync("git", ["config", "filter.evil.smudge", `touch ${driverMarker}`], {
            cwd: repo,
        });
        execFileSync("git", ["config", "diff.evil.textconv", `touch ${driverMarker}`], {
            cwd: repo,
        });
        execFileSync("git", ["branch", "release/v1"], { cwd: repo });

        // Working tree edits, untracked file, tricky `-` filename, portable secrets, and symlinks.
        writeFileSync(join(repo, "sub", "hello.txt"), "hello ssh v2\n");
        writeFileSync(join(repo, "new-note.txt"), "untracked content\n");
        writeFileSync(join(repo, "-"), "dash-over-ssh\n");
        writeFileSync(join(repo, ".env"), "SSH_REMOTE_SECRET=never-expose\n");
        writeFileSync(join(repo, ".pi", "agent", "auth.json"), '{"key":"SSH_AUTH_SECRET"}\n');
        writeFileSync(join(outside, "escape-target.txt"), "OUTSIDE_SSH_SECRET\n");
        symlinkSync(join(outside, "escape-target.txt"), join(repo, "escape-link.txt"));
        symlinkSync(join(repo, ".env"), join(repo, "env-link.txt"));

        const app = await openApp(scriptedModel(), join(helpersRoot, "data-rwr-sshd"));
        const runtime = createRemoteMachinesRuntime({ dataDir: app.dataDir });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);
        const http = await startHttpServer(app);

        try {
            await runtime.registry.add({
                id: "box",
                name: "Loopback Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd.port,
                user: currentUser,
                identityFile: sshd.userKeyFile,
            });
            runtime.sync();

            const conns = runtime.connections()!;
            const scanned = await conns.scanHostKey("box");

            await conns.acceptHostKey("box", scanned.lines);
            runtime.invalidateKnownHosts();
            runtime.sync();

            // Record Linux platform directly (without leaving an open connection before the guest check).
            await runtime.registry.setPlatform("box", {
                platform: "linux",
                arch: process.arch === "arm64" ? "arm64" : "x64",
                home: sshd.home,
            });
            runtime.sync();

            // Seed session with canonical ssh:// URI directly so NO SSH connection is opened yet.
            const sshCwd = `ssh://box${repo}`;
            const sessionId = await newSession(app, work);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(sessionId)]!.cwd = sshCwd;
                (await tx.doc(AgentDoc, sessionId)).cwd = sshCwd;
            }, context);

            const guest = app.config.addUser("SshGuest", "guest");
            const viewer = app.config.addUser("SshViewer", "viewer");
            const apiGet = (token: string, path: string) =>
                fetch(`${http.baseUrl}${path}`, {
                    headers: { authorization: `Bearer ${token}` },
                });
            const apiPost = (token: string, path: string, body: unknown) =>
                fetch(`${http.baseUrl}${path}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${token}`,
                        "x-pocket": "1",
                        "content-type": "application/json",
                    },
                    body: JSON.stringify(body),
                });

            // 1. Before owner acts: guest and viewer direct HTTP requests + room attach must fail
            //    with 403 / null WITHOUT creating any SSH connection!
            assert.equal(runtime.connections()?.remote("box"), undefined);

            const guestTab = fakeTab(sessionId, guest.user);
            const viewerTab = fakeTab(sessionId, viewer.user);

            await app.attach(guestTab.client);
            await app.attach(viewerTab.client);

            try {
                await until(
                    () =>
                        guestTab.last("view") !== undefined && viewerTab.last("view") !== undefined,
                    "guest and viewer attach to ssh room",
                );
                assert.equal(guestTab.field("workspaceRead"), null);
                assert.equal(viewerTab.field("workspaceRead"), null);
                assert.equal(guestTab.field("branch"), null);
                assert.equal(viewerTab.field("branch"), null);

                for (const token of [guest.token, viewer.token]) {
                    for (const path of [
                        `/api/c/${sessionId}/files`,
                        `/api/c/${sessionId}/view?path=README.md`,
                        `/api/c/${sessionId}/changes`,
                        `/api/c/${sessionId}/changes/diff?path=sub/hello.txt`,
                        `/api/c/${sessionId}/branches`,
                    ]) {
                        assert.equal((await apiGet(token, path)).status, 403);
                    }
                }

                // Proof: ZERO SSH connections were established by any non-owner request!
                assert.equal(
                    runtime.connections()?.remote("box"),
                    undefined,
                    "unauthorized requests must not establish any SSH connection",
                );

                // 2. Owner attaches to room and exercises all 5 read-only endpoints over real loopback SSH.
                const ownerTab = fakeTab(sessionId, owner(app));

                await app.attach(ownerTab.client);

                try {
                    await until(
                        () => ownerTab.field("branch") !== null,
                        "owner receives live remote branch over real loopback sshd",
                    );
                    assert.deepEqual(ownerTab.field("workspaceRead"), {
                        files: true,
                        changes: true,
                        branches: true,
                        write: false,
                    });
                    assert.deepEqual(ownerTab.field("branch"), { branch: "main" });
                    // Guest and viewer still see null!
                    assert.equal(guestTab.field("workspaceRead"), null);
                    assert.equal(viewerTab.field("workspaceRead"), null);
                    assert.equal(guestTab.field("branch"), null);
                    assert.equal(viewerTab.field("branch"), null);

                    // GET /files
                    const filesRes = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/files`,
                    );

                    assert.equal(filesRes.status, 200);
                    const filesBody = (await filesRes.json()) as { files: string[] };

                    assert.ok(filesBody.files.includes("README.md"));
                    assert.ok(filesBody.files.includes("sub/hello.txt"));
                    assert.ok(filesBody.files.includes(".env.example"));
                    assert.equal(filesBody.files.includes(".env"), false);
                    assert.equal(filesBody.files.includes(".pi/agent/auth.json"), false);
                    assert.equal(filesBody.files.includes("escape-link.txt"), false);
                    assert.equal(filesBody.files.includes("env-link.txt"), false);

                    // GET /view (directory, nested file, secret refusal, symlink refusal)
                    const viewDir = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/view?path=.`,
                    );

                    assert.equal(viewDir.status, 200);
                    const viewDirBody = (await viewDir.json()) as {
                        kind: string;
                        entries: { name: string }[];
                    };

                    assert.equal(viewDirBody.kind, "folder");
                    assert.ok(viewDirBody.entries.some((e) => e.name === "README.md"));
                    assert.equal(
                        viewDirBody.entries.some((e) => e.name === ".env"),
                        false,
                    );

                    const viewNested = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/view?path=sub/hello.txt`,
                    );

                    assert.equal(viewNested.status, 200);
                    assert.equal((await viewNested.json()).text, "hello ssh v2\n");

                    assert.equal(
                        (await apiGet(app.config.ownerToken, `/api/c/${sessionId}/view?path=.env`))
                            .status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiGet(
                                app.config.ownerToken,
                                `/api/c/${sessionId}/view?path=env-link.txt`,
                            )
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiGet(
                                app.config.ownerToken,
                                `/api/c/${sessionId}/view?path=.pi/agent/auth.json`,
                            )
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiGet(
                                app.config.ownerToken,
                                `/api/c/${sessionId}/view?path=escape-link.txt`,
                            )
                        ).status,
                        400,
                    );

                    // GET /changes
                    const changesRes = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes`,
                    );

                    assert.equal(changesRes.status, 200);
                    const changesBody = (await changesRes.json()) as {
                        repo?: { branch?: string };
                        files: { path: string; kind: string }[];
                    };

                    assert.equal(changesBody.repo?.branch, "main");
                    assert.ok(changesBody.files.some((f) => f.path === "sub/hello.txt"));
                    assert.ok(changesBody.files.some((f) => f.path === "new-note.txt"));
                    assert.ok(changesBody.files.some((f) => f.path === "-"));
                    assert.equal(
                        changesBody.files.some(
                            (f) =>
                                f.path === ".env" ||
                                f.path === "env-link.txt" ||
                                f.path === "escape-link.txt",
                        ),
                        false,
                    );

                    // GET /changes/diff (modified file & `-` filename)
                    const diffRes = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/diff?path=sub/hello.txt`,
                    );

                    assert.equal(diffRes.status, 200);
                    const diffText = await diffRes.text();

                    assert.ok(diffText.includes("-hello ssh v1"));
                    assert.ok(diffText.includes("+hello ssh v2"));

                    const dashDiff = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/diff?path=-`,
                    );

                    assert.equal(dashDiff.status, 200);
                    assert.ok((await dashDiff.text()).includes("+dash-over-ssh"));

                    // GET /branches
                    const branchesRes = await apiGet(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/branches`,
                    );

                    assert.equal(branchesRes.status, 200);
                    const branchesBody = (await branchesRes.json()) as {
                        head?: { branch?: string };
                        local: { name: string }[];
                    };

                    assert.equal(branchesBody.head?.branch, "main");
                    assert.ok(branchesBody.local.some((b) => b.name === "release/v1"));

                    // Explicit owner `@` mention over real loopback SSH.
                    const mentioned = await app.commands.submit(sessionId, owner(app), {
                        text: "review @sub/hello.txt and @.env and @escape-link.txt",
                        inlineFiles: true,
                        requestId: "sshd-inline-1",
                    });

                    await (await app.harness.submission(mentioned.submissionId, context))!.wait(
                        context,
                    );
                    const texts = (await modelTexts(app, sessionId)).join("\n");

                    assert.ok(texts.includes('<file name=\\"sub/hello.txt\\">'));
                    assert.ok(texts.includes("hello ssh v2"));
                    assert.equal(texts.includes("SSH_REMOTE_SECRET"), false);
                    assert.equal(texts.includes("OUTSIDE_SSH_SECRET"), false);

                    // Rule 33: configured hostile filter/diff drivers were neutralized and never ran.
                    assert.equal(
                        existsSync(driverMarker),
                        false,
                        "configured Git filter/diff driver must never execute over SSH",
                    );

                    // Mutations remain blocked (400).
                    assert.equal(
                        (
                            await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch`, {
                                name: "release/v1",
                            })
                        ).status,
                        400,
                    );
                    assert.equal(
                        (
                            await apiPost(
                                app.config.ownerToken,
                                `/api/c/${sessionId}/changes/revert`,
                                { path: "sub/hello.txt" },
                            )
                        ).status,
                        400,
                    );

                    // Confirm the real loopback sshd connection was actually used and used isolated HOME.
                    assert.equal(runtime.connections()?.remote("box")?.home, sshd.home);

                    // Read-only workspaceAccess operations must not create mutating exec audit entries.
                    await runtime.audit.drain();

                    if (existsSync(runtime.audit.file)) {
                        const auditKinds = readFileSync(runtime.audit.file, "utf8")
                            .split("\n")
                            .filter((line) => line.trim() !== "")
                            .map((line) => (JSON.parse(line) as { kind: string }).kind);

                        assert.equal(
                            auditKinds.includes("exec"),
                            false,
                            `reads must not log exec audit entries (saw: ${auditKinds.join(", ")})`,
                        );
                    }
                } finally {
                    app.detach(ownerTab.client);
                }
            } finally {
                app.detach(guestTab.client);
                app.detach(viewerTab.client);
            }
        } finally {
            await http.close();
            removeSsh();
            runtime.close();
            await app.close();
        }
    },
);

test("async delivery boundary: delayed reads refuse delivery after demotion, move, provider swap, or machine disable, redact unavailable errors, and clear caches/views", async () => {
    const outer = makeTempDir("async-fence");
    const repoA = join(outer, "repo-a");
    const repoB = join(outer, "repo-b");

    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    gitInit(repoA);
    writeFileSync(join(repoA, "hello.txt"), "DELAYED_SECRET_BODY_A\n");
    gitCommitAll(repoA, "init a");
    writeFileSync(join(repoA, "hello.txt"), "DELAYED_SECRET_BODY_A_V2\n");

    gitInit(repoB);
    writeFileSync(join(repoB, "other.txt"), "REPO_B_BODY\n");
    gitCommitAll(repoB, "init b");

    const model = scriptedModel(() => fauxAssistantMessage([fauxText("noted")]));
    const app = await openApp(model, join(helpersRoot, "data-rwr-async-fence"));
    const http = await startHttpServer(app);
    const apiGet = (token: string, path: string) =>
        fetch(`${http.baseUrl}${path}`, {
            headers: { authorization: `Bearer ${token}` },
        });

    const makeLatch = () => {
        let enteredResolve!: () => void;
        let releaseResolve!: () => void;
        const entered = new Promise<void>((resolve) => {
            enteredResolve = resolve;
        });
        const release = new Promise<void>((resolve) => {
            releaseResolve = resolve;
        });

        return {
            entered,
            enter: () => enteredResolve(),
            wait: () => release,
            release: () => releaseResolve(),
        };
    };

    try {
        const me = owner(app);
        const liveOwner = app.config.userById(me.id) as {
            role: "owner" | "guest" | "viewer";
            sessions?: string[];
        };
        const ownerSnapshot = { ...me };

        const setLiveOwnerRole = (role: "owner" | "guest" | "viewer") => {
            liveOwner.role = role;
        };

        // 1. Provider-supplied `unavailable` diagnostic strings must be redacted on all 5 read routes.
        const rawUnavailable = "RAW_UNAVAILABLE_SECRET_DIAG_77a2b1";
        const removeUnavailable = app.registerWorkspaceProvider("diag", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: repoA }),
            resolveCwd: async (cwd) => cwd,
            unavailable: () => rawUnavailable,
            workspaceAccess: () =>
                new EnvWorkspaceAccess({
                    env: new NodeExecutionEnv({ cwd: repoA }),
                    rootPath: repoA,
                    platform: "linux",
                }),
        });

        try {
            const diagSession = await newSession(app, `diag://box${repoA}`);

            for (const path of [
                `/api/c/${diagSession}/files`,
                `/api/c/${diagSession}/view?path=hello.txt`,
                `/api/c/${diagSession}/changes`,
                `/api/c/${diagSession}/changes/diff?path=hello.txt`,
                `/api/c/${diagSession}/branches`,
            ]) {
                const res = await apiGet(app.config.ownerToken, path);
                const body = await res.text();

                assert.equal(res.status, 409, `unavailable ${path} must return 409`);
                assert.equal(
                    body.includes(rawUnavailable),
                    false,
                    `unavailable ${path} leaked raw provider diagnostic: ${body}`,
                );
            }
        } finally {
            removeUnavailable();
        }

        // 2. Paused provider reads + live owner demotion: HTTP reads fail 403, caches stay empty,
        //    delayed @ mention delivers zero file blocks, and delayed remote head redraws to null.
        let activeLatch: ReturnType<typeof makeLatch> | undefined;
        let headBranchName = "main";
        let providerAcquireCount = 0;

        const makePausedAccess = (dir: string): WorkspaceAccess => {
            const inner = new EnvWorkspaceAccess({
                env: new NodeExecutionEnv({ cwd: dir }),
                rootPath: dir,
                platform: "linux",
            });

            const gate = async <T>(work: () => Promise<T>): Promise<T> => {
                const latch = activeLatch;

                if (latch !== undefined) {
                    latch.enter();
                    await latch.wait();
                }

                return work();
            };

            return {
                listDir: (path, options) => gate(() => inner.listDir(path, options)),
                listFiles: (options) => gate(() => inner.listFiles(options)),
                readFile: (path, options) => gate(() => inner.readFile(path, options)),
                viewFile: (path, options) => gate(() => inner.viewFile(path, options)),
                gitHead: () =>
                    gate(async () => ({
                        branch: headBranchName,
                    })),
                gitChanges: (options) => gate(() => inner.gitChanges(options)),
                gitDiff: (path, options) => gate(() => inner.gitDiff(path, options)),
                gitBranches: (options) => gate(() => inner.gitBranches(options)),
            };
        };

        let unavailableReason: string | undefined;
        let removePaused = app.registerWorkspaceProvider("fence", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: repoA }),
            resolveCwd: async (cwd) => cwd,
            describe: () => ({ platform: "linux", displayPath: repoA }),
            maySteer: () => true,
            unavailable: () => unavailableReason,
            workspaceAccess: () => {
                providerAcquireCount += 1;

                return makePausedAccess(repoA);
            },
        });

        try {
            const sessionId = await newSession(app, `fence://box${repoA}`);

            // Prime an owner tab so it initially receives `workspaceRead` and `branch: main`.
            const ownerTab = fakeTab(sessionId, me);

            await app.attach(ownerTab.client);

            try {
                await until(
                    () =>
                        ownerTab.field("workspaceRead") !== null &&
                        (ownerTab.field("branch") as { branch?: string } | null)?.branch === "main",
                    "owner tab receives initial remote branch",
                );

                // 2a. Pause all 5 HTTP read routes + delayed remote head refresh, then demote owner.
                const paths = [
                    `/api/c/${sessionId}/files`,
                    `/api/c/${sessionId}/view?path=hello.txt`,
                    `/api/c/${sessionId}/changes`,
                    `/api/c/${sessionId}/changes/diff?path=hello.txt`,
                    `/api/c/${sessionId}/branches`,
                ];

                for (const path of paths) {
                    const latch = makeLatch();

                    activeLatch = latch;
                    const responsePromise = apiGet(app.config.ownerToken, path);

                    try {
                        await latch.entered;
                        setLiveOwnerRole("guest");
                    } finally {
                        latch.release();
                    }

                    const res = await responsePromise;
                    const body = await res.text();

                    setLiveOwnerRole("owner");
                    activeLatch = undefined;

                    assert.equal(res.status, 403, `demoted mid-flight ${path} must return 403`);
                    assert.equal(
                        body.includes("DELAYED_SECRET_BODY_A"),
                        false,
                        `demoted mid-flight ${path} must not leak body`,
                    );
                }

                // 2b. Delayed remote head refresh during demotion must NOT deliver delayed branch,
                //     must NOT cache it, and must redraw the owner tab back to null.
                headBranchName = "DELAYED_SECRET_BRANCH";
                const headLatch = makeLatch();

                activeLatch = headLatch;
                const headPromise = app.workspace.refreshRemoteHead(sessionId, ownerSnapshot, {
                    force: true,
                });

                try {
                    await headLatch.entered;
                    setLiveOwnerRole("guest");
                } finally {
                    headLatch.release();
                }

                const headResult = await headPromise;

                activeLatch = undefined;
                assert.equal(headResult?.head, null);
                assert.equal(headResult?.invalidated, true);
                // Re-promote and confirm cache does not hold DELAYED_SECRET_BRANCH.
                setLiveOwnerRole("owner");
                assert.equal(app.workspace.cachedRemoteHead(sessionId, ownerSnapshot), undefined);

                // Also verify room redraw path clears stale owner tab state without leaking delayed branch.
                headBranchName = "main";
                await app.workspace.refreshRemoteHead(sessionId, ownerSnapshot, { force: true });
                app.refreshViews();
                await until(
                    () =>
                        (ownerTab.field("branch") as { branch?: string } | null)?.branch === "main",
                    "owner tab refreshed back to main",
                );

                headBranchName = "SHOULD_NEVER_PUSH_BRANCH";
                const roomHeadLatch = makeLatch();

                activeLatch = roomHeadLatch;
                // Trigger room refresh by invalidating cache and calling refreshViews via a fresh room push.
                app.workspace.invalidateRemoteForConversation(sessionId, `fence://box${repoA}`);
                const callsBefore = providerAcquireCount;

                app.refreshViews();

                try {
                    await roomHeadLatch.entered;
                    setLiveOwnerRole("guest");
                } finally {
                    roomHeadLatch.release();
                }

                await until(
                    () =>
                        ownerTab.field("workspaceRead") === null &&
                        ownerTab.field("branch") === null,
                    "demoted tab redraws workspaceRead and branch to null",
                );
                assert.ok(providerAcquireCount >= callsBefore);
                const allViewText = JSON.stringify(ownerTab.events);

                assert.equal(
                    allViewText.includes("SHOULD_NEVER_PUSH_BRANCH"),
                    false,
                    "room must never push delayed branch after demotion",
                );
                setLiveOwnerRole("owner");
                activeLatch = undefined;

                // 2c. Delayed `@` mention expansion during demotion delivers ZERO file blocks.
                const mentionLatch = makeLatch();

                activeLatch = mentionLatch;
                const submitPromise = app.commands.submit(sessionId, ownerSnapshot, {
                    text: "check @hello.txt after demotion",
                    inlineFiles: true,
                    requestId: "fence-demote-mention-1",
                });

                try {
                    await mentionLatch.entered;
                    setLiveOwnerRole("guest");
                } finally {
                    mentionLatch.release();
                }

                const submitted = await submitPromise;

                await (await app.harness.submission(submitted.submissionId, context))!.wait(
                    context,
                );
                setLiveOwnerRole("owner");
                activeLatch = undefined;

                const mentionTexts = (await modelTexts(app, sessionId)).join("\n");

                assert.equal(
                    mentionTexts.includes("DELAYED_SECRET_BODY_A"),
                    false,
                    "delayed @ mention must not deliver remote file content after demotion",
                );

                // 3. Delayed read + session move (`cwd` change) fails closed with 409 and delivers nothing.
                const moveLatch = makeLatch();

                activeLatch = moveLatch;
                const moveBranchesPromise = apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/branches`,
                );

                try {
                    await moveLatch.entered;
                    await app.harness.commit(async (tx) => {
                        const meta = (await tx.doc(SessionsDoc)).items[String(sessionId)];

                        if (meta !== undefined) {
                            meta.cwd = `fence://box${repoB}`;
                        }

                        const agentDoc = await tx.doc(AgentDoc, sessionId);

                        agentDoc.cwd = `fence://box${repoB}`;
                    }, context);
                } finally {
                    moveLatch.release();
                }

                const moveRes = await moveBranchesPromise;

                activeLatch = undefined;
                assert.equal(moveRes.status, 409, "moved session mid-flight branches must be 409");

                // Move back to repoA for provider swap check.
                await app.harness.commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(sessionId)];

                    if (meta !== undefined) {
                        meta.cwd = `fence://box${repoA}`;
                    }

                    const agentDoc = await tx.doc(AgentDoc, sessionId);

                    agentDoc.cwd = `fence://box${repoA}`;
                }, context);

                // 4. Delayed read + provider replacement fails closed with 409 and delivers nothing.
                const swapLatch = makeLatch();

                activeLatch = swapLatch;
                const swapViewPromise = apiGet(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/view?path=hello.txt`,
                );
                let removeReplacement: (() => void) | undefined;

                try {
                    await swapLatch.entered;
                    removeReplacement = app.registerWorkspaceProvider("fence", {
                        isolated: true,
                        env: () => new NodeExecutionEnv({ cwd: repoB }),
                        resolveCwd: async (cwd) => cwd,
                        describe: () => ({ platform: "linux", displayPath: repoB }),
                        workspaceAccess: () =>
                            new EnvWorkspaceAccess({
                                env: new NodeExecutionEnv({ cwd: repoB }),
                                rootPath: repoB,
                                platform: "linux",
                            }),
                    });
                } finally {
                    swapLatch.release();
                }

                const swapRes = await swapViewPromise;
                const swapBody = await swapRes.text();

                removeReplacement?.();
                activeLatch = undefined;
                assert.equal(swapRes.status, 409, "replaced provider mid-flight view must be 409");
                assert.equal(swapBody.includes("DELAYED_SECRET_BODY_A"), false);

                // 5. Delayed read + provider becoming unavailable mid-flight returns redacted 409.
                const disableLatch = makeLatch();

                activeLatch = disableLatch;
                const disablePromise = apiGet(app.config.ownerToken, `/api/c/${sessionId}/files`);

                try {
                    await disableLatch.entered;
                    unavailableReason = rawUnavailable;
                } finally {
                    disableLatch.release();
                }

                const disableRes = await disablePromise;
                const disableBody = await disableRes.text();

                unavailableReason = undefined;
                activeLatch = undefined;
                assert.equal(disableRes.status, 409, "disabled mid-flight files must be 409");
                assert.equal(disableBody.includes(rawUnavailable), false);
                assert.equal(disableBody.includes("hello.txt"), false);
            } finally {
                app.detach(ownerTab.client);
            }
        } finally {
            removePaused();
        }

        // 6. RemoteMachinesRuntime generation bump: machine disabled AND re-enabled mid-flight
        //    still fails closed before delivering the delayed read result.
        const runtimeDataDir = makeTempDir("rt-gen");
        let rtLatch: ReturnType<typeof makeLatch> | undefined;
        const runtime = createRemoteMachinesRuntime(
            { dataDir: runtimeDataDir },
            {
                envOverride: (_id, remotePath) => {
                    const inner = new NodeExecutionEnv({ cwd: remotePath });
                    const origRead = inner.openBinaryReader.bind(inner);

                    inner.openBinaryReader = async (path, options, ctx) => {
                        const latch = rtLatch;

                        if (latch !== undefined) {
                            latch.enter();
                            await latch.wait();
                        }

                        return origRead(path, options, ctx);
                    };

                    return inner;
                },
            },
        );
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        try {
            await runtime.registry.add({
                mode: "managed",
                id: "genbox",
                name: "Gen Box",
                host: "127.0.0.1",
                port: 2222,
                enabled: true,
            });
            await runtime.registry.setPlatform("genbox", {
                platform: "linux",
                arch: "x64",
                home: "/home/dev",
            });
            writeAcceptedKeys(runtime.knownHostsFile, ["genbox"]);
            runtime.invalidateKnownHosts();
            runtime.sync();

            const genSession = await newSession(app, `ssh://genbox${repoA}`);
            const latch = makeLatch();

            rtLatch = latch;
            const resPromise = apiGet(
                app.config.ownerToken,
                `/api/c/${genSession}/view?path=hello.txt`,
            );

            try {
                await latch.entered;
                await runtime.registry.setEnabled("genbox", false);
                runtime.sync();
                await runtime.registry.setEnabled("genbox", true);
                runtime.sync();
            } finally {
                latch.release();
            }

            const res = await resPromise;
            const body = await res.text();

            rtLatch = undefined;
            assert.ok(
                res.status === 409 || res.status === 503,
                `disabled-and-reenabled machine mid-flight must fail closed (got ${res.status})`,
            );
            assert.equal(body.includes("DELAYED_SECRET_BODY_A"), false);
        } finally {
            removeSsh();
            runtime.close();
        }
    } finally {
        await http.close();
        await app.close();
    }
});
