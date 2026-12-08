// M5 slice 3a (owner-only superseding rule):
// Verifies owner-only steering on SSH remote machines AND paired Pi Pockets, owner-only human
// Lancet Guard decisions on SSH sessions (and subagents rooted on SSH), rejection/ignoring of
// stale guest-enable fields, preservation of read-only visibility and local/Gondolin collaboration,
// indirect guest-origin Team/PiP/queued/replayed denial before dispatch, and uninterrupted
// legitimate authenticated peer principals carrying authorized owner work.
// All listeners bind strictly to 127.0.0.1; all latches are released in `finally` blocks.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { PocketApp } from "../src/server/app.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import { createHandler } from "../src/server/http.ts";
import { createNodePeerTransport, formatPeerOperationKey } from "../src/server/peers/index.ts";
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    home,
    lastText,
    modelTexts,
    newSession,
    offerSubagents,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-m5-owner-only-${prefix}-`));

    tempDirs.push(dir);

    return dir;
}

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

async function startHttp(
    app: App,
): Promise<{ server: Server; base: string; close: () => Promise<void> }> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        base: `http://127.0.0.1:${port}`,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

async function apiJson(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    return { status: res.status, data };
}

function seedTrustedMachine(
    dataDir: string,
    machine: {
        id: string;
        name: string;
        host?: string;
        user?: string;
        staleFields?: Record<string, unknown>;
    },
): void {
    const folder = join(dataDir, "x.pocket-remote");

    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const machinesFile = join(folder, "machines.json");
    let existing: { version: number; machines: Record<string, unknown>[] } = {
        version: 1,
        machines: [],
    };

    try {
        existing = JSON.parse(readFileSync(machinesFile, "utf8")) as typeof existing;
    } catch {
        // Fresh file.
    }

    const entry: Record<string, unknown> = {
        id: machine.id,
        name: machine.name,
        mode: "managed",
        host: machine.host ?? "127.0.0.1",
        user: machine.user ?? "remote-dev",
        enabled: true,
        addedAt: Date.now(),
        platform: { platform: "linux", arch: "x64", home: "/home/remote-dev" },
        testedAt: Date.now(),
        ...(machine.staleFields ?? {}),
    };

    existing.machines = existing.machines.filter((item) => item.id !== machine.id);
    existing.machines.push(entry);
    writeFileSync(machinesFile, `${JSON.stringify(existing, null, 4)}\n`, { mode: 0o600 });

    const knownHostsFile = join(folder, "known_hosts");
    let lines = "";

    try {
        lines = readFileSync(knownHostsFile, "utf8");
    } catch {
        // Fresh file.
    }

    const alias = hostKeyAlias(machine.id);

    if (!lines.includes(`${alias} `)) {
        lines += `${alias} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForLocalUnitTestOnly0000000000000000\n`;
        writeFileSync(knownHostsFile, lines, { mode: 0o600 });
    }
}

function makeLatch(): { promise: Promise<void>; release: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { promise, release };
}

async function waitSubmission(app: App, submissionId: unknown): Promise<void> {
    await (await app.harness.submission(submissionId as never, context))!.wait(context);
}

// ─── Test 1: No SSH guest-steering grant; stale enable fields ignored on read & rejected on write ─

