// pocket-tui's client (`src/tui/client.ts`, `src/tui/live.ts`) against a real server: the token in the Authorization
// header signs it in, its event stream builds the session's view as Pi answers, it sends, stops, and answers calls that
// wait, and an invite link becomes a token with no server change.
import {
    type App,
    cleanUp,
    context,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHandler } from "../src/server/http.ts";
import { ApiError, PocketClient } from "../src/tui/client.ts";
import { forgetToken, lastServer, savedToken, saveToken } from "../src/tui/credentials.ts";
import { Live } from "../src/tui/live.ts";
import { redeemInvite, tokenOfLoginLink } from "../src/tui/sse.ts";
import { StatusTracker } from "../src/tui/status-tracker.ts";
import { transcript } from "../src/tui/transcript-rows.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";
import { statSync } from "node:fs";

let app: App;
let server: Server;
let base = "";
let session: ConversationId;

before(async () => {
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart() {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    session = await newSession(app);
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app?.close();
    cleanUp();
});

test("the client signs in with its token, and a wrong token is refused", async () => {
    const me = await new PocketClient(base, app.config.ownerToken).api<{ user: { role: string } }>(
        "me",
    );

    assert.equal(me.user.role, "owner");
    await assert.rejects(new PocketClient(base, "not-a-token").api("me"), (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 401);
        assert.doesNotMatch(error.message, /not-a-token/, "the token is not in the error");

        return true;
    });
});

test("live events build the session, a message sent shows Pi's answer, and the status follows the run", async () => {
    const live = new Live(new PocketClient(base, app.config.ownerToken));
    const tracker = new StatusTracker();

    live.open(Number(session));

    try {
        await until(
            () => live.state.view !== undefined && live.state.me !== undefined,
            "the first view",
        );
        assert.equal(live.state.me?.role, "owner");
        assert.ok(live.state.sessions.some((each) => each.id === Number(session)));
        assert.equal(tracker.status(live.state.view).state, "idle");

        await live.client.submit(Number(session), "hello from a terminal");
        await until(
            () =>
                transcript(live.state.view!, base).some(
                    (row) => row.kind === "assistant" && row.text.includes("hello from a terminal"),
                ),
            "Pi's answer",
        );
        // The scripted model answers faster than a view comes: the new answer alone says the run ended.
        assert.deepEqual(tracker.status(live.state.view), {
            state: "done",
            msg: "echo: hello from a terminal",
        });
    } finally {
        live.stop();
    }
});

test("a call that waits shows in the view, and the client allows or declines it", async () => {
    const live = new Live(new PocketClient(base, app.config.ownerToken));

    live.open(Number(session));

    try {
        await until(() => live.state.view !== undefined, "the first view");

        const ask = (id: string, subject: string) =>
            app.approvals.request(
                {
                    id,
                    conversationId: session,
                    taskId: 1 as never,
                    tool: "bash",
                    subject,
                    reason: "risky",
                    createdAt: Date.now(),
                },
                context,
            );

        const first = ask("tui-1", "rm -rf build");

        await until(
            () => live.state.view!.approvals.some((each) => each.id === "tui-1"),
            "the approval",
        );
        await live.client.answer("tui-1", true);
        assert.deepEqual(await first, { allow: true, by: owner(app).name });

        const second = ask("tui/2", "git push");

        await until(
            () => live.state.view!.approvals.some((each) => each.id === "tui/2"),
            "the approval",
        );
        await live.client.answer("tui/2", false);
        assert.deepEqual(await second, { allow: false, by: owner(app).name });
        await until(() => live.state.view!.approvals.length === 0, "no approval left");
        await assert.rejects(live.client.answer("tui-1", true), { status: 404 });
    } finally {
        live.stop();
    }
});

test("after a break, the client connects again and gets the whole view", async () => {
    const live = new Live(new PocketClient(base, app.config.ownerToken));
    const seen: string[] = [];

    live.onChange = () => {
        if (seen.at(-1) !== live.state.connection) {
            seen.push(live.state.connection);
        }
    };

    live.open(Number(session));

    try {
        await until(() => live.state.view !== undefined, "the first view");
        server.closeAllConnections();
        await until(() => seen.includes("closed"), "the break");
        live.state.view = undefined;
        await until(
            () => live.state.connection === "open" && live.state.view !== undefined,
            "the view again",
        );
        assert.deepEqual(seen.slice(-3), ["closed", "connecting", "open"]);
    } finally {
        live.stop();
    }
});

test("an invite link becomes a guest's token, once", async () => {
    const created = await new PocketClient(base, app.config.ownerToken).api<{ url: string }>(
        "invite",
        {
            role: "guest",
            session: String(session),
        },
    );
    const link = new URL(created.url.replace(/^https?:\/\/[^/]+/, base));
    const token = await redeemInvite(link, "Tess");
    const me = await new PocketClient(base, token).api<{ user: { name: string; role: string } }>(
        "me",
    );

    assert.deepEqual([me.user.name, me.user.role], ["Tess", "guest"]);
    await assert.rejects(redeemInvite(link, "Again"), /expired, or was used/);
    await assert.rejects(redeemInvite(new URL(`${base}/somewhere`), "x"), /not an invite link/);
    assert.equal(tokenOfLoginLink(new URL(`${base}/login?token=abc`)), "abc");
    assert.equal(tokenOfLoginLink(new URL(`${base}/s/1?token=abc`)), undefined);
});

