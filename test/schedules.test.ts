// Scheduled messages: reading times as people write them, and durable tasks that send them later, across restarts.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AuthorsDoc, ChatDoc, ScheduleDoc } from "../src/server/docs.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { DEFAULT_SCHEDULE_LIMITS } from "../src/server/schedules.ts";
import {
    checkRepeat,
    describeRepeat,
    nextClockTime,
    parseWhen,
    zonedMoment,
} from "../src/server/when.ts";

const iso = (moment: number) => new Date(moment).toISOString();
/** Sunday, October 4, 2026, 10:00 in Chicago (15:00 UTC). */
const sunday = Date.UTC(2026, 9, 4, 15, 0);
const chicago = "America/Chicago";

test("times read the way people write them, in their time zone", () => {
    const when = (text: string) => {
        const parsed = parseWhen(text, sunday, chicago);

        return [
            iso(parsed.next),
            parsed.every === undefined ? "once" : describeRepeat(parsed.every),
            parsed.rest,
        ];
    };

    assert.deepEqual(when("in 30m check the build"), [
        "2026-10-04T15:30:00.000Z",
        "once",
        "check the build",
    ]);
    assert.deepEqual(
        when("7:00 x"),
        ["2026-10-05T12:00:00.000Z", "once", "x"],
        "7:00 has passed today: tomorrow",
    );
    assert.deepEqual(when("every weekday 8:00 x"), [
        "2026-10-05T13:00:00.000Z",
        "weekdays at 08:00",
        "x",
    ]);

    for (const [text, problem] of [
        ["every 5m x", /at most every 10 minutes/],
        ["soon x", /Say when/],
    ] as const) {
        assert.throws(() => parseWhen(text, sunday, chicago), problem, text);
    }
});

test("the shortest repeat and the furthest ahead can be set", () => {
    const minutes = (text: string, repeatMinutes?: number) =>
        parseWhen(text, sunday, chicago, repeatMinutes === undefined ? {} : { repeatMinutes });
    const day = 24 * 60 * 60_000;

    assert.deepEqual(minutes("every 2m x", 1).every, { minutes: 2 });
    assert.deepEqual(minutes("every 1m x", 1).every, { minutes: 1 });
    assert.throws(() => minutes("every 5m x", 30), /at most every 30 minutes/);
    assert.throws(() => minutes("every 5m x"), /at most every 10 minutes/, "the default");
    assert.equal(
        parseWhen("in 3d x", sunday, chicago, { aheadMs: 5 * day }).next,
        sunday + 3 * day,
    );
    assert.throws(
        () => parseWhen("in 6d x", sunday, chicago, { aheadMs: 5 * day }),
        /up to 5 days ahead/,
    );
    assert.equal(
        parseWhen("in 400d x", sunday, chicago, { aheadMs: 500 * day }).next,
        sunday + 400 * day,
    );
    assert.throws(() => parseWhen("in 400d x", sunday, chicago), /up to a year ahead/);
    assert.throws(() => parseWhen("every 999999999999m x", sunday, chicago), /366 days/);
    assert.throws(() => checkRepeat({ minutes: 1e15 }), /366 days/, "the editor too");
});

test("clock times hold across daylight saving changes", () => {
    assert.equal(
        iso(zonedMoment(2026, 3, 8, 2, 30, chicago)),
        "2026-03-08T08:30:00.000Z",
        "skipped 2:30 becomes 3:30",
    );
    assert.equal(
        iso(zonedMoment(2026, 11, 1, 1, 30, chicago)),
        "2026-11-01T06:30:00.000Z",
        "a 1:30 that happens twice is the first",
    );
    // Every day at 8:00 in Chicago, from the Saturday before clocks go back.
    const saturday = nextClockTime(Date.UTC(2026, 9, 31, 12), "08:00", undefined, chicago);
    const sundayAfter = nextClockTime(saturday, "08:00", undefined, chicago);

    assert.deepEqual(
        [iso(saturday), iso(sundayAfter)],
        ["2026-10-31T13:00:00.000Z", "2026-11-01T14:00:00.000Z"],
    );
});

/** Pi schedules its own follow-up, lists, and cancels, as the last message asks. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall("schedule", args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.endsWith("remind yourself")) {
        return call({ action: "add", when: "in 15m", message: "look at the deploy again" });
    }

    if (text.endsWith("list them")) {
        return call({ action: "list" });
    }

    const cancel = /cancel (\w+)$/.exec(text)?.[1];

    if (cancel !== undefined) {
        return call({ action: "cancel", id: cancel });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "data");
let app: App;
/** How far ahead of the real time the server's clock is. */
let ahead = 0;