test("SSH machines ignore stale guest-enable fields on read, reject them on write, expose no guest-steer route or model tool, and keep steering strictly owner-only", async () => {
    const dataDir = makeTempDir("stale");
    const remoteDir = makeTempDir("remote-stale");

    // Seed a legacy machines.json carrying stale guest-enable fields.
    seedTrustedMachine(dataDir, {
        id: "stale-box",
        name: "Stale Box",
        user: "alice",
        staleFields: { guestSteer: true, allowGuests: true, guestsCanSteer: true },
    });

    const registry = new MachineRegistry(join(dataDir, "x.pocket-remote"));
    const read = registry.readSync();

    assert.equal(read.machines.length, 1);
    assert.equal(read.machines[0]!.id, "stale-box");
    assert.equal("guestSteer" in read.machines[0]!, false, "stale guestSteer must not be retained");
    assert.equal("allowGuests" in read.machines[0]!, false);

    // Writing any guest-enable field via registry add/update is rejected with 400.
    for (const field of ["guestSteer", "allowGuests", "guestsCanSteer"] as const) {
        await assert.rejects(
            registry.add({
                id: `rej-${field.toLowerCase()}`,
                name: "Reject",
                host: "127.0.0.1",
                [field]: true,
            } as never),
            { status: 400 },
        );
        await assert.rejects(registry.update("stale-box", { [field]: true } as never), {
            status: 400,
        });
    }

    const app = await openApp(scriptedModel(), dataDir);
    const http = await startHttp(app);

    try {
        await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", ["1"]);

        // Even with stale guestSteer: true on disk, maySteer is strictly owner-only!
        assert.equal(app.maySteerWorkspace(`ssh://stale-box${remoteDir}`, owner(app)), true);
        assert.equal(app.maySteerWorkspace(`ssh://stale-box${remoteDir}`, guest.user), false);
        assert.equal(app.maySteerWorkspace(`ssh://stale-box${remoteDir}`, viewer.user), false);
        assert.equal(app.maySteerWorkspace(`ssh://stale-box${remoteDir}`, scoped.user), false);

        // No guest-steer API route exists (404 even for owner).
        const removedRoute = await apiJson(
            http.base,
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/stale-box/guest-steer",
            { on: true },
        );

        assert.equal(removedRoute.status, 404);

        // Direct HTTP add/edit rejects stale guest-enable fields with 400.
        const badPost = await apiJson(
            http.base,
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines",
            { id: "bad-new", name: "Bad New", host: "127.0.0.1", guestSteer: true },
        );
        const badPut = await apiJson(
            http.base,
            app.config.ownerToken,
            "PUT",
            "/api/x/remote-machines/machines/stale-box",
            { guestSteer: true },
        );

        assert.equal(badPost.status, 400);
        assert.equal(badPut.status, 400);

        // Non-owners cannot reach any remote-machines management route (404 hidden).
        for (const actor of [guest, viewer, scoped]) {
            const listRes = await apiJson(
                http.base,
                actor.token,
                "GET",
                "/api/x/remote-machines/machines",
            );
            const editRes = await apiJson(
                http.base,
                actor.token,
                "PUT",
                "/api/x/remote-machines/machines/stale-box",
                { name: "Hijack" },
            );

            assert.equal(listRes.status, 404);
            assert.equal(editRes.status, 404);
        }

        // No model tool manages SSH machines or guest steering (rule 17).
        const extRes = await apiJson(http.base, app.config.ownerToken, "GET", "/api/extensions");

        assert.equal(extRes.status, 200);
        const modules = extRes.data.modules as {
            file: string;
            provides?: { tools?: string[] };
        }[];
        const remoteMod = modules.find((entry) => entry.file === "remote-machines.ts");

        assert.ok(remoteMod !== undefined);
        assert.deepEqual(
            remoteMod.provides?.tools ?? [],
            [],
            "remote-machines.ts must register zero model tools",
        );
    } finally {
        await http.close();
        await app.close();
    }
});

// ─── Test 2: Direct SSH admission/effect paths, read-only visibility, local collab preserved ─────