test("a saved sign-in is in a file only its owner can read", () => {
    const file = join(root, "tui", "credentials.json");

    saveToken(`${base}/`, "secret-token", file);
    assert.equal(savedToken(base, file), "secret-token");
    assert.equal(lastServer(file), base);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, "tui")).mode & 0o777, 0o700);
    assert.equal(forgetToken(base, file), true);
    assert.equal(savedToken(base, file), undefined);
});

test("the client creates, renames, archives sessions and lists folders via the web app's routes", async () => {
    const client = new PocketClient(base, app.config.ownerToken);
    const fsListing = await client.listFolders(app.defaultCwd);

    assert.equal(fsListing.path, app.defaultCwd);
    assert.ok(Array.isArray(fsListing.dirs));
    assert.ok(Array.isArray(fsListing.recent));

    const created = await client.createSession({ cwd: app.defaultCwd, title: "TUI created" });

    assert.ok(created.id > 0);
    await client.updateSession(created.id, { title: "TUI renamed" });
    await client.updateSession(created.id, { archived: true });

    const list = await client.api<{ id: number; title?: string; archived?: boolean }[]>("sessions");
    const found = list.find((item) => item.id === created.id);

    assert.equal(found?.title, "TUI renamed");
    assert.equal(found?.archived, true);
});

test("the client configures model/thinking, uploads files, lists files/prompts, and runs !/!! shell commands", async () => {
    const client = new PocketClient(base, app.config.ownerToken);
    const id = Number(session);

    await client.configure(id, { thinkingLevel: "low" });
    const prompts = await client.prompts(id);

    assert.ok(Array.isArray(prompts));

    const fileList = await client.files(id);

    assert.ok(Array.isArray(fileList.files));
    assert.equal(typeof fileList.version, "string");

    const uploaded = await client.uploadFile(
        id,
        "hello.txt",
        Buffer.from("attached from tui\n", "utf8"),
        "text/plain",
    );

    assert.equal(uploaded.name, "hello.txt");
    assert.ok(uploaded.size > 0);

    const shellRes = await client.runShell(id, "echo tui-shell-ok", false);

    assert.ok(shellRes.taskId > 0);

    const bg = await client.backgroundTasks(id);

    assert.ok(Array.isArray(bg.tasks));

    const typing = await client.setTyping(id, "pi");

    assert.equal(typing.ok, true);
    await client.setTyping(id, null);

    // Paging route `GET /api/c/:id/context` works on a real session.
    const live = new Live(client);

    live.open(id);

    try {
        await until(
            () => live.state.view !== undefined && live.state.view.order.length > 0,
            "view",
        );
        const lastId = live.state.view!.order.at(-1)!;
        const earlier = await client.loadEarlier(id, lastId, 10);

        assert.ok(Array.isArray(earlier));
    } finally {
        live.stop();
    }
});

test("finding 14 & 15: registered extension command dispatches with commandId, checks taskId receipt, and invalid 200 JSON throws ApiError(0)", async () => {
    const { writeFileSync } = await import("node:fs");
    const extFile = "tui-echo-cmd.ts";

    writeFileSync(
        join(app.dataDir, "extensions", extFile),
        `/** TUI test command. */
export default (_host, web) => {
    web.command("tui-ping", {
        description: "Test command for TUI",
        scope: "conversation",
        handler: async (args) => ({ type: "toast", level: "info", message: "pong:" + args }),
    });
};
`,
    );
    await app.setExtensionEnabled(owner(app), extFile, true);
    const cmd = app.webs.commands().find((c) => c.name === "tui-ping");

    assert.ok(cmd !== undefined, "extension command should be registered");

    const client = new PocketClient(base, app.config.ownerToken);
    const reqId = crypto.randomUUID();
    const first = await client.extensionCommand(Number(session), cmd.id, "hello", reqId);

    assert.equal(first.type, "toast");
    assert.equal(first.message, "pong:hello");
    assert.equal(typeof (first as { taskId?: unknown }).taskId, "number");

    // Retrying with the same requestId returns the same taskId receipt cleanly.
    const retry = await client.extensionCommand(Number(session), cmd.id, "hello", reqId);

    assert.equal((retry as { taskId?: number }).taskId, (first as { taskId?: number }).taskId);

    // Invalid HTML/non-JSON HTTP 200 (e.g. proxy login page) must throw ApiError with status 0, never succeed.
    const badServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Proxy Sign-In</body></html>");
    });

    await new Promise<void>((resolve) => badServer.listen(0, loopback, resolve));

    try {
        const badBase = `http://${loopback}:${(badServer.address() as { port: number }).port}`;
        const badClient = new PocketClient(badBase, "tok");

        await assert.rejects(badClient.submit(1, "hello"), (error: unknown) => {
            assert.ok(error instanceof ApiError);
            assert.equal(error.status, 0);

            return true;
        });
    } finally {
        badServer.closeAllConnections();
        badServer.close();
    }
});

