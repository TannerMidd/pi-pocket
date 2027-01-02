// `host.registerNativeProvider`: a drop-in's provider that answers by itself, as Claude Code's does. Where a request
// comes from, a sign-in in another program, and an end that never cuts off an answer: an edit, off, and a server stop.
import {
    type App,
    cleanUp,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { UsageLimit } from "../src/server/host.ts";

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");
const file = "echo.ts";

/** What the drop-in noted: a line for each thing that happened to it. */
const noted: string[] = [];
const seen: { place?: Record<string, unknown>; env?: Record<string, string | undefined> } = {};
let signedIn = false;
/** What the drop-in says of its account: whether it has limits, and which, on being asked. */
const account: {
    limits?: boolean;
    left: UsageLimit[] | undefined | Promise<UsageLimit[]>;
    report?: (limits: UsageLimit[]) => void;
} = { left: [] };
/** Holds the next answer until the test lets it go. */
let hold: Promise<void> | undefined;

Object.assign(globalThis, {
    echo: {
        note: (line: string) => noted.push(line),
        seen,
        account,
        signedIn: () => signedIn,
        hold: () => hold,
    },
});

/** A provider whose model says \`<version>: <the newest message>\`. */
const source = (version: string, extra = "") => `/** Echo: a provider that answers by itself. */
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import type { Host, Web } from "pi-pocket";

const test = (globalThis as any).echo;
const model = {
    id: "one", name: "One", api: "echo", provider: "echo", baseUrl: "", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000,
};

export default (host: Host, web: Web) => {
    const answer = (_model: unknown, context: any, options: any = {}) => {
        const stream = createAssistantMessageEventStream();
        const last = context.messages.findLast((each: any) => each.role === "user");
        const text = typeof last.content === "string" ? last.content : last.content[0].text;
        const message: any = {
            role: "assistant", content: [{ type: "text", text: "${version}: " + text }], api: "echo", provider: "echo",
            model: "one", stopReason: "stop", timestamp: Date.now(),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };

        void (async () => {
            const place = await host.requestPlace(options.sessionId ?? "");

            if (place !== undefined) {
                test.seen.place = { ...place, running: place.running() };
            }

            test.note("${version} asked");
            stream.push({ type: "start", partial: message });
            await Promise.race([
                test.hold(),
                new Promise((stop) => options.signal?.addEventListener("abort", stop, { once: true })),
            ]);

            if (options.signal?.aborted) {
                message.stopReason = "aborted";
                stream.push({ type: "error", reason: "aborted", error: message });
                test.note("${version} stopped");
            } else {
                stream.push({ type: "done", reason: "stop", message });
                test.note("${version} answered");
            }

            stream.end();
        })();

        return stream;
    };

    let known = false;

    test.seen.env = host.agentEnv({ PATH: "/bin", PI_POCKET_SUPERVISED: "1", MINE: "kept" });
    web.onDispose(host.registerNativeProvider(
        createProvider({
            id: "echo",
            name: "Echo ${version}",
            auth: { apiKey: {
                name: "Echo",
                check: async () => (known ? { type: "oauth" as const, source: "Echo plan" } : undefined),
                resolve: async () => ({ auth: {}, source: "Echo" }),
            } },
            models: [model as any],
            api: { echo: { stream: answer, streamSimple: answer } } as any,
        }),
        {
            signIn: {
                check: async () => {
                    const was = known;

                    known = test.signedIn();

                    return was !== known;
                },
                about: () => (known ? undefined : "Not signed in. Run: echo login"),
                help: "Sign in with Echo itself: echo login",
            },
            usage: {
                available: () => test.account.limits,
                ask: async () => { test.note("${version} usage"); return test.account.left; },
            },
            close: (reason) => { test.note("${version} closed: " + reason); },
        },
    ));
    test.account.report = (limits: any) => host.reportUsage("echo", limits);
    ${extra}
};
`;

const write = (version: string, extra?: string) =>
    writeFileSync(join(dropIns, file), source(version, extra));

let app: App;

const row = () => app.providers.list(true).find((each) => each.id === "echo");

/** The newest answer of a session. */
const lastText = async (id: ConversationId) =>
    (JSON.parse((await modelTexts(app, id)).at(-1) ?? "[]") as { text?: string }[])[0]?.text;

async function echoSession() {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), { model: { provider: "echo", modelId: "one" } });

    return id;
}

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    write("v1");
    app = await openApp(scriptedModel(), dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("Providers shows a sign-in that is in another program, and offers none of its own", async () => {
    assert.equal(row(), undefined, "off until the owner turns it on");
    await app.setExtensionEnabled(owner(app), file, true);
    await app.providers.checkAll(10_000);
    assert.deepEqual(
        [row()!.about, row()!.configured, row()!.apiKey, row()!.oauth],
        ["Not signed in. Run: echo login", false, false, null],
    );

    for (const type of ["api_key", "oauth"] as const) {
        assert.throws(() => app.providers.startLogin(owner(app), "echo", type), {
            status: 400,
            message: "Sign in with Echo itself: echo login",
        });
    }

    signedIn = true;
    await app.providers.checkAll(10_000);
    assert.deepEqual([row()!.about, row()!.configured, row()!.models], [undefined, true, 1]);
    assert.deepEqual(
        [seen.env!.PATH, seen.env!.MINE, seen.env!.PI_POCKET_SUPERVISED],
        ["/bin", "kept", undefined],
        "the launcher's own variables go",
    );
});

const usage = () => app.usageSnapshot().providers.find((each) => each.id === "echo");
const left = () => usage()?.windows.map(({ label, left, state }) => [label, left, state]);

test("the Usage panel has the limits of the provider's account, asked for and as an answer tells them", async () => {
    const resetAt = Date.now() + 9e7;

    assert.equal(usage()?.refreshable, undefined, "not known yet");
    account.limits = true;
    assert.equal(usage()?.refreshable, true);

    account.left = [
        { minutes: 300, used: 12.4 },
        { minutes: 10_080, used: 90, resetAt },
        { minutes: 10_080, used: 100, resetAt, model: "Opus" },
        { minutes: 10_080, used: 20, resetAt: Date.now() - 1, model: "haiku" },
        { minutes: 0, used: 1 },
        { minutes: 60, used: Number.NaN },
    ];
    noted.length = 0;
    assert.deepEqual((await app.refreshUsage("echo")).refreshed, ["echo"]);
    assert.deepEqual(left(), [
        ["5-hour window", 88, "ok"],
        ["Weekly window", 10, "low"],
        ["Weekly window (Opus)", 0, "limited"],
        ["Weekly window (Haiku)", 80, "ok"],
    ]);
    assert.equal(usage()?.windows[1]?.resetAt, resetAt);
    assert.equal(usage()?.windows[2]?.model, "opus");
    assert((await app.refreshUsage("echo")).cooldownMs > 50_000);
    assert.deepEqual(noted, ["v1 usage"], "once a minute at most");

    // An answer names the limits that all models share: the one of Opus alone holds until its reset.
    account.report!([{ minutes: 10_080, used: 91, reached: true }]);
    assert.deepEqual(left(), [
        ["Weekly window", 9, "limited"],
        ["Weekly window (Opus)", 0, "limited"],
    ]);

    // It cannot say, or does not do as it should: what was known stays.
    const known = left();

    for (const answer of [[], undefined]) {
        account.left = answer;
        app.usageRefresher.forget("echo");
        assert.deepEqual((await app.refreshUsage("echo")).failed, ["echo"]);
        assert.deepEqual(left(), known);
    }

    // A key that is billed by use, say, while the provider is still asked and never says anything.
    account.left = new Promise(() => {});
    app.usageRefresher.forget("echo");
    const asking = app.refreshUsage("echo");

    await until(() => noted.length === 4, "the question");
    account.limits = false;
    await app.providers.checkAll(10_000);
    assert.deepEqual((await asking).failed, ["echo"]);
    account.report!([{ minutes: 300, used: 1 }]);
    assert.deepEqual([usage()?.refreshable, left()], [undefined, []]);
});

test("a request says which conversation it is from, and only while that works", async () => {
    const id = await echoSession();

    await say(app, id, "hello");
    assert.equal(await lastText(id), "v1: hello");
    assert.deepEqual(seen.place, {
        conversationId: Number(id),
        session: Number(id),
        folder: work,
        running: true,
    });
    assert.equal(await app.modelProviders.place("not-a-session"), undefined);
});

test("an edit goes live in the open session: the answer on its way ends first, and the next is the new version's", async () => {
    const id = await echoSession();

    let go = () => {};

    hold = new Promise((resolve) => {
        go = resolve;
    });
    noted.length = 0;
    const first = say(app, id, "during");

    await until(() => noted.includes("v1 asked"), "the request");
    write("v2");
    await app.loader.apply(file);
    assert.equal(row()!.name, "Echo v2");
    await until(() => noted.includes("v1 closed: removed"), "the old version to hear of its end");
    hold = undefined;
    go();
    await first;
    assert.equal(await lastText(id), "v1: during");
    await say(app, id, "after");
    assert.equal(await lastText(id), "v2: after");

    // A version that registers and then fails leaves the one before in force, and is told to end.
    write("v3", 'throw new Error("broken");');
    await assert.rejects(app.loader.apply(file), /broken/);
    await until(() => noted.includes("v3 closed: removed"), "the broken version to end");
    assert.equal(row()!.name, "Echo v2");
    await say(app, id, "still");
    assert.equal(await lastText(id), "v2: still");
    assert.equal(noted.includes("v2 closed: removed"), false);
});

test("off takes the provider out, and a server stop ends it only once work is stored", async () => {
    write("v4");
    await app.loader.apply(file);
    await app.setExtensionEnabled(owner(app), file, false);
    assert.equal(row(), undefined);
    await until(() => noted.includes("v4 closed: removed"), "its end");

    await app.setExtensionEnabled(owner(app), file, true);
    await app.providers.checkAll(10_000);
    noted.length = 0;
    const id = await echoSession();

    hold = new Promise(() => {});
    await app.commands.submit(id, owner(app), { text: "cut off", requestId: crypto.randomUUID() });
    await until(() => noted.includes("v4 asked"), "the request");
    await app.close();
    assert.deepEqual(noted, ["v4 asked", "v4 stopped", "v4 closed: stop"]);

    // The work goes on after the restart, with the provider's model there from the start.
    hold = undefined;
    app = await openApp(scriptedModel(), dataDir);
    await until(
        async () => (await lastText(id)) === "v4: cut off",
        "the run to go on after the restart",
    );
});