before(async () => {
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Restart the server with its clock `minutes` further ahead. Returns the server's time as it starts. */
async function restartLater(minutes: number): Promise<number> {
    await app.close();
    ahead += minutes * 60_000;
    const offset = ahead;
    const startsAt = Date.now() + offset;

    app = await openApp(model, dataDir, () => Date.now() + offset);

    return startsAt;
}

async function say(id: ConversationId, text: string, user = owner(app)): Promise<void> {
    const { submissionId } = await app.commands.submit(id, user, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function userTexts(id: ConversationId): Promise<string[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => isUserEntryKind(entry.kind))
        .map((entry) => JSON.stringify(entry.model));
}

const items = async (id: ConversationId) =>
    Object.values((await app.harness.snapshot(ScheduleDoc, id, context))?.items ?? {});

test("a scheduled message goes out at its time, also after a restart, once; a repeat goes back to sleep", async () => {
    const id = await newSession(app);
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 10m check the build",
        zone: "UTC",
    });

    assert.equal(once.text, "check the build");
    assert.equal(once.content, "[scheduled] check the build");
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m ping",
        zone: "UTC",
    });

    const sleeping = async () => (await app.harness.getTask(once.taskId, context))?.state;

    await until(async () => (await sleeping())?.status === "sleeping", "the durable sleep");
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    await restartLater(1);
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    assert.equal((await userTexts(id)).length, 0, "no early message after a restart");

    // Eleven minutes on, after another restart: the first goes out, the repeat waits.
    await restartLater(10);
    await until(
        async () =>
            (await userTexts(id)).some((text) => text.includes("[scheduled] check the build")),
        "the scheduled message to go out",
    );
    await until(async () => (await items(id)).length === 1, "the sent one to be done");
    assert.equal((await items(id))[0]?.id, repeat.id);
    // It went out as the owner's message: who set it up.
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );
    const sent = page.items.find(
        (entry) =>
            isUserEntryKind(entry.kind) && JSON.stringify(entry.model).includes("check the build"),
    )!;

    await until(
        async () =>
            (await app.harness.snapshot(AuthorsDoc, id, context))?.entries[String(sent.id)] ===
            owner(app).id,
        "the owner to be its author",
    );
    // A restart in the middle of sending runs that phase again, and it sends with the same request id: Pi Durable
    // takes that message once.
    const conversation = (await app.harness.conversation(id, context))!;

    await conversation.submit(
        {
            type: "input",
            content: once.content,
            whenBusy: "followUp",
            requestId: `u:${owner(app).id}:schedule-${String(once.taskId)}-0`,
        },
        context,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
    );

    // Ten minutes later: the repeat goes out once and sleeps until 20 minutes after it went out.
    const sentAt = await restartLater(10);

    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to go out");
    const [next] = await items(id);

    assert.ok(
        next!.next >= sentAt + 20 * 60_000,
        "20 minutes after it went out, not after when it was due",
    );
    // Sent while Pi may still be answering, it waits in the queue a moment before it is in the transcript.
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] ping")),
        "the repeat's message",
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] ping")).length,
        1,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
        "never twice",
    );
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
    assert.deepEqual(await items(id), []);
});

test("a windowed repeat whose window passed while the server was down waits for its next window", async () => {
    const id = await newSession(app);
    const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);
    const from = Math.ceil((Date.now() + ahead) / 60_000) * 60_000 + 60_000;
    const repeat = await app.commands.schedule(id, owner(app), {
        when: `every 10m between ${hhmm(from)} and ${hhmm(from + 30 * 60_000)} missed`,
        zone: "UTC",
    });

    assert.equal(repeat.next, from);
    const startsAt = await restartLater(60);

    await until(async () => (await items(id))[0]!.next > startsAt, "the next window");
    assert.equal((await items(id))[0]?.runs, 0);
    assert.ok(!(await userTexts(id)).some((text) => text.includes("missed")));
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("Pi schedules, lists, and cancels its own messages with its tool", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "schedule");

    await say(id, "remind yourself");
    const [mine] = await items(id);

    assert.equal(mine?.text, "look at the deploy again");
    assert.equal(mine?.by, undefined, "Pi set it");
    await say(id, "list them");
    await say(id, `cancel ${mine!.id}`);
    assert.deepEqual(await items(id), []);
});