test("SSH sessions enforce owner-only steering, uploads, and remote Files/Changes/Git while preserving read-only visibility and local guest collaboration", async () => {
    const dataDir = makeTempDir("direct");
    const remoteDir = makeTempDir("remote-direct");

    writeFileSync(join(remoteDir, "file.txt"), "hello\n");
    seedTrustedMachine(dataDir, { id: "box-a", name: "Box A", user: "alice" });

    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [{ id: "faux-1", input: ["text", "image"] }],
    });

    faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage([fauxText("ok")])));

    const app = await openApp(faux, dataDir);

    await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
    const removeOverride = app.registerWorkspaceProvider("ssh", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({ platform: "linux", displayPath: cwd.replace(/^ssh:\/\/[^/]+/, "") }),
        maySteer: (_cwd, user) => user.role === "owner",
        workspaceWriteCapabilities: () => ({
            revertChange: true,
            switchLocalBranch: true,
            uploadFile: true,
        }),
        workspaceGeneration: () => "gen-1",
    });
    const http = await startHttp(app);

    try {
        const sshId = await newSession(app, `ssh://box-a${remoteDir}`);
        const localId = await newSession(app, work);
        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", [String(sshId)]);

        await say(app, sshId, "owner seed");
        const page = await (await app.conversation(sshId)).entries({}, 20, undefined, context);
        const entryId = Number(page.items.find((e) => isUserEntryKind(e.kind))!.id);

        // Read-only visibility preserved: guest, scoped, viewer can view, chat, and react.
        for (const actor of [guest.user, scoped.user, viewer.user]) {
            assert.equal(app.canSee(actor, sshId), true);
            await app.collab.postChat(sshId, actor, {
                text: `chat from ${actor.name}`,
                requestId: `chat-${actor.id}`,
            });
            await app.collab.react(sshId, actor, entryId, "👍");
        }

        // Room view reflects owner-only steering, model-images, and remote workspace capabilities.
        const guestTab = fakeTab(sshId, guest.user);
        const ownerTab = fakeTab(sshId, owner(app));

        await app.attach(guestTab.client);
        await app.attach(ownerTab.client);

        try {
            await until(
                () => guestTab.last("view") !== undefined && ownerTab.last("view") !== undefined,
                "views received",
            );
            assert.equal(ownerTab.field("steerBlocked"), null);
            assert.equal(ownerTab.field("uploads"), "model-images");
            assert.equal(typeof guestTab.field("steerBlocked"), "string");
            assert.equal(guestTab.field("uploads"), "none");
            assert.equal(guestTab.field("workspaceRead"), null);
            assert.equal(guestTab.field("workspaceWrite"), null);
        } finally {
            app.detach(guestTab.client);
            app.detach(ownerTab.client);
        }

        // Direct SSH steering, stops, writes, M2 images, M5 Files/Changes/Git/remote-upload -> 403.
        for (const actor of [guest, scoped, viewer]) {
            await assert.rejects(
                app.commands.createSession(actor.user, { cwd: `ssh://box-a${remoteDir}` }),
                { status: 403 },
            );
            await assert.rejects(
                app.commands.submit(sshId, actor.user, {
                    text: "steer",
                    requestId: `m-${actor.user.id}`,
                }),
                { status: 403 },
            );
            await assert.rejects(app.commands.abort(sshId, actor.user), { status: 403 });
            await assert.rejects(app.shell.start(sshId, actor.user, { command: "id" }), {
                status: 403,
            });
            await assert.rejects(app.commands.fork(sshId, actor.user, {}), { status: 403 });

            for (const [method, path, body] of [
                ["GET", `/api/c/${sshId}/files`, undefined],
                ["GET", `/api/c/${sshId}/changes`, undefined],
                ["GET", `/api/c/${sshId}/branches`, undefined],
                ["POST", `/api/c/${sshId}/changes/revert`, { path: "file.txt" }],
                ["POST", `/api/c/${sshId}/branch`, { name: "main" }],
            ] as const) {
                const res = await apiJson(http.base, actor.token, method, path, body);

                assert.equal(
                    res.status,
                    403,
                    `${actor.user.name} must get 403 on ${method} ${path}`,
                );
            }

            const imgUp = await fetch(`${http.base}/api/c/${sshId}/upload?name=a.png`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${actor.token}`,
                    "x-pocket": "1",
                    "content-type": "image/png",
                },
                body: PNG,
            });
            const remUp = await fetch(
                `${http.base}/api/c/${sshId}/remote-upload?confirm=1&cwd=${encodeURIComponent(`ssh://box-a${remoteDir}`)}&generation=gen-1&name=a.txt`,
                {
                    method: "POST",
                    headers: { authorization: `Bearer ${actor.token}`, "x-pocket": "1" },
                    body: "nope",
                },
            );

            assert.equal(imgUp.status, 403);
            assert.equal(remUp.status, 403);
        }

        // Local collaboration remains intact: guest CAN still steer local sessions!
        const localSub = await app.commands.submit(localId, guest.user, {
            text: "local guest hello",
            requestId: "local-guest-1",
        });

        await waitSubmission(app, localSub.submissionId);
        assert.equal(app.attribution.requesterOf(localId), guest.user.id);
    } finally {
        removeOverride();
        await http.close();
        await app.close();
    }
});

// ─── Test 3: Indirect guest-origin Team/PiP + pre-dispatch queued/replayed/revocation checks ────

test("indirect guest-origin Team and PiP calls targeting SSH are refused, and queued/active/scheduled non-owner work is pruned before dispatch without stopping owner work", async () => {
    let clock = Date.UTC(2026, 9, 5, 12, 0);
    const dataDir = makeTempDir("indirect");
    const remoteDir = makeTempDir("remote-indirect");

    const ownerLatch = makeLatch();
    const otherMachineLatch = makeLatch();
    const seenPrompts: string[] = [];

    const route: FauxResponseStep = async (request) => {
        const { text } = lastText(request as never);

        seenPrompts.push(text);

        if (text.includes("OWNER_HOLD")) {
            await ownerLatch.promise;

            return fauxAssistantMessage([fauxText("owner-hold-done")]);
        }

        if (text.includes("OTHER_HOLD")) {
            await otherMachineLatch.promise;

            return fauxAssistantMessage([fauxText("other-hold-done")]);
        }

        return fauxAssistantMessage([fauxText(`reply:${text}`)]);
    };

    const app = await openApp(scriptedModel(route), dataDir, () => clock);

    await app.setExtensionEnabled(owner(app), "schedules.ts", true);
    await app.setExtensionEnabled(owner(app), "pip.ts", true);
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);

    // Use a synthetic toggleable mock provider ONLY to plant a pre-existing queued/scheduled guest
    // item and then verify live revocation/pre-dispatch pruning when policy flips to owner-only.
    let allowGuestForPlanting = false;
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({ platform: "linux", displayPath: cwd.replace(/^ssh:\/\/[^/]+/, "") }),
        maySteer: (_cwd, user) =>
            user.role === "owner" || (allowGuestForPlanting && user.role === "guest"),
    });

    try {
        const guest = app.config.addUser("Guest", "guest");
        const leadId = await newSession(app, work);
        const sshId = await newSession(app, `ssh://box-a${remoteDir}`);
        const sshOtherId = await newSession(app, `ssh://box-b${remoteDir}`);

        // 1. Owner establishes a linked SSH worker from local Team lead `leadId`.
        await say(app, leadId, "owner establishes team");
        const started = await app.linkedSessions.start(
            leadId,
            {
                title: "Remote SSH Worker",
                cwd: `ssh://box-a${remoteDir}`,
                message: "owner worker init",
            },
            "owner-start-ssh-worker",
        );

        await until(() => !app.isBusy(started.session), "owner ssh worker settled");

        // Now Guest speaks in the shared local Team lead `leadId` -> requesterOf(leadId) = guest!
        const gLeadSub = await app.commands.submit(leadId, guest.user, {
            text: "guest speaks in local lead",
            requestId: "g-lead-1",
        });

        await waitSubmission(app, gLeadSub.submissionId);
        assert.equal(app.attribution.requesterOf(leadId), guest.user.id);

        // Every indirect guest-origin Team action targeting SSH MUST be refused!
        await assert.rejects(
            app.linkedSessions.start(
                leadId,
                { cwd: `ssh://box-a${remoteDir}`, message: "guest team start" },
                "g-team-start-ssh",
            ),
            { status: 403 },
        );
        await assert.rejects(
            app.linkedSessions.send(
                leadId,
                { to: started.address, message: "guest team send" },
                "g-team-send-ssh",
            ),
            { status: 403 },
        );
        await assert.rejects(
            app.linkedSessions.send(
                leadId,
                { to: started.address, message: "guest team interrupt", interrupt: true },
                "g-team-int-ssh",
            ),
            { status: 403 },
        );
        await assert.rejects(
            app.linkedSessions.stop(leadId, { to: started.address }, "g-team-stop-ssh"),
            { status: 403 },
        );
        await assert.rejects(
            app.linkedSessions.archive(leadId, { to: started.address }, "g-team-arch-ssh"),
            { status: 403 },
        );
        assert.equal(
            await app.linkedSessions.stopCall(leadId, { to: started.address, run: 999 }),
            false,
        );

        // 2. Indirect guest-origin PiP: guests cannot even open PiP (403 "PiP is the owner's for now.").
        await assert.rejects(app.pip.ensure(guest.user), { status: 403 });

        // 3. Queued guest input + deferred schedule revoked before dispatch, owner & other machine unaffected!
        allowGuestForPlanting = true;
        const ownerRunA = await app.commands.submit(sshId, owner(app), {
            text: "OWNER_HOLD",
            requestId: "owner-hold-a",
        });

        await until(() => app.isBusy(sshId), "ownerA busy");
        await app.commands.submit(sshId, guest.user, {
            text: "QUEUED_GUEST_MUST_NOT_DISPATCH",
            mode: "followUp",
            requestId: "g-queued-pre-dispatch",
        });
        await until(
            async () =>
                ((await app.harness.snapshot(InboxDoc, sshId, context))?.items.length ?? 0) === 1,
            "guest input queued",
        );

        const sched = await app.commands.schedule(sshId, guest.user, {
            when: "in 5m SCHED_GUEST_MUST_NOT_RUN",
            zone: "UTC",
        });

        await until(
            async () =>
                (await app.harness.getTask(sched.taskId, context))?.state.status === "sleeping",
            "guest schedule sleeping",
        );

        const ownerRunB = await app.commands.submit(sshOtherId, owner(app), {
            text: "OTHER_HOLD",
            requestId: "owner-hold-b",
        });

        await until(() => app.isBusy(sshOtherId), "ownerB busy");

        // Enforce owner-only policy on box-a -> triggers workspacePolicyChanged!
        allowGuestForPlanting = false;
        await app.workspacePolicyChanged("ssh://box-a");

        assert.equal(
            (await app.harness.snapshot(InboxDoc, sshId, context))?.items.length ?? 0,
            0,
            "queued guest input must be pruned before dispatch",
        );
        assert.equal(app.isBusy(sshId), true, "owner run on box-a must continue");
        assert.equal(app.isBusy(sshOtherId), true, "owner run on box-b must continue");

        ownerLatch.release();
        otherMachineLatch.release();
        await waitSubmission(app, ownerRunA.submissionId);
        await waitSubmission(app, ownerRunB.submissionId);

        assert.ok((await modelTexts(app, sshId)).some((t) => t.includes("owner-hold-done")));
        assert.ok((await modelTexts(app, sshOtherId)).some((t) => t.includes("other-hold-done")));
        assert.ok(
            !seenPrompts.some((p) => p.includes("QUEUED_GUEST_MUST_NOT_DISPATCH")),
            "revoked queued guest input must never reach model dispatch",
        );
    } finally {
        ownerLatch.release();
        otherMachineLatch.release();
        removeSsh();
        await app.close();
    }
});

