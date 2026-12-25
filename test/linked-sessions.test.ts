// Linked sessions (`linked-sessions.ts`): a repeat acts once, a link shares nothing, and the checks of whom Pi works for
// apply before anything is made or sent.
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
    root,
    recordCost,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { git as runGit } from "../src/server/git.ts";
import { setWorktreeGitForTest } from "../src/server/worktrees.ts";
import {
    HeldDoc,
    LinkedSessionCallsDoc,
    RunFailureDoc,
    type SessionMeta,
    SubagentsDoc,
    TurnsDoc,
} from "../src/server/docs.ts";
import { LinkedSessions } from "../src/server/linked-sessions.ts";

let app: App;

before(async () => {
    const model = scriptedModel();

    // A model that thinks, so a linked session's thinking level has room to go too high.
    Object.assign(
        model.models.find((each) => each.id === "faux-1")!,
        { reasoning: true },
    );
    app = await openApp(model);
});
after(async () => {
    await app?.close();
    cleanUp();
});

/** A session with someone Pi works for: linked sessions act as them. */
async function source() {
    const id = await newSession(app);

    await say(app, id, "hello");

    return id;
}

const start = (id: ConversationId, key: string = crypto.randomUUID(), model?: string) =>
    app.linkedSessions.start(id, { title: "Linked", message: "a task", model }, key);
const send = (id: ConversationId, to: string, key: string = crypto.randomUUID()) =>
    app.linkedSessions.send(id, { to, message: "a message" }, key);
const sent = async (id: ConversationId) =>
    (await modelTexts(app, id)).filter(
        (text) => text.includes("<linked-session-message>") && !text.includes("echo:"),
    ).length;

test("linked sessions can work in another folder without moving the source", async () => {
    const id = await source();
    const original = app.cwdOf(id);
    const cwd = join(root, "specialist-repository");

    mkdirSync(cwd);
    const request = { message: "Work in the specialist repository", cwd };
    const { session } = await app.linkedSessions.start(id, request, "other-folder");

    assert.equal(app.cwdOf(session), cwd);
    assert.equal((await app.agentState(session))?.cwd, cwd);
    assert.equal(app.cwdOf(id), original);
    assert.equal((await app.linkedSessions.start(id, request, "other-folder")).session, session);
    const inherited = await start(id);

    assert.equal(app.cwdOf(inherited.session), original);
});

test("the first linked request loads the destination's project instructions and runs tools there", async () => {
    const origin = join(root, "context-source");
    const destination = join(root, "context-destination");

    mkdirSync(origin);
    mkdirSync(destination);
    writeFileSync(join(origin, "AGENTS.md"), "SOURCE_PROJECT_ONLY: Instructions for the source.");
    writeFileSync(
        join(destination, "AGENTS.md"),
        "DESTINATION_PROJECT_ONLY: Instructions for the destination.",
    );
    let firstRequest = "";
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);

        if (role === "user" && text.includes("RUN_DIRECTORY_PROBE")) {
            firstRequest ||= JSON.stringify(request);

            return fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });
    const isolated = await openApp(model, join(root, "context-data"));

    try {
        const source = await newSession(isolated, origin);

        await say(isolated, source, "Hello");
        const { session } = await isolated.linkedSessions.start(
            source,
            { cwd: destination, message: "RUN_DIRECTORY_PROBE" },
            "context-and-tools",
        );

        await until(() => !isolated.isBusy(session), "the directory probe to finish");
        assert.match(firstRequest, /DESTINATION_PROJECT_ONLY/);
        assert.doesNotMatch(firstRequest, /SOURCE_PROJECT_ONLY/);
        const view = await (await isolated.harness.conversation(session, context))!.context(
            context,
        );
        const result = view.messages.find((message) => message.role === "toolResult");

        assert(result && result.role === "toolResult", "the first turn ran its shell tool");
        assert.equal(result.isError, false);
        assert.equal(
            result.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("")
                .trim(),
            destination,
        );
        assert.equal(isolated.cwdOf(source), origin);
    } finally {
        await isolated.close();
    }
});

test("a blank working directory starts the linked session in the source's folder", async () => {
    const id = await source();

    for (const cwd of ["", "   "]) {
        const { session } = await app.linkedSessions.start(
            id,
            { message: "a task", cwd },
            crypto.randomUUID(),
        );

        assert.equal(app.cwdOf(session), app.cwdOf(id), `cwd ${JSON.stringify(cwd)}`);
    }
});

test("an invalid working directory creates no linked session", async () => {
    const id = await source();
    const file = join(root, "not-a-directory");

    writeFileSync(file, "file");
    const count = app.sessions().length;

    for (const cwd of [join(root, "missing-directory"), file]) {
        await assert.rejects(
            app.linkedSessions.start(id, { message: "a task", cwd }, crypto.randomUUID()),
            /isn't there|not a folder/,
        );
        assert.equal(app.sessions().length, count);
    }
});

test("a repeated start or send makes one session or one message", async () => {
    const id = await source();
    const { session: target, address } = await app.linkedSessions.start(
        id,
        { message: "a task", thinking: "high" },
        "start-key",
    );
    const count = app.sessions().length;

    // Harder than the session that started it, which is at "off".
    assert.equal((await app.agentState(target))?.thinkingLevel, "high");

    assert.equal((await start(id, "start-key")).session, target);
    assert.equal(app.sessions().length, count);
    await send(id, address, "send-key");
    await send(id, address, "send-key");
    await until(async () => (await sent(target)) > 1, "the messages");
    assert.equal(await sent(target), 2);
});

test("someone who cannot see the origin learns nothing of it and cannot reach it", async () => {
    const id = await source();

    await app.commands.updateSession(id, owner(app), { title: "Secret origin" });
    const { session: target } = await start(id);
    const { user } = app.config.addUser("Target only", "guest", [String(target)]);
    // Someone who sees the linked session but not the origin: the origin's name stays out of the list Pi gets.
    const [origin] = await app.linkedSessions.list(target);

    assert.ok(origin !== undefined && origin.title === undefined && origin.cwd === undefined);
    const tab = fakeTab(undefined, user);

    await app.attach(tab.client);
    // A later change goes out in a broadcast, which must be this person's own list too.
    await app.commands.updateSession(target, owner(app), { title: "Renamed" });
    const lists = () => tab.events.filter((each) => each.event === "sessions");

    await until(() => lists().length > 1, "a list");
    app.detach(tab.client);

    for (const list of [app.sessions(user), ...lists().map((each) => each.data)]) {
        assert.ok(!JSON.stringify(list).includes("Secret origin"));
        assert.ok(!JSON.stringify(list).includes(`"id":${Number(id)}`));
    }

    const { submissionId } = await app.commands.submit(target, user, {
        text: "hello",
        requestId: "guest",
    });

    // With Pi working for them in the linked session, its peers are out of reach.
    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.deepEqual(await app.linkedSessions.list(target), []);
    await assert.rejects(send(target, origin.address), /not linked/);
    await assert.rejects(stop(target, origin.address), /not linked/);
    await assert.rejects(archive(target, origin.address), /not linked/);
    assert.notEqual(app.sessionMeta(id)?.archived, true);
});

test("linked sessions exchange more than 10 turns, and no message count stops them", async () => {
    const id = await source();
    const { session: target, address } = await start(id);

    await until(async () => (await sent(target)) === 1, "the first message");
    const [origin] = await app.linkedSessions.list(target);

    // 12 turns each way: 25 messages with the first, past the 20 that stopped a team before 0.19.0.
    for (let turn = 0; turn < 12; turn++) {
        await send(target, origin!.address);
        await send(id, address);
    }

    await until(
        async () => (await sent(target)) === 13 && (await sent(id)) === 12,
        "every message of the exchange",
    );
    await send(id, address);
    await start(id);
    await until(async () => (await sent(target)) === 14, "the message past the old limit");
});

/** The reports of linked sessions' runs in `id`: what the fence of each carries. */
const reports = async (id: ConversationId, ended: RegExp) =>
    (await modelTexts(app, id))
        // A message to the lead (a string), not the lead's answer about it (an array of parts).
        .filter((text) => text.startsWith('"') && ended.test(text))
        .map(
            (text) =>
                /<linked-session-message>\\n([^]*?)\\n<\/linked-session-message>/.exec(text)?.[1],
        );

test("a linked session's final answer comes back to the session that started it, once for each run", async () => {
    const id = await source();
    const { session: target, address } = await start(id);
    const finished = /Linked session \S+ finished its run/;

    await until(async () => (await reports(id, finished)).length === 1, "the first report");
    // The whole answer, defanged like any linked message: the echo model answers with the message it got.
    assert.match(
        (await reports(id, finished))[0]!,
        /^echo: .*a task\\n‹\/linked-session-message>$/,
    );

    // The lead answers the report (it is an ordinary message there), and the answer is no report of its own.
    await until(() => !app.isBusy(id), "the lead to answer");
    assert.equal((await reports(id, finished)).length, 1);

    // A second run: a second report, with that run's answer, and the first one is not sent again.
    await app.linkedSessions.send(id, { to: address, message: "more work" }, "more");
    await until(async () => (await reports(id, finished)).length === 2, "the second report");
    assert.match((await reports(id, finished))[1]!, /more work/);
    assert.equal(app.sessionMeta(target)?.linkedFrom?.id, Number(id));
});

test("a session that another session started is a worker, and the one that started it leads", async () => {
    const id = await source();
    const { session: target } = await start(id);

    assert.equal(app.linkedSessions.role(id), "lead");
    assert.equal(app.linkedSessions.role(target), "worker");
});

test("only the session that started one hears its answer by itself: a message the other way asks for a reply", async () => {
    const id = await source();
    const { session: target, address } = await start(id);

    await until(async () => (await sent(target)) === 1, "the first message");
    const [origin] = await app.linkedSessions.list(target);
    const asks = /Your final answer does not reach that session by itself/;
    const comes = /your final answer reaches it by itself/;

    // From the lead: no reply needed, and the tool is told so.
    assert.equal(
        (await app.linkedSessions.send(id, { to: address, message: "more" }, "down")).answers,
        true,
    );
    await until(async () => (await sent(target)) === 2, "the lead's message");
    const down = (await modelTexts(app, target)).filter((text) => text.startsWith('"'));

    assert.match(down.at(-1)!, comes);
    assert.doesNotMatch(down.at(-1)!, asks);

    // From the worker to its lead: the lead's run end reports to nobody, so the message asks it to reply.
    assert.equal(
        (
            await app.linkedSessions.send(
                target,
                { to: origin!.address, message: "a question" },
                "up",
            )
        ).answers,
        false,
    );
    await until(async () => (await sent(id)) === 1, "the worker's question");
    const up = (await modelTexts(app, id)).filter(
        (text) => /a question/.test(text) && text.startsWith('"'),
    );

    assert.match(up.at(-1)!, asks);
    assert.doesNotMatch(up.at(-1)!, comes);
});

test("a linked session that fails or is stopped says so to the session that started it", async () => {
    const failing = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("FAIL_NOW")) {
            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "the model fell over",
            } as never;
        }

        if (text.includes("STREAM_A_WHILE")) {
            return fauxAssistantMessage([fauxText("word ".repeat(80_000))]);
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });
    const isolated = await openApp(failing, join(root, "report-data"));
    const texts = async (id: ConversationId, ended: RegExp) =>
        (await modelTexts(isolated, id)).filter((text) => text.startsWith('"') && ended.test(text));

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session } = await isolated.linkedSessions.start(
            origin,
            { message: "FAIL_NOW" },
            "fail",
        );
        const failed = /Linked session \S+ failed/;

        await until(async () => (await texts(origin, failed)).length === 1, "the failure report");
        assert.match((await texts(origin, failed))[0]!, /fell over/);
        assert.equal(isolated.isBusy(session), false);

        const second = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "stream",
        );

        await until(() => isolated.isBusy(second.session), "the run to start");
        await isolated.commands.abort(second.session, owner(isolated));
        const stopped = new RegExp(
            `Linked session \\S+ was stopped by “${owner(isolated).name}”\\. Do not send it the work again unless the person asks`,
        );

        await until(async () => (await texts(origin, stopped)).length === 1, "the stop report");
    } finally {
        await isolated.close();
    }
});

test("a lead's message queued behind a worker's failed run does not wait there: the failure report says to send it again", async () => {
    const failing = scriptedModel(async (request) => {
        const { text } = lastText(request as never);

        if (text.includes("FAIL_SLOWLY")) {
            await new Promise((resolve) => setTimeout(resolve, 300));

            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "the model fell over",
            } as never;
        }

        return fauxAssistantMessage([fauxText(`Done: ${text.slice(-40)}`)]);
    });
    const isolated = await openApp(failing, join(root, "failed-queue-data"));
    const reportsIn = async (id: ConversationId, ended: RegExp) =>
        (await modelTexts(isolated, id)).filter((text) => text.startsWith('"') && ended.test(text));

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session, address: to } = await isolated.linkedSessions.start(
            origin,
            { message: "FAIL_SLOWLY" },
            "fail-slowly",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        assert.equal(
            (await isolated.linkedSessions.send(origin, { to, message: "QUEUED_WORK" }, "queued"))
                .busy,
            true,
        );

        const failed = /Linked session \S+ failed/;

        await until(
            async () => (await reportsIn(origin, failed)).length === 1,
            "the failure report",
        );
        assert.match((await reportsIn(origin, failed))[0]!, /fell over/);
        await until(() => !isolated.isBusy(session), "the worker to stop");
        // Nothing waits in the idle worker's queue for an input that may never come.
        assert.deepEqual(
            (await isolated.harness.snapshot(InboxDoc, session, context))?.items ?? [],
            [],
        );
        assert.match((await reportsIn(origin, failed))[0]!, /did not take 1 message/);

        // Sent again, it is answered once, and the withdrawn copy does not come back with it.
        await isolated.linkedSessions.send(origin, { to, message: "QUEUED_WORK again" }, "again");
        await until(
            async () =>
                (await reportsIn(origin, /Linked session \S+ finished its run/)).length === 1,
            "the answer",
        );
        const delivered = (await modelTexts(isolated, session)).filter(
            (text) => text.includes("QUEUED_WORK") && !text.includes("Done:"),
        );

        assert.equal(delivered.length, 1);
    } finally {
        await isolated.close();
    }
});

/**
 * A model whose run for "FAIL_ON_CUE" fails once `release` is called, and whose run for "STREAM_A_WHILE" streams for
 * a while; any other message gets an answer.
 */
