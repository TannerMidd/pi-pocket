// Assistant mode's turns (`src/server/assistant-turns.ts`): a request to PiP and its answer, as the server knows them
// from Pi Durable's records. Idempotent asks, access, what a turn holds when other messages come, stranded and failed
// turns, the long poll, speech, the unread dot, and following PiP while a poll is open.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    type ConversationId,
    InboxDoc,
    type LiveState,
    type SubmissionRecord,
} from "@earendil-works/pi-durable";
import {
    AssistantTurns,
    turnFailureText,
    turnLiveKey,
    turnRange,
    turnRequest,
    turnSpeech,
    turnState,
    type TurnSnapshot,
} from "../src/server/assistant-turns.ts";
import type { ClientEntry } from "../src/server/projection.ts";
import { requestFor } from "../src/server/requests.ts";

/** Gates a scripted answer waits on, by name: a test opens one to let PiP go on. */
const gates = new Map<string, { promise: Promise<void>; open: () => void }>();

function gate(name: string) {
    let found = gates.get(name);

    if (found === undefined) {
        let open!: () => void;
        const promise = new Promise<void>((resolve) => {
            open = resolve;
        });

        found = { promise, open };
        gates.set(name, found);
    }

    return found;
}

/** Wait for a gate, or until the request is given up (a server that closes stops its model calls). */
function held(name: string, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        void gate(name).promise.then(resolve);
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
}

