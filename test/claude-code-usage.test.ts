/** How much of the Claude plan is left, as Claude Code says it (`src/server/extensions/claude-code/`), with a stand-in for it. */
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { CLAUDE_CODE } from "../src/server/extensions/claude-code/provider.ts";

const dir = join(root, "fake-claude");
const log = join(dir, "log.jsonl");
const set = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
const plan = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" };
const inHours = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600;
const asked = () => readFileSync(log, "utf8").split('"asked"').length - 1;

let app: App;

const usage = () => app.usageSnapshot().providers.find((each) => each.id === CLAUDE_CODE);
const left = () => usage()?.windows.map(({ id, left, state }) => [id, left, state]);

/** Sign in to Claude Code another way, or out of it, and let Pi Pocket look. */
async function signIn(status: object): Promise<void> {
    set("status.json", status);
    await app.providers.checkAll(10_000);
}

async function claudeSession() {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: CLAUDE_CODE, modelId: "opus" },
        thinkingLevel: "medium",
    });

    return id;
}

before(async () => {
    mkdirSync(dir);
    process.env.FAKE_CLAUDE = dir;
    process.env.PI_POCKET_CLAUDE = join(import.meta.dirname, "fake-claude.ts");
    set("mode", "");
    set("log.jsonl", "");
    set("status.json", plan);
    app = await openApp(scriptedModel());
});
beforeEach(async () => {
    set("log.jsonl", "");
    rmSync(join(dir, "limits.json"), { force: true });
    rmSync(join(dir, "usage.json"), { force: true });
    // Signed out and in again: no numbers, and no wait before the next check.
    await signIn({ loggedIn: false });
    await signIn(plan);
});
after(async () => {
    await app?.close();
    cleanUp();
});

test("each answer of Claude Code says how much of the plan's windows is left", async () => {
    const id = await claudeSession();
    const fiveHour = inHours(5);

    // As Claude Code 2.1.358 prints it: fractions, and seconds.
    set("limits.json", {
        status: "allowed",
        resetsAt: fiveHour,
        rateLimitType: "five_hour",
        unifiedWindows: {
            five_hour: { utilization: 0.38, resetsAt: fiveHour, status: "allowed" },
            seven_day: { utilization: 0.9, resetsAt: inHours(100), status: "allowed_warning" },
        },
    });
    await say(app, id, "hello");
    await until(() => usage()?.status === "reported", "the numbers");

    assert.deepEqual(left(), [
        ["5h", 62, "ok"],
        ["7d", 10, "low"],
    ]);
    assert.equal(usage()?.windows[0]?.resetAt, fiveHour * 1000);
    assert.equal(asked(), 0, "no extra question to Claude Code");

    const said = usage();

    // One with no numbers leaves what was known. The next answer starts after it was read.
    set("limits.json", { status: "allowed", rateLimitType: "five_hour" });
    await say(app, id, "again");
    rmSync(join(dir, "limits.json"));
    await say(app, id, "and again");
    assert.deepEqual(usage(), said);
});

test("a check asks Claude Code itself, once a minute at most", async () => {
    assert.equal(usage()?.refreshable, true);
    assert.equal(usage()?.status, "no-data");

    set("usage.json", {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
            five_hour: { utilization: 4, resets_at: new Date(Date.now() + 9e6).toISOString() },
            seven_day: { utilization: 100, resets_at: new Date(Date.now() + 9e7).toISOString() },
            seven_day_opus: null,
            // The same again, and a model that has no field of its own.
            limits: [
                { kind: "session", percent: 4, scope: null },
                { kind: "weekly_all", percent: 100, scope: null },
                {
                    kind: "weekly_scoped",
                    percent: 20,
                    resets_at: new Date(Date.now() + 9e7).toISOString(),
                    scope: { model: { display_name: "Fable", id: null } },
                },
            ],
        },
    });
    const [first, second] = await Promise.all([
        app.refreshUsage(CLAUDE_CODE),
        app.refreshUsage(CLAUDE_CODE),
    ]);

    assert.deepEqual([first.refreshed, second.refreshed], [[CLAUDE_CODE], [CLAUDE_CODE]]);
    assert.deepEqual(left(), [
        ["5h", 96, "ok"],
        ["7d", 0, "limited"],
        ["7d_fable", 80, "ok"],
    ]);

    const soon = await app.refreshUsage(CLAUDE_CODE);

    assert.deepEqual(soon.refreshed, []);
    assert(soon.cooldownMs > 50_000);
    assert.equal(asked(), 1);
});