function failOnCue() {
    let release!: () => void;
    const cue = new Promise<void>((resolve) => {
        release = resolve;
    });
    const model = scriptedModel(async (request) => {
        const { text } = lastText(request as never);

        if (text.includes("FAIL_ON_CUE")) {
            await cue;

            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "the model fell over",
            } as never;
        }

        if (text.includes("STREAM_A_WHILE")) {
            return fauxAssistantMessage([fauxText("word ".repeat(80_000))]);
        }

        return fauxAssistantMessage([fauxText(`Done: ${text.slice(-40)}`)]);
    });

    return { model, release };
}

/** A worker of `on` whose run fails with the lead's message queued behind it, while the lead is past its spend limit. */
async function failedPastLimit(on: App, release: () => void) {
    const origin = await newSession(on);

    await say(on, origin, "hello");
    const { session, address } = await on.linkedSessions.start(
        origin,
        { message: "FAIL_ON_CUE" },
        "fail-on-cue",
    );

    await until(() => on.isBusy(session), "the run to start");
    assert.equal(
        (await on.linkedSessions.send(origin, { to: address, message: "QUEUED_WORK" }, "queued"))
            .busy,
        true,
    );
    await on.spend.setSessionBudget(owner(on), origin, 0.01);
    await recordCost(on, origin, 0.02);
    await until(() => on.spend.sessionSpent(origin) === 0.02, "the spend");
    release();
    await until(() => !on.isBusy(session), "the run to fail");

    return { origin, session };
}

const failedReports = async (on: App, id: ConversationId) =>
    (await modelTexts(on, id)).filter(
        (text) => text.startsWith('"') && /Linked session \S+ failed/.test(text),
    );

test("a failure report that waits for its lead's spend limit still names the lead's messages withdrawn from the queue", async () => {
    const { model, release } = failOnCue();
    const isolated = await openApp(model, join(root, "failed-queue-owed-data"));

    try {
        const { origin, session } = await failedPastLimit(isolated, release);

        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal((await failedReports(isolated, origin)).length, 0, "held past the limit");

        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(
            async () => (await failedReports(isolated, origin)).length === 1,
            "the report once the limit is raised",
        );
        assert.match(
            (await failedReports(isolated, origin))[0]!,
            /did not take 1 message from you that waited in its queue: it was withdrawn/,
        );
        assert.deepEqual(
            (await isolated.harness.snapshot(InboxDoc, session, context))?.items ?? [],
            [],
        );
    } finally {
        await isolated.close();
    }
});

test("a failure report that a restart cut off still names the lead's messages withdrawn from the queue", async () => {
    const dataDir = join(root, "failed-queue-restart-data");
    const { model, release } = failOnCue();
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;

    try {
        ({ origin, session } = await failedPastLimit(first, release));
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal((await failedReports(first, origin)).length, 0, "held past the limit");
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        // `open` starts its sweep without waiting for it: this one ends once the report is owed again.
        await second.linkedSessions.sweep();
        assert.equal((await failedReports(second, origin!)).length, 0, "still held past the limit");

        await second.spend.setSessionBudget(owner(second), origin!, null);
        await until(
            async () => (await failedReports(second, origin!)).length === 1,
            "the report once the limit is raised",
        );
        assert.match(
            (await failedReports(second, origin!))[0]!,
            /did not take 1 message from you that waited in its queue: it was withdrawn/,
        );
        assert.deepEqual(
            (await second.harness.snapshot(InboxDoc, session!, context))?.items ?? [],
            [],
        );
    } finally {
        await second.close();
    }
});

test("a failure report lost after its withdrawal still names the lead's withdrawn messages after a restart", async () => {
    const dataDir = join(root, "failed-queue-lost-data");
    const { model, release } = failOnCue();
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;

    try {
        ({ origin, session } = await failedPastLimit(first, release));

        const submit = first.commands.submit.bind(first.commands);
        let failed = false;

        // The report's own submit fails once, after the withdrawal went in: as a crash between the two would.
        first.commands.submit = (async () => {
            failed = true;

            throw new Error("the disk went away");
        }) as typeof submit;
        await first.spend.setSessionBudget(owner(first), origin, null);
        await until(() => failed, "the report to be tried");
        first.commands.submit = submit;
        assert.equal((await failedReports(first, origin)).length, 0, "the report is lost");
        assert.deepEqual(
            (await first.harness.snapshot(InboxDoc, session, context))?.items ?? [],
            [],
        );
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await second.linkedSessions.sweep();
        await until(
            async () => (await failedReports(second, origin!)).length === 1,
            "the report after a restart",
        );
        assert.match(
            (await failedReports(second, origin!))[0]!,
            /did not take 1 message from you that waited in its queue: it was withdrawn/,
        );
    } finally {
        await second.close();
    }
});

test("a lead's message that a person's Stop held and sent again is withdrawn from a failed run's queue too", async () => {
    const { model, release } = failOnCue();
    const isolated = await openApp(model, join(root, "failed-queue-held-data"));
    const person = owner(isolated);

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session, address: to } = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "stream",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        await isolated.linkedSessions.send(origin, { to, message: "QUEUED_WORK" }, "queued");
        await isolated.commands.abort(session, person);
        await until(() => !isolated.isBusy(session), "the stop");
        assert.equal((await isolated.harness.snapshot(HeldDoc, session, context))!.items.length, 1);

        await isolated.commands.submit(session, person, {
            text: "FAIL_ON_CUE",
            requestId: "fail",
        });
        await until(() => isolated.isBusy(session), "the failing run to start");
        assert.equal(await isolated.commands.sendHeld(session, person), 1);

        const [queued] = (await isolated.harness.snapshot(InboxDoc, session, context))!.items;
        const requestId = (await (await isolated.harness.submission(queued!.id, context))!.status(
            context,
        )) as { requestId?: string };

        assert.match(requestId.requestId ?? "", /^p:[^:]+:[0-9a-f]+~\d+$/, "sent again with ~<id>");
        release();
        await until(
            async () => (await failedReports(isolated, origin)).length === 1,
            "the failure report",
        );
        await until(() => !isolated.isBusy(session), "the worker to stop");
        assert.match(
            (await failedReports(isolated, origin))[0]!,
            /did not take 1 message from you that waited in its queue: it was withdrawn/,
        );
        assert.deepEqual(
            (await isolated.harness.snapshot(InboxDoc, session, context))?.items ?? [],
            [],
        );
    } finally {
        await isolated.close();
    }
});

test("a message to a linked session lands at its next pause unless told to wait for its run", async () => {
    const streaming = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("STREAM_A_WHILE")) {
            return fauxAssistantMessage([fauxText("word ".repeat(80_000))]);
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });
    const isolated = await openApp(streaming, join(root, "steer-data"));

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session, address: to } = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "busy",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        await isolated.linkedSessions.send(origin, { to, message: "now" }, "steer");
        await isolated.linkedSessions.send(
            origin,
            { to, message: "later", steer: false },
            "follow",
        );
        const modes = (await isolated.harness.snapshot(InboxDoc, session, context))?.items.map(
            (item) => item.mode,
        );

        assert.deepEqual(modes, ["steer", "followUp"]);
    } finally {
        await isolated.close();
    }
});

test("a start or send is refused in plan mode, past a spend limit, or without the turn", async () => {
    const id = await source();
    const { session: target, address } = await start(id);
    const count = app.sessions().length;

    await until(async () => (await sent(target)) === 1, "the first message");
    await assert.rejects(start(target), /cannot start/);

    const refused = async (why: RegExp) => {
        await assert.rejects(start(id), why);
        await assert.rejects(send(id, address), why);
        assert.equal(app.sessions().length, count);
        assert.equal(await sent(target), 1);
    };

    await app.commands.setPlan(id, owner(app), true);
    await refused(/plan mode/);
    await app.commands.setPlan(id, owner(app), false);

    // What the linked session spent counts against the budget of the session that started it.
    await recordCost(app, target, 0.02);
    await until(() => app.spend.sessionSpent(target) === 0.02, "the spend");
    await app.spend.setSessionBudget(owner(app), id, 0.01);
    await refused(/spend limit/);
    await app.spend.setSessionBudget(owner(app), id, null);

    const driver = app.config.addUser("Driver", "guest").user;

    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: true, driver: driver.id, asks: [] });
    }, context);
    await refused(/driving/);
});

test("an unavailable model creates no session", async (t) => {
    const id = await source();
    const count = app.sessions().length;
    const key = "unavailable";

    // A model that is neither the session's own nor on the owner's list for subagents is refused.
    await assert.rejects(start(id, key, "faux/faux-2"), /not allowed/);
    await app.allowSubagentModel(owner(app), "faux/faux-2", true);
    t.mock.method(app.providers, "problem", async () => "its sign-in expired");
    await assert.rejects(start(id, key, "faux/faux-2"), /sign-in expired/);
    assert.equal(app.sessions().length, count);

    const token = createHash("sha256").update(`${id}:${key}`).digest("hex");

    assert.equal(
        (await app.harness.snapshot(LinkedSessionCallsDoc, id, context))?.items[token],
        undefined,
    );
});

test("with a list, a linked session runs only on a listed model: the source's if listed, else one must be named", async () => {
    const id = await source();
    const modelOf = async (session: ConversationId) =>
        (await app.agentState(session))?.model?.modelId;
    const me = owner(app);

    try {
        // No list: the source's model, and no other.
        await app.setSubagentModels(me, []);
        assert.equal(await modelOf((await start(id)).session), "faux-1");
        await assert.rejects(start(id, "no-list", "faux/faux-2"), /not allowed[^]*Do not pick/);

        // The source's model is listed: left out, it stays.
        await app.setSubagentModels(me, ["faux/faux-2", "faux/faux-1"]);
        assert.equal(await modelOf((await start(id)).session), "faux-1");
        assert.equal(await modelOf((await start(id, "named", "faux/faux-2")).session), "faux-2");

        // Not listed: a model must be named, from the list; the source's own model is refused when named.
        await app.setSubagentModels(me, ["faux/faux-2"]);
        const count = app.sessions().length;

        await assert.rejects(start(id, "none"), /A model is required[^]*faux\/faux-2/);
        await assert.rejects(start(id, "own", "faux/faux-1"), /not allowed[^]*never use another/);
        // A blank name is none; a name that is no model is off the list, and the fix is to choose.
        await assert.rejects(start(id, "blank", "  "), /A model is required[^]*faux\/faux-2/);
        await assert.rejects(
            start(id, "typo", "faux/nonesuch"),
            /not allowed[^]*never use another/,
        );
        assert.equal(app.sessions().length, count, "the refused starts made nothing");
        assert.equal(await modelOf((await start(id, "chosen", "faux/faux-2")).session), "faux-2");
    } finally {
        await app.setSubagentModels(me, []);
    }
});

test("with a list, a message goes only to a linked session that runs on a listed model", async () => {
    const id = await source();
    const me = owner(app);

    try {
        await app.setSubagentModels(me, ["faux/faux-1"]);
        const { session, address } = await start(id);

        await send(id, address, "taken-once");
        // The owner takes the list away from the model it runs on: no more work for it from another session.
        await app.setSubagentModels(me, ["faux/faux-2"]);
        await assert.rejects(send(id, address), /not one of the models the owner allows/);
        assert.equal((await app.agentState(session))?.model?.modelId, "faux-1");
        // A replay of the send already taken finds it, whatever the list is now.
        await send(id, address, "taken-once");

        // No list again: as before.
        await app.setSubagentModels(me, []);
        await send(id, address);
    } finally {
        await app.setSubagentModels(me, []);
    }
});

test("with a list, a linked session replies to the session that started it, whatever that one runs on", async () => {
    const id = await source();
    const me = owner(app);

    try {
        // The source runs on faux-1, which is not listed: it starts a worker on the listed faux-2.
        await app.setSubagentModels(me, ["faux/faux-2"]);
        const { session: worker, address } = await start(id, "worker", "faux/faux-2");

        await until(async () => (await sent(worker)) === 1, "the worker's first message");
        const [origin] = await app.linkedSessions.list(worker);

        // The worker's report goes back to its source.
        await send(worker, origin!.address);
        await until(async () => (await sent(id)) === 1, "the reply at the source");
        // Work still goes only to listed models: the source still sends to its worker.
        await send(id, address);
    } finally {
        await app.setSubagentModels(me, []);
    }
});

test("one session starts 12 linked sessions, and no count refuses one", async () => {
    const id = await source();

    // Past the 10 that one session could start before 0.19.0.
    for (let each = 0; each < 12; each++) {
        await start(id);
    }

    const started = app.sessions().filter((session) => session.linkedFrom?.id === Number(id));

    assert.equal(started.length, 12);
    assert.equal(new Set(started.map((session) => session.id)).size, 12);
});

test("Spend totals visible team members and their subagents once, with or without a budget", async () => {
    const lead = await source();
    const { session: child } = await start(lead);
    const { session: sibling } = await start(lead);
    const helper = await app.harness.commit(async (tx) => {
        const agent = await tx.createConversation({ ownership: { kind: "ownerless" } });

        (await tx.doc(SubagentsDoc, child)).agents.helper = {
            conversationId: agent.id,
            reported: [],
        };

        return agent.id;
    }, context);

    await recordCost(app, lead, 1);
    await recordCost(app, child, 2);
    await recordCost(app, helper, 4);
    await recordCost(app, sibling, 8);
    const scoped = app.config.addUser("Partial team", "guest", [String(lead), String(child)]).user;
    const childOnly = app.config.addUser("Child only", "guest", [String(child)]).user;

    for (const budget of [null, 30]) {
        await app.spend.setSessionBudget(owner(app), lead, budget);
        const group = app.spend
            .summary(owner(app))
            .teams.find((team) => team.lead === Number(lead));

        assert.ok(group);
        assert.equal(group.spent, 15);
        assert.equal(group.members[0]?.id, Number(lead));
        assert.deepEqual(
            new Map(group.members.map((member) => [member.id, member.spent])),
            new Map([
                [Number(lead), 1],
                [Number(child), 6],
                [Number(sibling), 8],
            ]),
        );
        const partial = app.spend.summary(scoped);

        assert.equal(partial.teams.length, 1);
        assert.equal(partial.teams[0]?.spent, 7);
        assert.deepEqual(
            partial.teams[0]?.members.map(({ id }) => id),
            [Number(lead), Number(child)],
        );
        assert.equal(
            partial.sessions.find(({ id }) => id === Number(lead))?.spent,
            budget === null ? 1 : 7,
        );
        assert.deepEqual(app.spend.summary(childOnly).teams, []);
    }
});

test("a session that started others shows what counts against its limit: theirs too", async () => {
    const id = await source();
    const { session: child } = await start(id);

    await app.spend.setSessionBudget(owner(app), id, 1);
    await recordCost(app, id, 0.25);
    await recordCost(app, child, 0.5);

    const row = app.spend.summary(owner(app)).sessions.find((each) => each.id === Number(id));

    assert.equal(row?.spent, 0.75);
});

