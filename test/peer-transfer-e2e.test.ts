/**
 * Two-disposable-loopback-server E2E integration tests for M5 P3 slice 4c:
 * user-confirmed move of an idle eligible local session (including safe tracked Git state)
 * from home server A to paired peer server B.
 *
 * Fixture disclosure:
 * - Uses disposable loopback `PocketApp` instances (`127.0.0.1:0`), synthetic local Git repos
 *   created in temp directories, and scripted faux models (`faux/faux-1`) with latched `finally`
 *   teardown. Zero real remote hosts, live sign-ins, external listeners, or network Git calls.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import {
    createServer,
    type IncomingHttpHeaders,
    request as httpRequest,
    type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { type ConversationId, UserEntry } from "@earendil-works/pi-durable";
import { cleanUp, home, owner, scriptedModel, until } from "./helpers.ts";
import { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type { PeerIngressLimits } from "../src/server/http/peer-routes.ts";
import {
    ceilingFromPreset,
    formatPeerOperationKey,
    generatePeerNonce,
    hashPeerTransferIntentFromDigest,
    loadPeerIdentity,
    type PeerAuditOp,
    PeerProtocolError,
    signPeerRequest,
} from "../src/server/peers/index.ts";

const ALLOWED_MODEL = "faux/faux-1";

interface DisposableBag {
    servers: Server[];
    apps: PocketApp[];
    tempDirs: string[];
}

function makeBag(): DisposableBag {
    return {
        servers: [],
        apps: [],
        tempDirs: [],
    };
}

async function releaseBag(bag: DisposableBag): Promise<void> {
    for (const server of bag.servers.splice(0).reverse()) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    for (const app of bag.apps.splice(0).reverse()) {
        try {
            await app.close();
        } catch {
            // already closed
        }
    }

    for (const dir of bag.tempDirs.splice(0).reverse()) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}

function runGitSync(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test Owner",
            GIT_AUTHOR_EMAIL: "owner@example.test",
            GIT_COMMITTER_NAME: "Test Owner",
            GIT_COMMITTER_EMAIL: "owner@example.test",
            GIT_TERMINAL_PROMPT: "0",
            LC_ALL: "C",
        },
    }).trim();
}

function createSharedSyntheticRepos(bag: DisposableBag): {
    readonly repoA: string;
    readonly repoB: string;
    readonly baseSha: string;
} {
    const dir = mkdtempSync(join(tmpdir(), "pocket-transfer-e2e-git-"));

    bag.tempDirs.push(dir);

    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");

    mkdirSync(repoA, { recursive: true });
    runGitSync(repoA, ["init", "-b", "main"]);
    writeFileSync(join(repoA, "README.md"), "# Demo Project\nline one\n", "utf8");
    writeFileSync(join(repoA, "keep.txt"), "unchanged\n", "utf8");
    writeFileSync(join(repoA, "remove-me.txt"), "obsolete\n", "utf8");
    runGitSync(repoA, ["add", "."]);
    runGitSync(repoA, ["commit", "-m", "initial base commit"]);

    const baseSha = runGitSync(repoA, ["rev-parse", "HEAD"]);

    runGitSync(dir, ["clone", repoA, repoB]);
    // Remove origin remote on B so B cannot fetch anything even accidentally.
    runGitSync(repoB, ["remote", "remove", "origin"]);

    return { repoA, repoB, baseSha };
}

async function startDisposableServer(
    bag: DisposableBag,
    options: {
        readonly name: string;
        readonly cwd: string;
        readonly dataDir?: string;
        readonly port?: number;
        readonly peerIngress?: Partial<PeerIngressLimits>;
        readonly withGuest?: boolean;
        readonly replyText?: string;
    },
): Promise<{
    readonly app: PocketApp;
    readonly server: Server;
    readonly url: string;
    readonly dataDir: string;
    readonly ownerToken: string;
    readonly guestToken?: string;
    readonly modelCalls: () => number;
}> {
    const dataDir =
        options.dataDir ?? mkdtempSync(join(tmpdir(), `pocket-transfer-e2e-${options.name}-`));

    if (options.dataDir === undefined) {
        bag.tempDirs.push(dataDir);
    }

    let calls = 0;
    const replyText = options.replyText ?? "Resumed on destination successfully.";
    const faux = scriptedModel(() => {
        calls += 1;

        return fauxAssistantMessage([fauxText(replyText)]);
    });
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: options.cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        home,
    });

    bag.apps.push(app);

    const ownerToken = app.config.ownerToken;
    let guestToken: string | undefined;

    if (options.withGuest) {
        const guest = app.config.addUser("Guest User", "guest");

        guestToken = guest.token;
    }

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        ...(options.peerIngress === undefined ? {} : { peerIngress: options.peerIngress }),
    });
    const server = createServer(handler);

    bag.servers.push(server);

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
    });

    const address = server.address();

    assert.ok(address !== null && typeof address === "object");

    return {
        app,
        server,
        url: `http://127.0.0.1:${address.port}`,
        dataDir,
        ownerToken,
        ...(guestToken === undefined ? {} : { guestToken }),
        modelCalls: () => calls,
    };
}

async function apiJson(
    baseUrl: string,
    token: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
): Promise<{ readonly status: number; readonly data: Record<string, unknown> }> {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data: Record<string, unknown> = {};

    try {
        data = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
    } catch {
        data = { raw: text };
    }

    return { status: response.status, data };
}

async function postOversizeExpectEarlyResponse(
    url: string,
    headers: Record<string, string>,
    mode:
        | { readonly kind: "content-length"; readonly byteLength: number }
        | { readonly kind: "chunked"; readonly body: Buffer; readonly chunkBytes?: number },
): Promise<{
    readonly status: number;
    readonly headers: IncomingHttpHeaders;
    readonly data: Record<string, unknown>;
}> {
    return await new Promise((resolve, reject) => {
        const requestHeaders: Record<string, string> = {
            ...headers,
            connection: "keep-alive",
            ...(mode.kind === "content-length"
                ? { "content-length": String(mode.byteLength) }
                : { "transfer-encoding": "chunked" }),
        };
        let settled = false;
        let responseStarted = false;

        const finish = (fn: () => void): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            fn();
        };

        const req = httpRequest(url, {
            method: "POST",
            agent: false,
            headers: requestHeaders,
        });
        const timer = setTimeout(() => {
            finish(() => {
                req.destroy();
                reject(new Error(`Timed out waiting for early response (${mode.kind}).`));
            });
        }, 5_000);

        timer.unref?.();

        req.on("response", (res) => {
            responseStarted = true;

            const chunks: Buffer[] = [];

            res.on("data", (chunk: Buffer | string) => {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });

            res.on("error", (error) => {
                finish(() => {
                    req.destroy();
                    reject(error);
                });
            });

            res.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                let data: Record<string, unknown> = {};

                try {
                    data = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
                } catch {
                    data = { raw };
                }

                finish(() => {
                    if (!req.destroyed) {
                        req.destroy();
                    }

                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        data,
                    });
                });
            });

            res.on("close", () => {
                if (!res.complete) {
                    finish(() => {
                        req.destroy();
                        reject(new Error(`Response closed before completing (${mode.kind}).`));
                    });
                }
            });
        });

        req.on("error", (error) => {
            if (responseStarted) {
                return;
            }

            finish(() => {
                reject(error);
            });
        });

        if (mode.kind === "content-length") {
            req.flushHeaders();

            return;
        }

        const chunkBytes = mode.chunkBytes ?? 64 * 1024;
        let offset = 0;

        const writeNext = (): void => {
            if (settled || responseStarted || req.destroyed || offset >= mode.body.byteLength) {
                return;
            }

            const end = Math.min(offset + chunkBytes, mode.body.byteLength);
            const slice = mode.body.subarray(offset, end);

            offset = end;

            if (!req.write(slice)) {
                req.once("drain", writeNext);

                return;
            }

            if (offset < mode.body.byteLength) {
                setImmediate(writeNext);
            }
        };

        writeNext();
    });
}

async function pairConfirmProbe(
    a: { readonly app: PocketApp; readonly url: string; readonly ownerToken: string },
    b: { readonly app: PocketApp; readonly url: string; readonly ownerToken: string },
    options: {
        readonly folderPath: string;
        readonly folderLabel?: string;
        readonly allowTransfer: boolean;
        readonly allowWorktree: boolean;
    },
): Promise<{ readonly linkId: string }> {
    const label = options.folderLabel ?? "repo";

    a.app.enablePeers();
    b.app.enablePeers();
    b.app.setPeerFolderBindings({ [label]: options.folderPath });

    const ceiling = ceilingFromPreset("orchestrate", {
        folders: [label],
        models: [ALLOWED_MODEL],
        allowWorktree: options.allowWorktree,
        allowTransfer: options.allowTransfer,
    });
    const offerRes = await apiJson(b.url, b.ownerToken, "POST", "/api/peers/offers", {
        endpoint: b.url,
        ceiling,
        folderBindings: { [label]: options.folderPath },
        allowLoopbackHttp: true,
    });

    assert.equal(offerRes.status, 201, JSON.stringify(offerRes.data));

    const pairRes = await apiJson(a.url, a.ownerToken, "POST", "/api/peers/outgoing/pair", {
        pairingString: offerRes.data.pairingString,
    });

    assert.equal(pairRes.status, 201, JSON.stringify(pairRes.data));

    const link = pairRes.data.link as { linkId: string };
    const linkId = link.linkId;
    const aFp = a.app.peerService()!.publicIdentity().fingerprint;
    const confirmRes = await apiJson(
        b.url,
        b.ownerToken,
        "POST",
        `/api/peers/pending/${linkId}/confirm`,
        {
            fingerprint: aFp,
            folderBindings: { [label]: options.folderPath },
        },
    );

    assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.data));

    const probeRes = await apiJson(
        a.url,
        a.ownerToken,
        "POST",
        `/api/peers/outgoing/${linkId}/probe`,
        {},
    );

    assert.equal(probeRes.status, 200, JSON.stringify(probeRes.data));
    assert.equal(probeRes.data.ok, true);

    return { linkId };
}

async function createIdleLocalSessionWithHistory(
    app: PocketApp,
    cwd: string,
    title: string,
    messages: readonly { role: "user" | "assistant"; text: string }[],
): Promise<number> {
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const created = await app.commands.createSession(owner(app), { cwd });
    const cid = created.id;

    await app.commands.configure(cid, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    await app.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        const meta = sessions.items[String(cid)];

        if (meta !== undefined) {
            meta.title = title;
        }

        for (const [index, msg] of messages.entries()) {
            const ts = Date.now() - (messages.length - index) * 1000;

            if (msg.role === "user") {
                await tx.appendEntry(UserEntry, cid, {
                    model: [
                        {
                            role: "user",
                            content: [{ type: "text", text: msg.text }],
                            timestamp: ts,
                        },
                    ],
                });
            } else {
                await tx.appendEntry(cid, {
                    kind: "pi.assistant",
                    model: [
                        {
                            role: "assistant",
                            content: [{ type: "text", text: msg.text }],
                            api: "faux",
                            provider: "faux",
                            model: "faux-1",
                            usage: {
                                input: 0,
                                output: 0,
                                cacheRead: 0,
                                cacheWrite: 0,
                                totalTokens: 0,
                                cost: {
                                    input: 0,
                                    output: 0,
                                    cacheRead: 0,
                                    cacheWrite: 0,
                                    total: 0,
                                },
                            },
                            stopReason: "stop",
                            timestamp: ts,
                        },
                    ],
                });
            }
        }
    }, BACKGROUND_CONTEXT);

    return Number(cid);
}

describe("peer session transfer E2E (two disposable loopback servers)", () => {
    const activeBags: DisposableBag[] = [];

    after(async () => {
        for (const bag of activeBags.splice(0).reverse()) {
            await releaseBag(bag);
        }

        cleanUp();
    });

    test("end-to-end move with safe tracked Git state, zero import spend, owner resume, and replay across B restart", async () => {
        const bag = makeBag();

        activeBags.push(bag);

        const { repoA, repoB, baseSha } = createSharedSyntheticRepos(bag);
        const a = await startDisposableServer(bag, {
            name: "Pocket A",
            cwd: repoA,
            withGuest: true,
        });
        const b = await startDisposableServer(bag, {
            name: "Pocket B",
            cwd: repoB,
        });

        const { linkId } = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: true,
        });

        // Create an idle local session on A with conversation history + safe tracked Git edits.
        const sourceId = await createIdleLocalSessionWithHistory(a.app, repoA, "Fix parser edge", [
            { role: "user", text: "Please check README and remove obsolete file." },
            { role: "assistant", text: "I updated README.md and staged the cleanup." },
        ]);

        writeFileSync(
            join(repoA, "README.md"),
            "# Demo Project\nline one\nupdated line two\n",
            "utf8",
        );
        writeFileSync(join(repoA, "added.txt"), "brand new tracked file\n", "utf8");
        runGitSync(repoA, ["add", "added.txt"]);
        rmSync(join(repoA, "remove-me.txt"));

        // 1. Preview on A shows exact destination, included/excluded conversation and Git data.
        const previewRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
            },
        );

        assert.equal(previewRes.status, 200, JSON.stringify(previewRes.data));

        const confirmationHash = previewRes.data.confirmationHash as string;
        const included = previewRes.data.included as {
            entryCount: number;
            git: { headSha: string; branch: string; changedFileCount: number } | null;
        };

        assert.match(confirmationHash, /^[a-f0-9]{64}$/);
        assert.equal(included.entryCount, 2);
        assert.ok(included.git !== null);
        assert.equal(included.git.headSha, baseSha);
        assert.equal(included.git.branch, "main");
        assert.equal(included.git.changedFileCount, 3);

        // 2. Confirm move (archiveSource: false) -> B creates idle peerOrigin session + private worktree.
        const opKey = formatPeerOperationKey(Date.now(), "move-e2e-happy-0001");
        const confirmRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
                confirmationHash,
                operationKey: opKey,
                archiveSource: false,
            },
        );

        assert.equal(confirmRes.status, 201, JSON.stringify(confirmRes.data));
        assert.equal(confirmRes.data.ok, true);
        assert.equal(confirmRes.data.status, "executed");
        assert.equal(confirmRes.data.importedEntries, 2);
        assert.equal(confirmRes.data.sourceArchived, false);
        assert.equal(confirmRes.data.sourceDriftDetected, false);

        const remoteSessionId = confirmRes.data.remoteSessionId as number;
        const worktreeBranch = confirmRes.data.worktreeBranch as string;

        assert.ok(Number.isSafeInteger(remoteSessionId) && remoteSessionId >= 1);
        assert.match(worktreeBranch, /^pocket\/peer-move-/);

        // Zero model dispatch and zero spend on B from import!
        assert.equal(b.modelCalls(), 0);

        const spendRes = await apiJson(
            a.url,
            a.ownerToken,
            "GET",
            `/api/peers/outgoing/${linkId}/spend?refresh=1`,
        );

        assert.equal(spendRes.status, 200);
        assert.equal((spendRes.data.spend as { observedSpendUsd: number }).observedSpendUsd, 0);

        // Verify B's created session metadata, private 0700 worktree, applied Git files, and clean source repoB.
        const bSessions = await b.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
        const bMeta = bSessions?.items[String(remoteSessionId)];

        assert.ok(bMeta !== undefined);
        assert.equal(bMeta.peerOrigin?.linkId, linkId);
        assert.equal(bMeta.createdBy, `peer:${linkId}`);
        assert.equal(bMeta.worktree?.branch, worktreeBranch);
        assert.equal(bMeta.worktree?.base, baseSha);
        assert.equal(statSync(bMeta.worktree!.path).mode & 0o077, 0);
        assert.equal(
            readFileSync(join(bMeta.worktree!.path, "README.md"), "utf8"),
            "# Demo Project\nline one\nupdated line two\n",
        );
        assert.equal(
            readFileSync(join(bMeta.worktree!.path, "added.txt"), "utf8"),
            "brand new tracked file\n",
        );
        assert.equal(existsSync(join(bMeta.worktree!.path, "remove-me.txt")), false);
        // B's original repoB checkout is completely untouched!
        assert.equal(runGitSync(repoB, ["status", "--porcelain"]), "");
        assert.equal(existsSync(join(repoB, "remove-me.txt")), true);

        // Source on A is preserved unarchived.
        const aSessions = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(aSessions?.items[String(sourceId)]?.archived, undefined);

        // Audit logs on BOTH A and B must contain ZERO raw transcript text or Git patch bytes.
        const auditA = JSON.stringify(a.app.readPeerAudit(200));
        const auditB = JSON.stringify(b.app.readPeerAudit(200));

        assert.equal(auditA.includes("updated line two"), false);
        assert.equal(auditB.includes("updated line two"), false);
        assert.equal(auditA.includes("Please check README"), false);
        assert.equal(auditB.includes("Please check README"), false);

        // 3. Same operationKey replay returns exact same sessionId & worktreeBranch (no duplicates).
        const replay1 = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
                confirmationHash,
                operationKey: opKey,
                archiveSource: false,
            },
        );

        assert.equal(replay1.status, 200, JSON.stringify(replay1.data));
        assert.equal(replay1.data.status, "replayed");
        assert.equal(replay1.data.remoteSessionId, remoteSessionId);
        assert.equal(replay1.data.worktreeBranch, worktreeBranch);

        // 4. Restart B on the same dataDir and port, replay SAME operationKey -> STILL replayed, zero duplicates!
        const bPort = (b.server.address() as { port: number }).port;

        b.server.closeAllConnections?.();
        await new Promise<void>((resolve) => b.server.close(() => resolve()));
        await b.app.close();

        const bRestarted = await startDisposableServer(bag, {
            name: "Pocket B",
            cwd: repoB,
            dataDir: b.dataDir,
            port: bPort,
            replyText: "Resumed cleanly after restart.",
        });

        const replayAfterRestart = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
                confirmationHash,
                operationKey: opKey,
                archiveSource: false,
            },
        );

        assert.equal(replayAfterRestart.status, 200, JSON.stringify(replayAfterRestart.data));
        assert.equal(replayAfterRestart.data.status, "replayed");
        assert.equal(replayAfterRestart.data.remoteSessionId, remoteSessionId);
        assert.equal(replayAfterRestart.data.worktreeBranch, worktreeBranch);

        const branchesAfterReplay = runGitSync(repoB, ["branch", "--list", "pocket/peer-move-*"])
            .split("\n")
            .filter((line) => line.trim() !== "");

        assert.equal(branchesAfterReplay.length, 1);

        // 5. Prove owner can resume the moved idle session normally via A's relayed message!
        const msgKey = formatPeerOperationKey(Date.now(), "resume-moved-msg-001");
        const msgRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
            {
                operationKey: msgKey,
                text: "Continue from the transferred context.",
                mode: "followUp",
            },
        );

        assert.equal(msgRes.status, 200, JSON.stringify(msgRes.data));

        await until(
            () =>
                bRestarted.modelCalls() >= 1 &&
                !bRestarted.app.isBusy(remoteSessionId as unknown as ConversationId),
            "moved session resumed and finished turn",
        );

        const entriesRes = await apiJson(
            a.url,
            a.ownerToken,
            "GET",
            `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/entries`,
        );

        assert.equal(entriesRes.status, 200);

        const entries = entriesRes.data.entries as { kind: string; text?: string }[];

        assert.ok(
            entries.some(
                (entry) =>
                    entry.kind === "assistant" &&
                    (entry.text ?? "").includes("Resumed cleanly after restart."),
            ),
        );
    });

    test("drift before confirm, drift during move (preserves source), explicit archive after verified move, and missing commit conflict", async () => {
        const bag = makeBag();

        activeBags.push(bag);

        const { repoA, repoB } = createSharedSyntheticRepos(bag);
        let mutateSourceOnTransfer = false;
        let driftTargetSessionId = 0;

        const a = await startDisposableServer(bag, {
            name: "Pocket A Drift",
            cwd: repoA,
        });
        const b = await startDisposableServer(bag, {
            name: "Pocket B Drift",
            cwd: repoB,
            peerIngress: {
                beforeMutation: async (op: PeerAuditOp) => {
                    if (op === "peer.sessions.transfer" && mutateSourceOnTransfer) {
                        mutateSourceOnTransfer = false;
                        await a.app.harness.commit(async (tx) => {
                            await tx.appendEntry(
                                UserEntry,
                                driftTargetSessionId as unknown as ConversationId,
                                {
                                    model: [
                                        {
                                            role: "user",
                                            content: [
                                                { type: "text", text: "In-flight drift entry" },
                                            ],
                                            timestamp: Date.now(),
                                        },
                                    ],
                                },
                            );
                        }, BACKGROUND_CONTEXT);
                    }
                },
            },
        });

        const { linkId } = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: true,
        });

        const session1 = await createIdleLocalSessionWithHistory(a.app, repoA, "Drift before", [
            { role: "user", text: "Hello before drift." },
        ]);
        const preview1 = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: session1,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(preview1.status, 200);

        // Mutate source session BEFORE confirm -> 409 SOURCE_MODIFIED, source untouched.
        await a.app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, session1 as unknown as ConversationId, {
                model: [
                    {
                        role: "user",
                        content: [{ type: "text", text: "New message before confirm" }],
                        timestamp: Date.now(),
                    },
                ],
            });
        }, BACKGROUND_CONTEXT);

        const staleConfirm = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: session1,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: preview1.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "drift-before-0001"),
                archiveSource: true,
            },
        );

        assert.equal(staleConfirm.status, 409);
        assert.equal(staleConfirm.data.code, "SOURCE_MODIFIED");

        // Fresh preview + confirm with archiveSource: true while source drifts IN FLIGHT ->
        // B succeeds, A detects drift and preserves source unarchived with nextAction.
        const preview1Fresh = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: session1,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(preview1Fresh.status, 200);
        driftTargetSessionId = session1;
        mutateSourceOnTransfer = true;

        const inFlightDriftConfirm = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: session1,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: preview1Fresh.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "drift-inflight-0001"),
                archiveSource: true,
            },
        );

        assert.equal(inFlightDriftConfirm.status, 201, JSON.stringify(inFlightDriftConfirm.data));
        assert.equal(inFlightDriftConfirm.data.sourceArchived, false);
        assert.equal(inFlightDriftConfirm.data.sourceDriftDetected, true);
        assert.equal(typeof inFlightDriftConfirm.data.nextAction, "string");

        const snapAfterDrift = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(snapAfterDrift?.items[String(session1)]?.archived, undefined);

        // Clean move with archiveSource: true and ZERO drift -> archives (never deletes) source!
        const session2 = await createIdleLocalSessionWithHistory(a.app, repoA, "Clean archive", [
            { role: "user", text: "Archive me after move." },
        ]);
        const preview2 = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: session2,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(preview2.status, 200);

        const archiveConfirm = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: session2,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: preview2.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "clean-archive-0001"),
                archiveSource: true,
            },
        );

        assert.equal(archiveConfirm.status, 201, JSON.stringify(archiveConfirm.data));
        assert.equal(archiveConfirm.data.sourceArchived, true);
        assert.equal(archiveConfirm.data.sourceDriftDetected, false);

        const snapAfterArchive = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(snapAfterArchive?.items[String(session2)]?.archived, true);

        // Missing commit on B -> 409 TRANSFER_COMMIT_MISSING, source untouched, no fetch!
        writeFileSync(join(repoA, "local-only.txt"), "only on A\n", "utf8");
        runGitSync(repoA, ["add", "local-only.txt"]);
        runGitSync(repoA, ["commit", "-m", "commit absent from B"]);

        const session3 = await createIdleLocalSessionWithHistory(a.app, repoA, "Missing commit", [
            { role: "user", text: "Move with commit missing on B." },
        ]);
        const preview3 = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: session3,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
            },
        );

        assert.equal(preview3.status, 200);

        const missingCommitRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: session3,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
                confirmationHash: preview3.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "missing-commit-0001"),
                archiveSource: true,
            },
        );

        assert.equal(missingCommitRes.status, 409, JSON.stringify(missingCommitRes.data));
        assert.equal(missingCommitRes.data.code, "TRANSFER_COMMIT_MISSING");

        const snapAfterMissing = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(snapAfterMissing?.items[String(session3)]?.archived, undefined);
    });

    test("denials: guest, agent role, oversize signed body cap, revoke/narrow, and unchanged normal links without allowTransfer", async () => {
        const bag = makeBag();

        activeBags.push(bag);

        const { repoA, repoB } = createSharedSyntheticRepos(bag);
        const a = await startDisposableServer(bag, {
            name: "Pocket A Guards",
            cwd: repoA,
            withGuest: true,
        });
        const b = await startDisposableServer(bag, {
            name: "Pocket B Guards",
            cwd: repoB,
        });

        // 1. Normal link WITHOUT allowTransfer works normally for start, refuses transfer.
        const normalPair = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: false,
            allowWorktree: false,
        });
        const normalStatus = a.app.peerClient().linkStatus(normalPair.linkId);

        assert.equal(normalStatus.actions.canStart, true);
        assert.equal(normalStatus.actions.canTransfer, false);
        assert.equal(normalStatus.actions.canTransferGit, false);

        const normalSession = await createIdleLocalSessionWithHistory(a.app, repoA, "Normal test", [
            { role: "user", text: "Hello." },
        ]);
        const deniedPreview = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${normalPair.linkId}/transfer/preview`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(deniedPreview.status, 403);

        // Normal start still works untouched on the normal link.
        const normalStart = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${normalPair.linkId}/sessions`,
            {
                operationKey: formatPeerOperationKey(Date.now(), "normal-start-unchanged-1"),
                folder: "repo",
                model: ALLOWED_MODEL,
                message: "Hello normal start",
                worktree: false,
            },
        );

        assert.equal(normalStart.status, 201, JSON.stringify(normalStart.data));

        // 2. Link WITH allowTransfer -> guest on A refused (403); agent role on B refused (403);
        //    oversize body (>2 MiB) refused (413) before parse; revoke refuses transfer.
        const transferPair = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: false,
        });

        assert.ok(a.guestToken !== undefined);

        const guestPreview = await apiJson(
            a.url,
            a.guestToken,
            "POST",
            `/api/peers/outgoing/${transferPair.linkId}/transfer/preview`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(guestPreview.status, 403);

        // Signed agent-role request directly to B's /peer/v1/sessions/transfer -> 403 ROLE_FORBIDDEN!
        const aIdentity = loadPeerIdentity(a.dataDir);

        assert.ok(aIdentity !== undefined);

        const bPeerId = b.app.peerService()!.publicIdentity().id;
        const agentBody = Buffer.from(
            JSON.stringify({
                operationKey: formatPeerOperationKey(Date.now(), "agent-transfer-attempt-1"),
                folder: "repo",
                model: ALLOWED_MODEL,
                payload: { version: 1, title: "Agent attempt", entries: [], git: null },
            }),
            "utf8",
        );
        const signedAgent = signPeerRequest({
            identity: aIdentity,
            targetPeerId: bPeerId,
            linkId: transferPair.linkId,
            role: "agent",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: agentBody,
            nonce: generatePeerNonce(),
        });
        const agentResp = await fetch(`${b.url}/peer/v1/sessions/transfer`, {
            method: "POST",
            headers: {
                ...signedAgent.headers,
                "content-type": "application/json",
            },
            body: agentBody,
        });

        assert.equal(agentResp.status, 403);

        const agentErr = (await agentResp.json()) as { code?: string };

        assert.equal(agentErr.code, "ROLE_FORBIDDEN");

        // Strict >2 MiB body cap BEFORE parse on B -> 413 SIZE_LIMIT!
        // Use raw node:http so we verify early pre-parse rejection directly without racing
        // undici's full 2 MiB socket write against the server's immediate Connection: close.
        const oversizeBody = Buffer.alloc(2 * 1024 * 1024 + 64, 0x61);
        const signedOversizeDeclared = signPeerRequest({
            identity: aIdentity,
            targetPeerId: bPeerId,
            linkId: transferPair.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: oversizeBody,
            maxBodyBytes: oversizeBody.byteLength,
            nonce: generatePeerNonce(),
        });
        const oversizeDeclaredResp = await postOversizeExpectEarlyResponse(
            `${b.url}/peer/v1/sessions/transfer`,
            {
                ...signedOversizeDeclared.headers,
                "content-type": "application/json",
            },
            {
                kind: "content-length",
                byteLength: oversizeBody.byteLength,
            },
        );

        assert.equal(oversizeDeclaredResp.status, 413);
        assert.equal(oversizeDeclaredResp.data.code, "SIZE_LIMIT");
        assert.equal(oversizeDeclaredResp.headers.connection, "close");

        // Chunked (no Content-Length) >2 MiB streaming cap BEFORE parse -> 413 SIZE_LIMIT!
        const signedOversizeChunked = signPeerRequest({
            identity: aIdentity,
            targetPeerId: bPeerId,
            linkId: transferPair.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: oversizeBody,
            maxBodyBytes: oversizeBody.byteLength,
            nonce: generatePeerNonce(),
        });
        const oversizeChunkedResp = await postOversizeExpectEarlyResponse(
            `${b.url}/peer/v1/sessions/transfer`,
            {
                ...signedOversizeChunked.headers,
                "content-type": "application/json",
            },
            {
                kind: "chunked",
                body: oversizeBody,
            },
        );

        assert.equal(oversizeChunkedResp.status, 413);
        assert.equal(oversizeChunkedResp.data.code, "SIZE_LIMIT");
        assert.equal(oversizeChunkedResp.headers.connection, "close");

        // Legitimate >256 KiB payload (within 2 MiB cap) succeeds end-to-end across signing + ingress!
        const bigMessages = Array.from({ length: 24 }, (_, idx) => ({
            role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
            text: `Large entry ${idx}: ${"x".repeat(14_000)}`,
        }));
        const bigSession = await createIdleLocalSessionWithHistory(
            a.app,
            repoA,
            "Large valid payload",
            bigMessages,
        );
        const bigPreview = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${transferPair.linkId}/transfer/preview`,
            {
                sessionId: bigSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(bigPreview.status, 200, JSON.stringify(bigPreview.data));

        const bigConfirm = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${transferPair.linkId}/transfer/confirm`,
            {
                sessionId: bigSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: bigPreview.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "large-valid-transfer-01"),
                archiveSource: false,
            },
        );

        assert.equal(bigConfirm.status, 201, JSON.stringify(bigConfirm.data));
        assert.equal(bigConfirm.data.importedEntries, 24);

        // Narrowing allowTransfer off on B immediately blocks subsequent transfers, leaving source untouched.
        const narrowPair = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: false,
        });
        const previewBeforeNarrow = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${narrowPair.linkId}/transfer/preview`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(previewBeforeNarrow.status, 200);

        const narrowCeiling = ceilingFromPreset("orchestrate", {
            folders: ["repo"],
            models: [ALLOWED_MODEL],
            allowTransfer: false,
        });
        const narrowRes = await apiJson(
            b.url,
            b.ownerToken,
            "POST",
            `/api/peers/links/${narrowPair.linkId}/narrow`,
            { ceiling: narrowCeiling },
        );

        assert.equal(narrowRes.status, 200, JSON.stringify(narrowRes.data));

        const confirmAfterNarrow = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${narrowPair.linkId}/transfer/confirm`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: previewBeforeNarrow.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "after-narrow-0001"),
                archiveSource: true,
            },
        );

        assert.equal(confirmAfterNarrow.status, 403, JSON.stringify(confirmAfterNarrow.data));

        // Sandbox-only ceiling cannot enable allowTransfer (fail closed 400).
        assert.throws(
            () =>
                ceilingFromPreset("orchestrate", {
                    folders: [],
                    models: [ALLOWED_MODEL],
                    sandboxOnly: true,
                    allowTransfer: true,
                }),
            /Sandbox-only peer ceilings cannot enable session transfers/,
        );

        // Preview while allowed, then revoke link on B -> confirm fails and source stays untouched!
        const previewBeforeRevoke = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${transferPair.linkId}/transfer/preview`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
            },
        );

        assert.equal(previewBeforeRevoke.status, 200);

        const revokeRes = await apiJson(
            b.url,
            b.ownerToken,
            "POST",
            `/api/peers/links/${transferPair.linkId}/revoke`,
            { stopPeerOriginRuns: true },
        );

        assert.equal(revokeRes.status, 200);

        const confirmAfterRevoke = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${transferPair.linkId}/transfer/confirm`,
            {
                sessionId: normalSession,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: false,
                confirmationHash: previewBeforeRevoke.data.confirmationHash,
                operationKey: formatPeerOperationKey(Date.now(), "after-revoke-0001"),
                archiveSource: true,
            },
        );

        assert.ok(confirmAfterRevoke.status === 502 || confirmAfterRevoke.status === 401);

        const aSnap = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(aSnap?.items[String(normalSession)]?.archived, undefined);
    });

    test("live-owner revocation across preview, confirm-prepare, post-B-commit archive, and response delivery", async () => {
        const makeDeferred = <T = void>() => {
            let resolve!: (value: T | PromiseLike<T>) => void;
            const promise = new Promise<T>((res) => {
                resolve = res;
            });

            return { promise, resolve };
        };

        const bag = makeBag();

        activeBags.push(bag);

        const { repoA, repoB } = createSharedSyntheticRepos(bag);
        let bIngressTransferCalls = 0;
        const a = await startDisposableServer(bag, {
            name: "Pocket A OwnerRevoke",
            cwd: repoA,
        });
        const b = await startDisposableServer(bag, {
            name: "Pocket B OwnerRevoke",
            cwd: repoB,
            peerIngress: {
                beforeMutation: async (op: PeerAuditOp) => {
                    if (op === "peer.sessions.transfer") {
                        bIngressTransferCalls += 1;
                    }
                },
            },
        });
        const { linkId } = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: true,
        });
        const privateSentinel = "PRIVATE_OWNER_PREVIEW_CONTENT_XYZ";
        const session1 = await createIdleLocalSessionWithHistory(a.app, repoA, "Revoke preview", [
            { role: "user", text: privateSentinel },
            { role: "assistant", text: "Ack private context." },
        ]);
        const origOnOwnerChange = a.app.config.onOwnerChange.bind(a.app.config);
        const origCommit = a.app.harness.commit.bind(a.app.harness);
        const client = a.app.peerClient();
        const origTransferSession = client.transferSession.bind(client);
        let activeOwnerListeners = 0;

        a.app.config.onOwnerChange = (listener) => {
            activeOwnerListeners += 1;

            const unsub = origOnOwnerChange(listener);
            let removed = false;

            return () => {
                if (!removed) {
                    removed = true;
                    activeOwnerListeners -= 1;
                }

                unsub();
            };
        };

        try {
            // 1. Preview route: pause during DB scan, rotate owner token -> static 401 denial,
            //    zero private preview content leaked, listeners disposed, source untouched.
            const previewPaused = makeDeferred<void>();
            const previewGate = makeDeferred<void>();
            let pausedPreviewOnce = false;

            a.app.harness.commit = (async (fn: (tx: unknown) => Promise<unknown>, ctx: unknown) => {
                return origCommit(async (tx) => {
                    const wrappedTx = new Proxy(tx as object, {
                        get(target, prop, receiver) {
                            if (prop === "scanEntries" && !pausedPreviewOnce) {
                                return async (...innerArgs: unknown[]) => {
                                    pausedPreviewOnce = true;

                                    const page = await Reflect.apply(
                                        (target as { scanEntries: (...args: unknown[]) => unknown })
                                            .scanEntries,
                                        target,
                                        innerArgs,
                                    );

                                    previewPaused.resolve();
                                    await previewGate.promise;

                                    return page;
                                };
                            }

                            const value = Reflect.get(target, prop, receiver);

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return fn(wrappedTx);
                }, ctx as never);
            }) as typeof a.app.harness.commit;

            try {
                const previewPromise = apiJson(
                    a.url,
                    a.app.config.ownerToken,
                    "POST",
                    `/api/peers/outgoing/${linkId}/transfer/preview`,
                    {
                        sessionId: session1,
                        folder: "repo",
                        model: ALLOWED_MODEL,
                        includeGit: false,
                    },
                );

                await previewPaused.promise;
                assert.ok(activeOwnerListeners >= 1);

                a.app.config.rotateOwnerToken();
                previewGate.resolve();

                const previewRes = await previewPromise;
                const serialized = JSON.stringify(previewRes.data);

                assert.equal(previewRes.status, 401, serialized);
                assert.equal(serialized.includes(privateSentinel), false);
                assert.equal(previewRes.data.confirmationHash, undefined);
                assert.equal(previewRes.data.anchor, undefined);
                assert.equal(previewRes.data.included, undefined);
                assert.deepEqual(previewRes.data, { error: "Sign in again." });
                assert.equal(activeOwnerListeners, 0);
            } finally {
                a.app.harness.commit = origCommit;
                previewGate.resolve();
            }

            // 2. Confirm Case 1: revoke owner during preparation BEFORE destination dispatch ->
            //    static 401 denial, 0 destination dispatches, source untouched.
            const validPreview1 = await apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/preview`,
                {
                    sessionId: session1,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: false,
                },
            );

            assert.equal(validPreview1.status, 200, JSON.stringify(validPreview1.data));
            assert.equal(activeOwnerListeners, 0);

            const confirmPreparePaused = makeDeferred<void>();
            const confirmPrepareGate = makeDeferred<void>();
            let pausedConfirmPrepareOnce = false;
            let clientTransferCalls = 0;

            bIngressTransferCalls = 0;

            client.transferSession = async (...args) => {
                clientTransferCalls += 1;

                return origTransferSession(...args);
            };

            a.app.harness.commit = (async (fn: (tx: unknown) => Promise<unknown>, ctx: unknown) => {
                return origCommit(async (tx) => {
                    const wrappedTx = new Proxy(tx as object, {
                        get(target, prop, receiver) {
                            if (prop === "scanEntries" && !pausedConfirmPrepareOnce) {
                                return async (...innerArgs: unknown[]) => {
                                    pausedConfirmPrepareOnce = true;

                                    const page = await Reflect.apply(
                                        (target as { scanEntries: (...args: unknown[]) => unknown })
                                            .scanEntries,
                                        target,
                                        innerArgs,
                                    );

                                    confirmPreparePaused.resolve();
                                    await confirmPrepareGate.promise;

                                    return page;
                                };
                            }

                            const value = Reflect.get(target, prop, receiver);

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return fn(wrappedTx);
                }, ctx as never);
            }) as typeof a.app.harness.commit;

            try {
                const confirmPromise = apiJson(
                    a.url,
                    a.app.config.ownerToken,
                    "POST",
                    `/api/peers/outgoing/${linkId}/transfer/confirm`,
                    {
                        sessionId: session1,
                        folder: "repo",
                        model: ALLOWED_MODEL,
                        includeGit: false,
                        confirmationHash: validPreview1.data.confirmationHash,
                        operationKey: formatPeerOperationKey(Date.now(), "revoke-prepare-0001"),
                        archiveSource: true,
                    },
                );

                await confirmPreparePaused.promise;
                assert.ok(activeOwnerListeners >= 1);

                a.app.config.rotateOwnerToken();
                confirmPrepareGate.resolve();

                const confirmRes = await confirmPromise;

                assert.equal(confirmRes.status, 401, JSON.stringify(confirmRes.data));
                assert.equal(confirmRes.data.remoteSessionId, undefined);
                assert.equal(confirmRes.data.openOnMachine, undefined);
                assert.deepEqual(confirmRes.data, { error: "Sign in again." });
                assert.equal(clientTransferCalls, 0);
                assert.equal(bIngressTransferCalls, 0);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                a.app.harness.commit = origCommit;
                client.transferSession = origTransferSession;
                confirmPrepareGate.resolve();
            }

            const aSnapAfterCase1 = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

            assert.equal(aSnapAfterCase1?.items[String(session1)]?.archived, undefined);

            // 3. Confirm Case 2a: revoke owner AFTER B commits and BEFORE source archive & response ->
            //    B's committed session is NOT undone, A's source is NOT archived, response suppressed with static 401.
            const validPreview2 = await apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/preview`,
                {
                    sessionId: session1,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: false,
                },
            );

            assert.equal(validPreview2.status, 200, JSON.stringify(validPreview2.data));

            let committedRemoteIdCase2a: number | undefined;

            client.transferSession = async (...args) => {
                const transferred = await origTransferSession(...args);

                committedRemoteIdCase2a = transferred.sessionId;
                // Rotate owner right after B has genuinely committed & replied, before A archives or replies.
                a.app.config.rotateOwnerToken();

                return transferred;
            };

            try {
                const confirmCase2a = await apiJson(
                    a.url,
                    a.app.config.ownerToken,
                    "POST",
                    `/api/peers/outgoing/${linkId}/transfer/confirm`,
                    {
                        sessionId: session1,
                        folder: "repo",
                        model: ALLOWED_MODEL,
                        includeGit: false,
                        confirmationHash: validPreview2.data.confirmationHash,
                        operationKey: formatPeerOperationKey(Date.now(), "revoke-post-b-0001"),
                        archiveSource: true,
                    },
                );

                assert.equal(confirmCase2a.status, 401, JSON.stringify(confirmCase2a.data));
                assert.equal(confirmCase2a.data.remoteSessionId, undefined);
                assert.equal(confirmCase2a.data.openOnMachine, undefined);
                assert.equal(confirmCase2a.data.ok, undefined);
                assert.deepEqual(confirmCase2a.data, { error: "Sign in again." });
                assert.equal(activeOwnerListeners, 0);
            } finally {
                client.transferSession = origTransferSession;
            }

            assert.ok(committedRemoteIdCase2a !== undefined && committedRemoteIdCase2a >= 1);

            const bSnapCase2a = await b.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
            const bMetaCase2a = bSnapCase2a?.items[String(committedRemoteIdCase2a)];

            assert.ok(
                bMetaCase2a !== undefined,
                "B's already-committed session must not be undone",
            );
            assert.notEqual(bMetaCase2a.archived, true);

            const aSnapCase2a = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

            assert.equal(aSnapCase2a?.items[String(session1)]?.archived, undefined);

            // 4. Confirm Case 2b: revoke owner INSIDE archive pre-commit tx after B commits ->
            //    B's session stays intact, A's archive tx aborts without mutating source, static 401 response.
            const session2 = await createIdleLocalSessionWithHistory(
                a.app,
                repoA,
                "Revoke archive tx",
                [{ role: "user", text: "Pause during archive commit." }],
            );
            const validPreview3 = await apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/preview`,
                {
                    sessionId: session2,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: false,
                },
            );

            assert.equal(validPreview3.status, 200, JSON.stringify(validPreview3.data));

            const archiveTxPaused = makeDeferred<void>();
            const archiveTxGate = makeDeferred<void>();
            let committedRemoteIdCase2b: number | undefined;
            let transferCompleted = false;
            let pausedArchiveOnce = false;

            client.transferSession = async (...args) => {
                const transferred = await origTransferSession(...args);

                committedRemoteIdCase2b = transferred.sessionId;
                transferCompleted = true;

                return transferred;
            };

            a.app.harness.commit = (async (fn: (tx: unknown) => Promise<unknown>, ctx: unknown) => {
                return origCommit(async (tx) => {
                    const wrappedTx = new Proxy(tx as object, {
                        get(target, prop, receiver) {
                            if (
                                prop === "latestEntryId" &&
                                transferCompleted &&
                                !pausedArchiveOnce
                            ) {
                                return async (...innerArgs: unknown[]) => {
                                    pausedArchiveOnce = true;

                                    const value = await Reflect.apply(
                                        (
                                            target as {
                                                latestEntryId: (...args: unknown[]) => unknown;
                                            }
                                        ).latestEntryId,
                                        target,
                                        innerArgs,
                                    );

                                    archiveTxPaused.resolve();
                                    await archiveTxGate.promise;

                                    return value;
                                };
                            }

                            const value = Reflect.get(target, prop, receiver);

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return fn(wrappedTx);
                }, ctx as never);
            }) as typeof a.app.harness.commit;

            try {
                const confirmCase2bPromise = apiJson(
                    a.url,
                    a.app.config.ownerToken,
                    "POST",
                    `/api/peers/outgoing/${linkId}/transfer/confirm`,
                    {
                        sessionId: session2,
                        folder: "repo",
                        model: ALLOWED_MODEL,
                        includeGit: false,
                        confirmationHash: validPreview3.data.confirmationHash,
                        operationKey: formatPeerOperationKey(Date.now(), "revoke-archive-tx-001"),
                        archiveSource: true,
                    },
                );

                await archiveTxPaused.promise;
                assert.ok(activeOwnerListeners >= 1);

                a.app.config.rotateOwnerToken();
                archiveTxGate.resolve();

                const confirmCase2b = await confirmCase2bPromise;

                assert.equal(confirmCase2b.status, 401, JSON.stringify(confirmCase2b.data));
                assert.equal(confirmCase2b.data.remoteSessionId, undefined);
                assert.equal(confirmCase2b.data.openOnMachine, undefined);
                assert.deepEqual(confirmCase2b.data, { error: "Sign in again." });
                assert.equal(activeOwnerListeners, 0);
            } finally {
                a.app.harness.commit = origCommit;
                client.transferSession = origTransferSession;
                archiveTxGate.resolve();
            }

            assert.ok(committedRemoteIdCase2b !== undefined && committedRemoteIdCase2b >= 1);

            const bSnapCase2b = await b.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
            const bMetaCase2b = bSnapCase2b?.items[String(committedRemoteIdCase2b)];

            assert.ok(bMetaCase2b !== undefined);
            assert.notEqual(bMetaCase2b.archived, true);

            const aSnapCase2b = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

            assert.equal(aSnapCase2b?.items[String(session2)]?.archived, undefined);

            // 5. Existing live-owner flow (preview + confirm + archiveSource) stays completely intact
            //    with the newly rotated owner token!
            const okPreview = await apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/preview`,
                {
                    sessionId: session2,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: false,
                },
            );

            assert.equal(okPreview.status, 200, JSON.stringify(okPreview.data));

            const okConfirm = await apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/confirm`,
                {
                    sessionId: session2,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: false,
                    confirmationHash: okPreview.data.confirmationHash,
                    operationKey: formatPeerOperationKey(Date.now(), "ok-after-rotations-01"),
                    archiveSource: true,
                },
            );

            assert.equal(okConfirm.status, 201, JSON.stringify(okConfirm.data));
            assert.equal(okConfirm.data.ok, true);
            assert.equal(okConfirm.data.sourceArchived, true);
            assert.equal(activeOwnerListeners, 0);

            const aSnapAfterOk = await a.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

            assert.equal(aSnapAfterOk?.items[String(session2)]?.archived, true);
        } finally {
            a.app.config.onOwnerChange = origOnOwnerChange;
            a.app.harness.commit = origCommit;
            client.transferSession = origTransferSession;
        }
    });

    test("signed receipt reconciliation after lost reply + source transcript/Git drift, not-found read-only safety, and full denial matrix", async () => {
        const makeDeferred = <T = void>() => {
            let resolve!: (value: T | PromiseLike<T>) => void;
            const promise = new Promise<T>((res) => {
                resolve = res;
            });

            return { promise, resolve };
        };

        const bag = makeBag();

        activeBags.push(bag);

        const { repoA, repoB } = createSharedSyntheticRepos(bag);
        const a = await startDisposableServer(bag, {
            name: "Pocket A Reconcile",
            cwd: repoA,
            withGuest: true,
        });
        const b = await startDisposableServer(bag, {
            name: "Pocket B Reconcile",
            cwd: repoB,
        });

        const { linkId } = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: true,
        });
        const secondLink = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: true,
            allowWorktree: true,
        });
        const noTransferLink = await pairConfirmProbe(a, b, {
            folderPath: repoB,
            allowTransfer: false,
            allowWorktree: false,
        });

        // Pair a sandbox-only link via PeerService offer/confirm + A HTTP pair/probe to verify
        // sandboxOnly denial cleanly without requiring a live Gondolin VM on the test host.
        const sandboxCeiling = ceilingFromPreset("orchestrate", {
            folders: [],
            models: [ALLOWED_MODEL],
            sandboxOnly: true,
            allowTransfer: false,
        });
        const sandboxOffer = b.app.peerService()!.createPairingOffer({
            endpoint: b.url,
            ceiling: sandboxCeiling,
        });
        const sandboxPairRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            "/api/peers/outgoing/pair",
            { pairingString: sandboxOffer.pairingString },
        );

        assert.equal(sandboxPairRes.status, 201, JSON.stringify(sandboxPairRes.data));

        const sandboxLinkId = (sandboxPairRes.data.link as { linkId: string }).linkId;

        b.app
            .peerService()!
            .confirmPendingPairing(
                sandboxLinkId,
                a.app.peerService()!.publicIdentity().fingerprint,
            );

        const sandboxProbeRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${sandboxLinkId}/probe`,
            {},
        );

        assert.equal(sandboxProbeRes.status, 200, JSON.stringify(sandboxProbeRes.data));

        const sourceId = await createIdleLocalSessionWithHistory(a.app, repoA, "Lost reply move", [
            { role: "user", text: "Initial question before lost reply." },
            { role: "assistant", text: "Initial answer before lost reply." },
        ]);

        writeFileSync(
            join(repoA, "README.md"),
            "# Demo Project\nline one\noriginal tracked edit\n",
            "utf8",
        );

        const previewRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/preview`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
            },
        );

        assert.equal(previewRes.status, 200, JSON.stringify(previewRes.data));

        const confirmationHash = previewRes.data.confirmationHash as string;
        const payloadDigest = previewRes.data.payloadDigest as string;

        assert.match(confirmationHash, /^[a-f0-9]{64}$/);
        assert.match(payloadDigest, /^[a-f0-9]{64}$/);

        // 1. Simulate lost reply AFTER B genuinely commits (archiveSource was true on original confirm).
        const opKey = formatPeerOperationKey(Date.now(), "lost-reply-drift-0001");
        const client = a.app.peerClient();
        const origTransferSession = client.transferSession.bind(client);
        const origReconcileReceipt = client.reconcileTransferReceipt.bind(client);
        let committedRemoteSessionId = 0;
        let committedWorktreeBranch = "";

        client.transferSession = async (...args) => {
            const committed = await origTransferSession(...args);

            committedRemoteSessionId = committed.sessionId;
            committedWorktreeBranch = committed.worktreeBranch ?? "";

            throw new PeerProtocolError(
                "TRANSPORT_TIMEOUT",
                504,
                "Simulated lost reply after destination peer committed.",
            );
        };

        try {
            const lostConfirm = await apiJson(
                a.url,
                a.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/confirm`,
                {
                    sessionId: sourceId,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    includeGit: true,
                    confirmationHash,
                    operationKey: opKey,
                    archiveSource: true,
                },
            );

            assert.equal(lostConfirm.status, 504, JSON.stringify(lostConfirm.data));
            assert.equal(lostConfirm.data.code, "TRANSPORT_TIMEOUT");
        } finally {
            client.transferSession = origTransferSession;
        }

        assert.ok(committedRemoteSessionId >= 1);
        assert.match(committedWorktreeBranch, /^pocket\/peer-move-/);

        // 2. Source A now drifts in BOTH transcript AND Git working tree after B committed!
        await a.app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, sourceId as unknown as ConversationId, {
                model: [
                    {
                        role: "user",
                        content: [{ type: "text", text: "Post-timeout local follow-up on A." }],
                        timestamp: Date.now(),
                    },
                ],
            });
        }, BACKGROUND_CONTEXT);
        writeFileSync(
            join(repoA, "README.md"),
            "# Demo Project\nline one\npost-timeout drifted edit on A\n",
            "utf8",
        );

        // Retrying confirm directly fails with SOURCE_MODIFIED (does not blindly resend).
        const driftedConfirm = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/confirm`,
            {
                sessionId: sourceId,
                folder: "repo",
                model: ALLOWED_MODEL,
                includeGit: true,
                confirmationHash,
                operationKey: opKey,
                archiveSource: true,
            },
        );

        assert.equal(driftedConfirm.status, 409, JSON.stringify(driftedConfirm.data));
        assert.equal(driftedConfirm.data.code, "SOURCE_MODIFIED");

        // 3. Signed receipt reconciliation succeeds WITHOUT resending payload and WITHOUT archiving changed A!
        const reconcileRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(reconcileRes.status, 200, JSON.stringify(reconcileRes.data));
        assert.equal(reconcileRes.data.ok, true);
        assert.equal(reconcileRes.data.found, true);
        assert.equal(reconcileRes.data.reconciled, true);
        assert.equal(reconcileRes.data.status, "replayed");
        assert.equal(reconcileRes.data.remoteSessionId, committedRemoteSessionId);
        assert.equal(reconcileRes.data.worktreeBranch, committedWorktreeBranch);
        assert.equal(reconcileRes.data.importedEntries, 2);
        assert.equal(reconcileRes.data.sourceArchived, false);
        assert.equal(typeof reconcileRes.data.nextAction, "string");

        // Only ONE session and ONE worktree branch exist on B; zero model calls on B.
        const bSessions = await b.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

        assert.equal(Object.keys(bSessions?.items ?? {}).length, 1);
        assert.equal(b.modelCalls(), 0);

        const bBranches = runGitSync(repoB, ["branch", "--list", "pocket/peer-move-*"])
            .split("\n")
            .filter((line) => line.trim() !== "");

        assert.equal(bBranches.length, 1);

        // Changed source A is NOT auto-archived and keeps its drifted Git file intact.
        const aSessionsAfterReconcile = await a.app.harness.snapshot(
            SessionsDoc,
            BACKGROUND_CONTEXT,
        );

        assert.equal(aSessionsAfterReconcile?.items[String(sourceId)]?.archived, undefined);
        assert.equal(
            readFileSync(join(repoA, "README.md"), "utf8"),
            "# Demo Project\nline one\npost-timeout drifted edit on A\n",
        );

        // 4. Not-found lookup returns 404 RECEIPT_NOT_FOUND without creating any session on B.
        const unknownKey = formatPeerOperationKey(Date.now(), "never-committed-0001");
        const notFoundRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: unknownKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(notFoundRes.status, 404, JSON.stringify(notFoundRes.data));
        assert.equal(notFoundRes.data.ok, false);
        assert.equal(notFoundRes.data.found, false);
        assert.equal(notFoundRes.data.status, "not_found");
        assert.equal(notFoundRes.data.code, "RECEIPT_NOT_FOUND");

        const bSessionsAfterNotFound = await b.app.harness.snapshot(
            SessionsDoc,
            BACKGROUND_CONTEXT,
        );

        assert.equal(Object.keys(bSessionsAfterNotFound?.items ?? {}).length, 1);

        // 5. Denials: raw payload rejected, guest denied, unauthenticated/CSRF denied, wrong intentHash,
        //    wrong link, no-transfer link, sandbox-only link, agent role, oversize lookup, and owner revocation.
        const rawPayloadRejected = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
                payload: { version: 1, title: "nope", entries: [], git: null },
            },
        );

        assert.equal(rawPayloadRejected.status, 400);

        assert.ok(a.guestToken !== undefined);

        const guestReconcile = await apiJson(
            a.url,
            a.guestToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(guestReconcile.status, 403);

        const unauthResp = await fetch(`${a.url}/api/peers/outgoing/${linkId}/transfer/reconcile`, {
            method: "POST",
            headers: { "x-pocket": "1", "content-type": "application/json" },
            body: JSON.stringify({
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            }),
        });

        assert.equal(unauthResp.status, 401);

        const wrongIntentRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                intentHash: "0".repeat(64),
            },
        );

        assert.equal(wrongIntentRes.status, 409, JSON.stringify(wrongIntentRes.data));
        assert.equal(wrongIntentRes.data.code, "OPERATION_KEY_CONFLICT");

        const wrongLinkRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${secondLink.linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(wrongLinkRes.status, 404, JSON.stringify(wrongLinkRes.data));
        assert.equal(wrongLinkRes.data.found, false);
        assert.equal(wrongLinkRes.data.code, "RECEIPT_NOT_FOUND");

        const noTransferRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${noTransferLink.linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(noTransferRes.status, 403, JSON.stringify(noTransferRes.data));
        assert.equal(noTransferRes.data.code, "SCOPE_FORBIDDEN");

        const sandboxRes = await apiJson(
            a.url,
            a.ownerToken,
            "POST",
            `/api/peers/outgoing/${sandboxLinkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(sandboxRes.status, 403, JSON.stringify(sandboxRes.data));
        assert.equal(sandboxRes.data.code, "WORKSPACE_FORBIDDEN");

        // Direct signed agent-role lookup and oversize lookup to B -> 403 / 413.
        const aIdentity = loadPeerIdentity(a.dataDir)!;
        const bPeerId = b.app.peerService()!.publicIdentity().id;
        const exactIntentHash = hashPeerTransferIntentFromDigest({
            operationKey: opKey,
            folder: "repo",
            model: ALLOWED_MODEL,
            payloadDigest,
            role: "person",
        });
        const agentLookupBody = Buffer.from(
            JSON.stringify({ mode: "reconcile", operationKey: opKey, intentHash: exactIntentHash }),
            "utf8",
        );
        const signedAgentLookup = signPeerRequest({
            identity: aIdentity,
            targetPeerId: bPeerId,
            linkId,
            role: "agent",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: agentLookupBody,
            nonce: generatePeerNonce(),
        });
        const agentLookupResp = await fetch(`${b.url}/peer/v1/sessions/transfer`, {
            method: "POST",
            headers: { ...signedAgentLookup.headers, "content-type": "application/json" },
            body: agentLookupBody,
        });

        assert.equal(agentLookupResp.status, 403);
        assert.equal(((await agentLookupResp.json()) as { code?: string }).code, "ROLE_FORBIDDEN");

        const oversizeLookupBody = Buffer.from(
            JSON.stringify({
                mode: "reconcile",
                operationKey: opKey,
                intentHash: exactIntentHash,
                pad: "x".repeat(1200),
            }),
            "utf8",
        );
        const signedOversizeLookup = signPeerRequest({
            identity: aIdentity,
            targetPeerId: bPeerId,
            linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: oversizeLookupBody,
            nonce: generatePeerNonce(),
        });
        const oversizeLookupResp = await fetch(`${b.url}/peer/v1/sessions/transfer`, {
            method: "POST",
            headers: { ...signedOversizeLookup.headers, "content-type": "application/json" },
            body: oversizeLookupBody,
        });

        assert.equal(oversizeLookupResp.status, 413);

        // Live-owner token rotation mid-flight during reconcile -> static 401 without leaking remoteSessionId.
        const paused = makeDeferred<void>();
        const gate = makeDeferred<void>();

        client.reconcileTransferReceipt = async (...args) => {
            const res = await origReconcileReceipt(...args);

            paused.resolve();
            await gate.promise;

            return res;
        };

        try {
            const revokePromise = apiJson(
                a.url,
                a.app.config.ownerToken,
                "POST",
                `/api/peers/outgoing/${linkId}/transfer/reconcile`,
                {
                    sessionId: sourceId,
                    operationKey: opKey,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    payloadDigest,
                },
            );

            await paused.promise;
            a.app.config.rotateOwnerToken();
            gate.resolve();

            const revokeRes = await revokePromise;

            assert.equal(revokeRes.status, 401, JSON.stringify(revokeRes.data));
            assert.equal(revokeRes.data.remoteSessionId, undefined);
            assert.equal(revokeRes.data.openOnMachine, undefined);
            assert.deepEqual(revokeRes.data, { error: "Sign in again." });
        } finally {
            client.reconcileTransferReceipt = origReconcileReceipt;
            gate.resolve();
        }

        // Narrow allowTransfer off on B -> reconcile denied (403 SCOPE_FORBIDDEN).
        const narrowRes = await apiJson(
            b.url,
            b.ownerToken,
            "POST",
            `/api/peers/links/${linkId}/narrow`,
            {
                ceiling: ceilingFromPreset("orchestrate", {
                    folders: ["repo"],
                    models: [ALLOWED_MODEL],
                    allowTransfer: false,
                }),
            },
        );

        assert.equal(narrowRes.status, 200, JSON.stringify(narrowRes.data));

        const afterNarrowRes = await apiJson(
            a.url,
            a.app.config.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/transfer/reconcile`,
            {
                sessionId: sourceId,
                operationKey: opKey,
                folder: "repo",
                model: ALLOWED_MODEL,
                payloadDigest,
            },
        );

        assert.equal(afterNarrowRes.status, 403, JSON.stringify(afterNarrowRes.data));
        assert.equal(afterNarrowRes.data.code, "SCOPE_FORBIDDEN");
    });
});
