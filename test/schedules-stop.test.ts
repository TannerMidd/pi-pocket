// A Stop under way when scheduled messages go out: each message goes out after the Stop, never withdrawn by it
// (src/server/schedules.ts, `RunQueue.gate`).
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
import { InboxDoc } from "@earendil-works/pi-durable";
import { HeldDoc, ScheduleDoc } from "../src/server/docs.ts";
import { allRawEntries, entryText } from "./recall-helpers.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

test("a one-time scheduled message due while a Stop ends the run goes out after it, not withdrawn", async () => {
    let clock = Date.UTC(2026, 5, 4, 12, 50);

    app = await openApp(scriptedModel(), join(root, "data"), () => clock);
    const id = await newSession(app);
    const made = [
        await app.commands.schedule(id, owner(app), { when: "in 10m first job", zone: "UTC" }),
        await app.commands.schedule(id, owner(app), { when: "in 10m second job", zone: "UTC" }),
    ];
    const requests = made.map((each) => `u:${owner(app!).id}:schedule-${String(each.taskId)}-0`);
    const admitted = async () =>
        (
            await Promise.all(
                requests.map((request) =>
                    app!.harness.commit((tx) => tx.submissionByRequest(id, request), context),
                ),
            )
        ).filter((record) => record !== undefined).length;

    // The Stop's abort reaches the harness a moment after its hold of the queue. The schedules' time comes in that
    // moment: the abort waits until their messages went in, or for a second, as a slow abort would.
    const conversation = app.conversation.bind(app);

    app.conversation = async (which) => {
        const handle = await conversation(which);
        const abort = handle.abort.bind(handle);

        // A handle of its own each time: only the Stop's is changed, and only its abort.
        handle.abort = async (...args: Parameters<typeof abort>) => {
            clock += 10 * 60_000;
            app!.harness.resume();
            await until(async () => (await admitted()) === 2, "both to go in", 1_000).catch(
                () => undefined,
            );

            return abort(...args);
        };

        return handle;
    };

    await app.commands.abort(id, owner(app));
    await until(
        async () =>
            Object.keys((await app!.harness.snapshot(ScheduleDoc, id, context))?.items ?? {})
                .length === 0,
        "both schedules to go out",
        5_000,
    );
    await until(async () => !app!.isBusy(id), "the session to be idle");
    const texts = [
        ...(await allRawEntries(app, id))
            .filter((entry) => entry.kind === "pi.user")
            .map(entryText),
        ...((await app.harness.snapshot(InboxDoc, id, context))?.items ?? []).map((item) =>
            JSON.stringify(item),
        ),
        ...((await app.harness.snapshot(HeldDoc, id, context))?.items ?? []).map((item) =>
            JSON.stringify(item),
        ),
    ];

    for (const job of ["first job", "second job"]) {
        assert.equal(
            texts.filter((text) => text.includes(`[scheduled] ${job}`)).length,
            1,
            `${job} goes out once: ${JSON.stringify(texts)}`,
        );
    }
});

test("a scheduled message of PiP's that waited for a Stop waits on while PiP is turned off meanwhile", async () => {
    await app?.close();
    let clock = Date.UTC(2026, 5, 4, 12, 50);

    app = await openApp(scriptedModel(), join(root, "data-pip"), () => clock);
    const pipId = await app.pip.ensure(owner(app));

    await app.commands.configure(pipId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const made = await app.commands.schedule(pipId, owner(app), {
        when: "in 10m pip job",
        zone: "UTC",
    });
    const sent = async () =>
        [
            ...(await allRawEntries(app!, pipId))
                .filter((entry) => entry.kind === "pi.user")
                .map(entryText),
            ...((await app!.harness.snapshot(InboxDoc, pipId, context))?.items ?? []).map((item) =>
                JSON.stringify(item),
            ),
        ].some((text) => text.includes("[scheduled] pip job"));

    // PiP's Stop is under way when the time comes; the owner turns PiP off before the Stop ends.
    const conversation = app.conversation.bind(app);

    app.conversation = async (which) => {
        const handle = await conversation(which);
        const abort = handle.abort.bind(handle);

        handle.abort = async (...args: Parameters<typeof abort>) => {
            clock += 10 * 60_000;
            app!.harness.resume();
            await new Promise((resolve) => setTimeout(resolve, 300));
            await app!.setExtensionEnabled(owner(app!), "pip.ts", false);

            return abort(...args);
        };

        return handle;
    };

    await app.commands.abort(pipId, owner(app));
    app.conversation = conversation;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(await sent(), false, "nothing goes to PiP while it is off");
    assert.ok(
        (await app.harness.snapshot(ScheduleDoc, pipId, context))?.items[made.id] !== undefined,
        "the schedule waits",
    );
    await app.setExtensionEnabled(owner(app), "pip.ts", true);
});
