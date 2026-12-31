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

before(async () => {
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);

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
            return fauxAssistantMessage([fauxToolCall("team", JSON.parse(call[1]!))], {
                stopReason: "toolUse",
            });
        }

        if (role === "user" && text.includes("START_A_TEAM")) {
            return fauxAssistantMessage(
                [fauxToolCall("team", { action: "start", message: "Count the files." })],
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
        await call({ action: "send", to, message: "More, please." }),
        /It was idle: your message started it\./,
    );
    await until(() => !app.isBusy(started.id as never), "its second answer");
    await call({ action: "step", message: "Counting the files", eta: 3 });
    assert.equal(
        app.sessions().find((session) => session.id === Number(id))?.step?.text,
        "Counting the files",
    );
    assert.match(await call({ action: "stop", to, reason: "done" }), new RegExp(`${to}.*idle`));
    await call({ action: "archive", to });
    assert.equal(app.sessionMeta(started.id as never)?.archived, true);
    await call({ action: "archive", to, archived: false });
    assert.equal(app.sessionMeta(started.id as never)?.archived, false);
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
    assert.match((await modelTexts(app, id)).join("\n"), /linked session .*also changed this file/);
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
        assert.equal(
            app.sessions().filter((session) => session.linkedFrom?.id === Number(id)).length,
            0,
            "nothing started without a model",
        );

        // The tool's refusal tells it to choose from the list, not to stop and ask the person.
        const refusal = all.match(/A model is required[^"]*/)?.[0] ?? "";

        assert.match(refusal, /faux\/faux-2/);
    } finally {
        await app.setSubagentModels(me, []);
    }
});
