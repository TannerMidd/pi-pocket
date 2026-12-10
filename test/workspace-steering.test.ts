// Part A: workspace steering gate (maySteer, requireSteerIn, steeringUser, answerApproval, view steerBlocked).
// Part B: machine boundary for linked sessions (workspaceBoundary, cross-machine refusal, same-machine allow).
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ChatDoc, ScheduleDoc } from "../src/server/docs.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { createHandler } from "../src/server/http.ts";
import { workspaceBoundary } from "../src/server/paths.ts";

after(cleanUp);

const remoteDir = join(root, "ws-steering-remote");

mkdirSync(remoteDir, { recursive: true });

const SSH_URI = "ssh://dev/srv/app";

function expectStatus(promise: Promise<unknown>, status: number, label: string): Promise<void> {
    return assert.rejects(
        promise,
        (error: unknown) => {
            const err = error as { status?: number; message?: string };

            assert.equal(
                err.status,
                status,
                `${label}: expected ${status}, got ${err.status} (${err.message})`,
            );

            return true;
        },
        label,
    );
}

// ─── Part A: Steering gate ──────────────────────────────────────────────────

test("maySteer blocks all guest steering actions with 403 while allowing view, chat, react, and full owner control", async () => {
    const route: FauxResponseStep = (request) => {
        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText("done")]);
        }

        if (text.includes("WAIT")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
    };

    const app = await openApp(scriptedModel(route), join(root, "data-steer-gate"));
    const remove = app.registerWorkspaceProvider("ssh", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
        await app.setExtensionEnabled(owner(app), "schedules.ts", true);
        await app.setExtensionEnabled(owner(app), "goals.ts", true);
        await app.setExtensionEnabled(owner(app), "triggers.ts", true);

        const id = await newSession(app, SSH_URI);
        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", [String(id)]);

        // Owner establishes an entry and a running/queued/held state to test every action.
        await say(app, id, "owner hello");
        const page = await (await app.conversation(id)).entries({}, 20, undefined, context);
        const userEntry = page.items.find((entry) => isUserEntryKind(entry.kind))!;
        const entryId = Number(userEntry.id);

        // Room view: owner sees steerBlocked: null; guest and scoped guest see the workspace refusal; viewer sees null (global viewer bar).
        const ownerTab = fakeTab(id, owner(app));
        const guestTab = fakeTab(id, guest.user);
        const scopedTab = fakeTab(id, scoped.user);
        const viewerTab = fakeTab(id, viewer.user);

        await app.attach(ownerTab.client);
        await app.attach(guestTab.client);
        await app.attach(scopedTab.client);
        await app.attach(viewerTab.client);

        try {
            await until(
                () =>
                    ownerTab.last("view") !== undefined &&
                    guestTab.last("view") !== undefined &&
                    scopedTab.last("view") !== undefined &&
                    viewerTab.last("view") !== undefined,
                "all four tabs receive view",
            );
            assert.equal(ownerTab.field("steerBlocked"), null);
            assert.equal(viewerTab.field("steerBlocked"), null);
            assert.equal(typeof guestTab.field("steerBlocked"), "string");
            assert.match(guestTab.field("steerBlocked") as string, /cannot steer/i);
            assert.equal(scopedTab.field("steerBlocked"), guestTab.field("steerBlocked"));
        } finally {
            app.detach(ownerTab.client);
            app.detach(guestTab.client);
            app.detach(scopedTab.client);
            app.detach(viewerTab.client);
        }

        // Guest, scoped guest, and viewer can view, chat, and react.
        for (const actor of [guest.user, scoped.user, viewer.user]) {
            assert.equal(app.canSee(actor, id), true);
            await app.collab.postChat(id, actor, {
                text: `hello from ${actor.name}`,
                requestId: `chat-${actor.id}`,
            });
            await app.collab.react(id, actor, entryId, "👍");
        }

        // Guest and scoped guest are refused (403) on messages, `!`, settings, plan, instructions, rename/archive,
        // schedules, goals, webhooks, compaction, reset, fork, resend, turns.
        for (const actor of [guest.user, scoped.user]) {
            await expectStatus(
                app.commands.submit(id, actor, { text: "hi", requestId: `msg-${actor.id}` }),
                403,
                `${actor.name} submit`,
            );
            await expectStatus(
                app.shell.start(id, actor, { command: "pwd" }),
                403,
                `${actor.name} ! command`,
            );
            await expectStatus(
                app.commands.configure(id, actor, {
                    model: { provider: "faux", modelId: "faux-2" },
                }),
                403,
                `${actor.name} configure model`,
            );
            await expectStatus(
                app.commands.configure(id, actor, { thinkingLevel: "low" }),
                403,
                `${actor.name} configure thinking`,
            );
            await expectStatus(
                app.commands.configure(id, actor, { cwd: work }),
                403,
                `${actor.name} configure cwd`,
            );
            await expectStatus(app.commands.setPlan(id, actor, true), 403, `${actor.name} setPlan`);
            await expectStatus(
                app.commands.setInstructions(id, actor, "custom"),
                403,
                `${actor.name} setInstructions`,
            );
            await expectStatus(
                app.commands.updateSession(id, actor, { title: "renamed" }),
                403,
                `${actor.name} rename`,
            );
            await expectStatus(
                app.commands.schedule(id, actor, { when: "in 10m ping", zone: "UTC" }),
                403,
                `${actor.name} schedule`,
            );
            await expectStatus(
                app.commands.setGoal(id, actor, "true"),
                403,
                `${actor.name} setGoal`,
            );
            await expectStatus(app.commands.clearGoal(id, actor), 403, `${actor.name} clearGoal`);
            await expectStatus(
                app.commands.addHook(actor, { target: id, name: "ci" }),
                403,
                `${actor.name} addHook`,
            );
            await expectStatus(
                app.commands.compact(id, actor, undefined),
                403,
                `${actor.name} compact`,
            );
            await expectStatus(
                app.commands.reset(id, actor, undefined),
                403,
                `${actor.name} reset`,
            );
            await expectStatus(app.commands.fork(id, actor, {}), 403, `${actor.name} fork`);
            await expectStatus(
                app.commands.resend(id, actor, { entryId }),
                403,
                `${actor.name} resend`,
            );
            await expectStatus(
                app.collab.turns(id, actor, { action: "on" }),
                403,
                `${actor.name} turns`,
            );
        }

        // Approvals: pending approval in session refuses BOTH allow and deny from guest (403) and cannotAllow reports why; owner can allow.
        const approvalPromise = app.approvals.request(
            {
                id: "appr-remote-1",
                conversationId: id,
                taskId: 1 as never,
                tool: "bash",
                subject: "rm -rf /tmp/x",
                reason: "needs review",
                requestedBy: owner(app).id,
                createdAt: Date.now(),
            },
            context,
        );
        const pendingApproval = app.approvals.all().find((each) => each.id === "appr-remote-1")!;

        assert.ok(app.cannotAllow(guest.user, pendingApproval) !== undefined);
        assert.ok(app.cannotAllow(scoped.user, pendingApproval) !== undefined);
        assert.equal(app.cannotAllow(owner(app), pendingApproval), undefined);
        await expectStatus(
            app.answerApproval("appr-remote-1", true, guest.user),
            403,
            "guest allow approval",
        );
        await expectStatus(
            app.answerApproval("appr-remote-1", false, guest.user),
            403,
            "guest deny approval",
        );
        await expectStatus(
            app.answerApproval("appr-remote-1", false, scoped.user),
            403,
            "scoped deny approval",
        );
        assert.equal(await app.answerApproval("appr-remote-1", true, owner(app)), true);
        assert.equal((await approvalPromise).allow, true);

        // Queue actions (stop, withdraw, edit, move, interrupt, sendHeld, dropHeld, editHeld) -> 403 for guest.
        await app.commands.submit(id, owner(app), { text: "WAIT", requestId: "owner-wait" });
        await until(() => app.isBusy(id), "owner long run");
        const queued = await app.commands.submit(id, owner(app), {
            text: "queued follow-up",
            mode: "followUp",
            requestId: "owner-queued",
        });
        const subId = Number(queued.submissionId);

        await expectStatus(app.commands.abort(id, guest.user), 403, "guest abort");
        await expectStatus(app.commands.withdraw(id, guest.user, subId), 403, "guest withdraw");
        await expectStatus(app.commands.editQueued(id, guest.user, subId), 403, "guest editQueued");
        await expectStatus(
            app.commands.moveQueued(id, guest.user, subId, "steer"),
            403,
            "guest moveQueued steer",
        );
        await expectStatus(
            app.commands.moveQueued(id, guest.user, subId, "interrupt"),
            403,
            "guest moveQueued interrupt",
        );

        // Owner stops the run -> queued message becomes held.
        await app.commands.abort(id, owner(app));
        await until(() => !app.isBusy(id), "owner stop settled");
        const room = await app.room(id);
        const heldKey = room.held[0]?.key;

        assert.ok(heldKey !== undefined, "expected a held message after owner stop");
        await expectStatus(app.commands.sendHeld(id, guest.user), 403, "guest sendHeld");
        await expectStatus(app.commands.dropHeld(id, guest.user, heldKey), 403, "guest dropHeld");
        await expectStatus(app.commands.editHeld(id, guest.user, heldKey), 403, "guest editHeld");
        // Owner can drop the held message.
        await app.commands.dropHeld(id, owner(app), heldKey);

        // Uploads to an ssh:// workspace: non-steering guest is refused with 403, owner's non-image file with 400.
        const uploadAs = async (token: string) => {
            const response = await fetch(`http://127.0.0.1:${port}/api/c/${id}/upload?name=a.txt`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
                body: "hello",
            });

            return { status: response.status, body: (await response.json()) as { error?: string } };
        };

        const ownerUpload = await uploadAs(app.config.ownerToken);
        const guestUpload = await uploadAs(guest.token);

        assert.equal(ownerUpload.status, 400);
        assert.equal(guestUpload.status, 403);
        assert.match(guestUpload.body.error ?? "", /cannot steer/i);

        // Owner can perform settings, goal, schedule, webhook, `!`, reset, fork.
        await app.commands.configure(id, owner(app), { thinkingLevel: "low" });
        await app.commands.setPlan(id, owner(app), true);
        await app.commands.setPlan(id, owner(app), false);
        await app.commands.setGoal(id, owner(app), "true");
        await app.commands.clearGoal(id, owner(app));
        const sched = await app.commands.schedule(id, owner(app), {
            when: "in 10m owner ping",
            zone: "UTC",
        });

        await app.commands.cancelSchedule(id, owner(app), sched.id);
        const hook = await app.commands.addHook(owner(app), { target: id, name: "owner-ci" });

        await app.commands.removeHook(owner(app), hook.id);
        await app.shell.start(id, owner(app), { command: "echo owner-shell" });
        await until(
            async () => (await modelTexts(app, id)).some((t) => t.includes("owner-shell")),
            "owner shell output",
        );
        const forked = await app.commands.fork(id, owner(app), {});

        assert.equal(app.cwdOf(forked.id), SSH_URI);
        await app.commands.reset(id, owner(app), "fresh");
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        remove();
        await app.close();
    }
});