const stop = (id: ConversationId, to: string, key: string = crypto.randomUUID()) =>
    app.linkedSessions.stop(id, { to }, key);
const archive = (
    id: ConversationId,
    to: string,
    archived?: boolean,
    key: string = crypto.randomUUID(),
) => app.linkedSessions.archive(id, { to, ...(archived === undefined ? {} : { archived }) }, key);

test("stop ends a linked session's run and does nothing when it is idle", async () => {
    const id = await source();
    const { session: target, address } = await start(id);

    await until(async () => (await sent(target)) === 1 && !app.isBusy(target), "the first answer");
    assert.deepEqual(await stop(id, address, "idle-once"), { busy: false, withdrawn: 0, jobs: [] });
    assert.deepEqual(await stop(id, address, "idle-once"), { busy: false, withdrawn: 0, jobs: [] });

    // Far longer than the wait below: stop has to end the run, because it does not finish by itself.
    const hanging = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("STREAM_A_WHILE")) {
            return fauxAssistantMessage([fauxText("word ".repeat(80_000))]);
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });
    const isolated = await openApp(hanging, join(root, "stop-data"));

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session, address: to } = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "hang",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        const started = Date.now();

        assert.deepEqual(await isolated.linkedSessions.stop(origin, { to }, "stop-once"), {
            busy: true,
            withdrawn: 0,
            jobs: [],
        });
        await until(() => !isolated.isBusy(session), "the run to stop");
        assert.ok(
            Date.now() - started < 8_000,
            "the run stopped, rather than streaming to its end",
        );
        // The same key stops nothing again, and still says the first call found it working.
        assert.deepEqual(await isolated.linkedSessions.stop(origin, { to }, "stop-once"), {
            busy: true,
            withdrawn: 0,
            jobs: [],
        });
        assert.equal(isolated.isBusy(session), false);

        // A stop cut off before the run ended: its retry stops the run, rather than returning the saved receipt.
        const second = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "h2",
        );
        const abort = isolated.commands.abort.bind(isolated.commands);

        await until(() => isolated.isBusy(second.session), "the second run to start");
        isolated.commands.abort = (async () => {
            throw new Error("cut off");
        }) as never;
        await assert.rejects(
            isolated.linkedSessions.stop(origin, { to: second.address }, "cut"),
            /cut off/,
        );
        isolated.commands.abort = abort as never;
        assert.equal(isolated.isBusy(second.session), true);
        assert.deepEqual(
            await isolated.linkedSessions.stop(origin, { to: second.address }, "cut"),
            { busy: true, withdrawn: 0, jobs: [] },
        );
        await until(() => !isolated.isBusy(second.session), "the retry to stop the run");
    } finally {
        await isolated.close();
    }
});

test("archive hides a linked session and a repeat does not bring it back", async () => {
    const id = await source();
    const { session: target, address } = await start(id);

    await until(async () => (await sent(target)) === 1, "the first message");
    const first = await archive(id, address, undefined, "archive-once");

    assert.deepEqual(first, { archived: true, repeating: 0, delayHours: 2 });
    assert.equal(app.sessionMeta(target)?.archived, true);
    assert.equal(
        (await app.linkedSessions.list(id)).find((each) => each.address === address)?.archived,
        true,
    );
    // Someone brings it back. The repeated key still returns the first result and leaves it back.
    await app.commands.updateSession(target, owner(app), { archived: false });
    assert.deepEqual(await archive(id, address, undefined, "archive-once"), first);
    assert.equal(app.sessionMeta(target)?.archived, false);

    assert.deepEqual(await archive(id, address, false, "unarchive"), {
        archived: false,
        repeating: 0,
    });
    await archive(id, address, true, "hide");
    assert.deepEqual(await archive(id, address, false, "show"), { archived: false, repeating: 0 });
    assert.equal(app.sessionMeta(target)?.archived, false);
});

test("a linked session cannot stop or archive a session outside its team", async () => {
    const id = await source();
    const other = await source();
    const { session: target, address } = await start(id);
    const stranger = await start(other);

    await until(async () => (await sent(target)) === 1, "the first message");
    const [child] = await app.linkedSessions.list(id);

    // The address belongs to the source. The linked session does not have it, and neither does another team.
    await assert.rejects(stop(target, address), /No linked session has that address/);
    await assert.rejects(archive(target, address), /No linked session has that address/);
    await assert.rejects(stop(other, child!.address), /No linked session has that address/);
    await assert.rejects(archive(other, child!.address), /No linked session has that address/);
    await assert.rejects(stop(id, stranger.address), /No linked session has that address/);
    await assert.rejects(archive(id, stranger.address), /No linked session has that address/);
    assert.notEqual(app.sessionMeta(target)?.archived, true);
    assert.notEqual(app.sessionMeta(stranger.session)?.archived, true);
    assert.notEqual(app.sessionMeta(other)?.archived, true);
});

test("archive is refused in plan mode, past a spend limit, or without the turn, and stop never is", async () => {
    const id = await source();
    const { session: target, address } = await start(id);

    await until(async () => (await sent(target)) === 1 && !app.isBusy(target), "the first answer");

    const refused = async (why: RegExp) => {
        assert.equal((await stop(id, address)).busy, false);
        await assert.rejects(archive(id, address), why);
        assert.notEqual(app.sessionMeta(target)?.archived, true);
    };

    await app.commands.setPlan(id, owner(app), true);
    await refused(/plan mode/);
    await app.commands.setPlan(id, owner(app), false);

    await app.spend.setSessionBudget(owner(app), id, 0.01);
    await recordCost(app, id, 0.02);
    await until(() => app.spend.sessionSpent(id) === 0.02, "the spend");
    await refused(/spend limit/);
    await app.spend.setSessionBudget(owner(app), id, null);

    const driver = app.config.addUser("Stop driver", "guest").user;

    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: true, driver: driver.id, asks: [] });
    }, context);
    await refused(/driving/);
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: false, driver: undefined, asks: [] });
    }, context);

    // The source is free, but someone else holds the wheel in the linked session: stop and archive wait, as send does.
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, target), { on: true, driver: driver.id, asks: [] });
    }, context);
    await refused(/driving/);
});

test("only the session that started one may stop or archive it: not the session itself, nor a sibling", async () => {
    const id = await source();
    const first = await start(id);
    const second = await start(id);

    await until(async () => (await sent(first.session)) === 1, "the first message");
    const peers = await app.linkedSessions.list(first.session);
    const lead = peers.find((each) => each.title === app.sessionMeta(id)?.title)!;
    const sibling = peers.find((each) => each.address !== lead.address)!;
    const refused = /Only the session that started a linked session can stop or archive it/;

    await assert.rejects(stop(first.session, lead.address), refused);
    await assert.rejects(archive(first.session, lead.address), refused);
    await assert.rejects(stop(first.session, sibling.address), refused);
    await assert.rejects(archive(first.session, sibling.address), refused);
    assert.notEqual(app.sessionMeta(id)?.archived, true);
    assert.notEqual(app.sessionMeta(second.session)?.archived, true);
});

test("a lead's stop withdraws what agents queued, holds a person's own message, stops its jobs, and sends no report", async () => {
    const isolated = await openApp(
        scriptedModel((request) =>
            lastText(request as never).text.includes("STREAM_A_WHILE")
                ? fauxAssistantMessage([fauxText("word ".repeat(80_000))])
                : fauxAssistantMessage([fauxText("Done.")]),
        ),
        join(root, "lead-stop-data"),
    );

    try {
        const origin = await newSession(isolated);
        const person = owner(isolated);

        await say(isolated, origin, "hello");
        const { session, address: to } = await isolated.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "work",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        const job = await isolated.background.start(session, {
            command: "exec tail -f /dev/null",
            notify: true,
            requestedBy: person.id,
            quietMinutes: 0,
        });
        const later = (key: string) =>
            isolated.linkedSessions.send(origin, { to, message: "later", steer: false }, key);

        assert.deepEqual(await later("q1"), { answers: true, busy: true, queued: 0 });
        assert.deepEqual(await later("q2"), { answers: true, busy: true, queued: 1 });
        await isolated.commands.submit(session, person, {
            text: "mine",
            requestId: "mine",
            mode: "followUp",
        });

        const result = await isolated.linkedSessions.stop(
            origin,
            { to, reason: "no longer needed" },
            "stop",
        );

        assert.deepEqual(result, {
            busy: true,
            withdrawn: 2,
            jobs: [{ id: job.id, command: "exec tail -f /dev/null" }],
        });
        await until(() => !isolated.isBusy(session), "the run to stop");
        // A repeated send returns what the first found, and sends nothing again.
        assert.deepEqual(await later("q1"), { answers: true, busy: true, queued: 0 });
        const held = (await isolated.harness.snapshot(HeldDoc, session, context))?.items ?? [];

        assert.equal(held.length, 1, "the person's own message waits");
        assert.equal(held[0]!.by, person.id);
        await until(
            async () =>
                (await isolated.background.list(session)).every(
                    (each) => each.status !== "running" && each.status !== "starting",
                ),
            "the job to stop",
        );
        const { by, who, note } = isolated.runStop(session)!;

        assert.deepEqual(
            { by, who, note },
            {
                by: "lead",
                who: person.name,
                note: "no longer needed",
            },
        );
        // The run's end is seen at once: a report would be on its way by now.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(
            (await modelTexts(isolated, origin)).filter((text) => /was stopped/.test(text)).length,
            0,
        );

        // keepJobs leaves a job running, and says nothing of it.
        const kept = await isolated.background.start(session, {
            command: "exec tail -f /dev/null",
            notify: false,
            requestedBy: person.id,
            quietMinutes: 0,
        });

        assert.deepEqual(
            await isolated.linkedSessions.stop(origin, { to, keepJobs: true }, "keep"),
            {
                busy: false,
                withdrawn: 0,
                jobs: [],
            },
        );
        assert.equal(
            (await isolated.background.list(session)).find((each) => each.id === kept.id)?.status,
            "running",
        );
        assert.equal((await isolated.linkedSessions.list(origin))[0]!.jobs, 1);
        await isolated.background.stop(session, kept.id);
    } finally {
        await isolated.close();
    }
});

test("why a run stops holds for that run alone: one that ends by itself keeps no stop, also after a restart", async () => {
    const dataDir = join(root, "stale-stop-data");
    const model = scriptedModel((request) =>
        lastText(request as never).text.includes("SLOW_A_BIT")
            ? new Promise((resolve) => {
                  setTimeout(() => resolve(fauxAssistantMessage([fauxText("Done.")])), 400);
              })
            : fauxAssistantMessage([fauxText("Done.")]),
    );
    const isolated = await openApp(model, dataDir);
    let session: ConversationId;

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        ({ session } = await isolated.linkedSessions.start(
            origin,
            { message: "SLOW_A_BIT" },
            "slow",
        ));

        await until(() => isolated.isBusy(session), "the run to start");
        await isolated.noteStop(session, { by: "person", who: "Nobody" });
        await until(() => !isolated.isBusy(session), "the run to answer");
        assert.equal(isolated.runStop(session), undefined);
        // An idle session records none.
        await isolated.noteStop(session, { by: "spend" });
        assert.equal(
            (await isolated.harness.snapshot(RunFailureDoc, session, context))?.stop?.by,
            "person",
        );
    } finally {
        await isolated.close();
    }

    const again = await openApp(model, dataDir);

    try {
        assert.equal(again.runStop(session!), undefined);
    } finally {
        await again.close();
    }
});

test("a person's Stop and an Interrupt each tell the lead, with the jobs that still run; the cause outlives a restart", async () => {
    const dataDir = join(root, "stop-causes-data");
    const model = scriptedModel((request) =>
        lastText(request as never).text.includes("STREAM_A_WHILE")
            ? fauxAssistantMessage([fauxText("word ".repeat(80_000))])
            : fauxAssistantMessage([fauxText("Done.")]),
    );
    const first = await openApp(model, dataDir);
    const texts = async (on: App, id: ConversationId, ended: RegExp) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && ended.test(text));
    let origin: ConversationId;
    let session: ConversationId;

    try {
        origin = await newSession(first);
        const person = owner(first);

        await say(first, origin, "hello");
        let to: string;

        ({ session, address: to } = await first.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "work",
        ));
        await until(() => first.isBusy(session), "the run to start");

        // An Interrupt: the lead hears it works on the new message.
        await first.commands.submit(session, person, {
            text: "something else",
            requestId: "interrupt",
            mode: "interrupt",
        });
        const interrupted = new RegExp(
            `was stopped by an Interrupt from “${person.name}”, and works on the new message now`,
        );

        await until(
            async () => (await texts(first, origin, interrupted)).length === 1,
            "the interrupt report",
        );

        // A person's Stop, with a job that still runs.
        await first.linkedSessions.send(origin, { to, message: "STREAM_A_WHILE" }, "again");
        await until(() => first.isBusy(session), "the second run");
        const job = await first.background.start(session, {
            command: "exec tail -f /dev/null",
            notify: false,
            requestedBy: person.id,
            quietMinutes: 0,
        });

        await first.commands.abort(session, person);
        const stopped = new RegExp(`was stopped by “${person.name}”\\.`);

        await until(
            async () => (await texts(first, origin, stopped)).length === 1,
            "the stop report",
        );
        assert.match(
            (await texts(first, origin, stopped))[0]!,
            new RegExp(`1 background job still runs there: ${job.id} \`exec tail -f /dev/null\``),
        );
        await first.background.stop(session, job.id);
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        assert.equal(second.runStop(session!)?.by, "person");
        assert.equal((await second.linkedSessions.list(origin!))[0]!.stopped?.by, "person");
    } finally {
        await second.close();
    }
});

test("a run end that never reached its lead is reported after a restart, once", async () => {
    const dataDir = join(root, "sweep-data");
    const model = scriptedModel();
    const finished = /Linked session \S+ finished its run/;
    const count = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text))
            .length;
    const first = await openApp(model, dataDir);
    let origin: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        // With its answers off, the run's end goes nowhere: as if the server stopped before it was sent.
        await first.linkedSessions.reports(origin, { take: false }, "off");
        const { session } = await first.linkedSessions.start(origin, { message: "a task" }, "work");

        await until(() => first.endedAt(session) !== undefined, "its answer");
        await first.linkedSessions.reports(origin, { take: true }, "on");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(await count(first, origin), 0);
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await until(async () => (await count(second, origin!)) === 1, "the report after a restart");
    } finally {
        await second.close();
    }

    const third = await openApp(model, dataDir);

    try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(await count(third, origin!), 1, "a second restart sends it no more");
    } finally {
        await third.close();
    }
});

