// A call of Pocket's own tools that is stopped before it acts (a Stop, a script that ended) changes nothing: memory saves
// no lesson, watch_pr and PiP's watch tools start no watch, and schedule and session_schedule save no schedule.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import createMemory from "../src/server/extensions/memory.ts";
import createPip from "../src/server/extensions/pip.ts";
import createSchedules from "../src/server/extensions/schedules.ts";
import createTriggers from "../src/server/extensions/triggers.ts";
import type { PocketHost } from "../src/server/host.ts";
import type { Host, Web } from "../types/pocket.d.ts";
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";

const stopped = withAbortSignal(AbortSignal.abort(), BACKGROUND_CONTEXT);
const api = {
    conversationId: 7,
    taskId: 3,
    callId: "call-1",
    agent: async () => ({ cwd: "/work" }),
} as never;

after(cleanUp);

test("a stopped memory call saves, changes, and forgets no lesson", async () => {
    const writes: string[] = [];
    const host = {
        requesterOf: () => "alex",
        memory: {
            maxText: 500,
            add: async () => {
                writes.push("add");

                return { id: "m1", scope: "project", text: "x" };
            },
            update: async () => {
                writes.push("update");

                return { lesson: { id: "m1", scope: "project", text: "x" }, proposed: false };
            },
            remove: async () => {
                writes.push("remove");

                return { lesson: { id: "m1", scope: "project", text: "x" }, proposed: false };
            },
        },
    } as unknown as Host;
    const web = {
        provide: () => {},
        client: (name: string) => assert.equal(name, "memory"),
        settings: () => {},
    } as unknown as Web;
    const tool = createMemory(host, web).tools!.find((each) => each.name === "memory")!;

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

test("a stopped schedule, session_schedule, repo_watch, or session_watch_pr call saves nothing", async () => {
    const calls: { name: string; context: unknown }[] = [];

    const saved =
        (name: string, result: unknown) =>
        async (...args: unknown[]) => {
            calls.push({ name, context: args.at(-1) });

            return result;
        };

    const host = {
        dataDir: "/nowhere",
        requesterOf: () => "alex",
        schedules: {
            task: undefined,
            limits: {},
            add: saved("schedule", { id: "s1", text: "x", next: 0, zone: "UTC" }),
        },
        pip: {
            task: undefined,
            schedule: saved("session_schedule", { id: "s1", text: "x", next: 0, zone: "UTC" }),
            addRepoWatch: saved("repo_watch", { id: "w1", repo: "acme/api", events: ["issues"] }),
            watchPr: saved("session_watch_pr", { number: 1, title: "t" }),
        },
    } as unknown as PocketHost;
    const web = { settings: () => {}, setting: () => undefined, onSettings: () => {} } as never;
    const tools = [
        ...createSchedules(host, web).tools!,
        ...(createPip(host) as { tools: NonNullable<ReturnType<typeof createSchedules>["tools"]> })
            .tools,
    ];
    const calling = {
        schedule: { action: "add", when: "in 1h", message: "Check back." },
        session_schedule: { action: "add", session: 2, when: "in 1h", message: "Check back." },
        repo_watch: { action: "add", repo: "acme/api", events: ["issues"] },
        session_watch_pr: { action: "start", session: 2 },
    };
    const running = BACKGROUND_CONTEXT;

    for (const [name, args] of Object.entries(calling)) {
        const tool = tools.find((each) => each.name === name)!;

        await assert.rejects(tool.execute(args as never, api, stopped), { name: "AbortError" });
        assert.deepEqual(calls, [], `${name}: nothing saved`);
        await tool.execute(args as never, api, running);
        assert.deepEqual(
            calls.splice(0),
            [{ name, context: running }],
            `${name}: saved with its context`,
        );
    }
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
    }
});

test("a schedule, PiP's PR watch, and PiP's repository watch commit with the call's context", async () => {
    const app = await openApp(scriptedModel(), join(root, "watches"));

    try {
        const me = owner(app);
        const session = await newSession(app);
        const pip = await app.pip.ensure(me);
        // A Stop that comes while GitHub answers: after the call's last check before its commit.
        let stop: AbortController | undefined;

        app.watches.gh = async (args) => {
            stop?.abort();

            if (args[0] === "config" || (args[0] === "api" && args[1] === "user")) {
                return "me\n";
            }

            if (args[0] === "pr" && args[1] === "view") {
                return JSON.stringify({
                    number: 1,
                    url: "https://github.com/acme/api/pull/1",
                    title: "Fix",
                    state: "OPEN",
                    headRefName: "fix",
                });
            }

            const repo = /^repos\/([^/]+\/[^/?]+)$/.exec(args.at(-1) ?? "")?.[1];

            if (args[0] === "api" && repo !== undefined) {
                return JSON.stringify({
                    full_name: repo,
                    default_branch: "main",
                    permissions: { push: true },
                });
            }

            throw new Error(`no such gh call in this test: ${args.join(" ")}`);
        };

        const stoppedLater = () => {
            stop = new AbortController();

            return withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
        };

        const running = () => {
            stop = undefined;

            return BACKGROUND_CONTEXT;
        };

        const request = { when: "tomorrow 9:00", text: "Check back.", requestedBy: me.id };

        await app.pip.read(pip, Number(session));

        // Stopped: nothing is saved.
        await assert.rejects(app.schedules.add(session, { ...request, key: "s-1" }, stopped), {
            name: "AbortError",
        });
        await assert.rejects(
            app.pip.schedule(pip, Number(session), "tomorrow 9:00", "Check back.", "ps-1", stopped),
            { name: "AbortError" },
        );
        await assert.rejects(
            app.pip.watchPr(pip, Number(session), "acme/api#1", "pw-1", stoppedLater()),
            { name: "AbortError" },
        );
        await assert.rejects(
            app.pip.addRepoWatch(
                pip,
                { repo: "acme/api", events: ["issues"] },
                "rw-1",
                stoppedLater(),
            ),
            { name: "AbortError" },
        );
        assert.deepEqual(await app.schedules.list(session), []);
        assert.equal(await app.watches.get(session), undefined);
        assert.deepEqual(await app.pip.repoWatches(pip), []);

        // Not stopped: each is saved once.
        await app.schedules.add(session, { ...request, key: "s-2" }, running());
        await app.pip.schedule(
            pip,
            Number(session),
            "tomorrow 9:00",
            "Check back.",
            "ps-2",
            running(),
        );
        const watch = await app.pip.watchPr(pip, Number(session), "acme/api#1", "pw-2", running());
        const repoWatch = await app.pip.addRepoWatch(
            pip,
            { repo: "acme/api", events: ["issues"] },
            "rw-2",
            running(),
        );

        assert.deepEqual((await app.schedules.list(session)).map((item) => item.key).sort(), [
            "ps-2",
            "s-2",
        ]);
        assert.equal((await app.watches.get(session))?.key, "pw-2");
        assert.equal(watch.number, 1);
        assert.deepEqual(
            (await app.pip.repoWatches(pip)).map((item) => item.id),
            [repoWatch.id],
        );
    } finally {
        await app.close();
    }
});
