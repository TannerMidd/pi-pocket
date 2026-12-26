// A clock that jumps ahead, as after the machine slept: a scheduled message due meanwhile goes out at once
// (src/server/app.ts, `watchClock`).
import {
    type App,
    cleanUp,
    lastText,
    context,
    home,
    newSession,
    owner,
    oldProfile,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { ScheduleDoc } from "../src/server/docs.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

test("a scheduled message due while the machine slept goes out once it wakes, not when the old timer ends", async () => {
    const { PocketApp } = await import("../src/server/app.ts");
    const model = scriptedModel();
    let offset = 0;

    const dataDir = join(root, "data");

    await oldProfile(dataDir);
    app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        now: () => Date.now() + offset,
        clockCheckMs: 50,
    });
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await until(
        async () =>
            (await app!.harness.getTask(schedule.taskId, context))?.state.status === "sleeping",
        "the durable sleep",
    );
    // The server's own start-up work is done first: any pass of the scheduler would see the sleep due.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // A suspend of 31 minutes: the wall clock jumps, and the timer, on the monotonic clock, still has 30 minutes to go.
    offset += 31 * 60_000;
    await until(
        async () =>
            (await app!.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id] ===
            undefined,
        "the message to go out",
        3_000,
    );
    assert.ok(Date.now() + offset >= schedule.next);
});

test("a scheduled message whose time comes after the machine woke goes out at its time, not when the old timer ends", async () => {
    await app?.close();
    const { PocketApp } = await import("../src/server/app.ts");
    const model = scriptedModel();
    let offset = 0;

    const dataDir = join(root, "data-2");

    await oldProfile(dataDir);
    app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        now: () => Date.now() + offset,
        clockCheckMs: 50,
    });
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await until(
        async () =>
            (await app!.harness.getTask(schedule.taskId, context))?.state.status === "sleeping",
        "the durable sleep",
    );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // A suspend that ends 2 seconds before the time: the timer, on the monotonic clock, still has 30 minutes to go.
    offset += schedule.next - (Date.now() + offset) - 2_000;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.notEqual(
        (await app.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id],
        undefined,
        "not before its time",
    );
    await until(
        async () =>
            (await app!.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id] ===
            undefined,
        "the message to go out at its time",
        4_000,
    );
    assert.ok(Date.now() + offset >= schedule.next);
});

test("a schedule due while the server starts waits for the start: PiP's tuning and the steering checks come first", async () => {
    await app?.close();
    const { PocketApp } = await import("../src/server/app.ts");
    const { Pip } = await import("../src/server/pip.ts");
    let answeredAt: number | undefined;
    // Pi's answer to the scheduled message says when it went out.
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("[scheduled] check the build")) {
            answeredAt ??= Date.now();
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const dataDir = join(root, "data-3");

    await oldProfile(dataDir);
    let offset = 0;
    const open = () =>
        PocketApp.open({
            dataDir,
            defaultCwd: work,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            now: () => Date.now() + offset,
            clockCheckMs: 50,
        });

    app = await open();
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await app.close();
    // The server starts again 300 ms before the time, and PiP's tuning takes a second.
    offset = schedule.next - Date.now() - 300;
    const tuneAll = Object.getOwnPropertyDescriptor(Pip.prototype, "tuneAll")!.value as (
        this: unknown,
        ...args: unknown[]
    ) => Promise<void>;
    let tunedAt: number | undefined;

    Pip.prototype.tuneAll = async function (this: unknown, ...args: unknown[]) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await tuneAll.apply(this, args);
        tunedAt = Date.now();
    } as typeof Pip.prototype.tuneAll;

    try {
        app = await open();
    } finally {
        Pip.prototype.tuneAll = tuneAll as typeof Pip.prototype.tuneAll;
    }

    await until(
        () => answeredAt !== undefined,
        "the message to go out once the server started",
        3_000,
    );
    assert.ok(answeredAt! >= tunedAt!, "nothing went out before PiP's tuning was done");
});
