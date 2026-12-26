// Provider usage: what a response's limit headers say, kept in memory for each provider, and who may see it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
    type Api,
    createAssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { LimitGate, noWait } from "../src/server/limit-gate.ts";
import { responseFacts } from "../src/server/limits.ts";
import {
    canRefreshUsage,
    extractJwtAccountId,
    isUsableUsageToken,
    parseAnthropicUsage,
    parseCodexUsage,
    parseDeepSeekUsage,
    parseGrokUsage,
    parseMiniMaxUsage,
    parseOpenCodeGoUsage,
    parseUsage,
    parseZaiUsage,
    UsageRefresher,
    UsageStore,
    windowName,
} from "../src/server/usage.ts";
import {
    type App,
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    scriptedModel,
    oldProfile,
} from "./helpers.ts";

const AT = 1_800_000_000_000;
const facts = (headers: Record<string, string>, status = 200) => ({ status, headers });

test("Anthropic's subscription: 5-hour and weekly windows from utilization, status, and reset", () => {
    const windows = parseUsage(
        facts({
            "anthropic-ratelimit-unified-5h-utilization": "0.32",
            "anthropic-ratelimit-unified-5h-status": "allowed",
            "anthropic-ratelimit-unified-5h-reset": String((AT + 7_200_000) / 1000),
            "anthropic-ratelimit-unified-7d-utilization": "0.91",
            "anthropic-ratelimit-unified-7d-status": "allowed_warning",
            "anthropic-ratelimit-unified-7d-reset": String((AT + 3 * 86_400_000) / 1000),
            "anthropic-ratelimit-unified-status": "allowed",
        }),
        AT,
    );

    assert.deepEqual(
        windows.map((window) => [window.id, window.tag, window.label, window.left, window.state]),
        [
            ["5h", "5h", "5-hour window", 68, "ok"],
            ["7d", "7d", "Weekly window", 9, "low"],
        ],
    );
    assert.equal(windows[0]?.resetAt, AT + 7_200_000);
    assert.equal(windows[1]?.resetAt, AT + 3 * 86_400_000);
});

test("Anthropic's subscription: a rejected window is limited, with or without a number", () => {
    const [rejected] = parseUsage(
        facts(
            {
                "anthropic-ratelimit-unified-5h-status": "rejected",
                "anthropic-ratelimit-unified-5h-reset": String((AT + 60_000) / 1000),
            },
            429,
        ),
        AT,
    );

    assert.equal(rejected?.state, "limited");
    assert.equal(rejected?.left, 0);

    const [full] = parseUsage(facts({ "anthropic-ratelimit-unified-7d-utilization": "1" }), AT);

    assert.equal(full?.left, 0);
    assert.equal(full?.state, "limited");

    const [remaining] = parseUsage(
        facts({ "anthropic-ratelimit-unified-5h-remaining": "0.4" }),
        AT,
    );

    assert.equal(remaining?.left, 40);
});

test("Codex: the primary and secondary windows, named by their length", () => {
    const windows = parseUsage(
        facts({
            "x-codex-primary-used-percent": "100",
            "x-codex-primary-window-minutes": "300",
            "x-codex-primary-reset-after-seconds": "4320",
            "x-codex-secondary-used-percent": "48.4",
            "x-codex-secondary-window-minutes": "10080",
            "x-codex-secondary-reset-at": String((AT + 86_400_000) / 1000),
        }),
        AT,
    );

    assert.deepEqual(
        windows.map((window) => [window.id, window.tag, window.label, window.left, window.state]),
        [
            ["primary", "5h", "5-hour window", 0, "limited"],
            ["secondary", "7d", "Weekly window", 52, "ok"],
        ],
    );
    assert.equal(windows[0]?.resetAt, AT + 4_320_000, "reset-after counts from the response");
    assert.equal(windows[1]?.resetAt, AT + 86_400_000);

    const [unnamed] = parseUsage(facts({ "x-codex-primary-used-percent": "10" }), AT);

    assert.equal(unnamed?.label, "Primary window");
    assert.equal(unnamed?.tag, "");
    assert.equal(unnamed?.resetAt, undefined);
});

test("window names from minutes", () => {
    assert.deepEqual(windowName(300), { tag: "5h", label: "5-hour window" });
    assert.deepEqual(windowName(10_080), { tag: "7d", label: "Weekly window" });
    assert.deepEqual(windowName(1440), { tag: "1d", label: "Daily window" });
    assert.deepEqual(windowName(43_200), { tag: "30d", label: "30-day window" });
    assert.deepEqual(windowName(90), { tag: "90m", label: "90-minute window" });
});

test("API keys: x-ratelimit requests and tokens, with durations", () => {
    const windows = parseUsage(
        facts({
            "x-ratelimit-limit-requests": "500",
            "x-ratelimit-remaining-requests": "410",
            "x-ratelimit-reset-requests": "1s",
            "x-ratelimit-limit-tokens": "2000000",
            "x-ratelimit-remaining-tokens": "180000",
            "x-ratelimit-reset-tokens": "6m0s",
        }),
        AT,
    );

    assert.deepEqual(
        windows.map((window) => [window.label, window.left, window.state, window.detail]),
        [
            ["Requests per minute", 82, "ok", "410 of 500 left"],
            ["Tokens", 9, "low", "180k of 2M left"],
        ],
    );
    assert.equal(windows[0]?.resetAt, AT + 1000);
    assert.equal(windows[1]?.resetAt, AT + 360_000);
});

test("API keys: Anthropic's requests and tokens, and a single plain limit", () => {
    const windows = parseUsage(
        facts({
            "anthropic-ratelimit-requests-limit": "50",
            "anthropic-ratelimit-requests-remaining": "0",
            "anthropic-ratelimit-requests-reset": new Date(AT + 30_000).toISOString(),
            "anthropic-ratelimit-tokens-limit": "40000",
            "anthropic-ratelimit-tokens-remaining": "39000",
            "anthropic-ratelimit-tokens-reset": new Date(AT + 30_000).toISOString(),
        }),
        AT,
    );

    assert.deepEqual(
        windows.map((window) => [window.id, window.label, window.left, window.state]),
        [
            ["requests", "Requests per minute", 0, "limited"],
            ["tokens", "Tokens per minute", 98, "ok"],
        ],
    );
    assert.equal(windows[0]?.resetAt, AT + 30_000);

    const [plain] = parseUsage(
        facts({
            "x-ratelimit-limit": "1000",
            "x-ratelimit-remaining": "999",
            "x-ratelimit-reset": String(AT + 3_600_000),
        }),
        AT,
    );

    assert.equal(plain?.left, 100);
    assert.equal(plain?.resetAt, AT + 3_600_000);
});

test("a window is limited only when it is exhausted, not when its percent rounds to 0", () => {
    const one = (headers: Record<string, string>) => parseUsage(facts(headers), AT)[0];
    const shape = (window: ReturnType<typeof one>) => [window?.left, window?.tiny, window?.state];

    // Anthropic's subscription: 0.997 used is 0.3 left (shown 0, not none); 1 used is none.
    assert.deepEqual(shape(one({ "anthropic-ratelimit-unified-5h-utilization": "0.997" })), [
        0,
        true,
        "low",
    ]);
    assert.deepEqual(shape(one({ "anthropic-ratelimit-unified-5h-utilization": "1" })), [
        0,
        undefined,
        "limited",
    ]);
    assert.deepEqual(shape(one({ "anthropic-ratelimit-unified-5h-remaining": "0.004" })), [
        0,
        true,
        "low",
    ]);
    assert.deepEqual(shape(one({ "anthropic-ratelimit-unified-5h-remaining": "0" })), [
        0,
        undefined,
        "limited",
    ]);
    assert.deepEqual(shape(one({ "anthropic-ratelimit-unified-5h-status": "rejected" })), [
        0,
        undefined,
        "limited",
    ]);

    // ChatGPT's sign-in: 99.6 used is 0.4 left; 100 used is none.
    assert.deepEqual(shape(one({ "x-codex-primary-used-percent": "99.6" })), [0, true, "low"]);
    assert.deepEqual(shape(one({ "x-codex-primary-used-percent": "100" })), [
        0,
        undefined,
        "limited",
    ]);
    assert.deepEqual(shape(one({ "x-codex-primary-used-percent": "100.4" })), [
        0,
        undefined,
        "limited",
    ]);

    // Counted limits: 9,000 of 2,000,000 tokens left is 0.45 percent, with a countdown nowhere.
    const tokens = (remaining: string) =>
        one({
            "x-ratelimit-limit-tokens": "2000000",
            "x-ratelimit-remaining-tokens": remaining,
            "x-ratelimit-reset-tokens": "6m0s",
        });

    assert.deepEqual(shape(tokens("9000")), [0, true, "low"]);
    assert.equal(tokens("9000")?.detail, "9,000 of 2M left");
    assert.deepEqual(shape(tokens("1")), [0, true, "low"]);
    assert.deepEqual(shape(tokens("0")), [0, undefined, "limited"]);
    assert.deepEqual(shape(tokens("10000")), [1, undefined, "low"]);

    const anthropic = (remaining: string) =>
        one({
            "anthropic-ratelimit-requests-limit": "1000",
            "anthropic-ratelimit-requests-remaining": remaining,
            "anthropic-ratelimit-requests-reset": new Date(AT + 30_000).toISOString(),
        });

    assert.deepEqual(shape(anthropic("4")), [0, true, "low"]);
    assert.deepEqual(shape(anthropic("0")), [0, undefined, "limited"]);

    const plain = (remaining: string) =>
        one({
            "x-ratelimit-limit": "1000",
            "x-ratelimit-remaining": remaining,
            "x-ratelimit-reset": "60",
        });

    assert.deepEqual(shape(plain("4")), [0, true, "low"]);
    assert.deepEqual(shape(plain("0")), [0, undefined, "limited"]);
});

