// The artifact tool's `inline: true` (#87, one tool since #223): HTML published into the artifact store as a card in the reply. Each result records the
// version its call made, so an earlier card keeps its version after an update; the store is the artifact tool's, so
// versions, edits, limits, replays, forks, and who may read a page all work as they do for it.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import { creationHost } from "./creation-host.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AssistantEntry,
    type ConversationId,
    SystemEntry,
    ToolResultEntry,
    UserEntry,
} from "@earendil-works/pi-durable";
import createArtifacts, {
    legacyInline,
    withoutInline,
} from "../src/server/extensions/artifacts.ts";
import { createHandler } from "../src/server/http.ts";
import { RUN_FRAME, withBridge } from "../src/server/http/artifacts.ts";

const PAGE = `<!doctype html><html><body><h1>Loan</h1><input id="rate" value="4"></body></html>`;

let app: App;
let server: Server;
let port = 0;
let calls = 0;

const route: Parameters<typeof scriptedModel>[0] = (context) => {
    const { role, text } = lastText(context as never);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.includes("show a calculator")) {
        return call("artifact", { inline: true, id: "Loan Calc", title: "Loan", content: PAGE });
    }

    if (text.includes("add a years field")) {
        return call("artifact", {
            inline: true,
            id: "loan-calc",
            title: "Loan with years",
            edits: [{ oldText: "</body>", newText: '<input id="years" value="30"></body>' }],
        });
    }

    if (text.includes("show notes inline")) {
        return call("artifact", {
            inline: true,
            id: "notes",
            title: "Notes",
            content: "<p>no</p>",
        });
    }

    if (text.includes("after the old card")) {
        // The tools a request offers are the ones its system messages add and have not removed.
        const offered = new Set<string>();

        for (const message of context.messages as unknown as {
            role: string;
            toolsAdded?: { name: string }[];
            toolsRemoved?: { name: string }[];
        }[]) {
            for (const tool of message.role === "system" ? (message.toolsRemoved ?? []) : []) {
                offered.delete(tool.name);
            }

            for (const tool of message.role === "system" ? (message.toolsAdded ?? []) : []) {
                offered.add(tool.name);
            }
        }

        seen.tools = [...offered];
        seen.messages = JSON.stringify(
            context.messages.filter((message) => message.role !== "system"),
        );

        return fauxAssistantMessage([fauxText("seen")]);
    }

    if (text.includes("publish notes")) {
        return call("artifact", {
            id: "notes",
            title: "Notes",
            type: "markdown",
            content: "# Notes",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

before(async () => {
    app = await openApp(scriptedModel(route));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

/** What each inline artifact result in the session recorded, oldest first. */
async function results(id: ConversationId, onlyInline = true) {
    const entries = await app.transcripts.allEntries(id, false);

    return entries.flatMap((entry) =>
        entry.kind === "toolResult" &&
        (entry as { name?: string }).name === "artifact" &&
        (!onlyInline || (entry as { details?: { inline?: boolean } }).details?.inline === true)
            ? [entry as unknown as { isError?: boolean; details?: Record<string, unknown> }]
            : [],
    );
}

/** The page as a person with `token` gets it in a tab of its own (with no bridge), or none. */
async function page(token: string | undefined, id: ConversationId, path: string) {
    const response = await fetch(`http://127.0.0.1:${port}/a/${id}/${path}`, {
        headers: {
            "sec-fetch-dest": "document",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
    });

    return { status: response.status, text: await response.text() };
}

/** A direct inline call of the artifact tool, as Pi Durable makes it, with a fixed identity so it can be replayed. */
function inlineCall(id: ConversationId, taskId: number, callId: string) {
    const tool = createArtifacts(creationHost()).tools!.find((each) => each.name === "artifact")!;

    return (args: Record<string, unknown>) =>
        tool.execute(
            { id: "loan-calc", title: "Loan", inline: true, ...args } as never,
            {
                conversationId: id,
                taskId,
                callId,
                agent: async () => ({ cwd: work }),
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: app.harness.commit.bind(app.harness),
            } as never,
            context,
        );
}

test("the artifact schema offers inline cards except in PiP", () => {
    const artifact = createArtifacts(creationHost()).tools!.find(
        (tool) => tool.name === "artifact",
    )!;
    const fields = (tool: typeof artifact) =>
        (tool.parameters as unknown as { properties: object }).properties;

    assert.ok(Object.hasOwn(fields(artifact), "inline"));
    assert.ok(!Object.hasOwn(fields(withoutInline(artifact)), "inline"));
});

test("PiP strips an explicit inline request while the same provider makes an ordinary card", async () => {
    const user = owner(app);
    const session = await newSession(app);
    const pip = await app.pip.ensure(user);

    await app.commands.configure(pip, user, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    assert.equal(app.webs.provider("cap:artifacts"), "artifacts");
    await say(app, pip, "show a calculator");
    await say(app, session, "show a calculator");
    assert.deepEqual((await results(pip, false))[0]?.details, {
        id: "loan-calc",
        title: "Loan",
        version: 1,
    });
    assert.equal((await results(session))[0]?.details?.inline, true);

    await app.setExtensionEnabled(user, "artifacts.ts", false);

    try {
        assert.equal(app.webs.provider("cap:artifacts"), undefined);

        for (const id of [pip, session]) {
            const agent = await (await app.conversation(id)).agent(context);

            assert.ok(!agent.callable.some((tool) => tool.name === "artifact"));
        }
    } finally {
        await app.setExtensionEnabled(user, "artifacts.ts", true);
    }
});

test("an old artifact_inline call is shown to the model as artifact with inline, and nothing stored changes", () => {
    const old = {
        role: "assistant",
        content: [
            { type: "text", text: "Here:" },
            { type: "toolCall", id: "c1", name: "artifact_inline", arguments: { id: "a" } },
            { type: "toolCall", id: "c2", name: "artifact", arguments: { id: "b" } },
        ],
    };
    const result = { role: "toolResult", toolCallId: "c1", toolName: "artifact_inline" };
    const shown = legacyInline([old, result] as never) as unknown as (typeof old)[];

    assert.deepEqual(shown[0]!.content[1], {
        type: "toolCall",
        id: "c1",
        name: "artifact",
        arguments: { id: "a", inline: true },
    });
    assert.deepEqual(shown[0]!.content[2], old.content[2], "a plain call is as it was");
    assert.equal((shown[1] as unknown as { toolName: string }).toolName, "artifact");
    assert.equal(old.content[1]!.name, "artifact_inline", "the stored message is not touched");
    assert.equal(
        legacyInline([old.content[0], { role: "user", content: "x" }] as never),
        undefined,
    );
});

/** What the model saw in its newest request after "after the old card": the tools offered, and the messages. */
const seen: { tools: string[]; messages: string } = { tools: [], messages: "" };

/**
 * A session from before 0.28, as it is stored: the system entry that offered `artifact_inline`, a call of it with its
 * result (which names the version), and the version in the store.
 */
async function oldSession() {
    const id = await newSession(app);
    const text = (value: string) => [{ type: "text" as const, text: value }];
    const details = { id: "old-card", title: "Old", version: 1, inline: true };

    await inlineCall(
        id,
        870_000 + (calls += 1),
        "old",
    )({ id: "old-card", title: "Old", content: PAGE });
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(SystemEntry, id, {
            model: [
                {
                    role: "system",
                    content: "",
                    toolsAdded: [
                        {
                            name: "artifact_inline",
                            description: "old",
                            parameters: { type: "object" },
                        },
                    ],
                    timestamp: Date.now(),
                },
            ],
        });
        await tx.appendEntry(UserEntry, id, {
            model: [{ role: "user", content: "make a loan card", timestamp: Date.now() }],
        });
        await tx.appendEntry(AssistantEntry, id, {
            model: [
                fauxAssistantMessage(
                    [
                        fauxToolCall(
                            "artifact_inline",
                            { id: "old-card", title: "Old", content: PAGE },
                            { id: "old_1" },
                        ),
                    ],
                    { stopReason: "toolUse" },
                ),
            ],
        });
        await tx.appendEntry(ToolResultEntry, id, {
            model: [
                {
                    role: "toolResult",
                    toolCallId: "old_1",
                    toolName: "artifact_inline",
                    content: text('Published "Old" as artifact old-card, version 1.'),
                    details,
                    isError: false,
                    timestamp: Date.now(),
                },
            ],
            data: { diagnostics: [] },
        });
    }, context);

    return { id, details };
}

test("an old session keeps its artifact_inline entries and its card, and the model is offered one tool", async () => {
    const { id, details } = await oldSession();

    await say(app, id, "after the old card");

    const entries = await app.transcripts.allEntries(id, false);
    const old = entries.filter((entry) => (entry as { name?: string }).name === "artifact_inline");

    assert.equal(old.length, 1, "the stored result keeps its name");
    assert.deepEqual((old[0] as unknown as { details: unknown }).details, details);
    assert.equal((await app.artifactBody(id, "old-card", 1)).content, PAGE);
    assert.ok(seen.tools.includes("artifact"));
    assert.ok(!seen.tools.includes("artifact_inline"), seen.tools.join());
    assert.doesNotMatch(
        seen.messages,
        /artifact_inline/,
        "the model is shown the call as artifact",
    );
    assert.match(seen.messages, /"name":"artifact"[^}]*"arguments":\{[^}]*"inline":true/);
});

test("it shares the artifact tool's store: the page is served, and a Markdown artifact stays out of it", async () => {
    const id = await newSession(app);
    const me = app.config.ownerToken;

    await say(app, id, "publish notes");
    await say(app, id, "show a calculator");
    await say(app, id, "show notes inline");

    const done = await results(id, false);

    assert.equal(done[0]!.details!.inline, undefined, "a plain artifact is not a card");
    assert.equal(done[1]!.details!.inline, true);
    assert.equal(done[2]!.isError, true, "an inline call cannot turn a Markdown artifact to HTML");
    assert.equal((await page(me, id, "loan-calc/1")).text, PAGE);
    assert.equal((await app.artifactBody(id, "notes", undefined)).content, "# Notes");
});

test("a frame's page starts with the bridge's script, after the doctype; a tab's or a fetch's is as written", async () => {
    // With no Sec-Fetch-Dest (an older browser, a proxy that drops it), the bridge goes in too.
    const id = await newSession(app);

    await inlineCall(id, 850_000 + (calls += 1), "bridge")({ content: PAGE });
    const me = app.config.ownerToken;
    const get = async (dest?: string) =>
        (
            await fetch(`http://127.0.0.1:${port}/a/${id}/loan-calc/1`, {
                headers: {
                    authorization: `Bearer ${me}`,
                    ...(dest ? { "sec-fetch-dest": dest } : {}),
                },
            })
        ).text();

    assert.equal(await get("document"), PAGE);
    assert.equal(await get("empty"), PAGE);
    const framed = await get("iframe");

    assert.equal(await get(), framed, "no header: the bridge too");

    assert.ok(framed.startsWith("<!doctype html><script>"), "after the doctype: no quirks mode");
    assert.ok(
        framed.endsWith(PAGE.slice("<!doctype html>".length)),
        "the page follows, as written",
    );

    // Before a doctype only white space and a byte order mark are skipped: the bridge comes before any comment, odd
    // ones too, which a browser can end where a pattern would not (`<!-->` is a whole comment), and before any other
    // white space (a no-break space is text to a browser).
    const tag = framed.slice(
        "<!doctype html>".length,
        framed.indexOf("</script>") + "</script>".length,
    );

    for (const page of [
        "<!--><script>early()</script><!-- -->",
        "<!---><script>early()</script>-->",
        "<!-- a --><!doctype html><script>early()</script>",
        "\u00a0<!doctype html><script>early()</script>",
    ]) {
        assert.equal(withBridge(page), tag + page, JSON.stringify(page));
    }

    assert.equal(
        withBridge("\uFEFF \n<!DOCTYPE html><p>"),
        "\uFEFF \n<!DOCTYPE html>" + tag + "<p>",
    );
});

test("a replayed call finds its version; another call of the same task makes the next one", async () => {
    const id = await newSession(app);
    const call = inlineCall(id, 810_000 + (calls += 1), "one");

    const first = await call({ content: PAGE });
    const again = await call({ content: "<p>different</p>" });

    assert.deepEqual(first.details, { id: "loan-calc", title: "Loan", version: 1, inline: true });
    assert.equal(again.details && (again.details as { version: number }).version, 1);
    assert.equal((await app.artifactBody(id, "loan-calc", undefined)).version, 1);
    assert.equal((await app.artifactBody(id, "loan-calc", 1)).content, PAGE, "not written twice");

    // A script (codemode) makes several calls in one task.
    const task = 820_000 + (calls += 1);
    const one = await inlineCall(id, task, "script/1")({ content: "<p>a</p>" });
    const two = await inlineCall(id, task, "script/2")({ content: "<p>b</p>" });

    const text = (result: typeof first | typeof one) => {
        assert.ok("output" in result, "expected a tool result");

        return (result.output![0] as { text: string }).text;
    };

    assert.doesNotMatch(text(first), /codemode/i);
    assert.match(text(one), /codemode/i, "nested calls explain why they have no card");

    assert.deepEqual(
        [one, two].map((each) => (each.details as { version: number }).version),
        [2, 3],
    );
});

test("inline takes content or nonempty edits, not both, not a path, and keeps the size limit", async () => {
    const id = await newSession(app);
    const call = (args: Record<string, unknown>) =>
        inlineCall(id, 830_000 + (calls += 1), "x")(args);

    await assert.rejects(call({ content: PAGE, edits: [{ oldText: "a", newText: "b" }] }));
    await assert.rejects(call({ edits: [] }), /exactly one/);
    await assert.rejects(
        call({ edits: [{ oldText: "a", newText: "b" }] }),
        /no artifact loan-calc to edit/,
    );
    // A path is for a page the user opens, and an inline page is HTML.
    await assert.rejects(call({ path: "page.html" }), /path is for a page the user opens/);
    await assert.rejects(call({ content: PAGE, type: "markdown" }), /inline page is HTML/);
    await assert.rejects(call({ content: "x".repeat(2_000_001) }), /limited to/);
    await call({ content: PAGE });
    await assert.rejects(call({ edits: [{ oldText: "absent", newText: "b" }] }), /not found/);
});

test("a fork keeps every version its cards name, and an update there leaves the original alone", async () => {
    const id = await newSession(app);

    await say(app, id, "show a calculator");
    await say(app, id, "add a years field");
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = await app.commands.fork(id, owner(app), { entryId: last.id });
    const me = app.config.ownerToken;

    assert.equal((await page(me, fork.id, "loan-calc/1")).text, PAGE);
    assert.match((await page(me, fork.id, "loan-calc/2")).text, /id="years"/);
    await inlineCall(fork.id, 840_000 + (calls += 1), "fork")({ content: "<p>fork</p>" });
    assert.equal((await page(me, fork.id, "loan-calc/3")).text, "<p>fork</p>");
    assert.equal((await page(me, id, "loan-calc/3")).status, 404, "the original has no version 3");
    assert.equal((await results(fork.id)).length, 2, "the fork has the same cards");
});

test("who may read a card's page: people who see the session, a viewer too, not another session's guest", async () => {
    const id = await newSession(app);
    const other = await newSession(app);

    await say(app, id, "show a calculator");

    const invited = app.config.addUser("Ivy", "guest", [String(id)]);
    const viewer = app.config.addUser("Vee", "viewer");
    const elsewhere = app.config.addUser("Sam", "guest", [String(other)]);

    try {
        assert.equal((await page(invited.token, id, "loan-calc/1")).text, PAGE, "an invite to it");
        assert.equal((await page(viewer.token, id, "loan-calc/1")).text, PAGE, "a viewer");
        assert.notEqual((await page(elsewhere.token, id, "loan-calc/1")).status, 200);
        assert.equal((await page(undefined, id, "loan-calc/1")).status, 401);
    } finally {
        for (const added of [invited, viewer, elsewhere]) {
            app.config.removeUser(added.user.id);
        }
    }
});

test("cards and versions survive closing and reopening the storage", async () => {
    const dataDir = join(root, "restart-data");
    const model = scriptedModel(route);
    const first = await openApp(model, dataDir);
    const id = await newSession(first);

    await say(first, id, "show a calculator");
    await say(first, id, "add a years field");
    await first.close();

    const second = await openApp(model, dataDir);

    try {
        const entries = await second.transcripts.allEntries(id, false);
        const versions = entries
            .filter(
                (entry) =>
                    (entry as { name?: string }).name === "artifact" &&
                    (entry as { details?: { inline?: boolean } }).details?.inline === true,
            )
            .map((entry) => (entry as unknown as { details: { version: number } }).details.version);

        assert.deepEqual(versions, [1, 2]);
        assert.equal((await second.artifactBody(id, "loan-calc", 1)).content, PAGE);
        assert.equal((await second.artifactBody(id, "loan-calc", undefined)).version, 2);
    } finally {
        await second.close();
    }
});

test("an artifact with inline versions stays HTML, so an old card keeps showing its page", async () => {
    const id = await newSession(app);
    const task = 860_000 + (calls += 1);
    const me = app.config.ownerToken;

    await inlineCall(id, task, "card")({ content: PAGE });
    const artifact = createArtifacts(creationHost()).tools![0]!;
    const direct = (taskId: number, args: Record<string, unknown>) =>
        artifact.execute(
            { id: "loan-calc", title: "Loan", ...args } as never,
            {
                conversationId: id,
                taskId,
                callId: "direct",
                agent: async () => ({ cwd: work }),
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: app.harness.commit.bind(app.harness),
            } as never,
            context,
        );

    await assert.rejects(
        direct(task + 1, { type: "markdown", content: "# no" }),
        /stays HTML: publish the markdown under a new id/,
    );
    // The same type, and a later HTML version by the artifact tool, are fine.
    await direct(task + 2, { content: "<p>two</p>" });
    assert.equal((await page(me, id, "loan-calc/1")).text, PAGE);
    assert.equal((await page(me, id, "loan-calc/2")).text, "<p>two</p>");
    // An artifact made by the artifact tool alone may still change type, as before.
    await direct(task + 3, { id: "other", type: "html", content: "<p>x</p>" });
    await artifact.execute(
        { id: "other", title: "Other", type: "markdown", content: "# md" } as never,
        {
            conversationId: id,
            taskId: task + 4,
            callId: "direct",
            agent: async () => ({ cwd: work }),
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: app.harness.commit.bind(app.harness),
        } as never,
        context,
    );
    assert.equal((await app.artifactBody(id, "other", undefined)).meta.type, "markdown");
});

test("the sandbox accepts HTML only from the app parent and spends each tap once", async (t) => {
    const body = RUN_FRAME.slice(
        RUN_FRAME.indexOf("<script>") + 8,
        RUN_FRAME.lastIndexOf("</script>"),
    );
    const writes: string[] = [];
    const origin = "https://pocket.example";
    const heard: string[] = [];
    // The channels it opens, to close after: an open port keeps the test running.
    const channels: MessageChannel[] = [];
    const Channel = class extends MessageChannel {
        constructor() {
            super();
            channels.push(this);
        }
    };
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const parent = {
        postMessage: (_message: unknown, _origin: string, ports?: MessagePort[]) => {
            if (ports?.[0]) {
                ports[0].onmessage = (event) => heard.push(event.data.text);
            }
        },
    };
    const window = {
        parent,
        addEventListener: (type: string, listener: (event: unknown) => void) =>
            listeners.set(type, [...(listeners.get(type) ?? []), listener]),
        removeEventListener: (type: string, listener: (event: unknown) => void) =>
            listeners.set(
                type,
                (listeners.get(type) ?? []).filter((each) => each !== listener),
            ),
        dispatchEvent: () => true,
        setTimeout,
    };

    t.after(() => {
        for (const channel of channels) {
            channel.port1.close();
            channel.port2.close();
        }
    });

    const mount = (frameOrigin: string) =>
        new Function(
            "addEventListener",
            "window",
            "document",
            "self",
            "location",
            "performance",
            "structuredClone",
            "MessageEvent",
            "MessageChannel",
            body,
        )(
            window.addEventListener,
            window,
            {
                readyState: "loading",
                open() {},
                write: (html: string) => writes.push(html),
                close() {},
            },
            { origin: frameOrigin },
            { origin },
            performance,
            structuredClone,
            class {},
            Channel,
        );

    const fire = (type: string, fields: object = {}) => {
        for (const listener of listeners.get(type) ?? []) {
            listener({ isTrusted: true, key: "a", ...fields });
        }
    };

    const data = { type: "pocket-run", html: "<p>preview</p>" };

    mount(origin);
    fire("message", { source: parent, origin, data });
    assert.equal(writes.length, 0, "no preview outside an opaque sandbox");
    mount("null");
    fire("message", { source: {}, origin, data });
    fire("message", { source: parent, origin: "https://elsewhere.example", data });
    assert.equal(writes.length, 0);
    fire("message", { source: parent, origin, data });
    assert.equal(writes.length, 1);
    assert.ok(writes[0]!.startsWith(data.html));

    const ask = (text: string) =>
        (window.parent as typeof parent).postMessage({ type: "pocket-follow-up", text }, "*");

    // A mouse's click: the page spends the tap at its first event, then asks again after each later one.
    fire("pointerdown", { pointerType: "mouse" });
    ask("click");

    for (const type of ["mousedown", "pointerup", "mouseup", "click"]) {
        fire(type, { pointerType: "mouse" });
        ask(`after ${type}`);
    }

    // A finger's tap, the same.
    fire("pointerdown", { pointerType: "touch" });
    fire("touchstart");
    fire("pointerup", { pointerType: "touch" });
    ask("tap");

    for (const type of ["touchend", "mousedown", "mouseup", "click"]) {
        fire(type, { pointerType: "touch" });
        ask(`after ${type}`);
    }

    // A key held down: its repeats are not taps.
    fire("keydown");
    ask("key");
    fire("keydown", { repeat: true });
    ask("after a repeat");
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(heard, ["click", "tap", "key"]);
});