test("deferred schedule created by a guest before maySteer refuses them does not send and records why", async () => {
    let clock = Date.UTC(2026, 9, 4, 15, 0);
    const dataDir = join(root, "data-steer-deferred");
    const first = await openApp(scriptedModel(), dataDir, () => clock);

    // Initially, provider allows everyone to steer so guest can create a schedule.
    let allowGuest = true;
    const register = (app: Awaited<ReturnType<typeof openApp>>) =>
        app.registerWorkspaceProvider("ssh", {
            env: () => new NodeExecutionEnv({ cwd: remoteDir }),
            resolveCwd: async (cwd) => cwd,
            maySteer: (_cwd, user) => allowGuest || user.role === "owner",
        });

    let remove = register(first);

    await first.setExtensionEnabled(owner(first), "schedules.ts", true);
    const id = await newSession(first, SSH_URI);
    const guest = first.config.addUser("Guest", "guest");
    const schedule = await first.commands.schedule(id, guest.user, {
        when: "in 5m run remote check",
        zone: "UTC",
    });

    await until(
        async () =>
            (await first.harness.getTask(schedule.taskId, context))?.state.status === "sleeping",
        "guest schedule sleeping",
    );

    // Swap provider to owner-only, then advance past the due time across a reopen.
    allowGuest = false;
    assert.equal(first.steeringUser(id, guest.user.id), undefined);
    assert.match(first.schedules.held(id, schedule) ?? "", /can no longer steer here/);

    remove();
    await first.close();

    clock += 6 * 60_000;
    const second = await openApp(scriptedModel(), dataDir, () => clock);

    remove = register(second);

    try {
        // When due, the schedule is dropped without sending a message to Pi, and chat records why.
        await until(async () => {
            const chat = await second.harness.snapshot(ChatDoc, id, context);

            return (chat?.messages ?? []).some((m) => /can no longer steer here/.test(m.text));
        }, "schedule refusal logged in chat");
        const remaining = Object.values(
            (await second.harness.snapshot(ScheduleDoc, id, context))?.items ?? {},
        );

        assert.equal(remaining.length, 0);
        const page = await (await second.conversation(id)).entries({}, 20, undefined, context);
        const sent = page.items.filter(
            (entry) =>
                isUserEntryKind(entry.kind) &&
                JSON.stringify(entry.model).includes("run remote check"),
        );

        assert.equal(sent.length, 0, "due schedule must not have sent a message to Pi");
    } finally {
        remove();
        await second.close();
    }
});

