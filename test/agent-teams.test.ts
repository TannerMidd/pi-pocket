import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
    offerSubagents,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

let app: App;
/** Every request the model got, as JSON: what each prompt and message said. */
const requests: string[] = [];

function activeRef(request: {
    messages?: { role?: string; content?: unknown }[];
}): string | undefined {
    const messages = request.messages ?? [];

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];

        if (msg?.role !== "user") {
            continue;
        }

        const raw =
            typeof msg.content === "string"
                ? msg.content
                : Array.isArray(msg.content)
                  ? (msg.content as { type?: string; text?: string }[])
                        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
                        .join("")
                  : "";
        const match = /\[ref: (m\d+)\]/.exec(raw);

        if (match !== null) {
            return match[1];
        }
    }

    return undefined;
}

before(async () => {
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);
        const ref = activeRef(request as never);

        requests.push(JSON.stringify(request));

        // A team call with the arguments the message gives, for the tool's own words.
        const call = /TEAM_CALL (\{.*\})/.exec(text);

        const write = /WRITE_FILE (\S+)/.exec(text);

        if (role === "user" && write !== null) {
            return fauxAssistantMessage(
                [fauxToolCall("write", { path: write[1]!, content: "x\n" })],
                {
                    stopReason: "toolUse",
                },
            );
        }

        if (role === "user" && call !== null) {
            const parsed = JSON.parse(call[1]!) as Record<string, unknown>;

            if (
                (parsed.action === "start" || parsed.action === "send") &&
                parsed.request === undefined &&
                parsed.message === undefined
            ) {
                parsed.request = ref === undefined ? [] : [ref];
            }

            return fauxAssistantMessage(
                [fauxToolCall("team", parsed as Parameters<typeof fauxToolCall>[1])],
                {
                    stopReason: "toolUse",
                },
            );
        }

        if (role === "user" && text.includes("START_A_TEAM")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        request: ref === undefined ? [] : [ref],
                        notes: "Count the files.",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });

    app = await openApp(model);
    offerSubagents(app);
});
after(async () => {
    await app?.close();
    cleanUp();
});

