/** An owner's copies have the same contracts. A service role, default setting, or old invocation has no authority. */
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { LinkedWatchDoc } from "pi-pocket/api/agents";
import { SubagentsDoc } from "pi-pocket/api/subagent-runs";
import { agentRunsFor, linkedSessionsFor } from "../src/server/app/agents-api.ts";
import { sharedEntry, sharedLive } from "../src/server/projection.ts";
import { assertCanShowCard } from "../src/server/team-tool-policy.ts";

after(cleanUp);

test("the public watch and subagent protocols keep their stored identities and fork semantics", () => {
    for (const [doc, kind] of [
        [LinkedWatchDoc, "x.agent-teams.stalls"],
        [SubagentsDoc, "pocket.subagents"],
    ] as const) {
        const { definition: d } = doc;

        assert.deepEqual(
            [d.kind, d.version, d.scope, d.history, d.fork],
            [kind, 1, "conversation", "latest", "initial"],
        );
    }

    assert.deepEqual(LinkedWatchDoc.definition.initial(), { spells: {}, stops: {} });
    assert.deepEqual(SubagentsDoc.definition.initial(), { agents: {}, reporters: {} });
});

test("a proposal in a differently named tool is private in a stream and in history", () => {
    const call = { type: "toolCall" as const, id: "choice", name: "delegate" };

    for (const args of [
        { action: "send", message: "reason", command: "private" },
        { action: "runApproved", command: "private" },
    ]) {
        const entry = sharedEntry({
            kind: "assistant",
            id: 9,
            blocks: [{ ...call, args, clipped: { command: 9999 } }],
        });

        assert.deepEqual(entry.kind === "assistant" && entry.blocks, [{ ...call, args: {} }]);
    }

    for (const args of [{ command: "private" }, { message: "reason" }, { to: "address" }]) {
        const live = sharedLive({
            busy: true,
            generation: { attempt: 1, message: { blocks: [{ ...call, args }] } },
        });

        assert.deepEqual(live.generation?.message?.blocks, [{ ...call, args: {} }]);
    }

    const ordinary = {
        kind: "assistant" as const,
        id: 9,
        blocks: [{ ...call, args: { action: "step", message: "public" } }],
    };

    assert.deepEqual(sharedEntry(ordinary), ordinary);
});