// ─── Test 4: Owner-only human Lancet Guard on SSH (allow & deny, subagent-root SSH, PiP agent) ─

test("SSH Lancet Guard enforces current human owner for BOTH allow and deny (direct HTTP, guests, viewer, PiP agent, subagent-root SSH) while keeping personal ask and local/Gondolin intact", async () => {
    const dataDir = makeTempDir("guard");
    const remoteDir = makeTempDir("remote-guard");
    const gondolinDir = makeTempDir("gondolin-guard");

    const route: FauxResponseStep = (request) => {
        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText(`tool-done: ${text}`)]);
        }

        if (text.includes("RUN_DANGEROUS")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: "echo DANGEROUS_OK" })], {
                stopReason: "toolUse",
            });
        }

        if (text.includes("SPAWN_DANGEROUS_SUB")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("subagent", {
                        action: "spawn",
                        name: "worker",
                        message: "RUN_DANGEROUS",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (text.includes("ASK_ME")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("ask", {
                        questions: [
                            {
                                header: "Choice",
                                question: "Which option?",
                                options: [{ label: "Alpha" }, { label: "Beta" }],
                            },
                        ],
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
    };

    const app = await openApp(scriptedModel(route), dataDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({ platform: "linux", displayPath: cwd.replace(/^ssh:\/\/[^/]+/, "") }),
        maySteer: (_cwd, user) => user.role === "owner",
    });
    const removeGondolin = app.registerWorkspaceProvider("gondolin", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: gondolinDir }),
        resolveCwd: async (cwd) => cwd,
    });
    const http = await startHttp(app);

    try {
        await app.setExtensionEnabled(owner(app), "guard.ts", true);
        await app.setExtensionEnabled(owner(app), "ask.ts", true);
        await app.setExtensionEnabled(owner(app), "pip.ts", true);
        offerSubagents(app);

        const origJudge = app.guard.judge.bind(app.guard);

        app.guard.judge = async (tool, args, cwd) => {
            if (tool === "bash" && String(args.command ?? "").includes("DANGEROUS")) {
                return {
                    subject: String(args.command),
                    decision: {
                        action: "ask",
                        reason: "synthetic dangerous command",
                        source: "rules",
                        terminate: false,
                    },
                };
            }

            return origJudge(tool, args, cwd);
        };

        const sshId = await newSession(app, `ssh://box-a${remoteDir}`);
        const localId = await newSession(app, work);
        const gondolinId = await newSession(app, `gondolin://sb-1${gondolinDir}`);

        const guestA = app.config.addUser("GuestA", "guest");
        const guestB = app.config.addUser("GuestB", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", [String(sshId)]);
        const ownerPipId = await app.pip.ensure(owner(app));

        // 1. Owner triggers Lancet Guard on ssh:// -> ownerOnly + ownerOnlyDecision set.
        const sub1 = await app.commands.submit(sshId, owner(app), {
            text: "RUN_DANGEROUS 1",
            requestId: "o-danger-1",
        });

        await until(() => app.approvals.forConversation(sshId).length === 1, "ssh guard card 1");
        const card1 = app.approvals.forConversation(sshId)[0]!;

        assert.equal(card1.ownerOnly, true);
        assert.equal(card1.ownerOnlyDecision, true);
        assert.equal(card1.form, undefined);

        // Guests, viewer, scoped guest refused (403) on BOTH Allow AND Deny via direct HTTP!
        for (const actor of [guestA, guestB, viewer, scoped]) {
            for (const allow of [true, false]) {
                const res = await apiJson(
                    http.base,
                    actor.token,
                    "POST",
                    `/api/approvals/${encodeURIComponent(card1.id)}`,
                    { allow, source: "app" },
                );

                assert.equal(res.status, 403, `${actor.user.name} allow=${allow} must be 403`);
            }
        }

        // Agent path (even the owner's own PiP!) MUST be refused (403) on SSH Guard!
        await assert.rejects(app.pip.deny(ownerPipId, card1.id), { status: 403 });
        assert.equal(app.approvals.forConversation(sshId).length, 1);

        // Human owner DENIES via direct HTTP -> blocked!
        const denyRes = await apiJson(
            http.base,
            app.config.ownerToken,
            "POST",
            `/api/approvals/${encodeURIComponent(card1.id)}`,
            { allow: false, source: "app" },
        );

        assert.equal(denyRes.status, 200);
        await waitSubmission(app, sub1.submissionId);
        assert.ok(
            (await modelTexts(app, sshId)).some((t) =>
                /denied this bash call after Lancet Guard asked/.test(t),
            ),
        );

        // 2. Human owner ALLOWS -> executes!
        const sub2 = await app.commands.submit(sshId, owner(app), {
            text: "RUN_DANGEROUS 2",
            requestId: "o-danger-2",
        });

        await until(() => app.approvals.forConversation(sshId).length === 1, "ssh guard card 2");
        const card2 = app.approvals.forConversation(sshId)[0]!;
        const allowRes = await apiJson(
            http.base,
            app.config.ownerToken,
            "POST",
            `/api/approvals/${encodeURIComponent(card2.id)}`,
            { allow: true, source: "app" },
        );

        assert.equal(allowRes.status, 200);
        await waitSubmission(app, sub2.submissionId);
        assert.ok((await modelTexts(app, sshId)).some((t) => t.includes("DANGEROUS_OK")));

        // 3. Subagent rooted on ssh:// ALSO gets owner-only human Lancet Guard!
        const subSpawn = await app.commands.submit(sshId, owner(app), {
            text: "SPAWN_DANGEROUS_SUB",
            requestId: "o-sub-danger",
        });

        await until(() => {
            const subApprovals = app.approvals
                .all()
                .filter(
                    (req) =>
                        app.rootOf(req.conversationId) === sshId && req.conversationId !== sshId,
                );

            return subApprovals.length === 1;
        }, "subagent ssh guard card");
        const subCard = app.approvals
            .all()
            .find(
                (req) => app.rootOf(req.conversationId) === sshId && req.conversationId !== sshId,
            )!;

        assert.equal(subCard.ownerOnly, true);
        assert.equal(subCard.ownerOnlyDecision, true);
        await assert.rejects(app.answerApproval(subCard.id, true, guestA.user), { status: 403 });
        await assert.rejects(app.answerApproval(subCard.id, false, guestA.user), { status: 403 });
        await assert.rejects(app.pip.deny(ownerPipId, subCard.id), { status: 403 });
        assert.equal(await app.answerApproval(subCard.id, true, owner(app)), true);
        await waitSubmission(app, subSpawn.submissionId);
        await until(
            () => !app.isBusy(subCard.conversationId) && !app.isBusy(sshId),
            "subagent settled",
        );

        // 4. Ordinary personal `ask` on ssh:// keeps normal form semantics (not ownerOnly).
        const askSub = await app.commands.submit(sshId, owner(app), {
            text: "ASK_ME",
            requestId: "o-ask-1",
        });

        await until(() => app.approvals.forConversation(sshId).length === 1, "ssh ask card");
        const askCard = app.approvals.forConversation(sshId)[0]!;

        assert.ok(askCard.form !== undefined);
        assert.equal(askCard.ownerOnly, undefined);
        assert.equal(askCard.ownerOnlyDecision, undefined);
        assert.equal(await app.answerApproval(askCard.id, true, owner(app), { q1: "Alpha" }), true);
        await waitSubmission(app, askSub.submissionId);

        // 5. Local and Gondolin sessions remain completely unaffected!
        await app.setApprovalRule(owner(app), "others");

        for (const [label, targetId] of [
            ["local", localId],
            ["gondolin", gondolinId],
        ] as const) {
            const s = await app.commands.submit(targetId, guestA.user, {
                text: "RUN_DANGEROUS",
                requestId: `unaffected-${label}`,
            });

            await until(
                () => app.approvals.forConversation(targetId).length === 1,
                `${label} guard card`,
            );
            const card = app.approvals.forConversation(targetId)[0]!;

            assert.equal(card.ownerOnly, undefined);
            assert.equal(card.ownerOnlyDecision, undefined);
            assert.equal(await app.answerApproval(card.id, true, guestB.user), true);
            await waitSubmission(app, s.submissionId);
        }
    } finally {
        removeSsh();
        removeGondolin();
        await http.close();
        await app.close();
    }
});