test("a schedule Pi sets up is the work of whom it worked for, and is cancelled once they may not steer", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "schedule");
    const hal = app.config.addUser("Hal", "guest").user;
    const ida = app.config.addUser("Ida", "guest").user;

    await say(id, "remind yourself", hal);
    await say(id, "remind yourself", ida);
    await say(id, "something else");
    // In no order: the schedules are kept by their ids, which are random.
    const whose = [hal.id, ida.id];

    assert.deepEqual(
        (await items(id))
            .map((each) => [each.by, each.requestedBy])
            .sort((a, b) => whose.indexOf(String(a[1])) - whose.indexOf(String(b[1]))),
        [
            [undefined, hal.id],
            [undefined, ida.id],
        ],
        "Pi's, for Hal and for Ida",
    );
    app.config.updateUser(ida.id, { role: "viewer" });

    await restartLater(16);
    await until(
        async () => (await items(id)).length === 0,
        "Hal's to go out and Ida's to be cancelled",
    );
    await until(() => !app.isBusy(id), "Pi to answer");
    assert.equal(
        app.attribution.requesterOf(id),
        hal.id,
        "the owner wrote last, but Pi works for Hal now",
    );
});

test("people need the right to steer to schedule", async () => {
    const id = await newSession(app);
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.commands.schedule(id, viewer, { when: "in 10m x" }), { status: 403 });
});

test("a schedule is cancelled once its person may not steer anymore or a limit is reached", async () => {
    const id = await newSession(app);
    const gus = app.config.addUser("Gus", "guest").user;

    await app.commands.schedule(id, gus, { when: "in 10m from Gus", zone: "UTC" });
    await app.commands.schedule(id, owner(app), { when: "in 10m from the owner", zone: "UTC" });
    app.config.updateUser(gus.id, { role: "viewer" });
    await app.spend.setSessionBudget(owner(app), id, 1);
    await recordCost(app, id, 2);
    await until(() => app.spend.sessionSpent(id) === 2, "the spend to be known");
    await assert.rejects(app.commands.schedule(id, owner(app), { when: "in 10m one more" }), {
        status: 409,
        message: /spend limit/,
    });

    await restartLater(11);
    await until(async () => (await items(id)).length === 0, "both to be cancelled");
    assert.deepEqual(
        (await userTexts(id)).filter((text) => text.includes("[scheduled]")),
        [],
        "neither went out",
    );
});

test("the limits in force bound what a session can schedule", async () => {
    const id = await newSession(app);
    const limits = app.schedules.limits;

    assert.deepEqual(limits, DEFAULT_SCHEDULE_LIMITS);

    try {
        limits.perSession = 2;
        limits.chars = 100;
        limits.repeatMinutes = 1;
        limits.aheadDays = 2;
        await app.schedules.add(id, {
            requestedBy: owner(app).id,
            when: "every 1m",
            text: "often",
            zone: "UTC",
        });
        await app.schedules.add(id, {
            requestedBy: owner(app).id,
            when: "in 1d",
            text: "tomorrow",
            zone: "UTC",
        });
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "in 1h", text: "third" }),
            {
                status: 409,
                message: /2 scheduled messages at most/,
            },
        );
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "in 3d", text: "far" }),
            {
                status: 400,
                message: /up to 2 days ahead/,
            },
        );
        await assert.rejects(
            app.schedules.add(id, {
                requestedBy: owner(app).id,
                when: "in 1h",
                text: "x".repeat(101),
            }),
            {
                status: 413,
                message: /limited to 100 characters/,
            },
        );
        limits.repeatMinutes = 60;
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "every 30m", text: "often" }),
            {
                status: 400,
                message: /at most every 60 minutes/,
            },
        );
    } finally {
        Object.assign(limits, DEFAULT_SCHEDULE_LIMITS);
    }

    for (const each of await items(id)) {
        await app.schedules.cancel(id, each.id);
    }
});

test("archiving a session says how many repeating schedules keep running there", async () => {
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "in 10m once", zone: "UTC" });
    await app.commands.schedule(id, owner(app), { when: "every 20m ping", zone: "UTC" });
    assert.deepEqual(await app.commands.updateSession(id, owner(app), { archived: true }), {
        repeating: 1,
    });
    assert.equal((await items(id)).length, 2, "archiving cancels nothing");
});