test("a refusal that only says how long to wait is a limited window", () => {
    const [window] = parseUsage(facts({ "retry-after": "90" }, 429), AT);

    assert.equal(window?.state, "limited");
    assert.equal(window?.resetAt, AT + 90_000);
    assert.deepEqual(parseUsage(facts({ "retry-after": "90" }, 200), AT), []);
});

test("missing and malformed values make no window, and no window is wrong", () => {
    assert.deepEqual(parseUsage(facts({}), AT), []);
    assert.deepEqual(
        parseUsage(
            facts({
                "anthropic-ratelimit-unified-5h-utilization": "lots",
                "anthropic-ratelimit-unified-7d-utilization": "",
                "x-codex-primary-used-percent": "NaN",
                "x-codex-secondary-used-percent": "-5",
                "x-ratelimit-limit-requests": "abc",
                "x-ratelimit-remaining-requests": "abc",
                "x-ratelimit-limit-tokens": "100",
                "x-ratelimit-remaining-tokens": "-1",
                "x-ratelimit-limit": "0",
                "x-ratelimit-remaining": "0",
            }),
            AT,
        ),
        [],
    );

    // A number with no time, a time that is not one, and a percent past the ends.
    const [window, other] = parseUsage(
        facts({
            "x-codex-primary-used-percent": "140",
            "x-codex-primary-reset-at": "tomorrow-ish",
            "x-codex-secondary-used-percent": "-0",
            "x-codex-secondary-reset-after-seconds": "soon",
        }),
        AT,
    );

    assert.equal(window?.left, 0);
    assert.equal(window?.resetAt, undefined);
    assert.equal(other?.left, 100);
    assert.equal(other?.resetAt, undefined);
});

test("the store keeps the newest windows, no header and no secret", () => {
    let changed = 0;
    const store = new UsageStore({ now: () => AT, changed: () => changed++ });
    const secret = "test-credential-not-a-key";
    const headers = {
        "anthropic-ratelimit-unified-5h-utilization": "0.5",
        "anthropic-ratelimit-unified-5h-reset": String(AT / 1000 + 100),
        authorization: `Bearer ${secret}`,
        "x-api-key": secret,
        cookie: `session=${secret}`,
        "anthropic-organization-id": "org-private-1234",
        "x-ratelimit-note": secret,
    };
    // The gate's own filter first, as a real response goes through it.
    const kept = responseFacts(200, {
        forEach: (each) => {
            for (const [name, value] of Object.entries(headers)) {
                each(value, name);
            }
        },
    });

    store.record("anthropic", kept);
    store.record("anthropic", facts(headers));

    const view = store.view({ id: "anthropic", name: "Anthropic", kind: "subscription" });

    assert.equal(view.status, "reported");
    assert.equal(view.asOf, AT);
    assert.equal(view.windows[0]?.left, 50);
    assert.equal(JSON.stringify(view).includes(secret), false);
    assert.equal(JSON.stringify(view).includes("org-private"), false);
    assert.equal(changed, 1, "the same numbers again are no change");

    store.record(
        "anthropic",
        facts({ "anthropic-ratelimit-unified-5h-utilization": "0.6" }),
        AT + 5,
    );
    assert.equal(
        store.view({ id: "anthropic", name: "A", kind: "subscription" }).windows[0]?.left,
        40,
    );
    assert.equal(changed, 2);
});

test("a provider with no response has no data; one that sends no usage does not report it", () => {
    const store = new UsageStore({ now: () => AT, changed: () => {} });
    const named = (id: string) => ({ id, name: id, kind: "key" as const });

    assert.equal(store.view(named("google")).status, "no-data");

    store.record("google", facts({ "content-type": "application/json" }));
    assert.equal(store.view(named("google")).status, "not-reported");
    assert.equal(store.view(named("google")).asOf, undefined);

    // A server error says nothing about usage, and never makes a silent provider of one that has none yet.
    store.record("ollama", facts({}, 503));
    assert.equal(store.view(named("ollama")).status, "no-data");

    // Numbers that came once stay when a later response has none (an error, say).
    store.record("openai", facts({ "x-codex-primary-used-percent": "10" }));
    store.record("openai", facts({}, 500));
    store.record("openai", facts({}, 200));
    assert.equal(store.view(named("openai")).status, "reported");
    assert.equal(store.view(named("openai")).windows[0]?.left, 90);

    // A sign-in or sign-out: the numbers were another account's.
    store.forget("openai");
    assert.equal(store.view(named("openai")).status, "no-data");
});

/** A model runtime whose request goes through `options.fetch`, as the adapters' do, once: its response is `respond`. */
function runtime() {
    return {
        streamSimple(m: Model<Api>, _context: unknown, options?: SimpleStreamOptions) {
            const stream = createAssistantMessageEventStream();

            queueMicrotask(async () => {
                const response = await options!.fetch!("https://provider.example/v1");
                const failed = response.status >= 400;
                const message = {
                    ...{ role: "assistant", api: "anthropic-messages", provider: m.provider },
                    ...{ model: m.id, usage: { input: 0, output: 0, cacheRead: 0 } },
                    ...{
                        timestamp: Date.now(),
                        content: failed ? [] : [{ type: "text", text: "ok" }],
                    },
                    ...(failed
                        ? { stopReason: "error", errorMessage: "400 bad" }
                        : { stopReason: "stop" }),
                } as never;

                stream.push(
                    failed
                        ? { type: "error", reason: "error", error: message }
                        : { type: "done", reason: "stop", message },
                );
                stream.end(message);
            });

            return stream;
        },
    };
}

test("the limit gate tells every response's headers, waiting or not, and a failure there does not stop the request", async () => {
    const seen: { provider: string; status: number; headers: Record<string, string> }[] = [];
    const models = runtime();
    const reply = async () =>
        new Response("{}", {
            status: 200,
            headers: {
                "anthropic-ratelimit-unified-5h-utilization": "0.25",
                authorization: "Bearer nope",
                "content-type": "application/json",
            },
        });
    let hours = 6;
    const gate = new LimitGate({
        hours: () => hours,
        epoch: () => 0,
        conversationOf: () => undefined,
        changed: () => {},
        log: () => {},
        seen: (provider, each) => {
            seen.push({ provider, ...each });

            if (seen.length === 4) {
                throw new Error("a bug in the listener");
            }
        },
    });
    const model = {
        id: "m",
        provider: "anthropic",
        api: "anthropic-messages",
    } as unknown as Model<Api>;
    const ask = (options?: SimpleStreamOptions) =>
        models.streamSimple(model, {} as never, { fetch: reply, ...options }).result();

    gate.install(models);

    assert.equal((await ask()).stopReason, "stop");
    assert.equal((await ask(noWait({}))).stopReason, "stop");
    hours = 0;
    assert.equal((await ask()).stopReason, "stop");
    assert.equal(
        (await ask()).stopReason,
        "stop",
        "a listener that throws never fails the request",
    );
    gate.close();

    assert.equal(seen.length, 4);
    assert.deepEqual(
        seen.map((each) => each.provider),
        ["anthropic", "anthropic", "anthropic", "anthropic"],
    );
    assert.deepEqual(seen[0]?.headers, { "anthropic-ratelimit-unified-5h-utilization": "0.25" });
});

test("the limit gate tells a refusal's headers too", async () => {
    const seen: number[] = [];
    const models = runtime();
    const gate = new LimitGate({
        hours: () => 0,
        epoch: () => 0,
        conversationOf: () => undefined,
        changed: () => {},
        log: () => {},
        seen: (_provider, each) => seen.push(each.status),
    });

    gate.install(models);
    await models
        .streamSimple({ id: "m", provider: "p", api: "anthropic-messages" } as never, {} as never, {
            fetch: async () =>
                new Response("{}", { status: 400, headers: { "x-ratelimit-limit": "10" } }),
        })
        .result();
    gate.close();
    assert.deepEqual(seen, [400]);
});

// ─── Who sees it ─────────────────────────────────────────────────────────────

const faux = scriptedModel(() => fauxAssistantMessage([fauxText("ok")]));
let app: App;

before(async () => {
    app = await openApp(faux);
});

after(async () => {
    await app.close();
    cleanUp();
});