// With no count limit, the words are what keeps two agents from thanking each other without end (the spend limit is the brake).
test("the team tool and the linked message tell Pi that the answer comes by itself, and not to poll or acknowledge", async () => {
    const id = await newSession(app);

    await say(app, id, "START_A_TEAM");
    const started = app.sessions().find((session) => session.linkedFrom?.id === Number(id));

    assert.ok(started, "a linked session");
    const source = (await modelTexts(app, id)).join("\n");

    assert.match(source, /Its final answer comes to you by itself when its run ends/);
    assert.match(source, /do not ask for it, and do not poll/);
    const leadRequest = requests.find((request) => request.includes("START_A_TEAM"));

    assert.ok(leadRequest);
    assert.match(leadRequest, /Check team list once before treating silence as a stall/);
    assert.match(leadRequest, /proves neither progress nor failure/);

    await until(
        async () =>
            (await modelTexts(app, started.id as never)).some((text) =>
                text.includes("<linked-session-message>"),
            ),
        "the first message",
    );
    const target = (await modelTexts(app, started.id as never)).join("\n");

    assert.match(target, /one short update.*affects the lead's next decision/);
    assert.match(target, /do not send routine progress/);
    assert.match(target, /your final answer reaches it by itself when your run ends/i);
    assert.match(target, /do not send it again or acknowledge/);
});

test("team send says the worker was idle, list says how it is, and team stop says what it stopped", async () => {
    const id = await newSession(app);

    await say(app, id, "START_A_TEAM");
    const started = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!;

    await until(() => !app.isBusy(started.id as never), "its first answer");
    const to = (await app.linkedSessions.list(id))[0]!.address;

    // What came after the call, its result among them: a report may land in between.
    const call = async (args: object) => {
        const before = (await modelTexts(app, id)).length;

        await say(app, id, `TEAM_CALL ${JSON.stringify(args)}`);
        await until(() => !app.isBusy(id), "the call");

        return (await modelTexts(app, id)).slice(before).join("\n");
    };

    assert.match(await call({ action: "list" }), new RegExp(`${to} · .* · idle · `));
    assert.match(
        await call({ action: "send", to, notes: "More, please." }),
        /It was idle: your message started it\./,
    );
    await until(() => !app.isBusy(started.id as never), "its second answer");
    assert.match(
        await call({ action: "step", message: "Counting the files", eta: 3 }),
        /Step noted\. It wakes no one/,
    );
    assert.equal(
        app.sessions().find((session) => session.id === Number(id))?.step?.text,
        "Counting the files",
    );
    assert.match(
        await call({ action: "stop", to, reason: "done" }),
        new RegExp(`${to} was idle: no run to stop\\. No report comes for this stop\\.`),
    );
    assert.match(await call({ action: "archive", to }), new RegExp(`Archived ${to}\\.`));
    assert.equal(app.sessionMeta(started.id as never)?.archived, true);
    assert.match(
        await call({ action: "archive", to, archived: false }),
        new RegExp(`Restored ${to}\\.`),
    );
    assert.equal(app.sessionMeta(started.id as never)?.archived, false);
    assert.match(app.runtimeFacts(), /^Runtime: up since .+; host load (normal|high)/);
});

test("a team member that writes a file its teammate wrote gets a note in the tool's result", async () => {
    const id = await newSession(app);

    await say(app, id, "START_A_TEAM");
    const worker = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!
        .id as unknown as ConversationId;

    await until(() => !app.isBusy(worker), "its first answer");
    await app.commands.submit(worker, owner(app), {
        text: "WRITE_FILE same-file.txt",
        requestId: "write",
    });
    await until(
        async () =>
            !app.isBusy(worker) &&
            (await modelTexts(app, worker)).some((text) => text.includes("same-file.txt")),
        "the worker's write",
    );
    await say(app, id, "WRITE_FILE same-file.txt");
    await until(() => !app.isBusy(id), "the lead's write");
    assert.match(
        (await modelTexts(app, id)).join("\n"),
        /Note: linked session \S+ \(“Count the files\.”\) also changed this file 1 min ago\. Agree with it \(team send\)/,
    );
});

test("agents write to each other in their person's language, ASD-STE100 in English: team messages, replies, and subagent tasks (#239)", async () => {
    const id = await newSession(app);

    requests.length = 0;
    await say(app, id, "START_A_TEAM");
    const started = app.sessions().findLast((session) => session.linkedFrom?.id === Number(id));

    assert.ok(started, "a linked session");
    await until(
        async () =>
            (await modelTexts(app, started.id as never)).some((text) =>
                text.includes("<linked-session-message>"),
            ),
        "the first message",
    );
    const all = requests.join("\n");

    // The source: its team messages, and its tasks for subagents.
    assert.match(all, /~80% ASD-STE100/);
    assert.match(
        all,
        /Write agent-to-agent notes and replies in your person's language \(ASD-STE100 in English\)/,
    );
    assert.match(
        all,
        /Write your helper task in the language of the person you work for \(ASD-STE100 in English\)/,
    );
    // The linked session: the message asks for the reply in its own language, under a marker its prompt names.
    const target = (await modelTexts(app, started.id as never)).join("\n");

    assert.match(target, /\[via linked session session-[^\]]+\] Message from linked session/);
    assert.match(
        target,
        /Write your own messages to that address in the language of the message below: in ASD-STE100 \(Simplified Technical English\) when it is English/,
    );
    // The linked session's own requests (those with its message) carry the rule for that marker.
    const own = requests.filter((each) => each.includes("<linked-session-message>")).join("\n");

    assert.match(
        own,
        /A message starting with .*\[via linked session …\].* is from another agent\. Write your own agent-to-agent text/,
    );
});

test("with a list and a model that is not on it, the prompt lists the models with facts, and a start without a model is told to choose", async () => {
    const me = owner(app);

    try {
        // The session is on faux-1; only faux-2 is listed.
        await app.setSubagentModels(me, ["faux/faux-2"]);
        const id = await newSession(app);

        requests.length = 0;
        await say(app, id, "START_A_TEAM");
        const all = requests.join("\n");

        assert.match(all, /- faux\/faux-2: /);
        assert.match(all, /Match the model to the work/);
        assert.match(all, /Your model is not on the list, so model is required/);
        assert.equal(
            app.sessions().filter((session) => session.linkedFrom?.id === Number(id)).length,
            0,
            "nothing started without a model",
        );

        // The tool's refusal tells it to choose from the list, not to stop and ask the person.
        const refusal = all.match(/A model is required[^"]*/)?.[0] ?? "";

        assert.match(refusal, /faux\/faux-2/);
        assert.doesNotMatch(refusal, /stop and tell the person/);
    } finally {
        await app.setSubagentModels(me, []);
    }
});