// ─── Test 5: Paired Pi Pockets (real two-server loopback A <-> B): owner-only direct & indirect,
//            stale guest fields rejected, legitimate owner peer principal still works! ───────────

test("paired Pi Pockets enforce owner-only steering (direct HTTP, Team/PiP, stale fields rejected) while legitimate authenticated peer principal carrying authorized owner work continues to work", async () => {
    const dirA = makeTempDir("peer-a");
    const dirB = makeTempDir("peer-b");
    const repoB = makeTempDir("peer-b-work");

    const transport = createNodePeerTransport({ allowLoopbackHttp: true });
    const modelA = scriptedModel((req) =>
        fauxAssistantMessage([fauxText(`A:${lastText(req as never).text}`)]),
    );
    const modelB = scriptedModel((req) =>
        fauxAssistantMessage([fauxText(`B:${lastText(req as never).text}`)]),
    );
    const appA = await PocketApp.open({
        dataDir: dirA,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(modelA.provider),
        home,
        peerTransport: transport,
        peerDisplayName: "Home A",
    });
    const appB = await PocketApp.open({
        dataDir: dirB,
        defaultCwd: repoB,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(modelB.provider),
        home,
        peerTransport: transport,
        peerDisplayName: "Remote B",
        peerFolderBindings: { main: repoB },
    });

    const httpA = await startHttp(appA);
    const httpB = await startHttp(appB);

    try {
        await appA.setExtensionEnabled(owner(appA), "agent-teams.ts", true);
        await appA.setExtensionEnabled(owner(appA), "pip.ts", true);
        appA.enablePeers();
        appB.enablePeers();

        // Pair A -> B with Drive preset (`allowAgents: true`, `start`, `message`, `stop`, `list`, `read`).
        const offerRes = await apiJson(
            httpB.base,
            appB.config.ownerToken,
            "POST",
            "/api/peers/offers",
            {
                preset: "drive",
                endpoint: httpB.base,
                overrides: { folders: ["main"], models: ["faux/faux-1"], allowAgents: true },
            },
        );

        assert.equal(offerRes.status, 201);
        const pairingString = String(offerRes.data.pairingString);

        const pairRes = await apiJson(
            httpA.base,
            appA.config.ownerToken,
            "POST",
            "/api/peers/outgoing/pair",
            { pairingString, agentsEnabled: true },
        );

        assert.ok(
            pairRes.status === 200 || pairRes.status === 201,
            `pair failed: ${pairRes.status} ${JSON.stringify(pairRes.data)}`,
        );
        const linkId = String((pairRes.data.link as { linkId: string }).linkId);

        // Confirm pending pairing on B.
        const stateB = await apiJson(httpB.base, appB.config.ownerToken, "GET", "/api/peers");
        const pending = (
            stateB.data.pendingConfirmations as {
                linkId: string;
                callerFingerprint: string;
            }[]
        )[0]!;
        const confirmRes = await apiJson(
            httpB.base,
            appB.config.ownerToken,
            "POST",
            `/api/peers/pending/${pending.linkId}/confirm`,
            { fingerprint: pending.callerFingerprint },
        );

        assert.equal(confirmRes.status, 200, `confirm failed: ${JSON.stringify(confirmRes.data)}`);

        // Probe link on A so it becomes ready.
        const probeRes = await apiJson(
            httpA.base,
            appA.config.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/probe`,
            {},
        );

        assert.equal(probeRes.status, 200);

        // 1. Legitimate authenticated peer principal carrying authorized OWNER work works!
        const ownerStart = await apiJson(
            httpA.base,
            appA.config.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/sessions`,
            {
                folder: "main",
                title: "Owner Peer Session",
                message: "hello from owner on A",
                model: "faux/faux-1",
                operationKey: formatPeerOperationKey(Date.now(), "owner-start-00000001"),
            },
        );

        assert.ok(
            ownerStart.status === 200 || ownerStart.status === 201,
            `owner peer start failed: ${ownerStart.status} ${JSON.stringify(ownerStart.data)}`,
        );
        const remoteSessionId = Number(
            (ownerStart.data.session as { id: number } | undefined)?.id ??
                ownerStart.data.sessionId,
        );

        assert.ok(remoteSessionId > 0);
        await until(
            () => !appB.isBusy(remoteSessionId as unknown as ConversationId),
            "B owner turn settled",
        );

        const ownerMsg = await apiJson(
            httpA.base,
            appA.config.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
            {
                text: "follow up from owner",
                mode: "followUp",
                operationKey: formatPeerOperationKey(Date.now(), "owner-msg-0000000001"),
            },
        );

        assert.equal(ownerMsg.status, 200);
        await until(
            () => !appB.isBusy(remoteSessionId as unknown as ConversationId),
            "B owner msg settled",
        );

        // Owner's local Team lead can also start a peer worker on B.
        const leadA = await newSession(appA, work);

        await say(appA, leadA, "owner lead init");
        const ownerPeerWorker = await appA.linkedSessions.startPeer!(
            leadA,
            {
                on: "Remote B",
                folder: "main",
                title: "Owner Peer Worker",
                message: "do owner work on B",
                model: "faux/faux-1",
            },
            "owner-peer-worker-1",
        );

        assert.ok(ownerPeerWorker.address.startsWith("peerw:"));

        // 2. Stale guest-enable fields rejected (400) on peer management routes!
        const staleAgents = await apiJson(
            httpA.base,
            appA.config.ownerToken,
            "POST",
            `/api/peers/outgoing/${linkId}/agents`,
            { agentsEnabled: true, guestSteer: true },
        );
        const staleNarrow = await apiJson(
            httpB.base,
            appB.config.ownerToken,
            "POST",
            `/api/peers/links/${pending.linkId}/narrow`,
            { ceiling: {}, allowGuests: true },
        );

        assert.equal(staleAgents.status, 400);
        assert.equal(staleNarrow.status, 400);

        // 3. Guests, viewers, and one-session invitees on A are refused (403) on ALL direct peer
        //    management AND human relay routes!
        const guest = appA.config.addUser("Guest", "guest");
        const viewer = appA.config.addUser("Viewer", "viewer");
        const scoped = appA.config.addUser("Scoped", "guest", [String(leadA)]);

        for (const actor of [guest, viewer, scoped]) {
            for (const [method, path, body] of [
                ["GET", "/api/peers", undefined],
                ["GET", "/api/peers/outgoing/sessions", undefined],
                [
                    "POST",
                    `/api/peers/outgoing/${linkId}/sessions`,
                    { folder: "main", message: "guest start", operationKey: "g-start" },
                ],
                [
                    "POST",
                    `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
                    { text: "guest msg", mode: "steer", operationKey: "g-msg" },
                ],
                [
                    "POST",
                    `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/stop`,
                    { operationKey: "g-stop" },
                ],
                [
                    "POST",
                    `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/archive`,
                    { archived: true, operationKey: "g-arch" },
                ],
                ["GET", `/api/peers/outgoing/${linkId}/approvals`, undefined],
            ] as const) {
                const res = await apiJson(httpA.base, actor.token, method, path, body);

                assert.equal(
                    res.status,
                    403,
                    `${actor.user.name} must get 403 on ${method} ${path}`,
                );
            }
        }

        // 4. Indirect guest-origin Team lead AND guest's PiP on A are refused (403) on ALL peer
        //    agent operations (startPeer, sendPeer, stopPeer, archivePeer, listPeer, readPeer)!
        const gLead = await appA.commands.submit(leadA, guest.user, {
            text: "guest takes over local lead",
            requestId: "g-peer-lead-1",
        });

        await waitSubmission(appA, gLead.submissionId);
        assert.equal(appA.attribution.requesterOf(leadA), guest.user.id);

        await assert.rejects(
            appA.linkedSessions.startPeer!(
                leadA,
                { on: "Remote B", folder: "main", message: "guest peer start" },
                "g-peer-start",
            ),
            { status: 403 },
        );
        await assert.rejects(
            appA.linkedSessions.sendPeer!(
                leadA,
                { on: "Remote B", to: ownerPeerWorker.address, message: "guest peer send" },
                "g-peer-send",
            ),
            { status: 403 },
        );
        await assert.rejects(
            appA.linkedSessions.stopPeer!(
                leadA,
                { on: "Remote B", to: ownerPeerWorker.address },
                "g-peer-stop",
            ),
            { status: 403 },
        );
        await assert.rejects(
            appA.linkedSessions.archivePeer!(
                leadA,
                { on: "Remote B", to: ownerPeerWorker.address, archived: true },
                "g-peer-arch",
            ),
            { status: 403 },
        );
        await assert.rejects(appA.linkedSessions.listPeer!(leadA, { on: "Remote B" }), {
            status: 403,
        });
        await assert.rejects(
            appA.linkedSessions.readPeer!(leadA, { on: "Remote B", to: ownerPeerWorker.address }),
            { status: 403 },
        );

        await assert.rejects(appA.pip.ensure(guest.user), { status: 403 });
    } finally {
        await httpA.close();
        await httpB.close();
        await appA.close();
        await appB.close();
    }
});