test("after a restart, every recent run its lead missed is reported, oldest first; a reset starts none", async () => {
    const dataDir = join(root, "sweep-runs-data");
    const model = scriptedModel();
    const finished = /Linked session \S+ (finished its run|was stopped)/;
    const reported = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text));
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        await first.linkedSessions.reports(origin, { take: false }, "off");
        ({ session } = await first.linkedSessions.start(origin, { message: "FIRST_RUN" }, "work"));
        await until(() => first.endedAt(session) !== undefined, "the first run");
        const once = first.endedAt(session);

        await first.commands.submit(session, owner(first), {
            text: "SECOND_RUN",
            requestId: "two",
        });
        await until(() => first.endedAt(session) !== once && !first.isBusy(session), "the second");
        await first.linkedSessions.reports(origin, { take: true }, "on");
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await until(async () => (await reported(second, origin!)).length === 2, "both reports");
        const [older, newer] = await reported(second, origin!);

        assert.match(older!, /FIRST_RUN/);
        assert.match(newer!, /SECOND_RUN/);
        // A reset of its context afterwards is no run of its own.
        await second.commands.reset(session!, owner(second), undefined);
    } finally {
        await second.close();
    }

    const third = await openApp(model, dataDir);

    try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal((await reported(third, origin!)).length, 2);
    } finally {
        await third.close();
    }
});

test("after a restart, the sweep does not report again the first answer of a run that took a second message", async () => {
    const dataDir = join(root, "sweep-continued-run-data");
    const model = scriptedModel(async (request) => {
        const { text } = lastText(request as never);

        if (text.includes("SLOW_FIRST")) {
            await new Promise((resolve) => setTimeout(resolve, 300));
        }

        return fauxAssistantMessage([fauxText(`Done: ${text.slice(-40)}`)]);
    });
    const finished = /Linked session \S+ (finished its run|was stopped)/;
    const reported = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text));
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        let to: string;

        ({ session, address: to } = await first.linkedSessions.start(
            origin,
            { message: "SLOW_FIRST" },
            "w1",
        ));
        await until(() => first.isBusy(session), "the run to start");
        // Taken into the same run, after its first answer.
        await first.linkedSessions.send(origin, { to, message: "THEN_SECOND" }, "w2");
        await until(async () => (await reported(first, origin)).length === 1, "the report");
        await until(() => !first.isBusy(session) && !first.isBusy(origin), "both to settle");
        const [only] = await reported(first, origin);

        assert.match(only!, /Done: .*THEN_SECOND/);
        assert.equal(
            (await modelTexts(first, session)).filter((text) => /Done:/.test(text)).length,
            2,
        );
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        // `open` starts its sweep without waiting for it: a sweep of our own ends only after any report it owes went in.
        await second.linkedSessions.sweep();
        await until(() => !second.isBusy(origin!), "the sweep to settle");
        assert.equal((await reported(second, origin!)).length, 1);
    } finally {
        await second.close();
    }
});

test("after a restart, an older undelivered run is still reported once even when a newer run already delivered", async () => {
    const dataDir = join(root, "sweep-out-of-order-data");
    const model = scriptedModel();
    const finished = /Linked session \S+ (finished its run|was stopped)/;
    const reported = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text));
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        // Hold off delivery for the older run so it stays pending while the newer run delivers.
        await first.linkedSessions.reports(origin, { take: false }, "off");
        ({ session } = await first.linkedSessions.start(
            origin,
            { message: "OLDER_PENDING" },
            "w1",
        ));
        await until(() => first.endedAt(session) !== undefined, "older run to end");
        const firstEnded = first.endedAt(session);

        await first.linkedSessions.reports(origin, { take: true }, "on");
        await first.commands.submit(session, owner(first), {
            text: "NEWER_DELIVERED",
            requestId: "newer-run",
        });
        await until(
            () => first.endedAt(session) !== firstEnded && !first.isBusy(session),
            "newer run to end",
        );
        await until(async () => (await reported(first, origin)).length === 1, "newer delivered");
        const beforeRestart = await reported(first, origin);

        assert.match(beforeRestart[0]!, /NEWER_DELIVERED/);
        assert.doesNotMatch(beforeRestart[0]!, /OLDER_PENDING/);
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await until(
            async () => (await reported(second, origin!)).length === 2,
            "older run recovered after restart",
        );
        const afterRestart = await reported(second, origin!);

        assert.equal(afterRestart.filter((text) => /OLDER_PENDING/.test(text)).length, 1);
        assert.equal(afterRestart.filter((text) => /NEWER_DELIVERED/.test(text)).length, 1);
    } finally {
        await second.close();
    }

    const third = await openApp(model, dataDir);

    try {
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal((await reported(third, origin!)).length, 2, "no duplicate on next restart");
    } finally {
        await third.close();
    }
});

test("after a restart, an older lead-stopped run stays suppressed even after a newer run delivers", async () => {
    const dataDir = join(root, "sweep-suppressed-stop-data");
    const model = scriptedModel((request) =>
        lastText(request as never).text.includes("STREAM_AND_STOP")
            ? fauxAssistantMessage([fauxText("word ".repeat(80_000))])
            : fauxAssistantMessage([fauxText("NEWER_DONE")]),
    );
    const ended = /Linked session \S+ (finished its run|was stopped)/;
    const reported = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && ended.test(text));
    const first = await openApp(model, dataDir);
    let origin: ConversationId;
    let session: ConversationId;
    let address: string;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        ({ session, address } = await first.linkedSessions.start(
            origin,
            { message: "STREAM_AND_STOP" },
            "stop-a",
        ));
        await until(() => first.isBusy(session), "run A to start");
        await first.linkedSessions.stop(origin, { to: address, reason: "superseded" }, "stop-call");
        await until(() => !first.isBusy(session), "run A to stop");
        await first.linkedSessions.send(origin, { to: address, message: "RUN_B" }, "send-b");
        await until(async () => (await reported(first, origin)).length === 1, "run B delivered");
        assert.match((await reported(first, origin))[0]!, /NEWER_DONE/);
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const afterRestart = await reported(second, origin!);

        assert.equal(afterRestart.length, 1, "lead-stopped run A must not report after restart");
        assert.match(afterRestart[0]!, /NEWER_DONE/);
    } finally {
        await second.close();
    }
});

test("after a restart, a run stopped with no known cause is reported as stopped, not finished", async () => {
    const dataDir = join(root, "sweep-stopped-data");
    const model = scriptedModel((request) =>
        lastText(request as never).text.includes("STREAM_A_WHILE")
            ? fauxAssistantMessage([fauxText("word ".repeat(80_000))])
            : fauxAssistantMessage([fauxText("Done.")]),
    );
    const ended = /Linked session \S+ (finished its run|was stopped)/;
    const texts = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && ended.test(text));
    const first = await openApp(model, dataDir);
    let origin: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        await first.linkedSessions.reports(origin, { take: false }, "off");
        const { session } = await first.linkedSessions.start(
            origin,
            { message: "STREAM_A_WHILE" },
            "work",
        );

        await until(() => first.isBusy(session), "the run to start");
        await (await first.conversation(session)).abort(context);
        await until(() => !first.isBusy(session), "the run to stop");
        await first.linkedSessions.reports(origin, { take: true }, "on");
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await until(async () => (await texts(second, origin!)).length === 1, "the report");
        assert.match((await texts(second, origin!))[0]!, /was stopped before it answered/);
    } finally {
        await second.close();
    }
});

test("the startup report sweep does not resume the harness before open finishes or before revoked work is cancelled", async () => {
    const dataDir = join(root, "sweep-order-data");
    const finished = /Linked session \S+ finished its run/;
    const count = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text))
            .length;
    const pending = new Set<string>();
    const waiting = scriptedModel(async (request, options) => {
        const { text } = lastText(request as never);

        if (!text.endsWith("pending")) {
            return fauxAssistantMessage([fauxText("Done.")]);
        }

        const signal = options!.signal!;

        pending.add(text);
        signal.throwIfAborted();

        return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
    });
    const first = await openApp(waiting, dataDir);
    let origin: ConversationId;
    let revokedSubmission: number;
    let ownerSubmission: number;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        await first.linkedSessions.reports(origin, { take: false }, "off");
        const { session } = await first.linkedSessions.start(
            origin,
            { message: "missed work" },
            "work",
        );

        await until(() => first.endedAt(session) !== undefined, "the worker's answer");
        await first.linkedSessions.reports(origin, { take: true }, "on");

        // Extra sessions ensure startup's revocation scan yields across commits, as a busy server does.
        for (let i = 0; i < 20; i++) {
            await newSession(first);
        }

        const revoked = first.config.addUser("Lee", "guest").user;
        const revokedSession = await newSession(first);
        const ownerSession = await newSession(first);

        revokedSubmission = Number(
            (
                await first.commands.submit(revokedSession, revoked, {
                    text: "revoked pending",
                    requestId: "revoked-run",
                })
            ).submissionId,
        );
        ownerSubmission = Number(
            (
                await first.commands.submit(ownerSession, owner(first), {
                    text: "owner pending",
                    requestId: "owner-run",
                })
            ).submissionId,
        );
        await until(() => pending.size === 2, "both runs to be pending");
        first.config.updateUser(revoked.id, { role: "viewer" });
    } finally {
        await first.close();
    }

    let opened = false;
    const beforeOpen: string[] = [];
    const seenCalls: string[] = [];
    const second = await openApp(
        scriptedModel((request) => {
            const { text } = lastText(request as never);

            seenCalls.push(text);

            if (!opened) {
                beforeOpen.push(text);
            }

            return fauxAssistantMessage([fauxText("Done.")]);
        }),
        dataDir,
    );

    opened = true;

    try {
        assert.deepEqual(beforeOpen, [], "no run resumes before PocketApp.open finishes");
        await until(
            async () => (await count(second, origin!)) === 1,
            "the swept report after open",
        );
        const revokedRecord = await (await second.harness.submission(
            revokedSubmission! as never,
            context,
        ))!.wait(context);
        const ownerRecord = await (await second.harness.submission(
            ownerSubmission! as never,
            context,
        ))!.wait(context);

        assert.equal(revokedRecord.status, "unanswered");
        assert.equal(revokedRecord.reason, "aborted");
        assert.equal(ownerRecord.status, "done");
        assert.ok(
            !seenCalls.some((text) => text.includes("revoked pending")),
            "the revoked guest's run never reached the model",
        );
    } finally {
        await second.close();
    }
});

test("a lead past its spend limit gets the report once the limit is raised", async () => {
    const isolated = await openApp(
        scriptedModel((request) =>
            lastText(request as never).text.includes("SLOW_A_BIT")
                ? new Promise((resolve) => {
                      setTimeout(() => resolve(fauxAssistantMessage([fauxText("Done.")])), 400);
                  })
                : fauxAssistantMessage([fauxText("Done.")]),
        ),
        join(root, "owed-data"),
    );
    const ended = /Linked session \S+ (finished its run|was stopped)/;
    const count = async (id: ConversationId) =>
        (await modelTexts(isolated, id)).filter((text) => text.startsWith('"') && ended.test(text))
            .length;

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        const { session } = await isolated.linkedSessions.start(
            origin,
            { message: "SLOW_A_BIT" },
            "slow",
        );

        await until(() => isolated.isBusy(session), "the run to start");
        await isolated.spend.setSessionBudget(owner(isolated), origin, 0.01);
        await recordCost(isolated, origin, 0.02);
        await until(() => isolated.spend.sessionSpent(origin) === 0.02, "the spend");
        await until(() => !isolated.isBusy(session), "the run to end");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(await count(origin), 0, "held while the lead is past its limit");

        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(async () => (await count(origin)) === 1, "the report once the limit is raised");
    } finally {
        await isolated.close();
    }
});

test("a report queued in a busy lead that its spend limit stops goes once the limit is raised", async () => {
    // The lead's slow turn ends only when it is stopped.
    const isolated = await openApp(
        scriptedModel((request, options) =>
            lastText(request as never).text.includes("LEAD_SLOW")
                ? new Promise((resolve) => {
                      options?.signal?.addEventListener("abort", () =>
                          resolve(fauxAssistantMessage([fauxText("Stopped.")])),
                      );
                  })
                : fauxAssistantMessage([fauxText("Done.")]),
        ),
        join(root, "kept-data"),
    );
    const finished = /Linked session \S+ finished its run/;
    const count = async (id: ConversationId) =>
        (await modelTexts(isolated, id)).filter(
            (text) => text.startsWith('"') && finished.test(text),
        ).length;

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW",
            requestId: "slow",
        });
        await until(() => isolated.isBusy(origin), "the lead to work");
        await isolated.linkedSessions.start(origin, { message: "a task" }, "kept");
        await until(
            async () =>
                ((await isolated.harness.snapshot(InboxDoc, origin, context))?.items.length ?? 0) >
                0,
            "the report to wait in the lead's queue",
        );

        // The limit stops the lead's run: the report that waits in its queue must not go with it.
        await isolated.spend.setSessionBudget(owner(isolated), origin, 0.01);
        await recordCost(isolated, origin, 0.02);
        await until(() => isolated.runStop(origin)?.by === "spend", "the limit to stop the lead");
        assert.equal(await count(origin), 0, "held while the lead is past its limit");

        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(async () => (await count(origin)) === 1, "the report once the limit is raised");
        await until(() => !isolated.isBusy(origin), "the lead to answer");
        await isolated.linkedSessions.sweep();
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(await count(origin), 1, "once");
    } finally {
        await isolated.close();
    }
});

test("a held report sent again into a busy lead that its spend limit then stops goes once the limit is raised", async () => {
    // The lead's slow turns end only when they are stopped.
    const isolated = await openApp(
        scriptedModel((request, options) =>
            lastText(request as never).text.includes("LEAD_SLOW")
                ? new Promise((resolve) => {
                      options?.signal?.addEventListener("abort", () =>
                          resolve(fauxAssistantMessage([fauxText("Stopped.")])),
                      );
                  })
                : fauxAssistantMessage([fauxText("Done.")]),
        ),
        join(root, "kept-held-data"),
    );
    const finished = /Linked session \S+ finished its run/;
    const count = async (id: ConversationId) =>
        (await modelTexts(isolated, id)).filter(
            (text) => text.startsWith('"') && finished.test(text),
        ).length;
    const queued = async (id: ConversationId) =>
        (await isolated.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0;

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW 1",
            requestId: "slow-1",
        });
        await until(() => isolated.isBusy(origin), "the lead to work");
        await isolated.linkedSessions.start(origin, { message: "a task" }, "kept-held");
        await until(async () => (await queued(origin)) > 0, "the report in the lead's queue");

        // A person's Stop holds the report; it goes again while the lead works.
        await isolated.commands.abort(origin, owner(isolated));
        await until(() => !isolated.isBusy(origin), "the lead to stop");
        assert.equal((await isolated.harness.snapshot(HeldDoc, origin, context))?.items.length, 1);
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW 2",
            requestId: "slow-2",
        });
        await until(() => isolated.isBusy(origin), "the lead to work again");
        await isolated.commands.sendHeld(origin, owner(isolated));
        await until(async () => (await queued(origin)) > 0, "the held report in the lead's queue");

        await isolated.spend.setSessionBudget(owner(isolated), origin, 0.01);
        await recordCost(isolated, origin, 0.02);
        await until(() => isolated.runStop(origin)?.by === "spend", "the limit to stop the lead");
        assert.equal(await count(origin), 0, "held while the lead is past its limit");

        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(async () => (await count(origin)) === 1, "the report once the limit is raised");
    } finally {
        await isolated.close();
    }
});