test("protocol 6 against the real server sends incremental orderFrom updates and full order on reconnect", async () => {
    const p6Session = await newSession(app);
    const id = Number(p6Session);
    const client = new PocketClient(base, app.config.ownerToken);
    const receivedViews: { full: boolean; order?: number[]; orderFrom?: number }[] = [];
    const origListen = client.listen.bind(client);

    client.listen = (sess, onEvent, signal, protocol) => {
        assert.equal(protocol, 6);

        return origListen(
            sess,
            (ev) => {
                if (ev.event === "view") {
                    const v = ev.data as { full: boolean; order?: number[]; orderFrom?: number };

                    receivedViews.push({
                        full: v.full,
                        ...(v.order === undefined ? {} : { order: v.order }),
                        ...(v.orderFrom === undefined ? {} : { orderFrom: v.orderFrom }),
                    });
                }

                onEvent(ev);
            },
            signal,
            protocol,
        );
    };

    const live = new Live(client);

    live.open(id);

    try {
        await until(() => live.state.view !== undefined, "initial view");
        // Seed first exchange so order is non-empty, then send a second message to observe incremental orderFrom.
        await client.submit(id, "first protocol-6 turn");
        await until(() => (live.state.view?.order.length ?? 0) >= 2, "first turn committed");

        const countBefore = live.state.view!.order.length;
        const idxBefore = receivedViews.length;

        await client.submit(id, "second protocol-6 turn");
        await until(
            () => (live.state.view?.order.length ?? 0) >= countBefore + 2,
            "second turn committed",
        );

        const deltaOrderEvent = receivedViews
            .slice(idxBefore)
            .find((v) => !v.full && v.orderFrom !== undefined && v.order !== undefined);

        assert.ok(
            deltaOrderEvent !== undefined,
            "protocol 6 server must send incremental orderFrom on appended entries",
        );
        assert.ok(
            deltaOrderEvent.orderFrom! >= countBefore,
            `expected orderFrom >= ${countBefore}, got ${deltaOrderEvent.orderFrom}`,
        );
        assert.ok(
            deltaOrderEvent.order!.length < live.state.view!.order.length,
            "incremental order tail must be strictly smaller than full order",
        );

        // Break the stream and confirm reconnect delivers a full order again.
        const idxBeforeBreak = receivedViews.length;

        server.closeAllConnections();
        await until(
            () =>
                receivedViews
                    .slice(idxBeforeBreak)
                    .some(
                        (v) =>
                            v.full &&
                            v.orderFrom === undefined &&
                            (v.order?.length ?? 0) >= countBefore + 2,
                    ),
            "full view after reconnect",
        );
    } finally {
        live.stop();
    }
});

test("REST client timeout aborts stalled calls as ApiError(0), respects scope abort, and keeps sends retryable with same requestId", async () => {
    const hangServer = createServer((_req, _res) => {
        // Intentionally never respond to simulate a dead half-open connection.
    });

    await new Promise<void>((resolve) => hangServer.listen(0, loopback, resolve));

    try {
        const hangBase = `http://${loopback}:${(hangServer.address() as { port: number }).port}`;
        const client = new PocketClient(hangBase, "tok", { timeoutMs: 80 });

        await assert.rejects(client.submit(1, "hello", "req-timeout-1"), (error: unknown) => {
            assert.ok(error instanceof ApiError);
            assert.equal(error.status, 0);
            assert.match(error.message, /timed out/i);

            return true;
        });

        // Caller AbortSignal still aborts immediately before the client timeout.
        const slowClient = new PocketClient(hangBase, "tok", { timeoutMs: 10_000 });
        const ac = new AbortController();

        setTimeout(() => ac.abort(), 20);
        await assert.rejects(slowClient.api("me", undefined, ac.signal), (error: unknown) => {
            assert.equal((error as Error).name, "AbortError");

            return true;
        });
    } finally {
        hangServer.closeAllConnections();
        hangServer.close();
    }

    // End-to-end Screen retry check: a timed-out send unlocks and retries with the exact same requestId.
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Timeout Retry" }));
        await h.flush();

        const timedOut = h.client.defer<{ submissionId: number }>("submit");

        h.type("ship release once");
        h.feed("\r");
        await h.flush();

        const firstReqId = h.client.calls.filter((c) => c.method === "submit")[0]!.args[2];

        timedOut.reject(new ApiError(0, "Request to http://127.0.0.1 timed out."));
        const afterTimeout = await h.flush();

        assert.match(afterTimeout.text, /ship release once/);
        assert.ok(!afterTimeout.text.includes("Sending…"), "timeout must release the send lock");

        h.feed("\r");
        await h.flush();
        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2);
        assert.equal(
            submits[1]!.args[2],
            firstReqId,
            "retrying a timed-out send must preserve the same requestId",
        );
    } finally {
        h.stop();
    }
});