test("provider with no maySteer and local sessions keep existing guest steering behavior", async () => {
    const app = await openApp(scriptedModel(), join(root, "data-steer-defaults"));
    const remove = app.registerWorkspaceProvider("gondolin", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
    });

    try {
        const guest = app.config.addUser("Guest", "guest");
        const gondolinId = await newSession(app, "gondolin://sb-1/workspace");
        const localId = await newSession(app, work);

        // Gondolin-shaped provider (no maySteer): guest steers as before.
        const gTab = fakeTab(gondolinId, guest.user);

        await app.attach(gTab.client);

        try {
            await until(() => gTab.last("view") !== undefined, "gondolin view");
            assert.equal(gTab.field("steerBlocked"), null);
        } finally {
            app.detach(gTab.client);
        }

        const gSub = await app.commands.submit(gondolinId, guest.user, {
            text: "guest on gondolin",
            requestId: "g-gondolin-1",
        });

        await (await app.harness.submission(gSub.submissionId, context))!.wait(context);
        assert.ok((await modelTexts(app, gondolinId)).some((t) => t.includes("guest on gondolin")));

        // Local session: guest steers as before.
        const lSub = await app.commands.submit(localId, guest.user, {
            text: "guest on local",
            requestId: "g-local-1",
        });

        await (await app.harness.submission(lSub.submissionId, context))!.wait(context);
        assert.ok((await modelTexts(app, localId)).some((t) => t.includes("guest on local")));
    } finally {
        remove();
        await app.close();
    }
});

