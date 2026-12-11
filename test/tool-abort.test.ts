// A call of Pocket's own tools that is stopped before it acts (a Stop, a script that ended) changes nothing: memory saves
// no lesson, and watch_pr starts no watch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import createMemory from "../src/server/extensions/memory.ts";
import createTriggers from "../src/server/extensions/triggers.ts";
import type { PocketHost } from "../src/server/host.ts";
import { cleanUp, newSession, openApp, owner, scriptedModel } from "./helpers.ts";

const stopped = withAbortSignal(AbortSignal.abort(), BACKGROUND_CONTEXT);
const api = {
    conversationId: 7,
    taskId: 3,
    callId: "call-1",
    agent: async () => ({ cwd: "/work" }),
} as never;

test("a stopped memory call saves, changes, and forgets no lesson", async () => {
    const writes: string[] = [];
    const host = {
        requesterOf: () => "alex",
        memory: {
            scopes: ["project", "everywhere", "session"],
            project: async () => "/work",
            applying: async () => [],
            add: async () => {
                writes.push("add");

                return { id: "m1", scope: "project", text: "x" };
            },
            change: async () => {
                writes.push("change");

                return { id: "m1", scope: "project", text: "x" };
            },
        },
    } as unknown as PocketHost;
    const tool = createMemory(host).tools!.find((each) => each.name === "memory")!;

    for (const args of [
        { action: "add", text: "Run npm test." },
        { action: "update", id: "m1", text: "Run npm test twice." },
        { action: "remove", id: "m1" },
    ]) {
        await assert.rejects(tool.execute(args as never, api, stopped), { name: "AbortError" });
    }

    assert.deepEqual(writes, []);
});

test("a stopped watch_pr call starts no watch", async () => {
    const started: unknown[] = [];
    const host = {
        text: { quoted: (text: string) => text },
        requesterOf: () => "alex",
        watches: {
            task: undefined,
            get: async () => undefined,
            stop: async () => undefined,
            start: async (...args: unknown[]) => {
                started.push(args);

                return { number: 1, title: "t", max: 10 };
            },
        },
    } as unknown as PocketHost;
    const tool = createTriggers(host).tools!.find((each) => each.name === "watch_pr")!;

    await assert.rejects(tool.execute({ action: "start" } as never, api, stopped), {
        name: "AbortError",
    });
    assert.deepEqual(started, []);
});

test("a lesson change commits with the call's context: a Stop during its lookups saves nothing", async () => {
    const app = await openApp(scriptedModel());

    try {
        const id = await newSession(app);
        const writer = { userId: owner(app).id, byPi: true, name: "Pi" };

        await assert.rejects(
            app.memory.add(id, undefined, writer, {
                text: "Run npm test.",
                scope: "everywhere",
                context: stopped,
            }),
        );
        const kept = await app.memory.add(id, undefined, writer, {
            text: "Run npm test.",
            scope: "everywhere",
        });

        await assert.rejects(
            app.memory.change(id, undefined, writer, kept.id, "remove", undefined, false, stopped),
        );
        assert.deepEqual(
            (await app.memory.applying(undefined, id)).map((lesson) => lesson.text),
            ["Run npm test."],
            "one lesson, saved once and not removed",
        );
    } finally {
        await app.close();
        cleanUp();
    }
});