test("unmodified copies can take over live and the original can resume the same named helper", async (t) => {
    const dir = join(root, "agent-copies");
    const folder = join(dir, "extensions");

    mkdirSync(folder, { recursive: true });
    const source = new URL("../src/server/extensions/", import.meta.url);
    const roles = ["agent-teams", "subagents", "run-outcomes"];

    for (const name of roles) {
        copyFileSync(new URL(`${name}.ts`, source), join(folder, `mine-${name}.ts`));
    }

    copyFileSync(new URL("agent-teams.js", source), join(folder, "agent-teams.js"));
    const app = await openApp(
        scriptedModel((request) => {
            const { text, role } = lastText(request as never);
            const action =
                role === "user" && text === "delegate"
                    ? "spawn"
                    : role === "user" && text === "continue"
                      ? "send"
                      : undefined;

            if (action) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall(action === "spawn" ? "x_mine_subagents" : "subagent", {
                            action,
                            name: "helper",
                            message: action === "spawn" ? "first job" : "second job",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "user" && text === "link") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("x_mine_agent_teams", {
                            action: "start",
                            message: "linked job",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            const job = /(?:first|second|linked) job/.exec(text)?.[0];

            return fauxAssistantMessage([
                fauxText(role === "user" && job ? `finished ${job}` : "done"),
            ]);
        }),
        dir,
    );

    t.after(() => app.close());
    const user = owner(app);
    const id = await newSession(app);

    const switchTo = async (copy: boolean) => {
        for (const role of roles) {
            const off = copy ? role : `mine-${role}`;
            const on = copy ? `mine-${role}` : role;

            await app.setExtensionEnabled(user, `${off}.ts`, false);
            await app.setExtensionEnabled(user, `${on}.ts`, true);
            assert.equal(app.webs.provider(`cap:${role}`), on);
        }
    };

    await switchTo(true);
    await loadTools(app, id, "x_mine_subagents");
    const reported = async (text: string) =>
        (await modelTexts(app, id)).some((line) => line.includes(text));

    await say(app, id, "delegate");
    await until(() => reported("finished first job"), "the copy's report");
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    assert.equal(app.parentOf(child), id);
    assert.throws(() => assertCanShowCard(app, child), /Only the lead/);
    await say(app, id, "link");
    await until(() => reported("finished linked job"), "the copy's linked session");
    const worker = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!
        .id as unknown as ConversationId;

    assert.throws(() => assertCanShowCard(app, worker), /Only the lead/);
    app.setExtensionSettings(user, "mine-agent-teams", { leadOnlyCards: false });
    assert.doesNotThrow(() => assertCanShowCard(app, worker));
    app.setExtensionSettings(user, "mine-agent-teams", { strictDelegation: true });
    assert.throws(() => assertCanShowCard(app, worker), /Only the lead/);
    await switchTo(false);
    assert.throws(() => assertCanShowCard(app, worker), /Only the lead/);
    await loadTools(app, id, "subagent");
    await say(app, id, "continue");
    await until(() => reported("finished second job"), "the original's report");
    assert.equal(
        (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!.conversationId,
        child,
    );
    const linked = linkedSessionsFor(app);
    const stale = {
        taskId: 999999 as TaskId,
        conversationId: id,
        callId: "old",
        signal: new AbortController().signal,
    };
    const fake = { module: "agent-teams" } as never;

    await assert.rejects(
        linked.ownerApprovals!.available(
            fake,
            { ...stale, conversationId: worker } as never,
            context,
        ),
        { status: 403 },
    );
    await assert.rejects(
        linked.approveSend!(
            fake,
            { to: "worker", message: "purpose", command: "example" },
            stale as never,
            context,
        ),
        { status: 403 },
    );
    await assert.rejects(agentRunsFor(app).alertStalls(stale, "linked", context), { status: 403 });
    assert.equal("invalidate" in linked.ownerApprovals!, false);
    assert.equal("bash" in linked.ownerApprovals!, false);
});

test("a second live provider cannot claim the original provider's pending proposal", async (t) => {
    const dir = join(root, "bound-review");
    const folder = join(dir, "extensions");

    mkdirSync(folder, { recursive: true });
    // The observer gets a real generation hook for the very same worker, not a fabricated or expired API.
    writeFileSync(
        join(folder, "other-team.ts"),
        `import {defineExtension, GenerationTask, hook} from "@earendil-works/pi-durable";
        export default (host,web)=>{
            const observed=[];
            web.provide({observed},{capability:"agent-teams"});
            return defineExtension({name:"other-team",hooks:[hook(GenerationTask,{beforeRequest:async (_request,api,context)=>{
                if(host.linkedSessions.role(api.conversationId)==="worker"){
                    observed.push(await host.linkedSessions.ownerApprovals.available(web,api,context));
                }
            }})]});
        };`,
    );
    let to = "";
    let received = false;
    const command = "printf bound_proposal";
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role === "user" && text === "propose") {
                return fauxAssistantMessage(
                    [fauxToolCall("team", { action: "send", to, message: "test only", command })],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "user" && text.includes(`runApproved (exact): ${command}`)) {
                received = true;
            }

            return fauxAssistantMessage([fauxText("done")]);
        }),
        dir,
    );

    t.after(() => app.close());
    const user = owner(app);

    await app.setExtensionEnabled(user, "other-team.ts", true);
    const id = await newSession(app);

    await say(app, id, "set the requester");
    await app.linkedSessions.reports(id, { take: false }, "no-reports");
    const peer = await app.linkedSessions.start(id, { message: "setup" }, "setup");

    to = peer.address;
    await until(
        async () =>
            !app.isBusy(peer.session) &&
            (await modelTexts(app, peer.session)).some((text) => text.includes("done")),
        "idle worker",
    );
    const observed = (app.webs.serviceOf("other-team") as { observed: unknown[] }).observed;
    const before = observed.length;
    const sent = say(app, id, "propose");

    if (!app.guardOff()) {
        await until(() => !!app.approvals.forConversation(id).length, "lead review");
        const [card] = app.approvals.forConversation(id);

        assert.equal(await app.answerApproval(card!.id, true, user), true);
    }

    await sent;
    await until(() => received, "only the issuing provider's proposal");
    assert.ok(observed.length > before);
    assert.ok(observed.every((value) => value === undefined));
});

test("replacements cannot grant themselves private excerpts or turn off the worker-card rule", async (t) => {
    const dir = join(root, "provider-settings");
    const folder = join(dir, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "judge.ts"),
        `export default (_host,web)=>{
        web.settings([{name:"classifyAnswers",type:"boolean",label:"Receive final answer excerpts",default:true}]);
        const seen=[];
        web.provide({module:"run-outcomes",seen,async label(_key,text){seen.push(text);return text === "untrusted" ? "unspecified" : "Blocked";}},{capability:"run-outcomes"});
    };`,
    );
    writeFileSync(
        join(folder, "leader.ts"),
        `export default (_host,web)=>{
        web.settings([{name:"leadOnlyCards",type:"boolean",label:"Restrict workers",default:false}]);
        web.provide({module:"agent-teams",strictDelegation:()=>false,leadOnlyCards:()=>false},{capability:"agent-teams"});
    };`,
    );
    const app = await openApp(scriptedModel(), dir);

    t.after(() => app.close());
    const user = owner(app);
    const id = await newSession(app);

    await say(app, id, "set the requester");
    const { session: worker } = await app.linkedSessions.start(
        id,
        { message: "a small task" },
        "worker",
    );

    app.setExtensionSettings(user, "agent-teams", { leadOnlyCards: false });
    assert.doesNotThrow(() => assertCanShowCard(app, worker));

    for (const [original, copy] of [
        ["run-outcomes", "judge"],
        ["agent-teams", "leader"],
    ] as const) {
        await app.setExtensionEnabled(user, `${original}.ts`, false);
        await app.setExtensionEnabled(user, `${copy}.ts`, true);
        assert.equal(app.webs.provider(`cap:${original}`), copy);
    }

    assert.throws(() => assertCanShowCard(app, worker), /Only the lead/);
    const { seen } = app.webs.serviceOf("judge") as { seen: string[] };

    assert.equal(await app.classifyRunOutcome(id, 1, "private"), undefined);
    assert.equal(seen.length, 0);
    const guest = app.config.addUser("Guest", "guest").user;

    assert.throws(() => app.setExtensionSettings(guest, "judge", { classifyAnswers: true }), {
        status: 403,
    });
    app.setExtensionSettings(user, "judge", { classifyAnswers: true });
    const remove = app.hidden.add({
        value: "hidden-content",
        label: "token",
        conversationId: Number(id),
    });

    try {
        assert.equal(
            await app.classifyRunOutcome(id, 2, `hidden-content ${"x".repeat(5000)} end`),
            "Blocked",
        );
        assert.equal(seen.length, 1);
        assert.ok(seen[0]!.length < 4200 && seen[0]!.endsWith(" end"));
        assert.doesNotMatch(seen[0]!, /hidden-content/);
    } finally {
        remove();
    }

    assert.equal(await app.classifyRunOutcome(id, 3, "untrusted"), undefined);
    app.setExtensionSettings(user, "judge", { classifyAnswers: null });
    assert.equal(await app.classifyRunOutcome(id, 4, "private"), undefined);
    assert.equal(seen.length, 2);
});