// ─── Part B: Machine boundary for linked sessions ───────────────────────────

test("workspaceBoundary parses scheme case-insensitively and compares authority verbatim", () => {
    assert.equal(workspaceBoundary("ssh://box-a/work"), "ssh://box-a");
    assert.equal(workspaceBoundary("ssh://box-a/other"), "ssh://box-a");
    assert.equal(workspaceBoundary("ssh://box-b/work"), "ssh://box-b");
    assert.equal(workspaceBoundary("gondolin://sb-1/workspace"), "gondolin://sb-1");
    assert.equal(workspaceBoundary("SSH://box-a/x"), "ssh://box-a");
    assert.equal(workspaceBoundary("SSH://Box-A/x"), "ssh://Box-A");
    assert.notEqual(workspaceBoundary("SSH://Box-A/x"), workspaceBoundary("ssh://box-a/y"));
    assert.equal(workspaceBoundary("ssh:///no-authority"), undefined);
    assert.equal(workspaceBoundary(work), undefined);
    assert.equal(workspaceBoundary("C:\\repo"), undefined);
});

test("isolated linked sessions respect machine boundary: cross-machine refused, same-machine allowed, non-isolated lead unchanged", async () => {
    const app = await openApp(scriptedModel(), join(root, "data-machine-boundary"));
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
    });
    const removeGondolin = app.registerWorkspaceProvider("gondolin", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
    });

    const userCount = async (id: ConversationId) => {
        const page = await (await app.conversation(id)).entries({}, 50, undefined, context);

        return page.items.filter((entry) => isUserEntryKind(entry.kind)).length;
    };

    try {
        const lead = await newSession(app, work);

        await say(app, lead, "lead ready");

        // Non-isolated local lead starts four isolated workers across box-a (two folders), box-b, and gondolin.
        const wA1 = await app.linkedSessions.start(
            lead,
            { cwd: "ssh://box-a/work", message: "start A1" },
            "start-a1",
        );
        const wA2 = await app.linkedSessions.start(
            lead,
            { cwd: "ssh://box-a/other", message: "start A2" },
            "start-a2",
        );
        const wB = await app.linkedSessions.start(
            lead,
            { cwd: "ssh://box-b/work", message: "start B" },
            "start-b",
        );
        const wG = await app.linkedSessions.start(
            lead,
            { cwd: "gondolin://sb-1/workspace", message: "start G" },
            "start-g",
        );

        // Wait for all workers' initial runs AND their run-end reports back to the non-isolated lead.
        await until(
            async () =>
                !app.isBusy(wA1.session) &&
                !app.isBusy(wA2.session) &&
                !app.isBusy(wB.session) &&
                !app.isBusy(wG.session) &&
                !app.isBusy(lead) &&
                (await modelTexts(app, lead)).some((t) => t.includes("echo: [via linked session")),
            "workers finished and reported back to non-isolated lead",
        );

        // Look up peer addresses from wA1's perspective via linkedSessions.list(wA1.session).
        const peers = await app.linkedSessions.list(wA1.session);
        const addressOf = (cwd: string) => peers.find((each) => each.cwd === cwd)?.address;
        const addrA2 = addressOf("ssh://box-a/other");
        const addrB = addressOf("ssh://box-b/work");
        const addrG = addressOf("gondolin://sb-1/workspace");
        const addrLead = addressOf(work);

        assert.ok(addrA2 && addrB && addrG && addrLead, "expected all peer addresses in team");

        const bBefore = await userCount(wB.session);
        const gBefore = await userCount(wG.session);
        const a2Before = await userCount(wA2.session);

        // 1. Cross-machine (ssh://box-a -> ssh://box-b) is refused with 403 and leaks no address.
        await assert.rejects(
            app.linkedSessions.send(wA1.session, { to: addrB, message: "secret" }, "cross-b"),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 403);
                assert.ok(!err.message?.includes("box-b"), "must not name target authority");
                assert.ok(!err.message?.includes("box-a"), "must not name source authority");

                return true;
            },
        );
        assert.equal(await userCount(wB.session), bBefore);

        // 2. Cross-scheme (ssh://box-a -> gondolin://sb-1) is refused with 403 and leaks no address.
        await assert.rejects(
            app.linkedSessions.send(wA1.session, { to: addrG, message: "secret" }, "cross-g"),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 403);
                assert.ok(!err.message?.includes("sb-1"), "must not name target authority");

                return true;
            },
        );
        assert.equal(await userCount(wG.session), gBefore);

        // 3. Isolated -> non-isolated lead is still refused with 403.
        await assert.rejects(
            app.linkedSessions.send(wA1.session, { to: addrLead, message: "escape" }, "to-lead"),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 403);
                assert.match(err.message ?? "", /cannot message non-isolated/);

                return true;
            },
        );

        // 4. Same machine (ssh://box-a/work -> ssh://box-a/other) succeeds.
        await app.linkedSessions.send(
            wA1.session,
            { to: addrA2, message: "same-box-ping" },
            "same-a2",
        );
        await until(
            async () =>
                (await userCount(wA2.session)) > a2Before &&
                (await modelTexts(app, wA2.session)).some((t) => t.includes("same-box-ping")),
            "wA2 received same-machine message",
        );

        // 5. Non-isolated lead can still message isolated worker on box-a and receive its run-end report.
        const leadBefore = await userCount(lead);

        await app.linkedSessions.send(
            lead,
            { to: wA1.address, message: "follow-up-from-lead" },
            "lead-to-a1",
        );
        await until(
            async () =>
                (await userCount(lead)) > leadBefore &&
                (await modelTexts(app, lead)).some((t) => t.includes("follow-up-from-lead")),
            "lead received run-end report from isolated worker",
        );

        // 6. Starting from an isolated session remains restricted to its own exact address (not widened to same boundary).
        const isoLead = await newSession(app, "ssh://box-a/work");

        await say(app, isoLead, "iso lead ready");
        await assert.rejects(
            app.linkedSessions.start(
                isoLead,
                { cwd: "ssh://box-a/other", message: "other dir" },
                "iso-start-other",
            ),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 403);
                assert.match(err.message ?? "", /cannot start linked sessions in another folder/);

                return true;
            },
        );
    } finally {
        removeSsh();
        removeGondolin();
        await app.close();
    }
});