test("a schedule can be changed: its text and time, from once to a repeat and back, and the old time sends nothing", async () => {
    const id = await newSession(app);
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 10m old text",
        zone: "UTC",
    });
    const now = app.now();

    await assert.rejects(
        app.commands.updateSchedule(id, owner(app), once.id, { text: "x", next: now - 1 }),
        { status: 400, message: /passed/ },
    );
    await assert.rejects(
        app.commands.updateSchedule(id, owner(app), once.id, {
            text: "x",
            every: { minutes: 5 },
            next: now + 60_000,
        }),
        { status: 400, message: /at most every 10 minutes/ },
    );
    await assert.rejects(
        app.commands.updateSchedule(id, owner(app), once.id, { text: "x", every: { at: "25:00" } }),
        { status: 400, message: /time of day/ },
    );
    await assert.rejects(
        app.commands.updateSchedule(id, owner(app), "nope", { text: "x", next: now + 60_000 }),
        { status: 404 },
    );
    const viewer = app.config.addUser("Vic", "viewer").user;

    await assert.rejects(
        app.commands.updateSchedule(id, viewer, once.id, { text: "x", next: now + 60_000 }),
        { status: 403 },
    );

    // To a weekday repeat: a new task takes it over, and the old one ends without sending.
    const repeat = await app.commands.updateSchedule(id, owner(app), once.id, {
        text: "weekday text",
        every: { at: "09:30", days: [1, 2, 3, 4, 5] },
        zone: "UTC",
    });

    assert.equal(repeat.id, once.id);
    assert.notEqual(String(repeat.taskId), String(once.taskId));
    assert.deepEqual(repeat.every, { at: "09:30", days: [1, 2, 3, 4, 5] });
    assert.equal(repeat.text, "weekday text");
    assert.match(repeat.content, /\[scheduled\] weekday text$/);
    assert.equal(new Date(repeat.next).toISOString().slice(11, 16), "09:30");
    await until(
        async () => (await app.harness.getTask(once.taskId, context))?.state.status === "terminal",
        "the old task to end",
    );
    assert.equal((await items(id)).length, 1, "the schedule stays");

    // Back to once, two minutes from now; then the old time passes and only the new text goes out, once.
    const soon = await app.commands.updateSchedule(id, owner(app), once.id, {
        text: "new text",
        next: app.now() + 2 * 60_000,
    });

    assert.equal(soon.every, undefined);
    // A save made from an older copy (another person changed it since) is refused, not written over theirs.
    await assert.rejects(
        app.commands.updateSchedule(id, owner(app), once.id, {
            text: "stale",
            next: app.now() + 60_000,
            version: String(repeat.revision),
        }),
        { status: 409, message: /changed this schedule/ },
    );
    assert.equal(soon.revision, 2, "each edit counts");
    assert.equal(
        (
            await app.commands.updateSchedule(id, owner(app), once.id, {
                text: "new text",
                next: soon.next,
                version: String(soon.revision),
            })
        ).text,
        "new text",
    );
    assert.equal(soon.zone, "UTC", "the zone stays when none is given");
    await restartLater(11);
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] new text")),
        "the changed message to go out",
    );
    await until(async () => (await items(id)).length === 0, "it to be done");
    const sent = (await userTexts(id)).filter((text) => text.includes("[scheduled]"));

    assert.equal(sent.length, 1, "sent once, with the new text only");
});

test("a cancel stops the task an edit gave a schedule, and an edited repeat sends only its new text", async () => {
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "every 10m first text",
        zone: "UTC",
    });

    // A cancel after an edit stops the task the edit started, not only the one it replaced.
    const edited = await app.commands.updateSchedule(id, owner(app), schedule.id, {
        text: "edited",
        every: { minutes: 30 },
    });

    await app.commands.cancelSchedule(id, owner(app), schedule.id);
    await until(
        async () =>
            (await app.harness.getTask(edited.taskId, context))?.state.status === "terminal",
        "the edit's task to end",
    );
    assert.deepEqual(await items(id), []);

    // The edit's message goes out in its place, and the cancelled first text never does.
    const kept = await app.commands.schedule(id, owner(app), {
        when: "every 10m first",
        zone: "UTC",
    });

    await app.commands.updateSchedule(id, owner(app), kept.id, {
        text: "second",
        every: { minutes: 10 },
    });
    await restartLater(11);
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] second")),
        "the edited repeat to go out",
    );
    const sent = (await userTexts(id)).filter((text) => text.includes("[scheduled]"));

    assert.equal(sent.length, 1, `only the edited text, once: ${sent.join(", ")}`);
});

test("a schedule id is only ever one of the session's own", async () => {
    const id = await newSession(app);

    for (const name of ["__proto__", "constructor", "toString"]) {
        await assert.rejects(
            app.commands.updateSchedule(id, owner(app), name, {
                text: "x",
                next: app.now() + 60_000,
            }),
            { status: 404 },
        );
        assert.equal(await app.schedules.cancel(id, name), undefined);
    }

    assert.equal(
        ({} as Record<string, unknown>).taskId,
        undefined,
        "nothing reached Object.prototype",
    );
    assert.equal(({} as Record<string, unknown>).text, undefined);
});

