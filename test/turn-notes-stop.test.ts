// A Stop that starts while the annotators work on a message sends the message after it (`RunQueue.gate`): the notes
// made for it go with it, and no annotator (a classifier request, perhaps) is asked again (`turn-notes.ts`).
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { allRawEntries, entryText } from "./recall-helpers.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

test("a Stop during the annotation of a message asks no annotator again: the message goes in after it with its note", async () => {
    app = await openApp(scriptedModel(), join(root, "data"));
    const id = await newSession(app);
    let calls = 0;
    let stop: Promise<unknown> | undefined;
    let aborting!: () => void;
    const abortStarted = new Promise<void>((resolve) => {
        aborting = resolve;
    });
    // The Stop's abort reaches the harness a moment after its start.
    const conversation = app.conversation.bind(app);

    app.conversation = async (which) => {
        const handle = await conversation(which);
        const abort = handle.abort.bind(handle);

        handle.abort = async (...args: Parameters<typeof abort>) => {
            aborting();
            await new Promise((resolve) => setTimeout(resolve, 500));

            return abort(...args);
        };

        return handle;
    };

    // The person presses Stop while the annotators work on the message (after its own wait for a Stop).
    app.turnNotes.add("count", async () => {
        calls += 1;

        if (calls === 1) {
            stop = app!.commands.abort(id, owner(app!));
            await abortStarted;
        }

        return `note ${String(calls)}`;
    });

    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "hello",
        requestId: "r-1",
    });

    await stop;
    app.conversation = conversation;
    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(async () => !app!.isBusy(id), "the run to end");
    const texts = (await allRawEntries(app, id)).map(entryText);

    assert.equal(calls, 1, "the annotator ran once");
    assert.ok(
        texts.some((text) => text.includes("note 1")),
        JSON.stringify(texts),
    );
});