const route: FauxResponseStep = async (request, options) => {
    const { role, text: written } = lastText(request as never);
    const text = written.replace(/^\[from: [^\]]+\] /, "");

    // `rounds:NAME:N`: N tool rounds, then the answer waits for gate NAME.
    const messages = (request as { messages: { role: string; content: unknown }[] }).messages;
    const lastUser = messages.findLastIndex((message) => message.role === "user");
    const roundsAsked = /rounds:(\w+):(\d+)/.exec(
        JSON.stringify(messages[lastUser]?.content ?? ""),
    );

    if (roundsAsked !== null) {
        const done = messages
            .slice(lastUser)
            .filter((message) => message.role === "toolResult").length;

        if (done < Number(roundsAsked[2])) {
            return fauxAssistantMessage(
                [fauxText(`Round ${done + 1}.`), fauxToolCall("sessions", {})],
                {
                    stopReason: "toolUse",
                },
            );
        }

        await held(roundsAsked[1]!, options?.signal);

        return fauxAssistantMessage([fauxText("All rounds done.")]);
    }

    if (role === "toolResult") {
        const waits = /toolwait:(\w+)/.exec(JSON.stringify(messages[lastUser]?.content ?? ""));

        if (waits !== null) {
            await held(waits[1]!, options?.signal);
        }

        return fauxAssistantMessage([fauxText("All done.")]);
    }

    if (text.startsWith("[webhook]")) {
        return fauxAssistantMessage([fauxText("Handled both.")]);
    }

    if (text.startsWith("[report]")) {
        return fauxAssistantMessage([fauxText(`noted ${text}`)]);
    }

    const [verb = "", ...rest] = text.split(" ");
    const waiting = /^(wait|failwait):(\w+)$/.exec(verb);

    if (waiting !== null) {
        await held(waiting[2]!, options?.signal);

        if (waiting[1] === "failwait") {
            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "the model fell over",
            } as never;
        }

        return fauxAssistantMessage([fauxText(`answer: ${rest.join(" ")}`)]);
    }

    if (verb.startsWith("steerwait:")) {
        await gate(verb.slice("steerwait:".length)).promise;

        return fauxAssistantMessage([fauxText("On it."), fauxToolCall("sessions", {})], {
            stopReason: "toolUse",
        });
    }

    if (verb === "tool" || verb.startsWith("toolwait:")) {
        return fauxAssistantMessage(
            [fauxText("On it."), fauxToolCall("sessions", {}), fauxText("")],
            { stopReason: "toolUse" },
        );
    }

    if (verb === "fail") {
        return {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "the model fell over",
        } as never;
    }

    if (verb === "long") {
        return fauxAssistantMessage([fauxText("word ".repeat(6000))]);
    }

    return fauxAssistantMessage([fauxText(`answer: ${text}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "turns-data");
let app: App;
let pipId: ConversationId;
let seq = 0;
/** A fresh request id. */
const rid = () => `req-${Date.now()}-${++seq}`;

before(async () => {
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR!, "prompts"), { recursive: true });
    writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "prompts", "fix.md"),
        "---\ndescription: Fix an issue\n---\nFix issue $1 now.",
    );
    app = await openApp(model, dataDir);
    pipId = await app.pip.ensure(owner(app));
    await app.commands.configure(pipId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
});

after(async () => {
    await app?.close();
    cleanUp();
});

const turns = () => app.assistantTurns;

async function settled(turn: number, states = ["done", "stopped", "failed"]) {
    let last = await turns().read(owner(app), turn, 0);

    await until(
        async () => {
            last = await turns().read(owner(app), turn, 0);

            return states.includes(last.state);
        },
        `turn ${turn} to be ${states.join(" or ")}`,
    );

    return last;
}

const idle = () => until(() => !app.isBusy(pipId), "PiP to be idle");

const replyText = (rows: ClientEntry[]) =>
    rows
        .flatMap((row) =>
            row.kind === "assistant"
                ? row.blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))
                : [],
        )
        .join("|");

async function userEntries(text: string): Promise<number> {
    const entries = await app.transcripts.allEntries(pipId, true);

    return entries.filter((entry) => entry.kind === "user" && entry.text.includes(text)).length;
}

/** A report to PiP, as a follow's (`pip.ts` `#report`): its submission's id. */
async function report(text: string): Promise<number> {
    const pip = (await app.harness.conversation(pipId, context))!;
    const submission = await pip.submit(
        {
            type: "input",
            content: text,
            whenBusy: "followUp",
            requestId: requestFor(owner(app).id, `report-${++seq}`),
        },
        context,
    );

    return Number(submission.id);
}

test("a turn is its own request's answer, and the ask answers with its first snapshot", async () => {
    await idle();
    const first = await turns().ask(owner(app), "hello there", rid());

    assert.equal(first.pip, Number(pipId));
    assert.ok(["queued", "working", "done"].includes(first.state));

    const done = await settled(first.turn);

    assert.equal(done.state, "done");
    assert.equal(done.count, 1);
    assert.deepEqual(
        done.rows.map((row) => row.kind),
        ["assistant"],
    );
    assert.equal(replyText(done.rows), "answer: hello there");
    assert.deepEqual(done.speech, { rest: "answer: hello there" });
    assert.equal(done.partial, undefined);
    assert.deepEqual(done.approvals, []);
});

test("one request id is one turn: twice at once, and again after a lost answer", async () => {
    await idle();
    const id = rid();
    const [a, b] = await Promise.all([
        turns().ask(owner(app), "only once please", id),
        turns().ask(owner(app), "only once please", id),
    ]);

    assert.equal(a.turn, b.turn);
    await settled(a.turn);

    const again = await turns().ask(owner(app), "only once please", id);

    assert.equal(again.turn, a.turn);
    assert.equal(again.state, "done");
    assert.equal(await userEntries("only once please"), 1);
});

test("only the person's own assistant requests to their PiP are turns", async () => {
    await idle();

    // A bad request id, or no words.
    await assert.rejects(turns().ask(owner(app), "x", "short"), /requestId/);
    await assert.rejects(turns().ask(owner(app), "  ", rid()), /text is required/);

    // A message from PiP's box, and a report, are not turns.
    const box = await app.commands.submit(pipId, owner(app), {
        text: "from the box",
        requestId: rid(),
    });

    await assert.rejects(turns().read(owner(app), Number(box.submissionId), 0), /No such turn/);
    await idle();

    const reported = await report("[report] a session finished");

    await idle();
    await assert.rejects(turns().read(owner(app), reported, 0), /No such turn/);

    // A submission of another conversation with an assistant request id.
    const session = await newSession(app);
    const elsewhere = await app.commands.submit(session, owner(app), {
        text: "elsewhere",
        requestId: `a-${rid()}`,
    });

    await assert.rejects(
        turns().read(owner(app), Number(elsewhere.submissionId), 0),
        /No such turn/,
    );
    await assert.rejects(turns().read(owner(app), 0, 0), /No such turn/);

    // A request id that a write has: 409, never a turn.
    const taken = rid();

    await (await app.harness.conversation(pipId, context))!.submit(
        {
            type: "write",
            entry: { kind: "pocket.test-note", data: { text: "note" } },
            requestId: turnRequest(owner(app).id, taken),
        },
        context,
    );
    await assert.rejects(turns().ask(owner(app), "collide", taken), /belongs to something else/);

    // Another person has no PiP, and no turns.
    const guest = app.config.addUser("Guest", "guest").user;
    const mine = await turns().ask(owner(app), "mine alone", rid());

    await assert.rejects(turns().ask(guest, "hello", rid()), /owner/);
    await assert.rejects(turns().read(guest, mine.turn, 0), /owner/);
    await settled(mine.turn);
});

test("the routes check the turn id and the request, and answer the snapshot", async () => {
    await idle();
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const port = (server.address() as { port: number }).port;
        const call = (path: string, body?: unknown) =>
            fetch(`http://127.0.0.1:${port}/api/${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
        const asked = await call("pip/ask", { text: "over http", requestId: rid() });

        assert.equal(asked.status, 200);

        const snapshot = (await asked.json()) as { turn: number; v: string };

        assert.equal((await call("pip/turns/abc")).status, 404);
        assert.equal((await call("pip/turns/-1")).status, 404);
        assert.equal((await call("pip/ask", { text: "x", requestId: "no!" })).status, 400);

        await settled(snapshot.turn);

        const polled = await call(`pip/turns/${snapshot.turn}?have=-5&v=${snapshot.v}`);
        const body = (await polled.json()) as { state: string; rows: unknown[]; count: number };

        assert.equal(polled.status, 200);
        assert.equal(body.state, "done");
        assert.equal(body.rows.length, body.count);
    } finally {
        server.close();
    }
});

test("a report during the turn is not in it, and starts after the turn's answer", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "wait:r1 the question", rid());

    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "the turn to work",
    );
    await report("[report] session 9 finished");
    gate("r1").open();

    const done = await settled(asked.turn);

    assert.equal(replyText(done.rows), "answer: the question");
    await idle();

    const later = await turns().read(owner(app), asked.turn, 0);

    assert.equal(replyText(later.rows), "answer: the question");
    assert.doesNotMatch(JSON.stringify(later), /noted/);
});

test("with an earlier message of the person queued, the turn holds only what came after its own entry", async () => {
    await idle();
    const busy = await turns().ask(owner(app), "wait:q1 earlier work", rid());

    await until(
        async () => (await turns().read(owner(app), busy.turn, 0)).state === "working",
        "PiP to work",
    );
    await app.commands.submit(pipId, owner(app), { text: "queued from the box", requestId: rid() });

    const asked = await turns().ask(owner(app), "the assistant request", rid());

    assert.equal(asked.state, "queued");
    gate("q1").open();

    const done = await settled(asked.turn);

    assert.doesNotMatch(replyText(done.rows), /earlier work/);
    assert.equal(replyText(done.rows), "answer: the assistant request");
    assert.equal(await userEntries("the assistant request"), 1);
});

test("a turn stranded behind a run that failed is withdrawn and reads as failed", async () => {
    await idle();
    const failing = await turns().ask(owner(app), "failwait:s1", rid());

    await until(
        async () => (await turns().read(owner(app), failing.turn, 0)).state === "working",
        "PiP to work",
    );

    const asked = await turns().ask(owner(app), "stranded words", rid());

    assert.equal(asked.state, "queued");
    gate("s1").open();

    const failed = await settled(failing.turn);

    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "the model fell over");

    const stranded = await settled(asked.turn);

    assert.equal(stranded.state, "failed");
    assert.equal(stranded.error, "PiP's earlier work failed before it took this.");
    assert.deepEqual(stranded.rows, []);
    assert.equal(
        (await app.harness.snapshot(InboxDoc, pipId, context))?.items.some(
            (item) => Number(item.id) === asked.turn,
        ),
        false,
    );
    // It stays failed: a second read and an ask with its id agree.
    assert.equal((await turns().read(owner(app), asked.turn, 0)).state, "failed");
});

test("a hidden value and a prompt template still find the turn", async () => {
    await idle();
    const remove = app.hidden.add({ value: "SECRETVALUE123", label: "the key" });

    try {
        const masked = await settled(
            (await turns().ask(owner(app), "my key is SECRETVALUE123", rid())).turn,
        );

        assert.equal(masked.state, "done");
        assert.doesNotMatch(replyText(masked.rows), /SECRETVALUE123/);
        assert.match(replyText(masked.rows), /^answer: my key is /);
    } finally {
        remove();
    }

    const template = await settled((await turns().ask(owner(app), "/fix 7", rid())).turn);

    assert.equal(replyText(template.rows), "answer: Fix issue 7 now.");
});

test("a tool-using turn says its first words at once and the rest at the end", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "toolwait:t1 check", rid());

    await until(async () => {
        const now = await turns().read(owner(app), asked.turn, 0);

        return now.speech.ack === "On it." && now.state === "working";
    }, "the acknowledgement while PiP works");
    gate("t1").open();

    const done = await settled(asked.turn);

    assert.deepEqual(done.speech, { ack: "On it.", rest: "All done." });
    assert.equal(done.count, 2);
});

test("the long poll waits for a change, streams partials, and gives only new rows", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "wait:p1 polled", rid());

    // The model holds its answer: once the turn works, nothing changes until the gate opens.
    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "the turn to work",
    );

    const working = await turns().read(owner(app), asked.turn, 0);
    const gone = new AbortController();
    const waiting = turns().wait(owner(app), asked.turn, 0, working.v, true, gone.signal);
    let answered = false;

    void waiting.then(() => {
        answered = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(answered, false, "the poll waits while nothing changes");
    gate("p1").open();

    const changed = await waiting;

    assert.notEqual(changed.v, working.v);

    const done = await settled(asked.turn);
    const none = await turns().read(owner(app), asked.turn, done.count);

    assert.deepEqual(none.rows, []);
    assert.equal(none.count, done.count);
    assert.equal(none.v, done.v);
    // `have` past the rows: nothing, and the same turn.
    assert.deepEqual((await turns().read(owner(app), asked.turn, done.count + 3)).rows, []);
    // Nothing in memory: another reader gives the same turn.
    assert.equal((await new AssistantTurns(app).read(owner(app), asked.turn, 0)).v, done.v);

    // A long answer streams: partials come many times a second, before Pi Durable stores them.
    const long = await turns().ask(owner(app), "long", rid());
    let v = long.v;
    let partials = 0;
    const started = Date.now();

    while (Date.now() - started < 1500) {
        const next = await turns().wait(owner(app), long.turn, 0, v, true, gone.signal);

        if (next.state !== "working" && next.state !== "queued") {
            break;
        }

        if (next.partial !== undefined && next.v !== v) {
            partials++;
        }

        v = next.v;
    }

    assert.ok(partials >= 4, `partials: ${partials}`);
    await settled(long.turn);
});

test("a call the turn's run waits on shows, and its change wakes the poll", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "wait:a1 approve", rid());

    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "PiP to work",
    );

    const before = await turns().read(owner(app), asked.turn, 0);
    const waiting = turns().wait(
        owner(app),
        asked.turn,
        0,
        before.v,
        true,
        new AbortController().signal,
    );
    const request = {
        id: "approval-turn-1",
        conversationId: pipId,
        taskId: 1 as never,
        tool: "bash",
        subject: "rm -rf x",
        reason: "risky",
        createdAt: Date.now(),
    };
    const started = Date.now();
    const answered = app.approvals.request(request, context);
    const woke = await waiting;

    assert.ok(Date.now() - started < 2000, "the approval woke the poll");

    assert.deepEqual(woke.approvals, [{ id: "approval-turn-1", tool: "bash" }]);
    app.approvals.answer("approval-turn-1", { allow: false, by: owner(app).id });
    await answered.catch(() => {});
    gate("a1").open();

    const done = await settled(asked.turn);

    assert.deepEqual(done.approvals, []);
});

test("stopped and failed turns say why, and keep the rows of their run", async () => {
    await idle();
    const failed = await settled((await turns().ask(owner(app), "fail", rid())).turn);

    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "the model fell over");
    assert.deepEqual(failed.speech, {});

    const stopping = await turns().ask(owner(app), "toolwait:x1 stop me", rid());

    await until(
        async () => (await turns().read(owner(app), stopping.turn, 0)).count === 1,
        "the tool call",
    );
    await (await app.harness.conversation(pipId, context))!.abort(context);

    const stopped = await settled(stopping.turn);

    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.error, undefined);
    assert.equal(replyText(stopped.rows), "On it.");
    gate("x1").open();
});

test("the turn's state, rows, speech, and failure text come from the records alone", () => {
    const record = (fields: object) =>
        ({ id: 7, conversationId: 1, type: "input", ...fields }) as unknown as SubmissionRecord;
    const live = (fields: object) => fields as LiveState;

    assert.deepEqual(turnState(record({ status: "queued" }), live({ run: { inputs: [] } })), {
        state: "queued",
    });
    assert.deepEqual(turnState(record({ status: "queued" }), live({})), { state: "stranded" });
    assert.deepEqual(turnState(record({ status: "unanswered", reason: "aborted" }), live({})), {
        state: "stopped",
    });
    assert.deepEqual(turnState(record({ status: "unanswered", reason: "reset" }), live({})), {
        state: "stopped",
        error: "PiP started a new context.",
    });

    for (const reason of [
        "model_error",
        "no_model",
        "faulted",
        "interrupted",
        "turn_limit",
        "orphaned",
        "restart_limit",
        "nothing_to_answer",
        "run_failed",
        "stale",
        "something_new",
    ]) {
        const text = turnFailureText(reason, undefined);

        assert.ok(text.length > 0, reason);
        assert.equal(turnState(record({ status: "unanswered", reason }), live({})).error, text);
    }

    assert.equal(turnFailureText("model_error", "  rate\n limited  "), "rate limited");

    // Rows: none without an entry; exact while the failure on record is this run's; else stop at a new run.
    assert.equal(
        turnRange(record({ status: "unanswered", reason: "aborted" }), live({})),
        undefined,
    );
    assert.deepEqual(
        turnRange(
            record({ status: "unanswered", reason: "model_error", entry: 5 }),
            live({ runFailure: { inputs: [7] } }),
        ),
        { from: 5 },
    );
    assert.ok(
        turnRange(
            record({ status: "unanswered", reason: "model_error", entry: 5 }),
            live({ run: { inputs: [9] } }),
        )?.stopAt?.has("pi.user"),
    );
    assert.equal(
        turnRange(
            record({ status: "unanswered", reason: "model_error", entry: 5 }),
            live({ run: { inputs: [9] } }),
        )?.stopAt?.has("pi.system"),
        false,
    );
    assert.deepEqual(turnRange(record({ status: "done", entry: 5, answer: 9 }), live({})), {
        from: 5,
        to: 9,
    });

    // Speech: a cut attempt is skipped; the acknowledgement needs a call after the words.
    const row = (blocks: object[], stopReason = "stop") =>
        ({ id: 1, kind: "assistant", blocks, stopReason }) as ClientEntry;
    const text = (value: string) => ({ type: "text" as const, text: value });
    const call = { type: "toolCall", id: "c", name: "sessions", args: {} };

    assert.deepEqual(
        turnSpeech(
            [
                row([text("Let me check")], "aborted"),
                row([text("Sure, checking."), call], "toolUse"),
                row([text("The build is green.")]),
            ],
            undefined,
            "done",
        ),
        { ack: "Sure, checking.", rest: "The build is green." },
    );
    assert.deepEqual(turnSpeech([row([text("Plain.")])], undefined, "done"), { rest: "Plain." });
    assert.deepEqual(turnSpeech([], [text("Starting"), call as never], "working"), {
        ack: "Starting",
    });
    assert.deepEqual(turnSpeech([], [text("Still writing")], "working"), {});
    assert.deepEqual(turnSpeech([row([text("Ack."), call], "toolUse")], undefined, "done"), {
        ack: "Ack.",
        rest: "",
    });
});

test("the unread dot: seenAt only for the run end that settled the turn", async () => {
    await idle();

    // A poll that waits across the run's end: the first snapshot that says the turn is done says when PiP became idle.
    const held = await turns().ask(owner(app), "wait:e1 seen please", rid());
    let v = held.v;
    let first: TurnSnapshot | undefined;

    gate("e1").open();

    while (first === undefined) {
        const next = await turns().wait(
            owner(app),
            held.turn,
            0,
            v,
            true,
            new AbortController().signal,
        );

        v = next.v;

        if (next.state === "done") {
            first = next;
        }
    }

    assert.equal(first.seenAt, app.endedAt(pipId));

    const plain = await settled((await turns().ask(owner(app), "seen please", rid())).turn);

    await until(
        async () => (await turns().read(owner(app), plain.turn, 0)).seenAt !== undefined,
        "seenAt",
    );
    assert.equal((await turns().read(owner(app), plain.turn, 0)).seenAt, app.endedAt(pipId));

    // A report queued behind the turn starts the next run in the same commit: PiP did not become idle then.
    const asked = await turns().ask(owner(app), "wait:u1 then a report", rid());

    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "PiP to work",
    );
    await report("[report] another session finished");
    gate("u1").open();
    await settled(asked.turn);
    await idle();
    assert.equal((await turns().read(owner(app), asked.turn, 0)).seenAt, undefined);
    // The earlier turn is not the last run end either, now.
    assert.equal((await turns().read(owner(app), plain.turn, 0)).seenAt, undefined);
});

test("a visible poll counts as following PiP; a hidden one beside it does not undo that", async () => {
    await idle();
    const done = await settled((await turns().ask(owner(app), "follow me", rid())).turn);
    const fresh = new AssistantTurns(app);
    const user = owner(app);
    const hidden = new AbortController();
    const shown = new AbortController();

    assert.equal(fresh.following(user.id, pipId), false);

    const hiddenPoll = fresh.wait(user, done.turn, 0, done.v, false, hidden.signal);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fresh.following(user.id, pipId), false);

    const shownPoll = fresh.wait(user, done.turn, 0, done.v, true, shown.signal);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fresh.following(user.id, pipId), true);
    hidden.abort();
    await hiddenPoll;
    assert.equal(fresh.following(user.id, pipId), true);
    shown.abort();
    await shownPoll;
    // A moment after it ended, still; then no more.
    assert.equal(fresh.following(user.id, pipId), true);
    await new Promise((resolve) => setTimeout(resolve, 5100));
    assert.equal(fresh.following(user.id, pipId), false);

    // Closing answers a waiting poll at once.
    const waiting = fresh.wait(user, done.turn, 0, done.v, true, new AbortController().signal);
    const started = Date.now();

    await new Promise((resolve) => setTimeout(resolve, 50));
    fresh.close();
    assert.equal((await waiting).v, done.v);
    assert.ok(Date.now() - started < 2000);
});

test("a wait keeps one abort listener however often it wakes, and reads nothing after the browser left", async () => {
    await idle();
    const done = await settled((await turns().ask(owner(app), "listen once", rid())).turn);
    const fresh = new AssistantTurns(app);
    let reads = 0;
    const read = fresh.read.bind(fresh);

    fresh.read = (...args) => {
        reads++;

        return read(...args);
    };

    const gone = new AbortController();
    const waiting = fresh.wait(owner(app), done.turn, 0, done.v, false, gone.signal);

    await new Promise((resolve) => setTimeout(resolve, 30));

    for (let wake = 0; wake < 30; wake++) {
        fresh.notify(pipId);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(getEventListeners(gone.signal, "abort").length, 1);

    const before = reads;

    gone.abort();
    assert.equal((await waiting).v, done.v);
    assert.equal(reads, before, "no read for a browser that left");
    assert.equal(getEventListeners(gone.signal, "abort").length, 0);
    fresh.close();
});

test("a turn's polls wake for its run's inputs and partial answer, not for a tool's running output", () => {
    const live = (fields: object) => fields as LiveState;
    const base = live({
        run: { taskId: 1, inputs: [7], turns: 0 },
        generation: { attempt: 1, message: { content: [{ type: "text", text: "Hi" }] } },
        tools: [{ callId: "c", name: "bash", status: "running", output: "line 1" }],
    });

    assert.equal(
        turnLiveKey(base),
        turnLiveKey(
            live({
                ...base,
                tools: [{ callId: "c", name: "bash", status: "running", output: "2" }],
            }),
        ),
    );
    assert.notEqual(
        turnLiveKey(base),
        turnLiveKey(
            live({
                ...base,
                generation: {
                    attempt: 1,
                    message: { content: [{ type: "text", text: "Hi there" }] },
                },
            }),
        ),
    );
    assert.notEqual(
        turnLiveKey(base),
        turnLiveKey(live({ ...base, run: { taskId: 1, inputs: [7, 8], turns: 0 } })),
    );
});

test("a poll of a turn that is not there does not count as following PiP", async () => {
    const fresh = new AssistantTurns(app);

    await assert.rejects(
        fresh.wait(owner(app), 987_654_321, 0, "", true, new AbortController().signal),
        /No such turn/,
    );
    assert.equal(fresh.following(owner(app).id, pipId), false);
    fresh.close();
});

test("a steered message that joins the turn's run shares its answer, and its words do not show", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "steerwait:j1 check it", rid());

    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "the turn to work",
    );

    const hook = await (await app.harness.conversation(pipId, context))!.submit(
        {
            type: "input",
            content: "[webhook] deploy finished",
            whenBusy: "steer",
            requestId: requestFor(owner(app).id, `hook-${++seq}`),
        },
        context,
    );

    gate("j1").open();

    const done = await settled(asked.turn);
    const record = await hook.status(context);

    assert.equal(replyText(done.rows), "On it.|Handled both.");
    assert.doesNotMatch(JSON.stringify(done), /deploy finished/);
    assert.equal(record.status, "done");
    assert.equal(record.status === "done" && Number(record.answer), done.rows.at(-1)?.id);
});

test("a turn goes on across a restart, and the new server reads it the same way", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "wait:rs1 across a restart", rid());

    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).state === "working",
        "the turn to work",
    );
    await app.close();
    app = await openApp(model, dataDir);

    const after = await turns().read(owner(app), asked.turn, 0);

    assert.ok(["queued", "working"].includes(after.state), after.state);
    gate("rs1").open();

    const done = await settled(asked.turn);

    assert.equal(
        replyText(
            done.rows.filter((row) => row.kind === "assistant" && row.stopReason !== "aborted"),
        ),
        "answer: across a restart",
    );
});

test("a read scans only the entries after the last one it read, however long the turn grew", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "rounds:g1:8 many tool rounds", rid());

    // Eight tool rounds, and then the answer waits.
    await until(
        async () => (await turns().read(owner(app), asked.turn, 0)).count === 8,
        "eight tool rounds",
    );

    const counting = countScans();

    try {
        const fresh = new AssistantTurns(app);
        const perRead: number[] = [];

        for (let read = 0; read < 4; read++) {
            const before = counting.scanned();

            await fresh.read(owner(app), asked.turn, 0);
            perRead.push(counting.scanned() - before);
        }

        assert.ok(perRead[0]! >= 16, `the first read scans the turn: ${perRead[0]}`);
        assert.deepEqual(perRead.slice(1), [0, 0, 0], "later reads scan nothing old");
        fresh.close();
    } finally {
        counting.restore();
    }

    gate("g1").open();

    const done = await settled(asked.turn);

    assert.equal(done.count, 9);
    assert.equal(replyText(done.rows.slice(-1)), "All rounds done.");
});

/**
 * Count the entries every scan gives and the scans asked for, through `harness.commit`; `before` runs as a commit
 * starts. `restore` puts the commit back.
 */
function countScans(before: () => void = () => {}) {
    const commit = app.harness.commit.bind(app.harness);
    let scanned = 0;
    let scans = 0;

    app.harness.commit = ((change: (tx: unknown) => unknown, ...rest: unknown[]) => {
        before();

        return (commit as (...args: unknown[]) => unknown)(
            (tx: Record<string, unknown>) =>
                change(
                    new Proxy(tx, {
                        get(target, name) {
                            const value = Reflect.get(target, name) as unknown;

                            if (name === "scanEntries") {
                                return async (...args: unknown[]) => {
                                    const page = await (
                                        value as (...a: unknown[]) => Promise<{ items: unknown[] }>
                                    ).apply(target, args);

                                    scans++;
                                    scanned += page.items.length;

                                    return page;
                                };
                            }

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    }),
                ),
            ...rest,
        );
    }) as typeof app.harness.commit;

    return {
        scanned: () => scanned,
        scans: () => scans,
        restore: () => {
            app.harness.commit = commit;
        },
    };
}

test("a turn's scan that goes from memory while a read waits keeps every row it had", async () => {
    await idle();
    const asked = await turns().ask(owner(app), "toolwait:k1 keep rows", rid());

    gate("k1").open();

    const whole = await settled(asked.turn);
    const fresh = new AssistantTurns(app);

    assert.equal((await fresh.read(owner(app), whole.turn, 0)).count, 2);

    // The scan leaves memory as the next read's commit starts (as when 50 other turns are read, or the server closes).
    const counting = countScans(() => fresh.close());

    try {
        const again = await fresh.read(owner(app), whole.turn, 0);

        assert.equal(again.count, 2);
        assert.equal(again.v, whole.v);
    } finally {
        counting.restore();
    }
});

test("a done turn read again asks for no scan", async () => {
    await idle();
    const done = await settled((await turns().ask(owner(app), "read me twice", rid())).turn);
    const fresh = new AssistantTurns(app);

    await fresh.read(owner(app), done.turn, 0);

    const counting = countScans();

    try {
        const again = await fresh.read(owner(app), done.turn, 0);

        assert.equal(again.v, done.v);
        assert.equal(counting.scans(), 0);
    } finally {
        counting.restore();
        fresh.close();
    }
});