test("a person pauses a schedule and resumes it: paused, nothing goes out; resumed, it goes on", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 10m paused ping",
        zone: "UTC",
    });
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 5m once while paused",
        zone: "UTC",
    });
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.commands.pauseSchedule(id, viewer, repeat.id, true), { status: 403 });
    await assert.rejects(app.commands.pauseSchedule(id, owner(app), "nope", true), { status: 404 });
    await assert.rejects(app.commands.pauseSchedule(id, owner(app), repeat.id, "yes"), {
        status: 400,
    });

    const paused = await app.commands.pauseSchedule(id, owner(app), repeat.id, true);

    assert.equal(paused.paused?.by, owner(app).id);
    assert.notEqual(String(paused.taskId), String(repeat.taskId), "a new task holds it");
    await app.commands.pauseSchedule(id, owner(app), once.id, true);
    // Pausing again changes nothing.
    assert.equal(
        String((await app.commands.pauseSchedule(id, owner(app), repeat.id, true)).taskId),
        String(paused.taskId),
    );
    await until(
        async () =>
            (await app.harness.getTask(repeat.taskId, context))?.state.status === "terminal",
        "the old task to end",
    );
    // Pause and Resume at once: one wins, and only a call that changed it says so in the chat.
    const chatLines = async () =>
        JSON.stringify((await app.harness.snapshot(ChatDoc, id, context)) ?? {}).match(
            /(paused|resumed) the scheduled “once while paused”/g,
        ) ?? [];
    const linesBefore = (await chatLines()).length;

    await Promise.all([
        app.commands.pauseSchedule(id, owner(app), once.id, false),
        app.commands.pauseSchedule(id, owner(app), once.id, true),
    ]);
    const nowPaused = (await items(id)).find((each) => each.id === once.id)?.paused !== undefined;
    const lines = await chatLines();

    assert.ok(lines.length - linesBefore <= 2, "no line for a call that changed nothing");
    assert.equal(
        lines.at(-1)?.startsWith("paused") ?? !nowPaused,
        nowPaused,
        "the last line says how it is",
    );
    await app.commands.pauseSchedule(id, owner(app), once.id, true);

    // Past both times: nothing goes out, and both are kept.
    await restartLater(25);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await userTexts(id)).filter((text) => text.includes("[scheduled]")).length, 0);
    assert.equal((await items(id)).length, 2);
    // Edited while paused, it stays paused.
    const edited = await app.commands.updateSchedule(id, owner(app), repeat.id, {
        text: "paused ping 2",
        every: { minutes: 10 },
    });

    assert.ok(edited.paused !== undefined, "an edit keeps it paused");
    // A pause is no edit: an editor opened before it still saves.
    const revision = edited.revision;

    await app.commands.pauseSchedule(id, owner(app), repeat.id, false);
    await app.commands.pauseSchedule(id, owner(app), repeat.id, true);
    assert.equal(
        (
            await app.commands.updateSchedule(id, owner(app), repeat.id, {
                text: "paused ping 2",
                every: { minutes: 10 },
                version: String(revision),
            })
        ).paused !== undefined,
        true,
    );
    // Pi's tool lists it as paused.
    const listed = await app.schedules.list(id);

    assert.ok(listed.every((each) => each.paused !== undefined));

    // Resumed: the one whose time passed goes out now; the repeat goes on from a time still to come.
    await app.commands.pauseSchedule(id, owner(app), once.id, false);
    const resumed = await app.commands.pauseSchedule(id, owner(app), repeat.id, false);

    assert.equal(resumed.paused, undefined);
    assert.ok(resumed.next > app.now(), "the next time is still to come");
    await until(
        async () =>
            (await userTexts(id)).some((text) => text.includes("[scheduled] once while paused")),
        "the missed one to go out on resume",
    );
    await restartLater(11);
    await until(
        async () =>
            (await userTexts(id)).some((text) => text.includes("[scheduled] paused ping 2")),
        "the repeat to go on",
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] paused ping")).length,
        1,
        "once, with the edited text",
    );
});

test("a repeating schedule survives a spend limit by skipping its occurrence instead of being deleted", async () => {
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "every 10m repeat check", zone: "UTC" });
    await app.spend.setSessionBudget(owner(app), id, 1);
    await recordCost(app, id, 2);
    await until(() => app.spend.sessionSpent(id) === 2, "the spend to be known");

    await restartLater(11);
    await until(
        async () => (await items(id)).some((each) => (each.skipped ?? 0) >= 1),
        "the repeating schedule skipped instead of deleted",
    );
    const kept = await items(id);

    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.skipped, 1);
    assert.ok(kept[0]!.next > app.now(), "next time moved forward");
});