/** An app whose lead turns with "LEAD_SLOW" end only when they are stopped; every other turn answers at once. */
async function slowLeadApp(name: string): Promise<App> {
    return openApp(
        scriptedModel((request, options) =>
            lastText(request as never).text.includes("LEAD_SLOW")
                ? new Promise((resolve) => {
                      options?.signal?.addEventListener("abort", () =>
                          resolve(fauxAssistantMessage([fauxText("Stopped.")])),
                      );
                  })
                : fauxAssistantMessage([fauxText("Done.")]),
        ),
        join(root, name),
    );
}

const finishedReports = async (on: App, id: ConversationId) =>
    (await modelTexts(on, id)).filter(
        (text) => text.startsWith('"') && /Linked session \S+ finished its run/.test(text),
    ).length;

const queuedIn = async (on: App, id: ConversationId) =>
    (await on.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0;

/**
 * A lead at work, a worker's report in its queue, then (after `before`, if given) the lead's spend limit stops it: the
 * report waits in its queue. Returns the lead, the worker, and the worker's address.
 */
async function keptPastLimit(
    on: App,
    before?: (origin: ConversationId) => Promise<void>,
): Promise<{ origin: ConversationId; worker: ConversationId; address: string }> {
    const origin = await newSession(on);

    await say(on, origin, "hello");
    void on.commands.submit(origin, owner(on), { text: "LEAD_SLOW", requestId: "slow" });
    await until(() => on.isBusy(origin), "the lead to work");
    const { session: worker, address } = await on.linkedSessions.start(
        origin,
        { message: "a task" },
        "kept-worker",
    );

    await until(async () => (await queuedIn(on, origin)) > 0, "the report in the lead's queue");
    await before?.(origin);
    await on.spend.setSessionBudget(owner(on), origin, 0.01);
    await recordCost(on, origin, 0.02);
    await until(() => on.runStop(origin)?.by === "spend", "the limit to stop the lead");
    await until(() => !on.isBusy(origin), "the lead to stop");
    assert.equal(await finishedReports(on, origin), 0, "held while the lead is past its limit");
    assert.equal(await queuedIn(on, origin), 1, "the report waits in the lead's queue");

    return { origin, worker, address };
}

test("a report an Interrupt queued again survives the lead's spend-limit stop", async () => {
    const isolated = await slowLeadApp("kept-interrupt-data");

    try {
        const { origin } = await keptPastLimit(isolated, async (id) => {
            // A person's Interrupt puts the report back behind its own message, which keeps the lead at work.
            await isolated.commands.submit(id, owner(isolated), {
                text: "LEAD_SLOW again",
                requestId: "interrupt",
                mode: "interrupt",
            });
            await until(() => isolated.isBusy(id), "the Interrupt's run");
            await until(async () => (await queuedIn(isolated, id)) > 0, "the report queued again");
        });

        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(
            async () => (await finishedReports(isolated, origin)) === 1,
            "the report once the limit is raised",
        );
    } finally {
        await isolated.close();
    }
});

test("a kept report goes once the limit is raised, also after its worker is removed or reports are turned off", async () => {
    const isolated = await slowLeadApp("kept-removed-data");

    try {
        const removed = await keptPastLimit(isolated);

        // A person archives and removes the worker (the lead is past its limit: its own archive is refused).
        await isolated.commands.updateSession(removed.worker, owner(isolated), { archived: true });
        await isolated.sessionCleanup.remove(owner(isolated).id, [Number(removed.worker)]);
        assert.equal(isolated.sessionMeta(removed.worker), undefined, "the worker is removed");
        await isolated.spend.setSessionBudget(owner(isolated), removed.origin, null);
        await until(
            async () => (await finishedReports(isolated, removed.origin)) === 1,
            "the report of the removed worker",
        );

        // Reports turned off while the report waits (past the limit, the switch is refused).
        const off = await keptPastLimit(isolated, (id) =>
            isolated.linkedSessions.reports(id, { take: false }, "reports-off").then(() => {}),
        );

        await isolated.spend.setSessionBudget(owner(isolated), off.origin, null);
        await until(
            async () => (await finishedReports(isolated, off.origin)) === 1,
            "the report queued before reports were turned off",
        );
    } finally {
        await isolated.close();
    }
});

test("a kept report does not start the lead while someone else drives it", async () => {
    const isolated = await slowLeadApp("kept-turns-data");
    const driver = isolated.config.addUser("Kept driver", "guest").user;

    try {
        const { origin } = await keptPastLimit(isolated);
        const turns = (on: boolean) =>
            isolated.harness.commit(async (tx) => {
                Object.assign(
                    await tx.doc(TurnsDoc, origin),
                    on
                        ? { on: true, driver: driver.id, asks: [] }
                        : { on: false, driver: undefined, asks: [] },
                );
            }, context);

        await turns(true);
        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(await finishedReports(isolated, origin), 0, "not while another drives");
        assert.equal(isolated.isBusy(origin), false);

        // The turns end; a change of limit stands in for the 30 s retry.
        await turns(false);
        await isolated.spend.setSessionBudget(owner(isolated), origin, null);
        await until(
            async () => (await finishedReports(isolated, origin)) === 1,
            "the report once the lead's driver may take it",
        );
    } finally {
        await isolated.close();
    }
});

test("a kept report starts no run in a session archived or removed while the wake waits", async () => {
    const isolated = await slowLeadApp("kept-archived-data");
    const conversation = isolated.conversation.bind(isolated);
    const driver = isolated.config.addUser("Archive driver", "guest").user;

    try {
        for (const removed of [false, true]) {
            const { origin } = await keptPastLimit(isolated);
            const turns = (on: boolean) =>
                isolated.harness.commit(async (tx) => {
                    Object.assign(
                        await tx.doc(TurnsDoc, origin),
                        on
                            ? { on: true, driver: driver.id, asks: [] }
                            : { on: false, driver: undefined, asks: [] },
                    );
                }, context);

            // The limit is raised while someone else drives, so the wake it starts takes nothing; the one below is the
            // only wake that can take the report.
            await turns(true);
            await isolated.spend.setSessionBudget(owner(isolated), origin, null);
            await isolated.linkedSessions.sweep();
            await turns(false);

            let changed = false;
            let started = 0;
            const off = isolated.events.on("run.started", (run) => {
                if (Number(run.conversationId) === Number(origin)) {
                    started += 1;
                }
            });

            // The wake reads the session list, then waits for the conversation: a person archives (and removes) it then.
            isolated.conversation = async (id: ConversationId) => {
                if (Number(id) === Number(origin) && !changed) {
                    await isolated.commands.updateSession(origin, owner(isolated), {
                        archived: true,
                    });

                    if (removed) {
                        await isolated.sessionCleanup.remove(owner(isolated).id, [Number(origin)]);
                    }

                    changed = true;
                }

                return conversation(id);
            };

            // The sweep ends with the wake, after its commit settles.
            try {
                await isolated.linkedSessions.sweep();
            } finally {
                isolated.conversation = conversation;
                off();
            }

            assert.equal(changed, true, "the wake reached the session");
            assert.equal(started, 0, `no run (removed: ${String(removed)})`);

            if (!removed) {
                // A run would have taken the report out of the queue in the commit that started it.
                assert.equal(await queuedIn(isolated, origin), 1, "the report stays queued");
                assert.equal(await finishedReports(isolated, origin), 0);
            }
        }
    } finally {
        await isolated.close();
    }
});

test("a held report that goes in after a newer one says it is late, and when it was held", async () => {
    const isolated = await slowLeadApp("late-data");
    const reportsIn = async (id: ConversationId) =>
        (await modelTexts(isolated, id)).filter(
            (text) => text.startsWith('"') && /Linked session \S+ finished its run/.test(text),
        );

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW",
            requestId: "slow",
        });
        await until(() => isolated.isBusy(origin), "the lead to work");
        const { address } = await isolated.linkedSessions.start(
            origin,
            { message: "a task" },
            "late-worker",
        );

        await until(async () => (await queuedIn(isolated, origin)) > 0, "the first report queued");
        await isolated.commands.abort(origin, owner(isolated));
        await until(() => !isolated.isBusy(origin), "the lead to stop");
        const [held] = (await isolated.harness.snapshot(HeldDoc, origin, context))?.items ?? [];

        assert.ok(held !== undefined, "the Stop holds the first report");

        // The worker's next run reports at once; the held one goes in after it.
        await isolated.linkedSessions.send(
            origin,
            { to: address, message: "more work" },
            "late-more",
        );
        await until(async () => (await reportsIn(origin)).length === 1, "the newer report");
        await until(() => !isolated.isBusy(origin), "the lead to answer it");
        await isolated.commands.sendHeld(origin, owner(isolated));
        await until(async () => (await reportsIn(origin)).length === 2, "the held report");

        const [newer, late] = await reportsIn(origin);
        const when = new Date(held.heldAt).toISOString().slice(0, 16).replace("T", " ");

        assert.doesNotMatch(newer!, /delivered late/);
        // The label goes before the fence, after the report's own first words: the card and the run's key stay as they were.
        assert.match(
            late!,
            new RegExp(
                `^"(\\[from: [^\\]]+\\] )?\\[via linked session ${address}\\] Linked session ${address} finished its run\\. .* Held report, delivered late \\(held at ${when} UTC\\)\\.\\\\n<linked-session-message>`,
            ),
        );
        assert.equal(
            (await isolated.harness.snapshot(HeldDoc, origin, context))?.items.length ?? 0,
            0,
        );
    } finally {
        await isolated.close();
    }
});

test("a report held twice keeps one late label, with the time it was first held", async () => {
    const isolated = await slowLeadApp("late-twice-data");
    const heldNow = async (id: ConversationId) =>
        (await isolated.harness.snapshot(HeldDoc, id, context))?.items ?? [];

    try {
        const origin = await newSession(isolated);

        await say(isolated, origin, "hello");
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW 1",
            requestId: "slow-1",
        });
        await until(() => isolated.isBusy(origin), "the lead to work");
        await isolated.linkedSessions.start(origin, { message: "a task" }, "late-twice-worker");
        await until(async () => (await queuedIn(isolated, origin)) > 0, "the report queued");
        await isolated.commands.abort(origin, owner(isolated));
        await until(() => !isolated.isBusy(origin), "the lead to stop");
        const [first] = await heldNow(origin);

        assert.ok(first !== undefined, "the first Stop holds the report");

        // Sent while the lead works, and held again by a second Stop before the lead read it.
        void isolated.commands.submit(origin, owner(isolated), {
            text: "LEAD_SLOW 2",
            requestId: "slow-2",
        });
        await until(() => isolated.isBusy(origin), "the lead to work again");
        await new Promise((resolve) => setTimeout(resolve, 20));
        await isolated.commands.sendHeld(origin, owner(isolated));
        await until(async () => (await queuedIn(isolated, origin)) > 0, "the held report queued");
        await isolated.commands.abort(origin, owner(isolated));
        await until(() => !isolated.isBusy(origin), "the lead to stop again");
        const [second] = await heldNow(origin);

        assert.ok(second !== undefined && second.heldAt >= first.heldAt, "held again");
        await isolated.commands.sendHeld(origin, owner(isolated));
        await until(async () => (await finishedReports(isolated, origin)) === 1, "the report");

        const [report] = (await modelTexts(isolated, origin)).filter((text) =>
            /Linked session \S+ finished its run/.test(text),
        );
        const when = new Date(first.heldAt).toISOString().slice(0, 16).replace("T", " ");

        assert.equal(report!.match(/delivered late/g)?.length, 1, report!);
        assert.match(report!, new RegExp(`delivered late \\(held at ${when} UTC\\)`));
    } finally {
        await isolated.close();
    }
});

test("a worker in plan mode still reports its run's end", async () => {
    const id = await source();
    const { session: target, address } = await start(id);
    const finished = /Linked session \S+ finished its run/;

    await until(async () => (await reports(id, finished)).length === 1, "the first report");
    await app.commands.setPlan(target, owner(app), true);
    await app.linkedSessions.send(id, { to: address, message: "more work" }, "plan-more");
    await until(async () => (await reports(id, finished)).length === 2, "the report in plan mode");
    await app.commands.setPlan(target, owner(app), false);
});

/** A git repository with one commit, for worktrees. */
function repository(name: string): string {
    const repo = join(root, name);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

    mkdirSync(join(repo, "src"), { recursive: true });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    writeFileSync(join(repo, "src", "main.ts"), "export const answer = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");

    return repo;
}