test("a Claude Code without the question, or without an answer to it, keeps what was known", async () => {
    app.usage.recordWindows(CLAUDE_CODE, [
        { id: "5h", tag: "5h", label: "5-hour window", left: 50, state: "ok" },
    ]);

    assert.deepEqual((await app.refreshUsage(CLAUDE_CODE)).failed, [CLAUDE_CODE]);

    app.usageRefresher.forget(CLAUDE_CODE);
    set("usage.json", { rate_limits_available: true, rate_limits: null });
    assert.deepEqual((await app.refreshUsage(CLAUDE_CODE)).failed, [CLAUDE_CODE]);
    assert.deepEqual(left(), [["5h", 50, "ok"]]);
});

test("an answer keeps the weekly window of one model, which it does not name, until its reset", async () => {
    const window = { tag: "7d", label: "Weekly window", left: 0, state: "limited" as const };

    app.usage.recordWindows(CLAUDE_CODE, [
        // One that all models share goes when the answer does not name it.
        { ...window, id: "5h", resetAt: Date.now() + 9e6 },
        { ...window, id: "7d", left: 40, state: "ok" },
        { ...window, id: "7d_opus", model: "opus", resetAt: Date.now() + 9e7 },
        { ...window, id: "7d_sonnet", model: "sonnet", resetAt: Date.now() - 1 },
    ]);
    set("limits.json", {
        status: "allowed",
        unifiedWindows: { seven_day: { utilization: 0.7, resetsAt: inHours(100) } },
    });
    await say(app, await claudeSession(), "hello");
    await until(() => usage()?.windows[0]?.left === 30, "the numbers");

    assert.deepEqual(left(), [
        ["7d", 30, "ok"],
        ["7d_opus", 0, "limited"],
    ]);
});

test("a request outside a conversation, whose process ends after it, says it too", async () => {
    set("limits.json", {
        status: "allowed",
        unifiedWindows: { seven_day: { utilization: 0.7, resetsAt: inHours(100) } },
    });

    const model = app.models.getModel(CLAUDE_CODE, "opus")!;
    const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];

    await app.models.streamSimple(model, normalizeContext({ messages })).result();
    await until(() => usage()?.status === "reported", "the numbers");
    assert.deepEqual(left(), [["7d", 30, "ok"]]);
});

test("an API key in Claude Code has no plan to ask about", async () => {
    await signIn({ loggedIn: true, authMethod: "api_key" });

    assert.equal(usage()?.refreshable, undefined);
    await app.refreshUsage();
    assert.equal(asked(), 0);
});

test("the numbers stay over a restart, and go with a sign-out, also one while the server was off", async () => {
    const known = [{ id: "5h", tag: "5h", label: "5-hour window", left: 50, state: "ok" as const }];

    const restart = async (status: object | string = plan) => {
        await app.close();
        set("status.json", status);
        app = await openApp(scriptedModel());
        await app.providers.checkAll(10_000);
    };

    app.usage.recordWindows(CLAUDE_CODE, known);

    // A limit that a session waits for, which can be another account's after a restart.
    const id = await claudeSession();
    const gates = () => app.limits.gates().filter((gate) => gate.provider === CLAUDE_CODE);

    await app.commands.submit(id, owner(app), { text: "limit", requestId: crypto.randomUUID() });
    await until(() => gates().length > 0, "the wait");
    await app.commands.abort(id, owner(app));
    await until(() => !app.isBusy(id), "the run to end");
    assert.equal(gates().length, 1);

    await restart();
    assert.deepEqual(left(), [["5h", 50, "ok"]]);
    assert.deepEqual(gates(), []);

    await signIn({ loggedIn: false });
    assert.equal(usage(), undefined);

    await signIn(plan);
    app.usage.recordWindows(CLAUDE_CODE, known);
    // A check that failed says nothing about the sign-in.
    await restart("");
    assert.deepEqual(left(), [["5h", 50, "ok"]]);
    await restart({ loggedIn: false });
    assert.equal(usage(), undefined);

    // An API key now, which has no plan.
    await signIn(plan);
    app.usage.recordWindows(CLAUDE_CODE, known);
    await restart({ loggedIn: true, authMethod: "api_key" });
    assert.deepEqual(left(), []);
});