test("the owner gets usage with each connected provider; a guest, a viewer, and a one-session guest get none", async () => {
    const id = await newSession(app);
    const ownerTab = fakeTab(undefined, owner(app));
    const guest = fakeTab(undefined, app.config.addUser("Gus", "guest").user);
    const viewer = fakeTab(undefined, app.config.addUser("Vee", "viewer").user);
    const scoped = fakeTab(undefined, app.config.addUser("Sam", "guest", [String(id)]).user);
    const tabs = [ownerTab, guest, viewer, scoped];

    for (const tab of tabs) {
        await app.attach(tab.client);
    }

    const first = ownerTab.last("usage") as
        { providers: { id: string; status: string }[] } | undefined;

    assert.ok(first, "the owner's tab got usage on connecting");
    assert.ok(first.providers.length > 0, "the connected providers are listed");
    assert.ok(first.providers.every((provider) => provider.status === "no-data"));

    // A response comes: the owner's tabs hear it, throttled, and nobody else does.
    const provider = first.providers[0]!.id;

    app.usage.record(
        provider,
        facts({
            "anthropic-ratelimit-unified-5h-utilization": "0.4",
            "anthropic-ratelimit-unified-5h-reset": String(Date.now() / 1000 + 600),
        }),
    );

    const heard = () =>
        ownerTab.events.filter((event) => event.event === "usage").map((event) => event.data);

    for (let i = 0; i < 100 && heard().length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const latest = heard().at(-1) as {
        providers: { id: string; status: string; windows: { left: number }[] }[];
    };
    const mine = latest.providers.find((each) => each.id === provider);

    assert.equal(mine?.status, "reported");
    assert.equal(mine?.windows[0]?.left, 60);

    for (const tab of [guest, viewer, scoped]) {
        assert.equal(
            tab.events.some((event) => event.event === "usage"),
            false,
        );
        assert.equal(app.usageFor(tab.client.user), undefined);
    }

    for (const tab of tabs) {
        app.detach(tab.client);
    }
});

test("only the owner reads GET /api/usage", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/usage`;
    const guest = app.config.addUser("Gil", "guest");
    const viewer = app.config.addUser("Vic", "viewer");
    const scoped = app.config.addUser("Sue", "guest", ["1"]);

    try {
        assert.equal((await fetch(url)).status, 401);

        for (const person of [guest, viewer, scoped]) {
            const response = await fetch(url, {
                headers: { authorization: `Bearer ${person.token}` },
            });

            assert.equal(response.status, 403);
        }

        const response = await fetch(url, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });

        assert.equal(response.status, 200);
        assert.ok(Array.isArray(((await response.json()) as { providers: unknown }).providers));
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test("the limit gate marks its provider held in the owner's usage, and a request's own wait does not", (t) => {
    const [first] = app.usageSnapshot().providers;

    assert.ok(first);
    assert.equal(first.held, undefined);

    const wait = (scope: string, until: number, resetAt?: number) => ({
        ...{ key: "k", provider: first.id, kind: "reset", since: 0, tries: 1, probing: false },
        ...{ scope, until, reason: "the provider's usage limit" },
        ...(resetAt === undefined ? {} : { resetAt }),
    });

    t.mock.method(
        app.limits,
        "gates",
        () => [wait("request", 5), wait("account", 1000, 2000)] as never,
    );
    assert.deepEqual(app.usageSnapshot().providers.find((each) => each.id === first.id)?.held, {
        until: 2000,
        reason: "the provider's usage limit",
    });

    t.mock.method(app.limits, "gates", () => [wait("request", 5)] as never);
    assert.equal(
        app.usageSnapshot().providers.find((each) => each.id === first.id)?.held,
        undefined,
    );
});

test("a model's own limit is a hold of that model, not of the provider", (t) => {
    const [first] = app.usageSnapshot().providers;

    assert.ok(first);

    const gate = (scope: string, until: number, modelId?: string, resetAt?: number) => ({
        ...{ key: `k-${scope}-${modelId}`, provider: first.id, kind: "reset", since: 0, tries: 1 },
        ...{ probing: false, scope, until, reason: `${scope} limit` },
        ...(modelId === undefined ? {} : { modelId }),
        ...(resetAt === undefined ? {} : { resetAt }),
    });
    const mine = () => app.usageSnapshot().providers.find((each) => each.id === first.id);

    t.mock.method(app.limits, "gates", () => [gate("model", 1000, "claude-fable", 2000)] as never);
    assert.equal(mine()?.held, undefined, "one model's limit does not hold the provider");
    assert.deepEqual(mine()?.modelHolds, [
        { modelId: "claude-fable", until: 2000, reason: "model limit" },
    ]);

    // Both at once, and two gates of one model: the account's stays `held`, the later one counts for the model.
    t.mock.method(
        app.limits,
        "gates",
        () =>
            [
                gate("account", 3000),
                gate("model", 1000, "claude-fable"),
                gate("model", 1500, "claude-fable"),
                gate("model", 500, "other"),
            ] as never,
    );
    assert.deepEqual(mine()?.held, { until: 3000, reason: "account limit" });
    assert.deepEqual(
        mine()?.modelHolds?.map((hold) => [hold.modelId, hold.until]),
        [
            ["claude-fable", 1500],
            ["other", 500],
        ],
    );

    t.mock.method(app.limits, "gates", () => [] as never);
    assert.equal(mine()?.modelHolds, undefined);
});

test("web/usage.js: tightest window, provider states, sorting, holds, and open windows without left", async () => {
    type Fn = (...args: any[]) => any;
    const {
        agoWords,
        hoursMinutes,
        inWords,
        modelHoldWords,
        providerView,
        sortProviders,
        summary,
        tightestWindow,
        usedShare,
    } = (await import(new URL("../web/usage.js", import.meta.url).href)) as {
        [
            name in
                | "agoWords"
                | "hoursMinutes"
                | "inWords"
                | "modelHoldWords"
                | "providerView"
                | "sortProviders"
                | "summary"
                | "tightestWindow"
                | "usedShare"
        ]: Fn;
    };
    const NOW = 1_800_000_000_000;
    const MIN = 60_000;
    const win = (
        id: string,
        left: number | undefined,
        state: string,
        resetIn?: number,
        tag = id,
    ) => ({
        ...{ id, tag, label: `${id} window`, state },
        ...(left === undefined ? {} : { left }),
        ...(resetIn === undefined ? {} : { resetAt: NOW + resetIn }),
    });
    const prov = (name: string, windows: unknown[], extra: Record<string, unknown> = {}) => ({
        ...{
            id: name.toLowerCase(),
            name,
            kind: "key",
            status: "reported",
            asOf: NOW - MIN,
            windows,
        },
        ...extra,
    });

    const five = win("5h", 68, "ok", 120 * MIN);
    const week = win("7d", 41, "ok", 3000 * MIN);

    assert.equal(tightestWindow(prov("A", [five, week]), NOW)?.id, "7d");
    assert.equal(tightestWindow(prov("A", [win("5h", 10, "low", -MIN), week]), NOW)?.id, "7d");
    assert.equal(
        tightestWindow(
            prov("A", [win("5h", 0, "limited", 60 * MIN), win("7d", 0, "limited", 600 * MIN)]),
            NOW,
        )?.id,
        "7d",
    );
    assert.equal(tightestWindow(prov("A", [win("5h", 10, "low", -MIN)]), NOW), null);

    const view = (p: ReturnType<typeof prov>) => providerView(p, NOW);

    assert.equal(view(prov("A", [win("5h", 68, "ok", MIN)])).state, "ok");
    assert.equal(view(prov("A", [win("5h", 9, "low", MIN)])).state, "low");
    assert.equal(view(prov("A", [win("5h", 0, "limited", 72 * MIN)])).state, "limited");
    assert.equal(view(prov("A", [win("5h", 50, "ok", -MIN)])).state, "reset");
    assert.equal(view(prov("A", [], { status: "no-data" })).state, "no-data");
    assert.equal(view(prov("A", [], { status: "not-reported" })).state, "not-reported");

    const openNoLeft = win("5h", undefined, "ok", MIN);

    assert.equal(usedShare(openNoLeft), undefined);
    assert.equal(summary(view(prov("A", [openNoLeft])), NOW), null);

    const views = [
        prov("Zed", [win("r", 90, "ok", MIN)]),
        prov("Beta", [win("r", 34, "ok", MIN)]),
        prov("Gamma", [win("r", 0, "limited", 300 * MIN)]),
        prov("Delta", [win("r", 9, "low", MIN)]),
        prov("Alpha", [win("r", 0, "limited", 60 * MIN)]),
        prov("Eps", [win("r", 34, "ok", MIN)]),
        prov("Old", [win("r", 20, "ok", -MIN)]),
    ].map((each) => providerView(each, NOW));

    assert.deepEqual(
        sortProviders(views).map((each: { provider: { name: string } }) => each.provider.name),
        ["Alpha", "Gamma", "Delta", "Beta", "Eps", "Zed", "Old"],
    );

    assert.equal(hoursMinutes(72 * MIN + 30_000), "1:13");
    assert.equal(inWords(125 * MIN), "2 h 5 min");
    assert.equal(agoWords(2000), "just now");
    assert.equal(
        summary(view(prov("Anthropic", [win("7d", 41, "ok", 3000 * MIN)])), NOW)?.text,
        "7d 59% used",
    );
    assert.equal(
        summary(view(prov("OpenAI", [win("5h", 0, "limited", 72 * MIN)])), NOW)?.text,
        "Limited 1:12",
    );

    const modelHolds = [{ modelId: "claude-fable", until: NOW + 72 * MIN, reason: "y" }];
    const reported = prov("Anthropic", [win("5h", 68, "ok", 120 * MIN)], { modelHolds });

    assert.equal(providerView(reported, NOW, "claude-sonnet").state, "ok");
    assert.deepEqual(modelHoldWords(providerView(reported, NOW, "claude-sonnet"), NOW), [
        "claude-fable limited · 1:12",
    ]);
    assert.equal(providerView(reported, NOW, "claude-fable").state, "limited");

    const tiny = { ...win("tokens", 0, "low", 6 * MIN, "tok"), tiny: true };

    assert.equal(summary(view(prov("A", [tiny])), NOW)?.text, "tok >99% used");
});

test("on-demand subscription parsers read Anthropic and Codex usage JSON bodies", () => {
    const resetFive = new Date(AT + 2 * 3_600_000).toISOString();
    const resetSeven = new Date(AT + 5 * 86_400_000).toISOString();
    const anthropic = parseAnthropicUsage({
        five_hour: { utilization: 37.0, resets_at: resetFive },
        seven_day: { utilization: 92.4, resets_at: resetSeven },
        seven_day_sonnet: { utilization: 100, resets_at: resetSeven },
        seven_day_opus: null,
    });

    assert.equal(anthropic.length, 3);
    assert.deepEqual(
        anthropic.map((each) => [each.id, each.left, each.state]),
        [
            ["5h", 63, "ok"],
            ["7d", 8, "low"],
            ["7d_sonnet", 0, "limited"],
        ],
    );
    assert.equal(anthropic[0]?.resetAt, AT + 2 * 3_600_000);
    assert.deepEqual(parseAnthropicUsage(null), []);

    const codex = parseCodexUsage(
        {
            rate_limit: {
                allowed: true,
                limit_reached: false,
                primary_window: {
                    used_percent: 25,
                    limit_window_seconds: 18_000,
                    reset_after_seconds: 7200,
                    reset_at: Math.floor((AT + 7_200_000) / 1000),
                },
                secondary_window: {
                    used_percent: 48,
                    limit_window_seconds: 604_800,
                    reset_after_seconds: 345_600,
                },
            },
        },
        AT,
    );

    assert.deepEqual(
        codex.map((each) => [each.id, each.label, each.left, each.state]),
        [
            ["5h", "5-hour window", 75, "ok"],
            ["7d", "Weekly window", 52, "ok"],
        ],
    );
    assert.equal(codex[0]?.resetAt, AT + 7_200_000);
    assert.equal(codex[1]?.resetAt, AT + 345_600_000);

    const payload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } }),
    ).toString("base64url");

    assert.equal(extractJwtAccountId(`hdr.${payload}.sig`), "acct_123");
    assert.equal(extractJwtAccountId("not-a-jwt"), undefined);
    assert.equal(canRefreshUsage("anthropic", "subscription"), true);
    assert.equal(canRefreshUsage("anthropic", "key"), false);
    assert.equal(canRefreshUsage("openai-codex", "subscription"), true);
    assert.equal(canRefreshUsage("openai-codex", "key"), false);
    assert.equal(canRefreshUsage("opencode-go", "key"), true);
    assert.equal(canRefreshUsage("opencode-go", "subscription"), true);
    assert.equal(canRefreshUsage("xai", "subscription"), true);
    assert.equal(canRefreshUsage("xai", "key"), false);
    assert.equal(canRefreshUsage("zai", "key"), true);
    assert.equal(canRefreshUsage("zai", "subscription"), true);
    assert.equal(canRefreshUsage("minimax", "key"), true);
    assert.equal(canRefreshUsage("minimax", "subscription"), true);
    assert.equal(canRefreshUsage("deepseek", "key"), true);
    assert.equal(canRefreshUsage("deepseek", "subscription"), true);
    assert.equal(canRefreshUsage("openai", "subscription"), false);
    assert.equal(canRefreshUsage("openai", "key"), false);
    assert.equal(canRefreshUsage("faux", "subscription"), false);

    assert.equal(isUsableUsageToken("minimax", "sk-api-paygo"), false);
    assert.equal(isUsableUsageToken("minimax", "  sk-api-paygo "), false);
    assert.equal(isUsableUsageToken("minimax", "sk-cp-coding-plan"), true);
    assert.equal(isUsableUsageToken("minimax", ""), false);
    assert.equal(isUsableUsageToken("zai", "sk-api-ok-for-zai"), true);
});

test("parseOpenCodeGoUsage parses rolling, weekly, and monthly windows and rejects bad shapes", () => {
    const reset5h = new Date(AT + 3 * 3_600_000).toISOString();
    const reset7d = new Date(AT + 4 * 86_400_000).toISOString();
    const reset30d = new Date(AT + 18 * 86_400_000).toISOString();
    const windows = parseOpenCodeGoUsage({
        usage: {
            rolling: { percent: 24.6, resetsAt: reset5h, status: "ok" },
            weekly: { percent: 99.6, resetsAt: reset7d, status: "ok" },
            monthly: { percent: 120, resetsAt: reset30d, status: "exceeded" },
        },
    });

    assert.deepEqual(
        windows.map((each) => [each.id, each.tag, each.label, each.left, each.tiny, each.state]),
        [
            ["5h", "5h", "5-hour window", 75, undefined, "ok"],
            ["7d", "7d", "Weekly window", 0, true, "low"],
            ["30d", "30d", "Monthly window", 0, undefined, "limited"],
        ],
    );
    assert.equal(windows[0]?.resetAt, AT + 3 * 3_600_000);
    assert.equal(windows[1]?.resetAt, AT + 4 * 86_400_000);
    assert.equal(windows[2]?.resetAt, AT + 18 * 86_400_000);

    // Status "exceeded" marks the window limited even under 100% used, or with no percent.
    const partial = parseOpenCodeGoUsage({
        usage: {
            rolling: { percent: 88, resetsAt: Math.floor((AT + 600_000) / 1000), status: "ok" },
            weekly: null,
            monthly: { status: "exceeded", resetsAt: reset30d },
        },
    });

    assert.deepEqual(
        partial.map((each) => [each.id, each.left, each.state]),
        [
            ["5h", 12, "low"],
            ["30d", 0, "limited"],
        ],
    );
    assert.equal(partial[0]?.resetAt, AT + 600_000);

    // Missing windows, negative/non-numeric percents, and unknown/empty shapes return [].
    assert.deepEqual(parseOpenCodeGoUsage(null), []);
    assert.deepEqual(parseOpenCodeGoUsage([]), []);
    assert.deepEqual(parseOpenCodeGoUsage({}), []);
    assert.deepEqual(parseOpenCodeGoUsage({ usage: null }), []);
    assert.deepEqual(parseOpenCodeGoUsage({ usage: {} }), []);
    assert.deepEqual(
        parseOpenCodeGoUsage({
            usage: {
                rolling: { percent: -1, status: "ok" },
                weekly: { percent: "50", status: "ok" },
                monthly: { percent: Number.NaN, status: "ok" },
            },
        }),
        [],
    );
});

test("UsageRefresher fetches OpenCode Go, handles 401/404/bad body, and honors 429 cooldown", async () => {
    let now = AT;
    const store = new UsageStore({ now: () => now, changed: () => {} });
    const seen: {
        url: string;
        auth: string | null;
        beta: string | null;
        acct: string | null;
        redirect: RequestRedirect | undefined;
    }[] = [];
    let mode: "ok" | "bad" | "401" | "404" | "429" = "ok";

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);

        seen.push({
            url: String(input),
            auth: headers.get("authorization"),
            beta: headers.get("anthropic-beta"),
            acct: headers.get("chatgpt-account-id"),
            redirect: init?.redirect,
        });

        if (mode === "401") {
            return new Response("unauthorized", { status: 401 });
        }

        if (mode === "404") {
            return new Response("not found", { status: 404 });
        }

        if (mode === "429") {
            return new Response("slow down", { status: 429, headers: { "retry-after": "150" } });
        }

        if (mode === "bad") {
            return Response.json({ unexpected: true });
        }

        return Response.json({
            usage: {
                rolling: {
                    percent: 15,
                    resetsAt: new Date(now + 3_600_000).toISOString(),
                    status: "ok",
                },
                weekly: {
                    percent: 40,
                    resetsAt: new Date(now + 86_400_000).toISOString(),
                    status: "ok",
                },
                monthly: {
                    percent: 90,
                    resetsAt: new Date(now + 10 * 86_400_000).toISOString(),
                    status: "ok",
                },
            },
        });
    }) as typeof fetch;

    const refresher = new UsageRefresher({
        store,
        getToken: async (id) => (id === "opencode-go" ? "ocgo-key-1" : undefined),
        fetch: fakeFetch,
        now: () => now,
        cooldownMs: 60_000,
    });

    // A silent model response before refresh must not lock a refreshable provider into "not-reported".
    store.record("opencode-go", facts({}, 200), now);
    assert.equal(
        store.view({ id: "opencode-go", name: "OpenCode Go", kind: "key", refreshable: true })
            .status,
        "no-data",
    );

    const ok = await refresher.refresh(["opencode-go"]);

    assert.deepEqual(ok.refreshed, ["opencode-go"]);
    assert.deepEqual(ok.failed, []);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, "https://opencode.ai/zen/go/v1/usage");
    assert.equal(seen[0]?.auth, "Bearer ocgo-key-1");
    assert.equal(seen[0]?.beta, null);
    assert.equal(seen[0]?.acct, null);
    assert.equal(seen[0]?.redirect, "error");

    const view = store.view({
        id: "opencode-go",
        name: "OpenCode Go",
        kind: "key",
        refreshable: true,
    });

    assert.equal(view.status, "reported");
    assert.deepEqual(
        view.windows.map((each) => [each.id, each.left, each.state]),
        [
            ["5h", 85, "ok"],
            ["7d", 60, "ok"],
            ["30d", 10, "low"],
        ],
    );

    // Bad body, 401, and 404 each fail cleanly.
    for (const next of ["bad", "401", "404"] as const) {
        refresher.forget("opencode-go");
        mode = next;
        const result = await refresher.refresh(["opencode-go"]);

        assert.deepEqual(result.refreshed, []);
        assert.deepEqual(result.failed, ["opencode-go"]);
    }

    // 429 honors Retry-After cooldown.
    refresher.forget("opencode-go");
    mode = "429";
    const limited = await refresher.refresh(["opencode-go"]);

    assert.deepEqual(limited.failed, ["opencode-go"]);
    const callsBefore = seen.length;

    now += 50_000;
    const cooled = await refresher.refresh(["opencode-go"]);

    assert.equal(seen.length, callsBefore);
    assert.equal(cooled.cooldownMs, 100_000);
});

test("PocketApp snapshot, getToken, and POST /api/usage/refresh support OpenCode Go API key while keeping OAuth gate for others", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-ocgo-"));
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    const workDir = join(dir, "work");
    const calls: { url: string; auth: string | null }[] = [];

    const { mkdirSync } = await import("node:fs");
    const { createServer } = await import("node:http");
    const { PocketApp } = await import("../src/server/app.ts");
    const { createHandler } = await import("../src/server/http.ts");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    await oldProfile(dataDir);
    const testApp = await PocketApp.open({
        dataDir,
        defaultCwd: workDir,
        home: homeDir,
        supervised: false,
        log: () => {},
        usageFetch: (async (input: string | URL | Request, init?: RequestInit) => {
            calls.push({
                url: String(input),
                auth: new Headers(init?.headers).get("authorization"),
            });

            return Response.json({
                usage: {
                    rolling: {
                        percent: 30,
                        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                        status: "ok",
                    },
                    weekly: {
                        percent: 50,
                        resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
                        status: "ok",
                    },
                },
            });
        }) as typeof fetch,
    });

    const server = createServer(
        createHandler({ app: testApp, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    try {
        // Configure both opencode-go and anthropic as API-key providers (not OAuth).
        t.mock.method(testApp.providers, "list", () => [
            {
                id: "opencode-go",
                name: "OpenCode Go",
                configured: true,
                source: "stored",
                label: null,
                apiKey: true,
                oauth: null,
                models: 1,
                classifiers: 0,
            },
            {
                id: "anthropic",
                name: "Anthropic",
                configured: true,
                source: "stored",
                label: null,
                apiKey: true,
                oauth: null,
                models: 1,
                classifiers: 0,
            },
        ]);
        t.mock.method(testApp.models, "isUsingOAuth", () => false);
        t.mock.method(testApp.models, "getAuth", async (providerId: string) =>
            providerId === "opencode-go"
                ? ({ auth: { apiKey: "ocgo-secret-key" } } as never)
                : providerId === "anthropic"
                  ? ({ auth: { apiKey: "sk-ant-api-key" } } as never)
                  : undefined,
        );

        const snap = testApp.usageSnapshot();
        const ocgo = snap.providers.find((each) => each.id === "opencode-go");
        const ant = snap.providers.find((each) => each.id === "anthropic");

        assert.equal(ocgo?.kind, "key");
        assert.equal(ocgo?.refreshable, true);
        assert.equal(ant?.kind, "key");
        assert.equal(ant?.refreshable, undefined);

        // Even if UsageRefresher.refresh is invoked directly for an API-key Anthropic account,
        // app.ts's getToken refuses it (OAuth-only gate preserved).
        const directAnt = await testApp.usageRefresher.refresh(["anthropic"]);

        assert.deepEqual(directAnt.refreshed, []);
        assert.deepEqual(directAnt.failed, ["anthropic"]);
        assert.equal(calls.length, 0);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const postRefresh = (payload: Record<string, unknown>, token = testApp.config.ownerToken) =>
            fetch(`${base}/api/usage/refresh`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                },
                body: JSON.stringify(payload),
            });
        const response = await postRefresh({});

        assert.equal(response.status, 200);
        const body = (await response.json()) as {
            refreshed: string[];
            failed: string[];
            providers: {
                id: string;
                status: string;
                refreshable?: true;
                windows: { id: string; left?: number }[];
            }[];
        };

        assert.deepEqual(body.refreshed, ["opencode-go"]);
        assert.deepEqual(body.failed, []);
        assert.deepEqual(calls, [
            { url: "https://opencode.ai/zen/go/v1/usage", auth: "Bearer ocgo-secret-key" },
        ]);

        const refreshedOcgo = body.providers.find((each) => each.id === "opencode-go");

        assert.equal(refreshedOcgo?.status, "reported");
        assert.equal(refreshedOcgo?.refreshable, true);
        assert.deepEqual(
            refreshedOcgo?.windows.map((each) => [each.id, each.left]),
            [
                ["5h", 70],
                ["7d", 50],
            ],
        );

        // Explicit provider refresh works for opencode-go (after forget) and ignores key-only anthropic.
        testApp.usageRefresher.forget("opencode-go");
        const targetedAnt = (await (await postRefresh({ provider: "anthropic" })).json()) as {
            refreshed: string[];
            failed: string[];
        };

        assert.deepEqual(targetedAnt.refreshed, []);
        assert.deepEqual(targetedAnt.failed, []);
        assert.equal(calls.length, 1);

        const targetedOcgo = (await (await postRefresh({ provider: "opencode-go" })).json()) as {
            refreshed: string[];
            failed: string[];
        };

        assert.deepEqual(targetedOcgo.refreshed, ["opencode-go"]);
        assert.deepEqual(targetedOcgo.failed, []);
        assert.equal(calls.length, 2);
    } finally {
        server.closeAllConnections();
        server.close();
        await testApp.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("UsageRefresher fetches on demand, deduplicates concurrent calls, enforces cooldown, and honors 429", async () => {
    let now = AT;
    let changed = 0;
    const store = new UsageStore({ now: () => now, changed: () => changed++ });
    const seen: { url: string; auth: string | null; beta: string | null; acct: string | null }[] =
        [];
    let release!: () => void;
    let firstGate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let mode: "ok" | "429" | "huge" = "ok";

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);

        seen.push({
            url: String(input),
            auth: headers.get("authorization"),
            beta: headers.get("anthropic-beta"),
            acct: headers.get("chatgpt-account-id"),
        });

        await firstGate;

        if (mode === "429") {
            return new Response("slow down", {
                status: 429,
                headers: { "retry-after": "180" },
            });
        }

        if (mode === "huge") {
            return new Response("x".repeat(70 * 1024), { status: 200 });
        }

        if (String(input).includes("anthropic")) {
            return Response.json({
                five_hour: { utilization: 40, resets_at: new Date(now + 3_600_000).toISOString() },
            });
        }

        return Response.json({
            rate_limit: {
                primary_window: { used_percent: 20, limit_window_seconds: 18_000 },
            },
        });
    }) as typeof fetch;

    const jwtPayload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_xyz" } }),
    ).toString("base64url");
    const refresher = new UsageRefresher({
        store,
        getToken: async (id) => (id === "anthropic" ? "ant-tok" : `h.${jwtPayload}.s`),
        fetch: fakeFetch,
        now: () => now,
        cooldownMs: 60_000,
    });

    // Two concurrent calls share one upstream fetch (single-flight).
    const first = refresher.refresh(["anthropic", "openai-codex"]);
    const second = refresher.refresh(["anthropic"]);

    release();
    firstGate = Promise.resolve();

    const [a, b] = await Promise.all([first, second]);

    assert.equal(seen.length, 2);
    assert.deepEqual(a.refreshed.sort(), ["anthropic", "openai-codex"]);
    assert.deepEqual(b.refreshed, ["anthropic"]);
    assert.equal(seen.find((each) => each.url.includes("anthropic"))?.beta, "oauth-2025-04-20");
    assert.equal(seen.find((each) => each.url.includes("wham/usage"))?.acct, "acct_xyz");
    assert.equal(
        store.view({ id: "anthropic", name: "Anthropic", kind: "subscription" }).windows[0]?.left,
        60,
    );
    assert.ok(changed >= 2);

    // Within cooldown: zero upstream calls.
    now += 10_000;
    const cooled = await refresher.refresh(["anthropic"]);

    assert.equal(seen.length, 2);
    assert.deepEqual(cooled.refreshed, []);
    assert.equal(cooled.cooldownMs, 50_000);

    // After cooldown, an HTTP 429 honors Retry-After (180s).
    now += 60_000;
    mode = "429";
    const limited = await refresher.refresh(["anthropic"]);

    assert.deepEqual(limited.failed, ["anthropic"]);
    assert.equal(seen.length, 3);
    now += 100_000;

    const stillWaiting = await refresher.refresh(["anthropic"]);

    assert.equal(seen.length, 3);
    assert.equal(stillWaiting.cooldownMs, 80_000);

    // forget() clears cooldown; oversized response body is rejected safely.
    refresher.forget("anthropic");
    mode = "huge";

    const huge = await refresher.refresh(["anthropic"]);

    assert.deepEqual(huge.failed, ["anthropic"]);
    assert.equal(seen.length, 4);
});

test("UsageRefresher honors a Retry-After that is an HTTP date, as the limit gate does", async () => {
    let now = AT;
    const store = new UsageStore({ now: () => now, changed: () => {} });
    let calls = 0;
    const refresher = new UsageRefresher({
        store,
        getToken: async () => "ant-tok",
        fetch: (async () => {
            calls++;

            return new Response("slow down", {
                status: 429,
                headers: { "retry-after": new Date(now + 300_000).toUTCString() },
            });
        }) as typeof fetch,
        now: () => now,
        cooldownMs: 60_000,
    });

    assert.deepEqual((await refresher.refresh(["anthropic"])).failed, ["anthropic"]);
    now += 100_000;

    const waiting = await refresher.refresh(["anthropic"]);

    assert.equal(calls, 1);
    assert.equal(
        waiting.cooldownMs,
        200_000,
        "five minutes from the 429, not the one-minute cooldown",
    );
});

test("model-specific windows only limit matching models, and forget() discards in-flight old-account refreshes", async () => {
    const { providerView } = (await import(new URL("../web/usage.js", import.meta.url).href)) as {
        providerView: (provider: unknown, now: number, modelId?: string) => { state: string };
    };
    const reset = new Date(AT + 3_600_000).toISOString();
    const windows = parseAnthropicUsage({
        five_hour: { utilization: 30, resets_at: reset },
        seven_day: { utilization: 40, resets_at: reset },
        seven_day_sonnet: { utilization: 100, resets_at: reset },
    });
    const provider = {
        id: "anthropic",
        name: "Anthropic",
        kind: "subscription",
        status: "reported",
        asOf: AT,
        windows,
    };

    assert.equal(providerView(provider, AT, "claude-opus-4-6").state, "ok");
    assert.equal(providerView(provider, AT, "claude-sonnet-4-6").state, "limited");
    assert.equal(providerView(provider, AT).state, "ok");

    // An in-flight refresh started before forget() must never restore the old account's usage or block the new account.
    let resolveOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
        resolveOld = resolve;
    });
    let calls = 0;
    const store = new UsageStore({ now: () => AT, changed: () => {} });
    const refresher = new UsageRefresher({
        store,
        getToken: async () => `tok-${++calls}`,
        fetch: (async (_input, init) => {
            const auth = new Headers(init?.headers).get("authorization");

            if (auth === "Bearer tok-1") {
                await oldGate;

                return Response.json({
                    five_hour: { utilization: 95, resets_at: reset },
                });
            }

            return Response.json({
                five_hour: { utilization: 10, resets_at: reset },
            });
        }) as typeof fetch,
        now: () => AT,
        cooldownMs: 60_000,
    });

    const staleReq = refresher.refresh(["anthropic"]);

    // Sign out / switch account before tok-1 finishes.
    store.forget("anthropic");
    refresher.forget("anthropic");

    const freshRes = await refresher.refresh(["anthropic"]);

    resolveOld();
    const staleRes = await staleReq;

    assert.deepEqual(freshRes.refreshed, ["anthropic"]);
    assert.deepEqual(staleRes.refreshed, []);
    assert.equal(
        store.view({ id: "anthropic", name: "Anthropic", kind: "subscription" }).windows[0]?.left,
        90,
        "new account's 90% left stays intact, never overwritten by old account's 5% left",
    );
});

test("UsageStore persists non-secret windows across restarts, drops expired entries, and clears on forget", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-usage-"));
    const file = join(dir, "provider-usage.json");

    try {
        let now = AT;
        const first = new UsageStore({ now: () => now, changed: () => {}, file });

        first.record(
            "openai",
            facts({
                "x-codex-primary-used-percent": "35",
                "x-codex-primary-window-minutes": "300",
                "x-codex-primary-reset-after-seconds": "7200",
            }),
            now,
        );
        first.record("silent-provider", facts({}, 200), now);

        // Fresh store right after restart reloads valid usage and silent status.
        now += 60_000;
        const restored = new UsageStore({ now: () => now, changed: () => {}, file });
        const openai = restored.view({ id: "openai", name: "OpenAI", kind: "subscription" });

        assert.equal(openai.status, "reported");
        assert.equal(openai.windows[0]?.left, 65);
        assert.equal(openai.asOf, AT);
        assert.equal(
            restored.view({ id: "silent-provider", name: "Silent", kind: "key" }).status,
            "not-reported",
        );

        // Once every window's resetAt has passed while down, the stale entry is dropped on load.
        now = AT + 7_300_000;
        const afterReset = new UsageStore({ now: () => now, changed: () => {}, file });

        assert.equal(
            afterReset.view({ id: "openai", name: "OpenAI", kind: "subscription" }).status,
            "no-data",
        );

        // forget() clears persisted entries so signed-out accounts never reappear.
        now = AT + 120_000;
        restored.forget("openai");
        const afterForget = new UsageStore({ now: () => now, changed: () => {}, file });

        assert.equal(
            afterForget.view({ id: "openai", name: "OpenAI", kind: "subscription" }).status,
            "no-data",
        );

        // Corrupt files are ignored cleanly without throwing.
        writeFileSync(file, "{not valid json", "utf8");
        const fromCorrupt = new UsageStore({ now: () => now, changed: () => {}, file });

        assert.equal(
            fromCorrupt.view({ id: "openai", name: "OpenAI", kind: "subscription" }).status,
            "no-data",
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("parseGrokUsage, parseZaiUsage, parseMiniMaxUsage, and parseDeepSeekUsage parse valid payloads and reject invalid shapes", async () => {
    // Grok: proto JSON omits zero creditUsagePercent, includes period window, tier, and product breakdown.
    const start = new Date(AT - 2 * 86_400_000).toISOString();
    const end = new Date(AT + 5 * 86_400_000).toISOString();
    const grokZero = parseGrokUsage(
        {
            config: {
                currentPeriod: { start, end },
                productUsage: [{ product: "GrokBuild", usagePercent: 0 }, { product: "GrokChat" }],
            },
        },
        "SuperGrok",
    );

    assert.deepEqual(
        grokZero.map((each) => [each.id, each.tag, each.label, each.left, each.state, each.detail]),
        [["7d", "7d", "Weekly window", 100, "ok", "SuperGrok · Grok Build 0%, Grok Chat 0%"]],
    );
    assert.equal(grokZero[0]?.resetAt, AT + 5 * 86_400_000);

    const grokTiny = parseGrokUsage({
        config: { currentPeriod: { start, end }, creditUsagePercent: 99.6 },
    });

    assert.equal(grokTiny[0]?.left, 0);
    assert.equal(grokTiny[0]?.tiny, true);
    assert.equal(grokTiny[0]?.state, "low");

    assert.deepEqual(parseGrokUsage(null), []);
    assert.deepEqual(parseGrokUsage({ config: { currentPeriod: { start: end, end: start } } }), []);
    assert.deepEqual(
        parseGrokUsage({ config: { currentPeriod: { start, end }, creditUsagePercent: -5 } }),
        [],
    );

    // Z.ai: unit mapping (3=h, 4=d, 5=mo, 6=w), token windows before web tools, plan name on first token window.
    const zaiWindows = parseZaiUsage(
        {
            success: true,
            data: {
                limits: [
                    {
                        type: "TIME_LIMIT",
                        unit: 5,
                        number: 1,
                        currentValue: 15,
                        usage: 100,
                        nextResetTime: AT + 10 * 86_400_000,
                    },
                    {
                        type: "TOKENS_LIMIT",
                        unit: 3,
                        number: 5,
                        percentage: 22,
                        nextResetTime: AT + 3_600_000,
                    },
                    {
                        type: "CREDIT_LIMIT",
                        unit: 6,
                        number: 1,
                        percentage: 90,
                        nextResetTime: AT + 3 * 86_400_000,
                    },
                    {
                        type: "TOKENS_LIMIT",
                        unit: 99,
                        number: 1,
                        percentage: 10,
                    },
                ],
            },
        },
        "GLM Coding Pro",
    );

    assert.deepEqual(
        zaiWindows.map((each) => [
            each.id,
            each.tag,
            each.label,
            each.left,
            each.state,
            each.detail,
        ]),
        [
            ["5h", "5h", "5-hour window", 78, "ok", "GLM Coding Pro"],
            ["7d", "7d", "Weekly window", 10, "low", undefined],
            ["web-tools", "web", "Web tools", 85, "ok", "85 of 100 left"],
        ],
    );
    assert.equal(zaiWindows[0]?.resetAt, AT + 3_600_000);
    assert.deepEqual(parseZaiUsage({ success: false, msg: "no coding plan" }), []);
    assert.deepEqual(parseZaiUsage({ data: { limits: [] } }), []);

    // MiniMax: general lane first, skips status 3 excluded windows, scopes non-general lanes by model.
    const miniMaxWindows = parseMiniMaxUsage({
        base_resp: { status_code: 0 },
        model_remains: [
            {
                model_name: "video",
                start_time: AT - 3_600_000,
                end_time: AT + 14_400_000,
                current_interval_total_count: 100,
                current_interval_usage_count: 25,
                current_interval_status: 1,
            },
            {
                model_name: "general",
                start_time: AT - 3_600_000,
                end_time: AT + 14_400_000,
                current_interval_total_count: 1000,
                current_interval_usage_count: 600,
                current_interval_remaining_percent: 60,
                current_interval_status: 1,
                weekly_start_time: AT - 86_400_000,
                weekly_end_time: AT + 6 * 86_400_000,
                current_weekly_total_count: 0,
                current_weekly_remaining_percent: 100,
                current_weekly_status: 3,
            },
        ],
    });

    assert.deepEqual(
        miniMaxWindows.map((each) => [each.id, each.label, each.left, each.state, each.model]),
        [
            ["5h", "5-hour window", 60, "ok", undefined],
            ["video_5h", "5-hour window (Video)", 25, "ok", "video"],
        ],
    );
    assert.equal(miniMaxWindows[0]?.resetAt, AT + 14_400_000);
    assert.deepEqual(parseMiniMaxUsage({ base_resp: { status_code: 1004 } }), []);
    assert.deepEqual(parseMiniMaxUsage(null), []);

    // DeepSeek: prepaid balance row with CNY preference, breakdown detail, and web/usage.js summary support.
    const deepSeekOk = parseDeepSeekUsage({
        is_available: true,
        balance_infos: [
            {
                currency: "USD",
                total_balance: "5.00",
                granted_balance: "0.00",
                topped_up_balance: "5.00",
            },
            {
                currency: "CNY",
                total_balance: "12.50",
                granted_balance: "2.50",
                topped_up_balance: "10.00",
            },
        ],
    });

    assert.deepEqual(deepSeekOk, [
        {
            id: "balance",
            tag: "",
            label: "Prepaid balance",
            detail: "¥12.50 left · ¥10.00 topped up, ¥2.50 granted",
            state: "ok",
        },
    ]);

    const deepSeekEmpty = parseDeepSeekUsage({
        is_available: false,
        balance_infos: [
            {
                currency: "USD",
                total_balance: "0.00",
                granted_balance: "0.00",
                topped_up_balance: "0.00",
            },
        ],
    });

    assert.deepEqual(deepSeekEmpty, [
        {
            id: "balance",
            tag: "",
            label: "Prepaid balance",
            detail: "$0.00 left · not enough for calls",
            state: "limited",
        },
    ]);
    assert.deepEqual(parseDeepSeekUsage({ is_available: true, balance_infos: [] }), []);
    assert.deepEqual(parseDeepSeekUsage({ balance_infos: [{ currency: "USD" }] }), []);

    const { providerView, summary } = (await import(
        new URL("../web/usage.js", import.meta.url).href
    )) as {
        providerView: (provider: unknown, now: number) => unknown;
        summary: (view: unknown, now: number) => { text: string; aria: string } | null;
    };
    const deepSeekView = providerView(
        {
            id: "deepseek",
            name: "DeepSeek",
            kind: "key",
            status: "reported",
            asOf: AT,
            windows: deepSeekOk,
        },
        AT,
    );

    assert.equal(summary(deepSeekView, AT)?.text, "¥12.50 left");
    assert.match(summary(deepSeekView, AT)?.aria ?? "", /prepaid balance/i);
});

test("UsageRefresher fetches Grok, Z.ai, MiniMax, and DeepSeek with error/412/429/success:false/sk-api- handling", async () => {
    let now = AT;
    const store = new UsageStore({ now: () => now, changed: () => {} });
    const seen: { url: string; auth: string | null; grokAuth: string | null }[] = [];
    const modes: Record<string, string> = {
        xai: "ok",
        zai: "ok",
        minimax: "ok",
        deepseek: "ok",
    };

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);

        seen.push({
            url,
            auth: headers.get("authorization"),
            grokAuth: headers.get("x-xai-token-auth"),
        });

        if (url.includes("cli-chat-proxy.grok.com/v1/settings")) {
            return modes.xai === "settings-fail"
                ? new Response("boom", { status: 500 })
                : Response.json({ subscription_tier_display: "SuperGrok" });
        }

        if (url.includes("cli-chat-proxy.grok.com/v1/billing")) {
            if (modes.xai === "412") {
                return new Response("team account", { status: 412 });
            }

            if (modes.xai === "429") {
                return new Response("slow", { status: 429, headers: { "retry-after": "120" } });
            }

            return Response.json({
                config: {
                    currentPeriod: {
                        start: new Date(now - 86_400_000).toISOString(),
                        end: new Date(now + 6 * 86_400_000).toISOString(),
                    },
                    creditUsagePercent: 30,
                },
            });
        }

        if (url.includes("api.z.ai/api/biz/subscription/list")) {
            return Response.json({
                data: [{ status: "VALID", inCurrentPeriod: true, productName: "GLM Coding Max" }],
            });
        }

        if (url.includes("api.z.ai/api/monitor/usage/quota/limit")) {
            if (modes.zai === "no-plan") {
                return Response.json({ success: false, msg: "no coding plan" });
            }

            if (modes.zai === "401") {
                return new Response("unauthorized", { status: 401 });
            }

            return Response.json({
                success: true,
                data: {
                    limits: [
                        {
                            type: "TOKENS_LIMIT",
                            unit: 3,
                            number: 5,
                            percentage: 40,
                            nextResetTime: now + 3_600_000,
                        },
                    ],
                },
            });
        }

        if (url.includes("api.minimax.io")) {
            if (modes.minimax === "bad-code") {
                return Response.json({ base_resp: { status_code: 1004 } });
            }

            return Response.json({
                base_resp: { status_code: 0 },
                model_remains: [
                    {
                        model_name: "general",
                        start_time: now - 3_600_000,
                        end_time: now + 14_400_000,
                        current_interval_remaining_percent: 72,
                        current_interval_status: 1,
                    },
                ],
            });
        }

        if (url.includes("api.deepseek.com/user/balance")) {
            if (modes.deepseek === "401") {
                return new Response("unauthorized", { status: 401 });
            }

            return Response.json({
                is_available: true,
                balance_infos: [
                    {
                        currency: "USD",
                        total_balance: "9.25",
                        granted_balance: "0.00",
                        topped_up_balance: "9.25",
                    },
                ],
            });
        }

        return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let miniMaxToken = "sk-cp-plan-key";
    const refresher = new UsageRefresher({
        store,
        getToken: async (id) =>
            id === "xai"
                ? "xai-oauth-tok"
                : id === "zai"
                  ? "zai-key"
                  : id === "minimax"
                    ? miniMaxToken
                    : id === "deepseek"
                      ? "ds-key"
                      : undefined,
        fetch: fakeFetch,
        now: () => now,
        cooldownMs: 60_000,
    });

    const first = await refresher.refresh(["xai", "zai", "minimax", "deepseek"]);

    assert.deepEqual(first.refreshed.sort(), ["deepseek", "minimax", "xai", "zai"]);
    assert.deepEqual(first.failed, []);
    assert.equal(
        seen.find((each) => each.url.includes("grok.com/v1/billing"))?.grokAuth,
        "xai-grok-cli",
    );
    assert.equal(
        store.view({ id: "xai", name: "xAI", kind: "subscription", refreshable: true }).windows[0]
            ?.detail,
        "SuperGrok",
    );
    assert.equal(
        store.view({ id: "zai", name: "Z.ai", kind: "key", refreshable: true }).windows[0]?.detail,
        "GLM Coding Max",
    );
    assert.equal(
        store.view({ id: "minimax", name: "MiniMax", kind: "key", refreshable: true }).windows[0]
            ?.left,
        72,
    );
    assert.equal(
        store.view({ id: "deepseek", name: "DeepSeek", kind: "key", refreshable: true }).windows[0]
            ?.detail,
        "$9.25 left · available",
    );

    // Grok settings error does not fail billing.
    refresher.forget("xai");
    modes.xai = "settings-fail";
    assert.deepEqual((await refresher.refresh(["xai"])).refreshed, ["xai"]);

    // Grok 412 (team account), Z.ai success:false, MiniMax bad base_resp code, DeepSeek 401 all fail cleanly.
    for (const id of ["xai", "zai", "minimax", "deepseek"]) {
        refresher.forget(id);
    }

    modes.xai = "412";
    modes.zai = "no-plan";
    modes.minimax = "bad-code";
    modes.deepseek = "401";
    const failed = await refresher.refresh(["xai", "zai", "minimax", "deepseek"]);

    assert.deepEqual(failed.refreshed, []);
    assert.deepEqual(failed.failed.sort(), ["deepseek", "minimax", "xai", "zai"]);

    // MiniMax pay-as-you-go sk-api- key is rejected before any upstream fetch.
    refresher.forget("minimax");
    modes.minimax = "ok";
    miniMaxToken = "sk-api-pay-as-you-go";
    const callsBefore = seen.length;
    const paygo = await refresher.refresh(["minimax"]);

    assert.deepEqual(paygo.failed, ["minimax"]);
    assert.equal(seen.length, callsBefore);

    // Grok 429 honors Retry-After cooldown.
    refresher.forget("xai");
    modes.xai = "429";
    assert.deepEqual((await refresher.refresh(["xai"])).failed, ["xai"]);
    now += 40_000;
    const cooled = await refresher.refresh(["xai"]);

    assert.equal(cooled.cooldownMs, 80_000);
});

test("PocketApp snapshot, GET /api/usage, and POST /api/usage/refresh enforce OAuth for Grok, skip MiniMax sk-api-, and refresh Z.ai and DeepSeek", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-all-usage-"));
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    const workDir = join(dir, "work");
    const calls: string[] = [];

    const { mkdirSync } = await import("node:fs");
    const { createServer } = await import("node:http");
    const { PocketApp } = await import("../src/server/app.ts");
    const { createHandler } = await import("../src/server/http.ts");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    await oldProfile(dataDir);
    const testApp = await PocketApp.open({
        dataDir,
        defaultCwd: workDir,
        home: homeDir,
        supervised: false,
        log: () => {},
        usageFetch: (async (input: string | URL | Request) => {
            const url = String(input);

            calls.push(url);

            if (url.includes("grok.com/v1/settings")) {
                return Response.json({ subscription_tier_display: "SuperGrok" });
            }

            if (url.includes("grok.com/v1/billing")) {
                return Response.json({
                    config: {
                        currentPeriod: {
                            start: new Date(Date.now() - 86_400_000).toISOString(),
                            end: new Date(Date.now() + 6 * 86_400_000).toISOString(),
                        },
                        creditUsagePercent: 18,
                    },
                });
            }

            if (url.includes("api.z.ai/api/biz/subscription/list")) {
                return Response.json({ data: [] });
            }

            if (url.includes("api.z.ai/api/monitor/usage/quota/limit")) {
                return Response.json({
                    success: true,
                    data: {
                        limits: [
                            {
                                type: "TOKENS_LIMIT",
                                unit: 3,
                                number: 5,
                                percentage: 12,
                                nextResetTime: Date.now() + 3_600_000,
                            },
                        ],
                    },
                });
            }

            if (url.includes("api.minimax.io")) {
                return Response.json({
                    base_resp: { status_code: 0 },
                    model_remains: [
                        {
                            model_name: "general",
                            start_time: Date.now() - 3_600_000,
                            end_time: Date.now() + 14_400_000,
                            current_interval_remaining_percent: 80,
                            current_interval_status: 1,
                        },
                    ],
                });
            }

            if (url.includes("api.deepseek.com/user/balance")) {
                return Response.json({
                    is_available: true,
                    balance_infos: [
                        {
                            currency: "CNY",
                            total_balance: "20.00",
                            granted_balance: "0.00",
                            topped_up_balance: "20.00",
                        },
                    ],
                });
            }

            return new Response("unexpected", { status: 404 });
        }) as typeof fetch,
    });

    const server = createServer(
        createHandler({ app: testApp, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    try {
        let xaiOAuth = false;
        let miniMaxKey = "sk-api-pay-as-you-go";

        t.mock.method(testApp.providers, "list", () => [
            {
                id: "xai",
                name: "xAI",
                configured: true,
                source: "stored",
                label: null,
                apiKey: !xaiOAuth,
                oauth: xaiOAuth ? "Grok" : null,
                models: 1,
                classifiers: 0,
            },
            {
                id: "zai",
                name: "Z.ai",
                configured: true,
                source: "stored",
                label: null,
                apiKey: true,
                oauth: null,
                models: 1,
                classifiers: 0,
            },
            {
                id: "minimax",
                name: "MiniMax",
                configured: true,
                source: "stored",
                label: null,
                apiKey: true,
                oauth: null,
                models: 1,
                classifiers: 0,
            },
            {
                id: "deepseek",
                name: "DeepSeek",
                configured: true,
                source: "stored",
                label: null,
                apiKey: true,
                oauth: null,
                models: 1,
                classifiers: 0,
            },
        ]);
        t.mock.method(testApp.models, "isUsingOAuth", (id: string) => id === "xai" && xaiOAuth);
        t.mock.method(testApp.models, "getAuth", async (id: string) =>
            id === "xai"
                ? ({
                      auth: { apiKey: xaiOAuth ? "xai-oauth" : "xai-key" },
                      source: xaiOAuth ? "OAuth" : "API key",
                  } as never)
                : id === "zai"
                  ? ({ auth: { apiKey: "zai-key" }, source: "API key" } as never)
                  : id === "minimax"
                    ? ({ auth: { apiKey: miniMaxKey }, source: "API key" } as never)
                    : id === "deepseek"
                      ? ({ auth: { apiKey: "ds-key" }, source: "API key" } as never)
                      : undefined,
        );

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const authHeaders = { authorization: `Bearer ${testApp.config.ownerToken}` };

        // Phase 1: xAI is API-key only, MiniMax is pay-as-you-go sk-api- -> neither advertises refreshable.
        const initialSnap = (await (
            await fetch(`${base}/api/usage`, { headers: authHeaders })
        ).json()) as {
            providers: { id: string; refreshable?: true }[];
        };

        assert.equal(
            initialSnap.providers.find((each) => each.id === "xai")?.refreshable,
            undefined,
        );
        assert.equal(
            initialSnap.providers.find((each) => each.id === "minimax")?.refreshable,
            undefined,
        );
        assert.equal(initialSnap.providers.find((each) => each.id === "zai")?.refreshable, true);
        assert.equal(
            initialSnap.providers.find((each) => each.id === "deepseek")?.refreshable,
            true,
        );

        const firstRefresh = (await (
            await fetch(`${base}/api/usage/refresh`, {
                method: "POST",
                headers: { ...authHeaders, "content-type": "application/json", "x-pocket": "1" },
                body: JSON.stringify({}),
            })
        ).json()) as {
            refreshed: string[];
            failed: string[];
            providers: { id: string; status: string; windows: { id: string; detail?: string }[] }[];
        };

        assert.deepEqual(firstRefresh.refreshed.sort(), ["deepseek", "zai"]);
        assert.deepEqual(firstRefresh.failed, []);
        assert.equal(
            calls.some((url) => url.includes("grok.com") || url.includes("minimax.io")),
            false,
        );
        assert.equal(
            firstRefresh.providers.find((each) => each.id === "deepseek")?.windows[0]?.detail,
            "¥20.00 left · available",
        );

        // Phase 2: xAI switches to OAuth and MiniMax switches to a Coding Plan key -> both become refreshable and refresh cleanly.
        xaiOAuth = true;
        miniMaxKey = "sk-cp-coding-plan";
        testApp.usageRefresher.forget("xai");
        testApp.usageRefresher.forget("minimax");

        const secondRefresh = (await (
            await fetch(`${base}/api/usage/refresh`, {
                method: "POST",
                headers: { ...authHeaders, "content-type": "application/json", "x-pocket": "1" },
                body: JSON.stringify({}),
            })
        ).json()) as {
            refreshed: string[];
            failed: string[];
            providers: {
                id: string;
                status: string;
                refreshable?: true;
                windows: { id: string; left?: number }[];
            }[];
        };

        assert.deepEqual(secondRefresh.refreshed.sort(), ["minimax", "xai"]);
        assert.deepEqual(secondRefresh.failed, []);
        assert.equal(secondRefresh.providers.find((each) => each.id === "xai")?.refreshable, true);
        assert.equal(
            secondRefresh.providers.find((each) => each.id === "xai")?.windows[0]?.left,
            82,
        );
        assert.equal(
            secondRefresh.providers.find((each) => each.id === "minimax")?.refreshable,
            true,
        );
        assert.equal(
            secondRefresh.providers.find((each) => each.id === "minimax")?.windows[0]?.left,
            80,
        );
    } finally {
        server.closeAllConnections();
        server.close();
        await testApp.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("an optional plan-name request that stalls does not hold usage back for the full timeout", async () => {
    const store = new UsageStore({ now: () => AT, changed: () => {} });
    let planAborted = false;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);

        if (url.includes("cli-chat-proxy.grok.com/v1/settings")) {
            return await new Promise<Response>((_, reject) => {
                const signal = init?.signal;

                if (signal === undefined || signal === null) {
                    return;
                }

                if (signal.aborted) {
                    planAborted = true;
                    reject(new DOMException("Aborted", "AbortError"));

                    return;
                }

                signal.addEventListener("abort", () => {
                    planAborted = true;
                    reject(new DOMException("Aborted", "AbortError"));
                });
            });
        }

        if (url.includes("cli-chat-proxy.grok.com/v1/billing")) {
            return Response.json({
                config: {
                    currentPeriod: {
                        start: new Date(AT - 86_400_000).toISOString(),
                        end: new Date(AT + 6 * 86_400_000).toISOString(),
                    },
                    creditUsagePercent: 18,
                },
            });
        }

        return new Response("unexpected", { status: 404 });
    }) as typeof fetch;
    const refresher = new UsageRefresher({
        store,
        getToken: async (id) => (id === "xai" ? "xai-oauth-tok" : undefined),
        fetch: fakeFetch,
        now: () => AT,
        cooldownMs: 60_000,
    });

    const outcome = await Promise.race([
        refresher.refresh(["xai"]),
        new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error("optional plan request held back usage")), 6_000);
        }),
    ]);

    assert.ok(outcome.refreshed.includes("xai"), "Grok usage must refresh without the plan name");
    assert.equal(
        planAborted,
        true,
        "the optional settings request must be aborted on its deadline",
    );
    assert.ok(
        store.view({ id: "xai", name: "xAI", kind: "subscription", refreshable: true }).windows
            .length > 0,
    );
});