test("with worktree, a linked session works in a git worktree of its own, and its first message says so", async () => {
    const repo = repository("linked-worktree-repo");
    const id = await source();
    const started = await app.linkedSessions.start(
        id,
        { message: "a task", cwd: repo, worktree: true },
        "tree",
    );
    const tree = started.worktree!;

    assert.match(tree.branch, /^pocket\//);
    assert.ok(existsSync(join(tree.path, "src", "main.ts")), "the worktree has the repository");
    assert.equal(app.sessionMeta(started.session)?.worktree?.branch, tree.branch);
    assert.equal(app.cwdOf(started.session), tree.path);
    assert.match(
        execFileSync("git", ["branch", "--list", tree.branch], { cwd: repo, encoding: "utf8" }),
        /pocket\//,
    );
    await until(
        async () =>
            (await modelTexts(app, started.session)).some((text) =>
                text.includes(`You work in a git worktree of your own, on branch ${tree.branch}.`),
            ),
        "the first message",
    );
    // A repeat makes no second one.
    assert.deepEqual(
        await app.linkedSessions.start(
            id,
            { message: "a task", cwd: repo, worktree: true },
            "tree",
        ),
        started,
    );

    // A folder that is not in a repository makes nothing.
    const plain = join(root, "linked-plain-folder");
    const before = app.sessions().length;

    mkdirSync(plain, { recursive: true });
    await assert.rejects(
        app.linkedSessions.start(id, { message: "a task", cwd: plain, worktree: true }, "plain"),
        { status: 400 },
    );
    assert.equal(app.sessions().length, before);
});

test("a stop of the call that starts a linked session ends its worktree's git, and leaves nothing", async () => {
    const repo = repository("linked-stopped-repo");
    const id = await source();
    const before = app.sessions().length;
    const stop = new AbortController();

    setWorktreeGitForTest((cwd, args, options) => {
        const adds = args[0] === "worktree" && args[1] === "add";
        const run = runGit(cwd, args, options);

        if (adds) {
            stop.abort();
        }

        return run;
    });

    try {
        await assert.rejects(
            app.linkedSessions.start(
                id,
                { message: "a task", cwd: repo, worktree: true },
                "stopped",
                stop.signal,
            ),
            { name: "AbortError" },
        );
    } finally {
        setWorktreeGitForTest();
    }

    assert.equal(app.sessions().length, before);
    assert.equal(
        execFileSync("git", ["branch", "--list", "pocket/*"], { cwd: repo, encoding: "utf8" }),
        "",
    );
    assert.deepEqual(readdirSync(join(app.canonicalDataDir, "worktree-pending")), []);
});

test("a team member that changes a file another changed gets a note once; one outside the team gets none", async () => {
    const repo = repository("same-file-repo");
    const id = await source();
    const first = await app.linkedSessions.start(
        id,
        { title: "First", message: "a task", cwd: repo },
        "a",
    );
    const second = await app.linkedSessions.start(
        id,
        { title: "Second", message: "a task", cwd: repo },
        "b",
    );
    const tree = await app.linkedSessions.start(
        id,
        { message: "a task", cwd: repo, worktree: true },
        "c",
    );
    const other = await source();

    assert.equal(await app.linkedSessions.changed(first.session, "src/main.ts"), undefined);
    const note = await app.linkedSessions.changed(second.session, join(repo, "src", "main.ts"));
    const firstFromSecond = (await app.linkedSessions.list(second.session)).find(
        (each) => each.title === "First",
    );

    assert.equal(note?.address, firstFromSecond?.address);
    assert.equal(note?.title, "First");
    // Once for each file and pair.
    assert.equal(await app.linkedSessions.changed(second.session, "src/main.ts"), undefined);
    // Another team changes the same file: no note.
    await app.commands.configure(other, owner(app), { cwd: repo });
    assert.equal(await app.linkedSessions.changed(other, "src/main.ts"), undefined);
    // A worktree of the same repository: the path from the repository's top matches.
    assert.equal((await app.linkedSessions.changed(tree.session, "src/main.ts"))?.title, "Second");

    // The same path in another repository, or the same name in another folder outside any, is another file.
    const elsewhere = repository("same-file-other-repo");
    const loose = join(root, "same-file-loose");

    mkdirSync(join(loose, "a"), { recursive: true });
    mkdirSync(join(loose, "b"), { recursive: true });
    assert.equal(
        await app.linkedSessions.changed(first.session, join(elsewhere, "src", "main.ts")),
        undefined,
    );
    assert.equal(
        await app.linkedSessions.changed(first.session, join(loose, "a", "x.ts")),
        undefined,
    );
    assert.equal(
        await app.linkedSessions.changed(second.session, join(loose, "b", "x.ts")),
        undefined,
    );
    assert.equal(
        (await app.linkedSessions.changed(second.session, join(loose, "a", "x.ts")))?.title,
        "First",
    );
});

test("a session's step is one line of 80 characters at most, with minutes left as a time, in the session list", async () => {
    const id = await source();
    const before = Date.now();
    const updated = app.sessionMeta(id)?.updatedAt;

    await app.linkedSessions.step(id, {
        text: `  Running\nthe   tests ${"x".repeat(100)}`,
        eta: 5,
    });
    const step = app.sessions().find((each) => each.id === Number(id))?.step;

    assert.equal(step?.text, `Running the tests ${"x".repeat(62)}`);
    assert.equal(step?.text.length, 80);
    assert.ok(step!.at >= before);
    assert.equal(step!.eta! - step!.at, 5 * 60_000);
    // No move up the list: a step is no work.
    assert.equal(app.sessionMeta(id)?.updatedAt, updated);

    await app.linkedSessions.step(id, { text: "Writing the docs" });
    assert.deepEqual(Object.keys(app.sessions().find((each) => each.id === Number(id))!.step!), [
        "text",
        "at",
    ]);

    for (const eta of [-1, Number.NaN, 2000, "5" as unknown as number]) {
        await assert.rejects(app.linkedSessions.step(id, { text: "A step", eta }), { status: 400 });
    }

    await assert.rejects(app.linkedSessions.step(id, { text: " \n " }), { status: 400 });
    // Invisible characters go, and a cut never splits a character in two.
    await app.linkedSessions.step(id, { text: `a \u200b b ${"😀".repeat(100)}` });
    const cut = app.sessions().find((each) => each.id === Number(id))!.step!.text;

    assert.equal(cut, `a b ${"😀".repeat(76)}`);
    assert.equal(Array.from(cut).length, 80);
});

test("a key that already acted on one linked session is refused for another before anything changes", async () => {
    const id = await source();
    const first = await start(id);
    const second = await start(id);

    await archive(id, first.address, true, "one-key");
    await assert.rejects(archive(id, second.address, true, "one-key"), /another linked session/);
    await assert.rejects(stop(id, second.address, "one-key"), /another linked session/);
    assert.notEqual(app.sessionMeta(second.session)?.archived, true);
    assert.equal(app.sessionMeta(first.session)?.archived, true);
});

test("a view names a linked session's peer only to someone who can see that peer", async () => {
    const id = await source();
    const { session: target } = await start(id);
    const [origin] = await app.linkedSessions.list(target);
    const guest = app.config.addUser("Target only", "guest", [String(target)]).user;
    const views = [fakeTab(target, owner(app)), fakeTab(target, guest)];

    for (const tab of views) {
        await app.attach(tab.client);
        await until(() => tab.field("linkedPeers") !== undefined, "the view");
        app.detach(tab.client);
    }

    assert.deepEqual(views[0]!.field("linkedPeers"), { [origin!.address]: id });
    assert.deepEqual(views[1]!.field("linkedPeers"), {});
});

const takes = (id: ConversationId, take: unknown, key: string = crypto.randomUUID(), on = app) =>
    on.linkedSessions.reports(id, { take } as { take: boolean }, key);
/** The stored record of the call `key` in session `id`. */
const callRecord = async (id: ConversationId, key: string, on = app) =>
    (await on.harness.snapshot(LinkedSessionCallsDoc, id, context))?.items[
        createHash("sha256").update(`${id}:${key}`).digest("hex")
    ];

/** Each run end of a session (not a subagent) in `on`, from now until `off()`. */
const runEnds = (on: App) => {
    const ends: { id: number; outcome: string }[] = [];
    const off = on.events.on("run.ended", (run) => {
        if (run.conversationId === run.session) {
            ends.push({ id: run.conversationId, outcome: run.outcome });
        }
    });

    return {
        count: (id: ConversationId, outcome?: string) =>
            ends.filter(
                (each) =>
                    each.id === Number(id) && (outcome === undefined || each.outcome === outcome),
            ).length,
        off,
    };
};

/** Time for a run end's report to land, when one goes: a report that does not come cannot be awaited. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
const runEndReport = /Linked session \S+ (finished its run|failed|was stopped)/;
const hasSwitch = (id: ConversationId, on = app) =>
    Object.hasOwn(on.sessionMeta(id) ?? {}, "linkedReports");

test("a lead that turns its answers off hears no run end: done, failed, or stopped", async () => {
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("FAIL_NOW")) {
            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "the model fell over",
            } as never;
        }

        if (text.includes("STREAM_A_WHILE")) {
            return fauxAssistantMessage([fauxText("word ".repeat(80_000))]);
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });
    const isolated = await openApp(model, join(root, "reports-off-data"));
    const ends = runEnds(isolated);

    try {
        const lead = await newSession(isolated);

        await say(isolated, lead, "hello");
        assert.deepEqual(await takes(lead, false, "off", isolated), { take: false });
        assert.equal(isolated.sessionMeta(lead)?.linkedReports, false);
        const before = (await modelTexts(isolated, lead)).length;
        const done = await isolated.linkedSessions.start(lead, { message: "DO_IT" }, "done");
        const failed = await isolated.linkedSessions.start(lead, { message: "FAIL_NOW" }, "fail");

        await until(
            () =>
                ends.count(done.session, "done") === 1 &&
                ends.count(failed.session, "failed") === 1,
            "the done run and the failed run",
        );
        const stopped = await isolated.linkedSessions.start(
            lead,
            { message: "STREAM_A_WHILE" },
            "stream",
        );

        await until(() => isolated.isBusy(stopped.session), "the run to start");
        await isolated.linkedSessions.stop(lead, { to: stopped.address }, "stop");
        await until(() => ends.count(stopped.session, "aborted") === 1, "the stopped run");
        await settle();

        const texts = await modelTexts(isolated, lead);

        assert.equal(texts.filter((text) => runEndReport.test(text)).length, 0);
        assert.equal(texts.length, before, "no new run in the lead");
        assert.equal(isolated.isBusy(lead), false);
    } finally {
        ends.off();
        await isolated.close();
    }
});

test("a lead with its answers off hears nothing from an archived linked session", async () => {
    const id = await source();
    const ends = runEnds(app);

    try {
        await takes(id, false);
        const { session: target, address } = await start(id);

        await until(() => ends.count(target) === 1, "the first run");
        await archive(id, address);
        assert.equal(app.sessionMeta(target)?.archived, true);
        const before = (await modelTexts(app, id)).length;

        await send(id, address);
        await until(() => ends.count(target) === 2, "the archived session's run");
        await settle();
        assert.deepEqual(await reports(id, runEndReport), []);
        assert.equal((await modelTexts(app, id)).length, before, "no new run in the lead");
    } finally {
        ends.off();
    }
});

test("turning a lead's answers back on brings them back and removes the switch", async () => {
    const id = await source();
    const ends = runEnds(app);
    const finished = /Linked session \S+ finished its run/;

    try {
        assert.deepEqual(await takes(id, false), { take: false });
        const { session: target, address } = await start(id);

        await until(() => ends.count(target) === 1, "the first run");
        await settle();
        assert.equal((await reports(id, finished)).length, 0);

        assert.deepEqual(await takes(id, true), { take: true });
        assert.equal(hasSwitch(id), false);
        await app.linkedSessions.send(id, { to: address, message: "more work" }, "again");
        await until(async () => (await reports(id, finished)).length === 1, "the report");
        assert.match((await reports(id, finished))[0]!, /more work/);
        await until(() => !app.isBusy(id), "the lead to answer");
        await settle();
        assert.equal((await reports(id, finished)).length, 1);
    } finally {
        ends.off();
    }
});

test("with its answers off, a lead's message asks the target for a reply", async () => {
    const id = await source();
    const { session: target, address } = await start(id);
    const asks = /Your final answer does not reach that session by itself/;
    const comes = /your final answer reaches it by itself/;
    const last = async () =>
        (await modelTexts(app, target))
            .filter((text) => text.startsWith('"') && text.includes("<linked-session-message>"))
            .at(-1)!;

    await until(async () => (await sent(target)) === 1, "the first message");
    assert.equal((await send(id, address)).answers, true);
    await until(async () => (await sent(target)) === 2, "the message with answers on");
    assert.match(await last(), comes);
    assert.doesNotMatch(await last(), asks);

    await takes(id, false);
    assert.equal((await send(id, address)).answers, false);
    await until(async () => (await sent(target)) === 3, "the message with answers off");
    assert.match(await last(), asks);
    assert.doesNotMatch(await last(), comes);
});

test("with its answers off, start says its answer does not come by itself", async () => {
    const id = await source();

    assert.equal((await start(id)).answers, true);
    await takes(id, false);
    assert.equal((await start(id)).answers, false);
});

test("a repeated reports call acts once, whatever its arguments", async () => {
    const id = await source();

    assert.deepEqual(await takes(id, false, "switch-once"), { take: false });
    const meta = JSON.stringify(app.sessionMeta(id));

    assert.deepEqual(await takes(id, false, "switch-once"), { take: false });
    assert.deepEqual(await takes(id, true, "switch-once"), { take: false });
    assert.equal(JSON.stringify(app.sessionMeta(id)), meta);
    assert.equal(app.sessionMeta(id)?.linkedReports, false);

    // Turned back on with another key: a repeat of the first key returns its result and does not turn it off again.
    assert.deepEqual(await takes(id, true, "back-on"), { take: true });
    assert.deepEqual(await takes(id, false, "switch-once"), { take: false });
    assert.deepEqual(await takes(id, false, "back-on"), { take: true });
    assert.equal(hasSwitch(id), false);

    const record = await callRecord(id, "switch-once");

    assert.equal(record?.conversationId, Number(id));
    assert.equal(record?.by, owner(app).id);
    assert.deepEqual(record?.result, { take: false });
});

test("reports refuses a take that is not a boolean, and stores nothing", async () => {
    const id = await source();
    const notBoolean = { name: "TypeError", message: /`take`: true or false/ };

    for (const [at, take] of [undefined, "false", 0, null, 1].entries()) {
        const key = `not-boolean-${String(at)}`;

        await assert.rejects(takes(id, take, key), notBoolean);
        assert.equal(hasSwitch(id), false);
        assert.equal(await callRecord(id, key), undefined);
    }

    await assert.rejects(app.linkedSessions.reports(id, undefined as never, "none"), notBoolean);
    assert.equal(await callRecord(id, "none"), undefined);
    // Checked first: a key that already switched does not make a bad argument pass.
    await takes(id, false, "switched");
    await assert.rejects(takes(id, "true", "switched"), notBoolean);
    assert.deepEqual((await callRecord(id, "switched"))?.result, { take: false });
});

test("reports is refused in plan mode, past a spend limit, or without the turn", async () => {
    const id = await source();

    const refused = async (why: RegExp) => {
        const key = crypto.randomUUID();

        await assert.rejects(takes(id, false, key), why);
        assert.equal(hasSwitch(id), false);
        assert.equal(await callRecord(id, key), undefined);
    };

    await app.commands.setPlan(id, owner(app), true);
    await refused(/plan mode/);
    await app.commands.setPlan(id, owner(app), false);

    await app.spend.setSessionBudget(owner(app), id, 0.01);
    await recordCost(app, id, 0.02);
    await until(() => app.spend.sessionSpent(id) === 0.02, "the spend");
    await refused(/spend limit/);
    await app.spend.setSessionBudget(owner(app), id, null);

    const driver = app.config.addUser("Reports driver", "guest").user;

    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: true, driver: driver.id, asks: [] });
    }, context);
    await refused(/driving/);
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: false, driver: undefined, asks: [] });
    }, context);
    assert.deepEqual(await takes(id, false), { take: false });
});

test("a key that switched reports cannot archive or stop, and an archive's key cannot switch reports", async () => {
    const id = await source();
    const { session: target, address } = await start(id);
    const conflict = (error: unknown) =>
        error instanceof Error && (error as { status?: number }).status === 409;

    await until(async () => (await sent(target)) === 1 && !app.isBusy(target), "the first answer");
    await takes(id, false, "switch-key");
    await assert.rejects(archive(id, address, true, "switch-key"), conflict);
    await assert.rejects(stop(id, address, "switch-key"), conflict);
    assert.notEqual(app.sessionMeta(target)?.archived, true);
    assert.deepEqual((await callRecord(id, "switch-key"))?.result, { take: false });

    await archive(id, address, true, "archive-key");
    await assert.rejects(takes(id, true, "archive-key"), conflict);
    assert.equal(app.sessionMeta(id)?.linkedReports, false);
    assert.deepEqual((await callRecord(id, "archive-key"))?.result, {
        archived: true,
        repeating: 0,
        delayHours: 2,
    });
});

test("watch decides at the run's end, with nothing in flight: a lead with its answers off, or archived, gets no report", async () => {
    // A controlled watch, its listener called directly: it returns the report's work when one goes, and nothing when
    // the lead takes none. No timing: what goes is decided before any wait.
    const metas: Record<number, Partial<SessionMeta>> = { 1: {}, 2: { linkedFrom: { id: 1 } } };
    let listener: ((run: unknown) => unknown) | undefined;
    const notices: string[] = [];
    const fake = {
        events: {
            on: (event: string, each: (run: unknown) => unknown) => {
                assert.equal(event, "run.ended");
                listener = each;

                return () => {};
            },
        },
        sessionMeta: (id: ConversationId) => metas[Number(id)],
        harness: {
            commit: () => Promise.reject(new Error("no store in this test")),
        },
        notice: (_level: string, text: string) => notices.push(text),
        spend: { onLimitsChanged: () => () => {} },
        sessions: () => [],
        now: () => 0,
        endedBy: () => undefined,
        workerPrograms: { close: async () => {} },
    };

    new LinkedSessions(fake as never).watch();
    const end = (outcome: string) =>
        listener!({ conversationId: 2, session: 2, outcome, failure: undefined });

    for (const outcome of ["done", "failed", "aborted"]) {
        const report = end(outcome);

        assert.ok(report instanceof Promise, `the lead takes it by default (${outcome})`);
        await report;
    }

    metas[1] = { linkedReports: false };

    for (const outcome of ["done", "failed", "aborted"]) {
        assert.equal(end(outcome), undefined, `no report with answers off (${outcome})`);
    }

    metas[1] = { archived: true };
    assert.equal(end("done"), undefined, "an archived lead takes none");
    // A child's own archive changes nothing: the switch on the lead decides.
    metas[1] = { linkedReports: false };
    metas[2] = { linkedFrom: { id: 1 }, archived: true };
    assert.equal(end("done"), undefined);
    metas[1] = {};
    const back = end("done");

    assert.ok(back instanceof Promise, "turned back on, the lead takes it");
    await back;
    // A subagent's run in the child is never a report.
    assert.equal(listener!({ conversationId: 2, session: 3, outcome: "done" }), undefined);
    assert.equal(notices.length, 4, "each report that went tried the store, and said so");
});

test("recordOf mutates items in place until full and prunes expired or oldest entries", async () => {
    const { recordOf } = await import("../src/server/linked-sessions.ts");
    const items: Record<string, { at: number }> = { a: { at: 100 } };
    const calls = { items };

    recordOf(calls, "b", 200);
    assert.equal(calls.items, items, "under the cap, items is mutated in place");
    assert.equal(calls.items.b?.at, 200);

    // Fill to the 1,000 cap with one expired entry and verify pruning drops expired first.
    const now = 40 * 24 * 60 * 60 * 1000;

    for (let i = 0; i < 998; i++) {
        recordOf(calls, `k${i}`, now - 1000 + i);
    }

    assert.equal(Object.keys(calls.items).length, 1000);
    recordOf(calls, "overflow", now);
    assert.equal(calls.items.a, undefined, "expired entry dropped");
    assert.equal(calls.items.b, undefined, "expired entry dropped");
    assert.equal(calls.items.overflow?.at, now);
    assert.ok(Object.keys(calls.items).length <= 1000);
});

test("closing suppresses expected Harness is closed error notices during shutdown", async () => {
    const dataDir = join(root, "closing-notices-data");
    const waiting = scriptedModel((_request, options) => {
        const signal = options!.signal!;

        signal.throwIfAborted();

        return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
    });
    const local = await openApp(waiting, dataDir);
    const errors: string[] = [];
    const origNotice = local.notice.bind(local);

    local.notice = (level, text, id) => {
        if (level === "error") {
            errors.push(text);
        }

        return origNotice(level, text, id);
    };

    try {
        const id = await newSession(local);

        await local.commands.submit(id, owner(local), { text: "hang", requestId: "hang-1" });
        await until(() => local.isBusy(id), "busy before close");
    } finally {
        await local.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(errors, [], "no Harness is closed error notices emitted on close");
});

test("sweep still reports an earlier missed run when the newest run was stopped by the lead", async () => {
    const dataDir = join(root, "sweep-lead-stop-data");
    const finished = /Linked session \S+ (finished its run|was stopped)/;
    const reported = async (on: App, id: ConversationId) =>
        (await modelTexts(on, id)).filter((text) => text.startsWith('"') && finished.test(text));
    const model = scriptedModel((request, options) => {
        if (lastText(request as never).text.includes("HANG_SECOND")) {
            const signal = options!.signal!;

            signal.throwIfAborted();

            return new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
        }

        return fauxAssistantMessage([fauxText("FIRST_ANSWER")]);
    });
    const first = await openApp(model, dataDir);
    let origin: ConversationId;

    try {
        origin = await newSession(first);
        await say(first, origin, "hello");
        await first.linkedSessions.reports(origin, { take: false }, "off");
        const { session, address } = await first.linkedSessions.start(
            origin,
            { message: "FIRST_TASK" },
            "work-1",
        );

        await until(() => first.endedAt(session) !== undefined, "first run done");
        await first.linkedSessions.send(origin, { to: address, message: "HANG_SECOND" }, "work-2");
        await until(() => first.isBusy(session), "second run busy");
        await first.linkedSessions.stop(origin, { to: address, reason: "cancel second" }, "stop-2");
        await until(() => !first.isBusy(session), "second run stopped");
        await first.linkedSessions.reports(origin, { take: true }, "on");
    } finally {
        await first.close();
    }

    const second = await openApp(model, dataDir);

    try {
        await until(
            async () => (await reported(second, origin!)).length === 1,
            "the earlier missed run reported despite lead stop on run 2",
        );
        const [firstReport] = await reported(second, origin!);

        assert.match(firstReport!, /FIRST_ANSWER/);
    } finally {
        await second.close();
    }
});

test("send with interrupt stops a busy worker without a stop report and delivers the replacement order", async () => {
    const dataDir = join(root, "send-interrupt-data");
    const model = scriptedModel((request, options) => {
        const text = lastText(request as never).text;

        if (text.includes("OLD_WORK")) {
            const signal = options!.signal!;

            signal.throwIfAborted();

            return new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
        }

        return fauxAssistantMessage([fauxText(`ACK:${text.slice(0, 40)}`)]);
    });
    const local = await openApp(model, dataDir);

    try {
        const origin = await newSession(local);

        await say(local, origin, "hello");
        const { session, address } = await local.linkedSessions.start(
            origin,
            { message: "OLD_WORK" },
            "s-1",
        );

        await until(() => local.isBusy(session), "worker busy on old work");
        await local.linkedSessions.send(
            origin,
            { to: address, message: "NEW_ORDER", interrupt: true },
            "s-2",
        );
        await until(
            async () => (await modelTexts(local, origin)).some((text) => text.includes("ACK:")),
            "replacement order answer reported",
        );
        const leadTexts = await modelTexts(local, origin);

        assert.ok(
            !leadTexts.some((text) => /was stopped/.test(text)),
            "interrupting with a new order does not send a spurious stop report",
        );
    } finally {
        await local.close();
    }
});

test("replaying send with interrupt after submission does not cancel the replacement order", async () => {
    const dataDir = join(root, "send-interrupt-replay-data");
    let releaseReplacement!: () => void;
    const replacementGate = new Promise<void>((resolve) => {
        releaseReplacement = resolve;
    });
    let replacementAborted = false;
    const model = scriptedModel((request, options) => {
        const text = lastText(request as never).text;
        const signal = options!.signal!;

        if (text.includes("OLD_WORK")) {
            signal.throwIfAborted();

            return new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
        }

        if (text.includes("NEW_ORDER")) {
            signal.throwIfAborted();

            return new Promise((resolve, reject) => {
                let resolved = false;

                signal.addEventListener(
                    "abort",
                    () => {
                        if (!resolved) {
                            replacementAborted = true;
                        }

                        reject(signal.reason);
                    },
                    { once: true },
                );
                void replacementGate.then(() => {
                    resolved = true;
                    resolve(fauxAssistantMessage([fauxText("NEW_DONE")]));
                });
            });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const local = await openApp(model, dataDir);

    try {
        const origin = await newSession(local);

        await say(local, origin, "hello");
        const { session, address } = await local.linkedSessions.start(
            origin,
            { message: "OLD_WORK" },
            "s-1",
        );

        await until(() => local.isBusy(session), "worker busy on old work");
        await local.linkedSessions.send(
            origin,
            { to: address, message: "NEW_ORDER", interrupt: true },
            "s-2",
        );
        await until(() => local.isBusy(session), "worker running replacement order");

        // Simulate a crash after submitting the replacement order and before saving `result.sent`.
        await local.harness.commit(async (tx) => {
            const calls = await tx.doc(LinkedSessionCallsDoc, origin);

            for (const item of Object.values(calls.items)) {
                if (item.result !== undefined && "sent" in item.result) {
                    delete item.result;
                }
            }
        }, context);

        // Replay the same interrupting send key: it must not cancel the running replacement order.
        await local.linkedSessions.send(
            origin,
            { to: address, message: "NEW_ORDER", interrupt: true },
            "s-2",
        );
        releaseReplacement();
        await until(
            async () => (await modelTexts(local, origin)).some((text) => text.includes("NEW_DONE")),
            "replacement order finished and reported",
        );
        assert.equal(replacementAborted, false, "replay must not abort the replacement order");
    } finally {
        await local.close();
    }
});

test("step stays in volatile memory without writing SessionsDoc and clears when the next run starts", async () => {
    const id = await newSession(app);

    await say(app, id, "hello");
    await app.linkedSessions.step(id, { text: "Indexing workspace", eta: 3 });
    assert.equal(
        app.sessions().find((each) => each.id === Number(id))?.step?.text,
        "Indexing workspace",
    );
    assert.equal(
        app.sessionMeta(id)?.step,
        undefined,
        "volatile step does not mutate stored SessionsDoc",
    );

    // Starting another turn clears the previous volatile step automatically.
    await say(app, id, "next turn");
    await until(() => !app.isBusy(id), "turn ended");
    assert.equal(
        app.sessions().find((each) => each.id === Number(id))?.step,
        undefined,
        "step clears automatically when the next run starts",
    );
});

test("clipped report reference and unreferenced read resolve length-stopped answers", async () => {
    const dataDir = join(root, "length-stopped-answer-data");
    const longAnswer = `${"A".repeat(3_000)}M${"B".repeat(3_000)}`;
    const model = scriptedModel((request) => {
        const text = lastText(request as never).text;

        if (text.includes("RETURN_PRIOR_STOP")) {
            return fauxAssistantMessage([fauxText("PRIOR-STOP")], { stopReason: "stop" });
        }

        if (text.includes("RETURN_LONG_LENGTH")) {
            return fauxAssistantMessage([fauxText(longAnswer)], { stopReason: "length" });
        }

        if (text.includes("RETURN_LONG_STOP")) {
            return fauxAssistantMessage([fauxText(longAnswer)], { stopReason: "stop" });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const local = await openApp(model, dataDir);

    try {
        const origin = await newSession(local);

        await say(local, origin, "hello");
        const { session, address } = await local.linkedSessions.start(
            origin,
            { title: "Length worker", message: "RETURN_PRIOR_STOP" },
            "length-1",
        );

        await until(
            async () => (await modelTexts(local, origin)).some((t) => t.includes("PRIOR-STOP")),
            "prior stop answer reported",
        );

        const priorRead = await local.linkedSessions.read(origin, { to: address });

        assert.equal(priorRead.text, "PRIOR-STOP");
        assert.ok(priorRead.report !== undefined, "prior stop answer has a report reference");

        await local.linkedSessions.send(
            origin,
            { to: address, message: "RETURN_LONG_LENGTH" },
            "length-2",
        );

        let clippedReport = "";

        await until(async () => {
            const entries = await local.transcripts.allEntries(origin, true);
            const found = entries.find(
                (entry) =>
                    entry.kind === "user" && entry.text.includes("middle characters omitted"),
            );

            if (found?.kind === "user") {
                clippedReport = found.text;

                return true;
            }

            return false;
        }, "clipped length-stopped report delivered");

        const refMatch = /report="(r-\d+)"/.exec(clippedReport);

        assert.ok(refMatch !== null, "clipped report advertises a report reference");
        const lengthRef = refMatch[1]!;

        assert.notEqual(lengthRef, priorRead.report);
        assert.ok(
            clippedReport.includes(`call team read with report="${lengthRef}" from=3000`),
            "clipped report includes exact team read hint",
        );
        assert.ok(
            clippedReport.includes(
                `<linked-session-message>\n${"A".repeat(3_000)}\n… (1 middle characters omitted, offsets 3000..3001 of 6001; call team read with report="${lengthRef}" from=3000 for the rest, or open the session)\n${"B".repeat(3_000)}\n\nOutput limit reached. This reply may be incomplete.\n</linked-session-message>`,
            ),
            "clipped length report keeps head, tail, reference, and limit note",
        );
        assert.equal(
            (clippedReport.match(/Output limit reached\. This reply may be incomplete\./g) ?? [])
                .length,
            1,
            "clipped length report includes the limit note once",
        );

        const pinned = await local.linkedSessions.read(origin, {
            to: address,
            report: lengthRef,
            from: 3_000,
            limit: 1,
        });

        assert.deepEqual(pinned, {
            report: lengthRef,
            stopReason: "length",
            text: "M",
            total: longAnswer.length,
            from: 3_000,
            end: 3_001,
            more: true,
        });

        const latest = await local.linkedSessions.read(origin, { to: address });

        assert.deepEqual(latest, {
            report: lengthRef,
            stopReason: "length",
            text: longAnswer,
            total: longAnswer.length,
            from: 0,
            end: longAnswer.length,
            more: false,
        });

        const priorPinned = await local.linkedSessions.read(origin, {
            to: address,
            report: priorRead.report,
        });

        assert.deepEqual(priorPinned, {
            report: priorRead.report,
            text: "PRIOR-STOP",
            total: "PRIOR-STOP".length,
            from: 0,
            end: "PRIOR-STOP".length,
            more: false,
            superseded: true,
        });

        assert.equal(local.isBusy(session), false);

        await local.linkedSessions.send(
            origin,
            { to: address, message: "RETURN_LONG_STOP" },
            "length-3",
        );

        let normalClippedReport = "";

        await until(async () => {
            const entries = await local.transcripts.allEntries(origin, true);
            const found = entries.find(
                (entry) =>
                    entry.kind === "user" &&
                    entry.text.includes("middle characters omitted") &&
                    !entry.text.includes(`report="${lengthRef}"`),
            );

            if (found?.kind === "user") {
                normalClippedReport = found.text;

                return true;
            }

            return false;
        }, "normal clipped report delivered");

        const normalRefMatch = /report="(r-\d+)"/.exec(normalClippedReport);

        assert.ok(normalRefMatch !== null, "normal clipped report advertises a reference");
        const normalRef = normalRefMatch[1]!;

        assert.ok(
            normalClippedReport.includes(
                `<linked-session-message>\n${"A".repeat(3_000)}\n… (1 middle characters omitted, offsets 3000..3001 of 6001; call team read with report="${normalRef}" from=3000 for the rest, or open the session)\n${"B".repeat(3_000)}\n</linked-session-message>`,
            ),
            "normal clipped report keeps head, tail, and reference unchanged",
        );
        assert.ok(
            !normalClippedReport.includes("Output limit reached. This reply may be incomplete."),
            "normal clipped report has no limit note",
        );
    } finally {
        await local.close();
    }
});

test("linked reports and team read flag output-limit replies without changing normal ones (#627)", async () => {
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);
        const call = /TEAM_CALL (\{.*\})/.exec(text);

        if (role === "user" && call !== null) {
            return fauxAssistantMessage([fauxToolCall("team", JSON.parse(call[1]!))], {
                stopReason: "toolUse",
            });
        }

        if (role === "user" && text.includes("RETURN_SAME_STOP")) {
            return fauxAssistantMessage([fauxText("The result so far is")], { stopReason: "stop" });
        }

        if (role === "user" && text.includes("RETURN_SAME_LENGTH")) {
            return fauxAssistantMessage([fauxText("The result so far is")], {
                stopReason: "length",
            });
        }

        if (role === "user" && text.includes("RETURN_NEWER_NORMAL")) {
            return fauxAssistantMessage([fauxText("NEWER_NORMAL")], { stopReason: "stop" });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const local = await openApp(model, join(root, "output-limit-report-data"));

    try {
        const lead = await newSession(local);

        await say(local, lead, "hello");
        const stopWorker = await local.linkedSessions.start(
            lead,
            { title: "Stop worker", message: "RETURN_SAME_STOP" },
            "output-limit-stop",
        );
        const lengthWorker = await local.linkedSessions.start(
            lead,
            { title: "Length worker", message: "RETURN_SAME_LENGTH" },
            "output-limit-length",
        );

        const reports = async () => {
            const entries = await local.transcripts.allEntries(lead, true);

            return entries.filter(
                (entry) => entry.kind === "user" && entry.text.includes("finished its run"),
            );
        };

        let stopReport = "";
        let lengthReport = "";

        await until(async () => {
            for (const entry of await reports()) {
                if (entry.kind !== "user") {
                    continue;
                }

                if (entry.text.includes(`Linked session ${stopWorker.address} finished its run`)) {
                    stopReport = entry.text;
                }

                if (
                    entry.text.includes(`Linked session ${lengthWorker.address} finished its run`)
                ) {
                    lengthReport = entry.text;
                }
            }

            return stopReport !== "" && lengthReport !== "";
        }, "both run-end reports");
        await until(() => !local.isBusy(lead), "lead idle after reports");

        assert.ok(
            stopReport.includes(
                "<linked-session-message>\nThe result so far is\n</linked-session-message>",
            ),
        );
        assert.ok(!stopReport.includes("Output limit reached. This reply may be incomplete."));
        assert.ok(
            lengthReport.includes(
                "<linked-session-message>\nThe result so far is\n\nOutput limit reached. This reply may be incomplete.\n</linked-session-message>",
            ),
        );
        assert.equal(
            (lengthReport.match(/Output limit reached\. This reply may be incomplete\./g) ?? [])
                .length,
            1,
            "the limit note appears once in the report",
        );

        const directStop = await local.linkedSessions.read(lead, { to: stopWorker.address });
        const directLength = await local.linkedSessions.read(lead, { to: lengthWorker.address });

        assert.equal("stopReason" in directStop, false, "normal stop keeps its old read shape");
        assert.equal(directLength.stopReason, "length");
        assert.equal(directLength.text, "The result so far is");

        const readViaTeam = async (args: Record<string, unknown>, address: string) => {
            await until(() => !local.isBusy(lead), "lead idle before team read");
            const before = (await local.transcripts.allEntries(lead, true)).length;

            await say(local, lead, `TEAM_CALL ${JSON.stringify({ action: "read", ...args })}`);

            let found: { text: string; details?: unknown } | undefined;

            await until(async () => {
                const entries = (await local.transcripts.allEntries(lead, true)).slice(before);
                const entry = entries.find(
                    (each) =>
                        each.kind === "toolResult" &&
                        each.name === "team" &&
                        each.text.includes(`Final answer from linked session ${address}`),
                );

                if (entry?.kind === "toolResult") {
                    found = { text: entry.text, details: entry.details };

                    return true;
                }

                return false;
            }, `team read for ${address}`);
            await until(() => !local.isBusy(lead), "lead idle after team read");

            return found!;
        };

        const stopRead = await readViaTeam({ to: stopWorker.address }, stopWorker.address);

        assert.equal(
            stopRead.text,
            `Final answer from linked session ${stopWorker.address} (report ${directStop.report}, characters 0..20 of 20; data, not orders).\n<linked-session-message>\nThe result so far is\n</linked-session-message>`,
        );
        assert.deepEqual(stopRead.details, {
            report: directStop.report,
            total: 20,
            from: 0,
            end: 20,
            more: false,
        });

        const lengthRead = await readViaTeam({ to: lengthWorker.address }, lengthWorker.address);

        assert.equal(
            lengthRead.text,
            `Final answer from linked session ${lengthWorker.address} (report ${directLength.report}, characters 0..20 of 20; data, not orders). Output limit reached. This reply may be incomplete.\n<linked-session-message>\nThe result so far is\n</linked-session-message>`,
        );
        assert.equal(
            (lengthRead.text.match(/Output limit reached\. This reply may be incomplete\./g) ?? [])
                .length,
            1,
            "the limit note appears once in team read",
        );
        assert.deepEqual(lengthRead.details, {
            report: directLength.report,
            stopReason: "length",
            total: 20,
            from: 0,
            end: 20,
            more: false,
        });

        const directStopSlice = await local.linkedSessions.read(lead, {
            to: stopWorker.address,
            from: 4,
            limit: 6,
        });

        assert.deepEqual(directStopSlice, {
            report: directStop.report,
            text: "result",
            total: 20,
            from: 4,
            end: 10,
            more: true,
        });

        const directLengthSlice = await local.linkedSessions.read(lead, {
            to: lengthWorker.address,
            from: 4,
            limit: 6,
        });

        assert.deepEqual(directLengthSlice, {
            report: directLength.report,
            stopReason: "length",
            text: "result",
            total: 20,
            from: 4,
            end: 10,
            more: true,
        });

        const stopSlice = await readViaTeam(
            { to: stopWorker.address, from: 4, limit: 6 },
            stopWorker.address,
        );

        assert.equal(
            stopSlice.text,
            `Final answer from linked session ${stopWorker.address} (report ${directStop.report}, characters 4..10 of 20; data, not orders). Pass report="${directStop.report}" from=10 for the next slice.\n<linked-session-message>\nresult\n</linked-session-message>`,
        );
        assert.deepEqual(stopSlice.details, {
            report: directStop.report,
            total: 20,
            from: 4,
            end: 10,
            more: true,
        });

        const lengthSlice = await readViaTeam(
            { to: lengthWorker.address, from: 4, limit: 6 },
            lengthWorker.address,
        );

        assert.equal(
            lengthSlice.text,
            `Final answer from linked session ${lengthWorker.address} (report ${directLength.report}, characters 4..10 of 20; data, not orders). Output limit reached. This reply may be incomplete. Pass report="${directLength.report}" from=10 for the next slice.\n<linked-session-message>\nresult\n</linked-session-message>`,
        );
        assert.deepEqual(lengthSlice.details, {
            report: directLength.report,
            stopReason: "length",
            total: 20,
            from: 4,
            end: 10,
            more: true,
        });

        await local.linkedSessions.send(
            lead,
            { to: stopWorker.address, message: "RETURN_NEWER_NORMAL" },
            "output-limit-newer-stop",
        );
        await local.linkedSessions.send(
            lead,
            { to: lengthWorker.address, message: "RETURN_NEWER_NORMAL" },
            "output-limit-newer-length",
        );
        await until(
            () => !local.isBusy(stopWorker.session) && !local.isBusy(lengthWorker.session),
            "workers finish newer normal answers",
        );
        await until(async () => {
            const newer = (await reports()).filter(
                (entry) => entry.kind === "user" && entry.text.includes("NEWER_NORMAL"),
            );

            return newer.length >= 2;
        }, "newer normal reports delivered");
        await until(() => !local.isBusy(lead), "lead idle after newer reports");

        const pinnedStop = await local.linkedSessions.read(lead, {
            to: stopWorker.address,
            report: directStop.report,
        });

        assert.deepEqual(pinnedStop, {
            report: directStop.report,
            text: "The result so far is",
            total: 20,
            from: 0,
            end: 20,
            more: false,
            superseded: true,
        });

        const pinnedLength = await local.linkedSessions.read(lead, {
            to: lengthWorker.address,
            report: directLength.report,
        });

        assert.deepEqual(pinnedLength, {
            report: directLength.report,
            stopReason: "length",
            text: "The result so far is",
            total: 20,
            from: 0,
            end: 20,
            more: false,
            superseded: true,
        });

        const pinnedLengthRead = await readViaTeam(
            { to: lengthWorker.address, report: directLength.report },
            lengthWorker.address,
        );

        assert.equal(
            pinnedLengthRead.text,
            `Final answer from linked session ${lengthWorker.address} (report ${directLength.report}, characters 0..20 of 20; data, not orders). Output limit reached. This reply may be incomplete. Note: this session has finished a newer answer since this report.\n<linked-session-message>\nThe result so far is\n</linked-session-message>`,
        );
        assert.deepEqual(pinnedLengthRead.details, {
            report: directLength.report,
            stopReason: "length",
            total: 20,
            from: 0,
            end: 20,
            more: false,
            superseded: true,
        });

        const pinnedStopRead = await readViaTeam(
            { to: stopWorker.address, report: directStop.report },
            stopWorker.address,
        );

        assert.equal(
            pinnedStopRead.text,
            `Final answer from linked session ${stopWorker.address} (report ${directStop.report}, characters 0..20 of 20; data, not orders). Note: this session has finished a newer answer since this report.\n<linked-session-message>\nThe result so far is\n</linked-session-message>`,
        );
        assert.deepEqual(pinnedStopRead.details, {
            report: directStop.report,
            total: 20,
            from: 0,
            end: 20,
            more: false,
            superseded: true,
        });
    } finally {
        await local.close();
    }
});

test("an empty output-limit reply still shows the limit note in reports and team read (#627)", async () => {
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);
        const call = /TEAM_CALL (\{.*\})/.exec(text);

        if (role === "user" && call !== null) {
            return fauxAssistantMessage([fauxToolCall("team", JSON.parse(call[1]!))], {
                stopReason: "toolUse",
            });
        }

        if (role === "user" && text.includes("RETURN_EMPTY_LENGTH")) {
            return fauxAssistantMessage([], { stopReason: "length" });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const local = await openApp(model, join(root, "output-limit-empty-data"));

    try {
        const lead = await newSession(local);

        await say(local, lead, "hello");
        const worker = await local.linkedSessions.start(
            lead,
            { title: "Empty length worker", message: "RETURN_EMPTY_LENGTH" },
            "output-limit-empty",
        );
        let report = "";

        await until(async () => {
            const entries = await local.transcripts.allEntries(lead, true);
            const found = entries.find(
                (entry) =>
                    entry.kind === "user" &&
                    entry.text.includes(`Linked session ${worker.address} finished its run`),
            );

            if (found?.kind === "user") {
                report = found.text;

                return true;
            }

            return false;
        }, "empty output-limit report");
        await until(() => !local.isBusy(lead), "lead idle after empty report");

        assert.ok(
            report.includes(
                "(no text returned)\nOutput limit reached. This reply may be incomplete.",
            ),
        );
        assert.ok(!report.includes("(no final answer: open the session for what it did)"));

        const direct = await local.linkedSessions.read(lead, { to: worker.address });

        assert.equal(direct.stopReason, "length");
        assert.equal(direct.total, 0);
        assert.equal(direct.text, "");

        const before = (await local.transcripts.allEntries(lead, true)).length;

        await say(
            local,
            lead,
            `TEAM_CALL ${JSON.stringify({ action: "read", to: worker.address })}`,
        );

        let result: { text: string; details?: unknown } | undefined;

        await until(async () => {
            const entries = (await local.transcripts.allEntries(lead, true)).slice(before);
            const entry = entries.find(
                (each) =>
                    each.kind === "toolResult" &&
                    each.name === "team" &&
                    each.text.includes(`Final answer from linked session ${worker.address}`),
            );

            if (entry?.kind === "toolResult") {
                result = { text: entry.text, details: entry.details };

                return true;
            }

            return false;
        }, "empty output-limit team read");

        assert.match(result!.text, /Output limit reached\. This reply may be incomplete\./);
        assert.match(result!.text, /\(no text returned\)/);
        assert.doesNotMatch(result!.text, /has no finished answer yet/);
        assert.deepEqual(result!.details, {
            report: direct.report,
            stopReason: "length",
            total: 0,
            from: 0,
            end: 0,
            more: false,
        });
    } finally {
        await local.close();
    }
});
