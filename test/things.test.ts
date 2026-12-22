// Saved Widget Things: global identity, immutable versions, grants/scope/share, signed frames/CSP, shared state,
// presence/SSE, error reports, sends into conversations, agent tool, limits, cleanup and restart.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    say,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { EventEmitter } from "node:events";
import { thingsRoutes } from "../src/server/http/things.ts";
import type { ApiRequest } from "../src/server/http/io.ts";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { LiveDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
    ThingBodyDoc,
    ThingFrameTicketsDoc,
    ThingSharesDoc,
    ThingStateDoc,
} from "../src/server/docs.ts";
import createThings from "../src/server/extensions/things.ts";
import type { PocketHost } from "../src/server/host.ts";
import { projectEntry } from "../src/server/projection.ts";

const dataDir = join(root, "data-things");
let app: App;
let server: Server;
let port = 0;
let now = 1_700_000_000_000;

const release = Promise.withResolvers<void>();

before(async () => {
    app = await openApp(
        scriptedModel(async (request) => {
            if (lastText(request).text.endsWith("make widgets for me")) {
                await release.promise;
            }

            return fauxAssistantMessage("ok");
        }),
        dataDir,
        () => now,
    );

    const { createHandler } = await import("../src/server/http.ts");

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

const base = () => `http://127.0.0.1:${port}`;

async function call(
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    const response = await fetch(`${base()}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = undefined;

    try {
        parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
        parsed = undefined;
    }

    return { status: response.status, json: parsed, text, headers: response.headers };
}

async function session(): Promise<ConversationId> {
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    return (await app.commands.createSession(owner(app), { cwd: work })).id;
}

async function makeThing(
    token: string,
    name: string,
    html: string,
    more: Record<string, unknown> = {},
): Promise<{ id: string; version: any; thing: any }> {
    const made = await call(token, "POST", "/api/things", { name, html, ...more });

    assert.equal(made.status, 201, made.text);

    return { id: made.json.thing.id, version: made.json.version, thing: made.json.thing };
}

type SseEvent = { event: string; data: any };

function openSse(token: string, thingId: string) {
    const controller = new AbortController();
    const events: SseEvent[] = [];
    let closed = false;
    let status = 0;

    const ready = (async () => {
        const response = await fetch(`${base()}/api/things/${thingId}/stream`, {
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
        });

        status = response.status;

        if (response.status !== 200) {
            return response;
        }

        void (async () => {
            const reader = response.body!.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            try {
                while (true) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    buffer += decoder.decode(value, { stream: true });
                    let at: number;

                    while ((at = buffer.indexOf("\n\n")) >= 0) {
                        const block = buffer.slice(0, at);

                        buffer = buffer.slice(at + 2);
                        let event = "message";
                        let data = "";

                        for (const line of block.split("\n")) {
                            if (line.startsWith("event: ")) {
                                event = line.slice(7);
                            } else if (line.startsWith("data: ")) {
                                data += line.slice(6);
                            }
                        }

                        if (data !== "") {
                            events.push({ event, data: JSON.parse(data) });
                        }
                    }
                }
            } catch {
                // Aborted or closed by the server.
            } finally {
                closed = true;
            }
        })();

        return response;
    })();

    const waitFor = async (
        event: string,
        predicate: (data: any) => boolean = () => true,
        timeoutMs = 5000,
    ): Promise<any> => {
        const started = Date.now();

        while (Date.now() - started < timeoutMs) {
            const found = events.find((each) => each.event === event && predicate(each.data));

            if (found !== undefined) {
                return found.data;
            }

            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        throw new Error(
            `Timed out waiting for ${event}; saw ${events.map((each) => each.event).join(", ")}`,
        );
    };

    return {
        ready,
        events,
        waitFor,
        isClosed: () => closed,
        status: () => status,
        close: () => controller.abort(),
    };
}

test("create, list/search, details, immutable versions, edits, grants, and delete", async () => {
    const me = app.config.ownerToken;
    const guest = app.config.addUser("Gus", "guest");
    const viewer = app.config.addUser("Via", "viewer");

    const made = await makeThing(me, "Counter", "<!doctype html><h1>one</h1>", {
        description: "A counter widget",
    });

    assert.match(
        made.id,
        /^thg_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(made.version.version, 1);
    assert.equal(made.thing.kind, "html-widget");
    assert.equal(made.thing.ownerName, "Owner");
    assert.equal(made.thing.scope, "private");

    const detail = await call(me, "GET", `/api/things/${made.id}?html=1`);

    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json.thing.name, "Counter");
    assert.equal(detail.json.access.role, "admin");
    assert.deepEqual(detail.json.access.capabilities, { read: true, write: true, admin: true });
    assert.equal(detail.json.latestHtml, "<!doctype html><h1>one</h1>");
    assert.equal(detail.json.newest.version, 1);

    // Hidden from others and from the list until granted; no existence oracle.
    assert.equal((await call(guest.token, "GET", `/api/things/${made.id}`)).status, 404);
    assert.equal((await call(guest.token, "GET", "/api/things")).json.items.length, 0);
    assert.equal((await call(me, "POST", "/api/things", { name: "No", html: "" })).status, 400);
    assert.equal(
        (await call(viewer.token, "POST", "/api/things", { name: "No", html: "<p>x</p>" })).status,
        403,
    );

    // Owner lists and searches.
    const listed = await call(me, "GET", "/api/things?q=counter");

    assert.equal(listed.status, 200);
    assert.deepEqual(
        listed.json.items.map((each: any) => each.id),
        [made.id],
    );
    assert.equal(listed.json.items[0].size, Buffer.byteLength("<!doctype html><h1>one</h1>"));
    assert.equal((await call(me, "GET", "/api/things?q=zzz")).json.items.length, 0);

    // Grant viewer: read + source, no write.
    const grant = await call(me, "PUT", `/api/things/${made.id}/grants/${guest.user.id}`, {
        role: "viewer",
    });

    assert.equal(grant.status, 200, grant.text);
    assert.equal(grant.json.grant.role, "viewer");
    assert.equal(
        (await call(guest.token, "GET", `/api/things/${made.id}`)).json.access.role,
        "viewer",
    );
    assert.equal(
        (await call(guest.token, "POST", `/api/things/${made.id}/versions`, { html: "<p>no</p>" }))
            .status,
        403,
    );

    const grants = await call(me, "GET", `/api/things/${made.id}/grants`);

    assert.equal(grants.json.items.length, 2);
    assert.ok(grants.json.items.some((each: any) => each.owner === true && each.role === "admin"));
    assert.ok(
        grants.json.items.some(
            (each: any) => each.personId === guest.user.id && each.role === "viewer",
        ),
    );

    // Grant participant: writes new versions.
    await call(me, "PUT", `/api/things/${made.id}/grants/${guest.user.id}`, {
        role: "participant",
    });

    const second = await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
        html: "<!doctype html><h1>two</h1><p>a</p><p>a</p>",
    });

    assert.equal(second.status, 201, second.text);
    assert.equal(second.json.version.version, 2);
    assert.equal(
        second.json.version.size,
        Buffer.byteLength("<!doctype html><h1>two</h1><p>a</p><p>a</p>"),
    );

    // Exact edits applied to the newest; a refused edit writes nothing.
    const edited = await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
        edits: [{ old: "<h1>two</h1>", new: "<h1>three</h1>" }],
    });

    assert.equal(edited.status, 201, edited.text);
    assert.equal(edited.json.version.version, 3);
    const beforeBad = await call(me, "GET", `/api/things/${made.id}/versions`);

    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
                edits: [{ old: "<p>a</p>", new: "<p>b</p>" }],
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
                edits: [{ old: "missing", new: "x" }],
            })
        ).status,
        400,
    );
    assert.deepEqual(
        (await call(me, "GET", `/api/things/${made.id}/versions`)).json.items,
        beforeBad.json.items,
    );

    // Stale expectedVersion refuses; current expectedVersion accepts.
    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
                html: "<p>four</p>",
                expectedVersion: 2,
            })
        ).status,
        409,
    );
    const fourth = await call(guest.token, "POST", `/api/things/${made.id}/versions`, {
        html: "<!doctype html><p>four</p>",
        expectedVersion: 3,
    });

    assert.equal(fourth.status, 201, fourth.text);
    assert.equal(fourth.json.version.version, 4);

    // Old versions stay immutable and readable as text.
    const v1 = await call(guest.token, "GET", `/api/things/${made.id}/versions/1`);

    assert.equal(v1.status, 200);
    assert.equal(v1.json.version.version, 1);
    assert.equal(v1.json.html, "<!doctype html><h1>one</h1>");
    assert.equal(
        (await call(guest.token, "GET", `/api/things/${made.id}/versions/99`)).status,
        404,
    );

    // Size limit: 2 MiB of UTF-8.
    const huge = await call(me, "POST", `/api/things/${made.id}/versions`, {
        html: "x".repeat(2 * 1024 * 1024 + 1),
    });

    assert.equal(huge.status, 413);

    // PATCH metadata: admin only, expectedRevision checked; grants update; revoking loses access.
    assert.equal(
        (await call(guest.token, "PATCH", `/api/things/${made.id}`, { name: "Nope" })).status,
        403,
    );
    const current = await call(me, "GET", `/api/things/${made.id}`);

    assert.equal(
        (
            await call(me, "PATCH", `/api/things/${made.id}`, {
                name: "Renamed",
                expectedRevision: current.json.thing.revision - 1,
            })
        ).status,
        409,
    );
    const patched = await call(me, "PATCH", `/api/things/${made.id}`, {
        name: "Renamed",
        description: null,
        expectedRevision: current.json.thing.revision,
    });

    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.thing.name, "Renamed");
    assert.equal(patched.json.thing.description, undefined);

    const removedGrant = await call(me, "DELETE", `/api/things/${made.id}/grants/${guest.user.id}`);

    assert.equal(removedGrant.status, 200);
    assert.equal((await call(guest.token, "GET", `/api/things/${made.id}`)).status, 404);
    assert.equal(
        (await call(me, "DELETE", `/api/things/${made.id}/grants/${guest.user.id}`)).status,
        200,
    );

    // Scope session: people who can see the session get read.
    const conv = await session();
    const scoped = app.config.addUser("Sco", "viewer", [String(conv)]);
    const other = app.config.addUser("Oth", "viewer", []);

    // A viewer-scoped person cannot create; the owner creates a session-scoped Thing.
    const shared = await makeThing(me, "Session widget", "<p>s</p>", {
        scope: "session",
        conversationId: Number(conv),
    });

    assert.equal((await call(scoped.token, "GET", `/api/things/${shared.id}`)).status, 200);
    assert.equal((await call(other.token, "GET", `/api/things/${shared.id}`)).status, 404);
    assert.equal((await call(scoped.token, "GET", "/api/things")).json.items.length, 1);

    // Scope shared: any signed-in person reads; only explicit grants/owner write.
    const open = await makeThing(me, "Shared widget", "<p>open</p>", { scope: "shared" });

    assert.equal((await call(viewer.token, "GET", `/api/things/${open.id}`)).status, 200);
    assert.equal(
        (await call(viewer.token, "POST", `/api/things/${open.id}/versions`, { html: "<p>x</p>" }))
            .status,
        403,
    );
    assert.equal(
        (
            await call(me, "POST", "/api/things", {
                name: "Bad scope",
                html: "<p>x</p>",
                scope: "session",
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", "/api/things", {
                name: "Missing session",
                html: "<p>x</p>",
                scope: "session",
                conversationId: 987654,
            })
        ).status,
        404,
    );

    // Delete removes record, versions, state, shares and tickets.
    await call(me, "POST", `/api/things/${shared.id}/state`, { ops: [["s", ["a"], 1]] });
    const share = await call(me, "POST", `/api/things/${shared.id}/shares`, {});
    const frame = await call(me, "POST", `/api/things/${shared.id}/frame`, {});

    assert.equal(share.status, 201);
    assert.equal(frame.status, 200);

    const deleted = await call(me, "DELETE", `/api/things/${shared.id}`);

    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.json.versions, 1);
    assert.equal((await call(me, "GET", `/api/things/${shared.id}`)).status, 404);
    assert.equal((await call(me, "GET", `/api/things/${shared.id}/state`)).status, 404);
    assert.equal((await fetch(`${base()}${frame.json.url}`)).status, 410);
    assert.equal((await fetch(`${base()}${share.json.share.path}`)).status, 404);
    assert.equal((await call(me, "DELETE", `/api/things/${shared.id}`)).status, 404);
    assert.equal(await app.harness.snapshot(ThingBodyDoc, `${shared.id}@1`, context), undefined);
    assert.equal(await app.harness.snapshot(ThingStateDoc, shared.id, context), undefined);
    assert.equal(
        await app.harness
            .snapshot(ThingFrameTicketsDoc, context)
            .then((doc) =>
                Object.values(doc?.items ?? {}).some((ticket) => ticket.thingId === shared.id),
            ),
        false,
    );
    assert.equal(
        await app.harness
            .snapshot(ThingSharesDoc, context)
            .then((doc) => Object.values(doc?.items ?? {}).some((s) => s.thingId === shared.id)),
        false,
    );

    app.config.removeUser(guest.user.id);
    app.config.removeUser(viewer.user.id);
    app.config.removeUser(scoped.user.id);
    app.config.removeUser(other.user.id);
});

test("signed frames are one-use, opaque-origin sandboxed, and public shares are read-only", async () => {
    const me = app.config.ownerToken;
    const guest = app.config.addUser("Framed", "guest");
    const html =
        "<!doctype html><html><body><h1>Frame</h1><script>window.x=1</script></body></html>";
    const made = await makeThing(me, "Frame test", html);

    const ticket = await call(me, "POST", `/api/things/${made.id}/frame`, {});

    assert.equal(ticket.status, 200, ticket.text);
    assert.equal(ticket.json.version, 1);
    assert.match(ticket.json.url, new RegExp(`^/widget/frame/${made.id}/1\\?t=[0-9a-f]{64}$`));
    assert.equal(ticket.json.expiresAt, now + 60_000);

    // Wrong version does not consume the ticket; the right one works once, without a cookie.
    assert.equal(
        (
            await fetch(
                `${base()}/widget/frame/${made.id}/2${ticket.json.url.split("?")[1]! ? `?${ticket.json.url.split("?")[1]}` : ""}`,
            )
        ).status,
        403,
    );
    const first = await fetch(`${base()}${ticket.json.url}`);

    assert.equal(first.status, 200);
    const csp = first.headers.get("content-security-policy") ?? "";
    const body = await first.text();

    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /sandbox allow-scripts allow-modals/);
    assert.ok(!csp.includes("allow-same-origin"), "the frame must have an opaque origin");
    assert.match(csp, /frame-ancestors 'self'/);
    assert.match(csp, /frame-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.equal(first.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(first.headers.get("referrer-policy"), "no-referrer");
    assert.equal(first.headers.get("x-content-type-options"), "nosniff");
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.match(body, /^<!doctype html><script>.*pocket-html-widget.*<\/script><html>/s);
    assert.ok(body.indexOf("pocket-html-widget") < body.indexOf("window.x=1"));
    assert.match(body, /createElement|MessageChannel/);

    // One use only, and the stored HTML was not changed.
    assert.equal((await fetch(`${base()}${ticket.json.url}`)).status, 410);
    assert.equal((await call(me, "GET", `/api/things/${made.id}/versions/1`)).json.html, html);

    // Expiry and access revocation.
    const expiredTicket = await call(me, "POST", `/api/things/${made.id}/frame`, {});

    now += 61_000;
    assert.equal((await fetch(`${base()}${expiredTicket.json.url}`)).status, 410);
    now -= 61_000;

    await call(me, "PUT", `/api/things/${made.id}/grants/${guest.user.id}`, { role: "viewer" });
    const guestTicket = await call(guest.token, "POST", `/api/things/${made.id}/frame`, {});
    const guestGranted = await fetch(`${base()}${guestTicket.json.url}`);

    assert.equal(guestGranted.status, 200);
    await guestGranted.text();

    const revokedTicket = await call(guest.token, "POST", `/api/things/${made.id}/frame`, {});

    await call(me, "DELETE", `/api/things/${made.id}/grants/${guest.user.id}`);
    assert.equal((await fetch(`${base()}${revokedTicket.json.url}`)).status, 403);
    assert.equal((await fetch(`${base()}${revokedTicket.json.url}`)).status, 410);

    // Public share: read-only, sandboxed, no bridge, follows newest or pinned, revocable and expiring.
    const follow = await call(me, "POST", `/api/things/${made.id}/shares`, { hours: 24 });
    const pinned = await call(me, "POST", `/api/things/${made.id}/shares`, { version: 1 });

    assert.equal(follow.status, 201, follow.text);
    assert.match(follow.json.share.token, /^[0-9a-f]{32}$/);
    assert.equal(follow.json.share.path, `/widget/share/${follow.json.share.token}`);
    assert.equal(follow.json.share.expiresAt, now + 24 * 60 * 60 * 1000);

    const shared = await fetch(`${base()}${follow.json.share.path}`);

    assert.equal(shared.status, 200);
    const sharedBody = await shared.text();
    const sharedCsp = shared.headers.get("content-security-policy") ?? "";

    assert.equal(sharedBody, html);
    assert.match(sharedCsp, /sandbox allow-scripts allow-modals/);
    assert.ok(!sharedCsp.includes("allow-same-origin"));
    assert.match(sharedCsp, /frame-ancestors 'none'/);

    await call(me, "POST", `/api/things/${made.id}/versions`, { html: "<p>newest</p>" });
    assert.equal(await (await fetch(`${base()}${follow.json.share.path}`)).text(), "<p>newest</p>");
    assert.equal(await (await fetch(`${base()}${pinned.json.share.path}`)).text(), html);

    const listed = await call(me, "GET", `/api/things/${made.id}/shares`);

    assert.equal(listed.json.items.length, 2);
    assert.equal(
        (await call(guest.token, "POST", `/api/things/${made.id}/shares`, {})).status,
        404,
    );

    now += 24 * 60 * 60 * 1000 + 1;
    assert.equal((await fetch(`${base()}${follow.json.share.path}`)).status, 404);
    now -= 24 * 60 * 60 * 1000 + 1;

    assert.equal(
        (await call(me, "DELETE", `/api/things/${made.id}/shares/${pinned.json.share.token}`))
            .status,
        200,
    );
    assert.equal((await fetch(`${base()}${pinned.json.share.path}`)).status, 404);

    app.config.removeUser(guest.user.id);
});

test("widget body limits allow maximum escaped HTML, versions and state; version strings are canonical", async () => {
    const token = app.config.ownerToken;
    const html = "\x01".repeat(2 * 1024 * 1024);
    const { id } = await makeThing(token, "Limit", html);
    const versions = `/api/things/${id}/versions`;
    const version = await call(token, "POST", versions, { html });

    assert.equal(version.status, 201, version.text);
    assert.equal(version.json.version.size, 2 * 1024 * 1024);
    const badHtml = await call(token, "POST", versions, { html: html + "a" });

    assert.equal(badHtml.status, 413);
    assert.match(badHtml.text, /2 MiB/);

    for (const invalid of ["01", "1e0", "+1", "0x1", "1.0", "%201"]) {
        assert.equal((await call(token, "GET", versions + "/" + invalid)).status, 400);
    }

    const text = "x".repeat(1024 * 1024 - JSON.stringify({ text: "" }).length);
    const state = `/api/things/${id}/state`;
    const response = await fetch(base() + state, {
        method: "POST",
        headers: {
            authorization: "Bearer " + token,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ ops: [["s", ["text"], text]] }).replace(
            text,
            "\\u0078".repeat(text.length),
        ),
    });

    assert.equal(response.status, 200);
    assert.equal((await response.json()).value.text.length, text.length);
    const badState = await call(token, "POST", state, { ops: [["a", ["text"], "x"]] });

    assert.equal(badState.status, 413);
    assert.match(badState.text, /1 MiB/);
    assert.equal((await call(token, "PATCH", `/api/things/${id}`, { name: text })).status, 413);
    await app.things.remove(owner(app), id);
});

test("state events preserve the original ops when later ops change an inserted value", async () => {
    const me = owner(app);
    const { thing } = await app.things.create(me, { name: "Ops", html: "ops" });
    const stream = openSse(app.config.ownerToken, thing.id);

    try {
        await stream.waitFor("ready");
        const ops = [
            ["s", ["list"], []],
            ["p", ["list"], 0, 0, [1]],
        ];
        const changed = await app.things.changeState(me, thing.id, { ops });
        const event = await stream.waitFor("state");

        assert.deepEqual(event.ops[0][2], []);
        assert.deepEqual(event.ops, ops);
        assert.deepEqual(changed.value, { list: [1] });
    } finally {
        stream.close();
        await app.things.remove(me, thing.id);
    }
});

test("widget sends recheck the widget and person inside both admission paths", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Sender", "guest").user;
    const conversationId = await session();

    for (const mode of ["grant", "delete", "person"]) {
        const { thing } = await app.things.create(me, { name: mode, html: mode });

        await app.things.setGrant(me, thing.id, guest.id, "viewer");
        const off = app.turnNotes.add("widget-race", async () => {
            if (mode === "delete") {
                await app.things.remove(me, thing.id);

                return undefined;
            }

            if (mode === "grant") {
                await app.things.removeGrant(me, thing.id, guest.id);
            } else {
                await app.setAccess(me, guest.id, { role: "viewer" });
            }

            return "note";
        });

        try {
            await assert.rejects(
                app.things.send(guest, thing.id, {
                    conversationId,
                    version: 1,
                    requestId: mode,
                    value: mode,
                }),
                /No such thing|cannot send|cannot steer|not send|can only watch|view this session/i,
            );
        } finally {
            off();
        }
    }

    assert.equal((await app.transcripts.allEntries(conversationId, true)).length, 0);
    await app.removeUser(me, guest.id);
});

test("hidden widget values never reach entries, annotations, the model or events; retries after restart stay silent", async () => {
    const dir = join(root, "widget-hidden");
    const first = await openApp(scriptedModel(), dir);
    const conversationId = await newSession(first);
    const secret = 'sensitive"value';
    const { thing } = await first.things.create(owner(first), { name: secret, html: "ok" });
    const input = {
        conversationId,
        version: 1,
        requestId: "retry",
        value: { [secret]: secret, number: 123456789 },
    };
    const events: string[] = [];
    const notes: string[] = [];

    const on = (target: App) => {
        target.hidden.add({ value: secret, label: "hidden", conversationId });
        target.hidden.add({ value: "123456789", label: "number", conversationId });
        target.events.on("message.sent", (event) => events.push(event.text));
        target.turnNotes.add("capture", ({ text }) => {
            notes.push(text);

            return "ok";
        });
    };

    on(first);
    let sent;

    try {
        sent = await first.things.send(owner(first), thing.id, input);
        await until(
            () => events.length === 1 && !first.busyConversations().includes(conversationId),
            "message to settle",
        );
        const entries = await (
            await first.conversation(conversationId)
        ).entries({}, 100, undefined, context);
        const entry = entries.items.find((item) => item.kind === "pocket.widget-send")!;
        const data = entry.data as { name: string; json: string };

        assert.equal(data.name, "[hidden]");
        assert.deepEqual(JSON.parse(data.json), { "[hidden]": "[hidden]", number: "[number]" });
        assert.doesNotMatch(JSON.stringify([entry, notes, events]), /sensitive|123456789/);
        assert.match(events[0]!, /hidden/);
        assert.deepEqual(notes, events);
    } finally {
        await first.close();
    }

    const second = await openApp(scriptedModel(), dir);

    try {
        on(second);
        const retried = await second.things.send(owner(second), thing.id, input);

        assert.equal(retried.submissionId, sent.submissionId);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(events.length, 1);
        assert.equal(notes.length, 1);
    } finally {
        await second.close();
    }
});

test("shared state: deltas, full values, atomic validation, revisions, and limits", async () => {
    const me = app.config.ownerToken;
    const made = await makeThing(me, "State test", "<p>s</p>");

    const initial = await call(me, "GET", `/api/things/${made.id}/state`);

    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json, { value: {}, revision: 0 });

    const set = await call(me, "POST", `/api/things/${made.id}/state`, {
        ops: [
            ["s", ["count"], 1],
            ["s", ["list"], ["a", "b"]],
        ],
    });

    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.revision, 1);
    assert.deepEqual(set.json.value, { count: 1, list: ["a", "b"] });

    // Splice, append text, delete, and array move in one atomic change.
    const complex = await call(me, "POST", `/api/things/${made.id}/state`, {
        ops: [
            ["p", ["list"], 1, 1, ["x", "y"]],
            ["s", ["text"], "hi"],
            ["a", ["text"], " there"],
            ["d", ["count"]],
        ],
    });

    assert.equal(complex.status, 200, complex.text);
    assert.equal(complex.json.revision, 2);
    assert.deepEqual(complex.json.value, { list: ["a", "x", "y"], text: "hi there" });

    // A refused op leaves the whole change unapplied.
    const refused = await call(me, "POST", `/api/things/${made.id}/state`, {
        ops: [
            ["s", ["good"], true],
            ["d", ["missing", "key"]],
        ],
    });

    assert.equal(refused.status, 400);
    assert.deepEqual((await call(me, "GET", `/api/things/${made.id}/state`)).json, {
        value: { list: ["a", "x", "y"], text: "hi there" },
        revision: 2,
    });

    // Root replacement and prototype pollution are refused.
    assert.equal(
        (await call(me, "POST", `/api/things/${made.id}/state`, { ops: [["r", {}]] })).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/state`, {
                ops: [["s", ["__proto__", "polluted"], true]],
            })
        ).status,
        400,
    );
    assert.equal(({} as any).polluted, undefined);
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/state`, {
                ops: [["s", ["big"], "x".repeat(1024 * 1024)]],
            })
        ).status,
        413,
    );
    assert.equal((await call(me, "POST", `/api/things/${made.id}/state`, { ops: [] })).status, 400);

    // expectedRevision conflict changes nothing; concurrent distinct keys both survive.
    const stale = await call(me, "POST", `/api/things/${made.id}/state`, {
        ops: [["s", ["late"], 1]],
        expectedRevision: 1,
    });

    assert.equal(stale.status, 409);
    const [left, right] = await Promise.all([
        call(me, "POST", `/api/things/${made.id}/state`, { ops: [["s", ["left"], 1]] }),
        call(me, "POST", `/api/things/${made.id}/state`, { ops: [["s", ["right"], 2]] }),
    ]);

    assert.equal(left.status, 200);
    assert.equal(right.status, 200);
    const afterBoth = await call(me, "GET", `/api/things/${made.id}/state`);

    assert.equal(afterBoth.json.revision, 4);
    assert.equal(afterBoth.json.value.left, 1);
    assert.equal(afterBoth.json.value.right, 2);

    // State survives a new version (versions do not roll back state).
    await call(me, "POST", `/api/things/${made.id}/versions`, { html: "<p>v2</p>" });
    assert.equal((await call(me, "GET", `/api/things/${made.id}/state`)).json.revision, 4);
});

test("widget streams bound startup and blocked queues, wait for drain and cut off a 30-second stall", async (t) => {
    const me = owner(app);
    const guest = app.config.addUser("Slow", "guest").user;
    const conversationId = await session();
    const { thing } = await app.things.create(me, {
        name: "Stream",
        html: "ok",
        scope: "session",
        conversationId,
    });

    const start = () => {
        const frames: string[] = [];
        const response = Object.assign(new EventEmitter(), {
            destroyed: false,
            writableLength: 0,
            blocked: true,
            writeHead() {},
            write(text: string) {
                frames.push(text);

                return !this.blocked;
            },
            destroy() {
                this.destroyed = true;
                response.emit("close");
            },
            end() {
                response.emit("close");
            },
        });
        const ready = thingsRoutes(
            {
                app,
                request: new EventEmitter(),
                response,
                user: guest,
                url: new URL(base()),
            } as unknown as ApiRequest,
            [thing.id, "stream"],
        );

        return { response, frames, ready };
    };

    const early = start();

    for (let i = 0; i < 260; i++) {
        app.thingHub.broadcast(thing.id, "errors", { errors: null });
    }

    await early.ready;
    assert.equal(early.response.destroyed, true);
    assert.equal(early.frames.length, 0);
    const burst = start();

    await burst.ready;
    app.thingHub.broadcast(thing.id, "state", {
        revision: 1,
        value: { big: "x".repeat(8 * 1024 * 1024) },
    });
    assert.equal(burst.response.destroyed, true);
    const stalled = start();

    await stalled.ready;
    assert.equal(stalled.frames.length, 1);
    stalled.response.blocked = false;
    stalled.response.emit("drain");
    assert.match(stalled.frames.at(-1)!, /event: presence/);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    stalled.response.blocked = true;
    app.thingHub.broadcast(thing.id, "errors", { errors: null });
    app.thingHub.broadcast(thing.id, "version", { newestVersion: 2 });
    assert.doesNotMatch(stalled.frames.join(""), /event: version/);
    t.mock.timers.tick(29_999);
    assert.equal(stalled.response.destroyed, false);
    t.mock.timers.tick(1);
    assert.equal(stalled.response.destroyed, true);
    t.mock.timers.reset();
    const denied = start();

    await denied.ready;
    app.thingHub.broadcast(thing.id, "errors", { errors: "queued" });
    app.config.updateUser(guest.id, { sessions: [] });
    denied.response.blocked = false;
    denied.response.emit("drain");
    assert.equal(denied.response.destroyed, true);
    assert.doesNotMatch(denied.frames.join(""), /queued/);
    app.config.updateUser(guest.id, { sessions: undefined });
    const revoked = start();

    await revoked.ready;
    revoked.response.blocked = false;
    revoked.response.emit("drain");
    app.config.updateUser(guest.id, { sessions: [] });
    app.thingHub.broadcast(thing.id, "errors", { errors: "not permitted" });
    assert.doesNotMatch(revoked.frames.join(""), /not permitted/);
    assert.match(revoked.frames.at(-1)!, /forbidden/);
    assert.equal(app.thingHub.size(), 0);
    await app.removeUser(me, guest.id);
    await app.things.remove(me, thing.id);
});

test("streams: presence per person, full state events, version, metadata, close on revoked access and delete", async () => {
    const me = app.config.ownerToken;
    const guest = app.config.addUser("Spec", "guest");
    const made = await makeThing(me, "Stream test", "<p>v1</p>");

    await call(me, "PUT", `/api/things/${made.id}/grants/${guest.user.id}`, { role: "viewer" });
    const a = openSse(me, made.id);
    const b = openSse(guest.token, made.id);

    assert.equal((await a.ready).status, 200);
    assert.equal((await b.ready).status, 200);

    const readyA = await a.waitFor("ready");

    assert.equal(readyA.thingId, made.id);
    assert.equal(readyA.role, "admin");
    assert.deepEqual(readyA.state, { value: {}, revision: 0 });
    assert.equal(readyA.version, 1);
    assert.ok(readyA.presence.some((person: any) => person.personId === owner(app).id));

    const readyB = await b.waitFor("ready");

    assert.equal(readyB.role, "viewer");
    await a.waitFor("presence", (data) => data.people.length === 2);
    const people = await call(me, "GET", `/api/things/${made.id}/presence`);

    assert.equal(people.json.people.length, 2);
    assert.equal(people.json.people.find((p: any) => p.personId === guest.user.id).value, null);

    // Presence updates: visible to everyone, 4 KiB bound, 10/s limit.
    const set = await call(guest.token, "POST", `/api/things/${made.id}/presence`, {
        value: { cursor: 3 },
    });

    assert.equal(set.status, 200, set.text);
    const presence = await a.waitFor("presence", (data) =>
        data.people.some((p: any) => p.personId === guest.user.id && p.value?.cursor === 3),
    );

    assert.equal(presence.people.length, 2);
    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/presence`, {
                value: "x".repeat(4097),
            })
        ).status,
        413,
    );

    // 10 updates in the same window pass, the 11th is limited.
    for (let index = 0; index < 9; index++) {
        assert.equal(
            (
                await call(guest.token, "POST", `/api/things/${made.id}/presence`, {
                    value: { n: index },
                })
            ).status,
            200,
        );
    }

    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/presence`, {
                value: { n: 99 },
            })
        ).status,
        429,
    );

    // State event carries full value and ops to everyone; POST response carries full value too.
    const changed = await call(guest.token, "POST", `/api/things/${made.id}/state`, {
        ops: [["s", ["count"], 7]],
        requestId: "req-1",
    });

    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual(changed.json.value, { count: 7 });
    const eventA = await a.waitFor("state", (data) => data.revision === 1);

    assert.deepEqual(eventA.value, { count: 7 });
    assert.deepEqual(eventA.ops, [["s", ["count"], 7]]);
    assert.equal(eventA.requestId, "req-1");
    assert.equal(eventA.by.id, guest.user.id);
    const eventB = await b.waitFor("state", (data) => data.revision === 1);

    assert.deepEqual(eventB.value, { count: 7 });

    // New version, metadata/grants changes arrive as events.
    await call(me, "POST", `/api/things/${made.id}/versions`, { html: "<p>v2</p>" });
    const versionEvent = await a.waitFor("version", (data) => data.version.version === 2);

    assert.equal(versionEvent.newestVersion, 2);
    assert.equal(typeof versionEvent.thingRevision, "number");

    await call(me, "PATCH", `/api/things/${made.id}`, { name: "Renamed stream" });
    const thingEvent = await b.waitFor("thing", (data) => data.thing.name === "Renamed stream");

    assert.equal(thingEvent.access.role, "viewer");
    assert.equal(thingEvent.access.capabilities.write, false);

    // Revoking read closes the guest stream with `closed forbidden`, and removes their presence.
    await call(me, "DELETE", `/api/things/${made.id}/grants/${guest.user.id}`);
    const closed = await b.waitFor("closed");

    assert.equal(closed.reason, "forbidden");
    await until(() => b.isClosed(), "guest stream to close");
    await a.waitFor("presence", (data) => data.people.length === 1);

    // Removing a signed-in person closes their streams too.
    const gone = app.config.addUser("Gone", "guest");

    await call(me, "PUT", `/api/things/${made.id}/grants/${gone.user.id}`, { role: "viewer" });
    const g = openSse(gone.token, made.id);

    assert.equal((await g.ready).status, 200);
    await g.waitFor("ready");
    await app.removeUser(owner(app), gone.user.id);
    const goneClosed = await g.waitFor("closed");

    assert.equal(goneClosed.reason, "forbidden");
    await until(() => g.isClosed(), "removed person's stream to close");

    // Deleting the Thing tells open streams and closes them.
    await call(me, "DELETE", `/api/things/${made.id}`);
    const deleted = await a.waitFor("deleted");

    assert.equal(deleted.thingId, made.id);
    await until(() => a.isClosed(), "owner stream to close");
    assert.equal(app.thingHub.size(), 0);

    // Presence requires an open stream.
    assert.equal(
        (await call(me, "POST", `/api/things/${made.id}/presence`, { value: 1 })).status,
        404,
    );

    app.config.removeUser(guest.user.id);
});

test("error reports keep the newest version's first 20 distinct texts", async () => {
    const me = app.config.ownerToken;
    const made = await makeThing(me, "Error widget", "<p>err</p>");
    const many = Array.from({ length: 25 }, (_, index) => ({
        kind: "console" as const,
        text: `err-${index}`,
    }));

    const reported = await call(me, "POST", `/api/things/${made.id}/errors`, {
        version: 1,
        errors: [...many, { kind: "uncaught", text: "err-1" }],
    });

    assert.equal(reported.status, 200);
    assert.equal(reported.json.kept, 20);
    const detail = await call(me, "GET", `/api/things/${made.id}`);

    assert.equal(detail.json.thing.errors.version, 1);
    assert.equal(detail.json.thing.errors.items.length, 20);
    assert.equal(detail.json.thing.errors.items[0].text, "err-0");
    assert.equal(
        (await call(me, "POST", `/api/things/${made.id}/errors`, { version: 1, errors: many })).json
            .kept,
        0,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/errors`, {
                version: 99,
                errors: [{ kind: "console", text: "old" }],
            })
        ).json.kept,
        0,
    );

    await call(me, "POST", `/api/things/${made.id}/versions`, { html: "<p>fixed</p>" });
    const fixed = await call(me, "GET", `/api/things/${made.id}`);

    assert.equal(fixed.json.thing.errors, undefined);
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/errors`, {
                version: 1,
                errors: [{ kind: "console", text: "old" }],
            })
        ).json.kept,
        0,
    );
});

test("widget sends insert one attributed visible entry and queue into the conversation", async () => {
    const me = app.config.ownerToken;
    const conv = await session();
    const made = await makeThing(me, "Send widget", "<p>send</p>");
    const guest = app.config.addUser("Sendy", "guest");
    const viewer = app.config.addUser("Viewy", "viewer");

    await say(app, conv, "Before the widget send");
    await call(me, "PUT", `/api/things/${made.id}/grants/${viewer.user.id}`, { role: "viewer" });

    const sent = await call(me, "POST", `/api/things/${made.id}/send`, {
        conversationId: Number(conv),
        version: 1,
        requestId: "send-1",
        json: '{" answer" : 42, "tag": "<b>"}',
    });

    assert.equal(sent.status, 200, sent.text);
    assert.equal(typeof sent.json.submissionId, "number");
    assert.ok(String(sent.json.requestId).startsWith(`u:${owner(app).id}:widget-${made.id}-`));
    assert.ok(sent.json.entryId > 0);

    const projectedEntries = (await app.transcripts.allEntries(conv, true)) as any[];
    const widgetEntries = projectedEntries.filter((entry) => entry.kind === "widgetSend");

    assert.equal(widgetEntries.length, 1);
    const projected = widgetEntries[0]!;

    assert.equal(projected.thing, made.id);
    assert.equal(projected.name, "Send widget");
    assert.equal(projected.version, 1);
    assert.equal(projected.json, '{" answer":42,"tag":"<b>"}');
    assert.equal(projected.by, owner(app).id);
    assert.equal(projected.byName, "Owner");

    await (await app.harness.submission(sent.json.submissionId, context))!.wait(context);
    const { markdown } = await app.transcripts.exportMarkdown(conv, owner(app));

    assert.ok(
        markdown.includes(
            '**Pi**\n\nok\n\n**Owner** sent from Send widget (v1):\n\n```json\n{" answer":42,"tag":"<b>"}\n```\n\n**Pi**\n\nok',
        ),
        markdown,
    );

    const rawEntries = (
        await (await app.harness.conversation(conv, context))!.entries({}, 100, undefined, context)
    ).items;
    const rawEntry = rawEntries.find((entry) => entry.kind === "pocket.widget-send")!;

    assert.ok(rawEntry);
    const rawData = rawEntry.data as any;

    assert.equal(rawData.thing, made.id);
    assert.equal(rawData.json, '{" answer":42,"tag":"<b>"}');
    const model = rawEntry.model as any[];
    const rawContent = model[0].content;
    const text = typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent);

    assert.match(text, /^\[from: Owner\] <widget-send widget="thg_/);
    assert.match(text, /name="Send widget"/);
    assert.match(text, /version="1">/);
    assert.match(text, /\\u003cb>/);
    assert.equal(text.split("</widget-send>").length, 2, "the value cannot close the tag early");
    assert.equal(projectEntry(rawEntry)?.kind, "widgetSend");

    // Retry with the same request id returns the same submission and inserts nothing new.
    const retried = await call(me, "POST", `/api/things/${made.id}/send`, {
        conversationId: Number(conv),
        version: 1,
        requestId: "send-1",
        json: '{" answer" : 42, "tag": "<b>"}',
    });

    assert.equal(retried.status, 200, retried.text);
    assert.equal(retried.json.submissionId, sent.json.submissionId);
    assert.equal(
        ((await app.transcripts.allEntries(conv, true)) as any[]).filter(
            (each) => each.kind === "widgetSend",
        ).length,
        1,
    );

    // Guest with read can send; a viewer role cannot steer (403); hidden conversation is 404.
    await call(me, "PUT", `/api/things/${made.id}/grants/${guest.user.id}`, { role: "viewer" });
    assert.equal(
        (
            await call(guest.token, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "guest-1",
                value: [1, 2, 3],
            })
        ).status,
        200,
    );
    assert.equal(
        (
            await call(viewer.token, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "viewer-1",
                value: 1,
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 99,
                requestId: "bad-version",
                value: 1,
            })
        ).status,
        404,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "both",
                value: 1,
                json: "1",
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "bad-json",
                json: "{",
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "deep",
                value: JSON.parse("[".repeat(34) + "0" + "]".repeat(34)),
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: Number(conv),
                version: 1,
                requestId: "huge",
                json: JSON.stringify("x".repeat(70_000)),
            })
        ).status,
        413,
    );
    assert.equal(
        (
            await call(me, "POST", `/api/things/${made.id}/send`, {
                conversationId: 999_999,
                version: 1,
                requestId: "nocnv",
                value: 1,
            })
        ).status,
        404,
    );

    app.config.removeUser(guest.user.id);
    app.config.removeUser(viewer.user.id);
});

test("agent widget tool authorizes as the requester and replays safely", async (t) => {
    const me = app.config.ownerToken;
    const conv = await session();
    const running = say(app, conv, "make widgets for me");

    t.after(async () => {
        release.resolve();
        await running;
    });
    await until(
        () =>
            app.attribution.requesterOf(conv) === owner(app).id &&
            app.busyConversations().includes(conv),
        "widget test run to start",
    );
    const taskId = (await app.harness.snapshot(LiveDoc, conv, context))!.run!.taskId;
    const task = (callId: string) => ({
        taskId,
        callId,
        conversationId: conv,
        commit: <T>(change: (tx: Tx) => Promise<T>) => app.harness.commit(change, context),
    });

    const made = (await app.things.tool(
        conv,
        owner(app).id,
        "make",
        { name: "Agent widget", html: "<p>a</p>", scope: "session" },
        task("make-1"),
    )) as { thing: string; version: number; name: string };

    assert.match(made.thing, /^thg_/);
    assert.equal(made.version, 1);
    assert.equal(made.name, "Agent widget");

    // Same task/call replay makes nothing new.
    const again = (await app.things.tool(
        conv,
        owner(app).id,
        "make",
        { name: "Agent widget", html: "<p>a</p>", scope: "session" },
        task("make-1"),
    )) as { thing: string };

    assert.equal(again.thing, made.thing);
    const listed = (await app.things.tool(
        conv,
        owner(app).id,
        "list",
        { q: "Agent widget" },
        task("read"),
    )) as {
        items: { id: string }[];
    };

    assert.deepEqual(
        listed.items.map((each) => each.id),
        [made.thing],
    );

    const written = (await app.things.tool(
        conv,
        owner(app).id,
        "write",
        { thing: made.thing, html: "<p>a</p><p>b</p>" },
        task("write-1"),
    )) as { version: number };

    assert.equal(written.version, 2);
    assert.equal(
        (
            (await app.things.tool(
                conv,
                owner(app).id,
                "write",
                { thing: made.thing, html: "<p>a</p><p>b</p>" },
                task("write-1"),
            )) as { version: number }
        ).version,
        2,
    );

    const edited = (await app.things.tool(
        conv,
        owner(app).id,
        "edit",
        { thing: made.thing, edits: [{ old: "<p>b</p>", new: "<p>c</p>" }] },
        task("edit-1"),
    )) as { version: number };

    assert.equal(edited.version, 3);
    const read = (await app.things.tool(
        conv,
        owner(app).id,
        "read",
        { thing: made.thing, version: 1 },
        task("read"),
    )) as { html: string; newestVersion: number };

    assert.equal(read.html, "<p>a</p>");
    assert.equal(read.newestVersion, 3);

    const state = (await app.things.tool(
        conv,
        owner(app).id,
        "state",
        { thing: made.thing },
        task("read"),
    )) as { value: unknown; revision: number };

    assert.deepEqual(state, { value: {}, revision: 0 });
    const changed = (await app.things.tool(
        conv,
        owner(app).id,
        "change_state",
        { thing: made.thing, ops: [["s", ["fromAgent"], true]] },
        task("state-1"),
    )) as { revision: number };

    assert.equal(changed.revision, 1);
    const args = {
        thing: made.thing,
        ops: [
            ["a", ["text"], "b"],
            ["p", ["list"], 1, 0, [2]],
        ],
        expectedRevision: 2,
    };

    await app.things.changeState(owner(app), made.thing, {
        ops: [
            ["s", ["text"], "a"],
            ["s", ["list"], [1]],
        ],
    });
    const interrupted = task("append");

    await assert.rejects(
        app.things.tool(conv, owner(app).id, "change_state", args, {
            ...interrupted,
            async commit(change) {
                await interrupted.commit(change);

                throw new Error("interrupted after commit");
            },
        }),
        /interrupted after commit/,
    );
    await app.things.changeState(owner(app), made.thing, { ops: [["s", ["later"], 1]] });
    assert.deepEqual(
        await app.things.tool(conv, owner(app).id, "change_state", args, interrupted),
        { revision: 3 },
    );
    assert.deepEqual(await app.things.getState(owner(app), made.thing), {
        revision: 4,
        value: { fromAgent: true, text: "ab", list: [1, 2], later: 1 },
    });
    assert.deepEqual(
        await app.things.tool(
            conv,
            owner(app).id,
            "make",
            { name: "Agent widget", html: "<p>a</p>", scope: "session" },
            task("make-1"),
        ),
        made,
    );
    assert.deepEqual(
        await app.things.tool(
            conv,
            owner(app).id,
            "write",
            { thing: made.thing, html: "<p>a</p><p>b</p>" },
            task("write-1"),
        ),
        written,
    );
    await call(me, "POST", `/api/things/${made.thing}/errors`, {
        version: 3,
        errors: [{ kind: "console", text: "oops" }],
    });
    const errors = (await app.things.tool(
        conv,
        owner(app).id,
        "errors",
        { thing: made.thing },
        task("read"),
    )) as { errors: { text: string }[] };

    assert.equal(errors.errors[0]!.text, "oops");

    // The extension's tool executes through the same host slice.
    const host = {
        things: app.things,
        requesterOf: (id: ConversationId) => app.attribution.requesterOf(id),
    } as unknown as PocketHost;
    const tool = createThings(host).tools![0]!;

    // The built-in module is loaded by the real app with its tool and prompt section.
    const extensions = await call(me, "GET", "/api/extensions");
    const module = extensions.json.modules.find((each: any) => each.file === "things.ts");

    assert.ok(module, "things.ts is loaded");
    assert.equal(module.title, "Widgets");
    assert.equal(module.enabled, true);
    assert.ok(
        module.extensions.some(
            (each: any) => each.tools.includes("widget") && each.sections.includes("widgets"),
        ),
    );

    const result = await tool.execute(
        {
            action: "make",
            name: "Tool widget",
            html: "<p>tool</p>",
        } as never,
        {
            ...task("tool-1"),
            memo: () => owner(app).id,
        } as never,
        context,
    );

    assert.match((result.output as { text: string }[])[0]!.text, /Made widget "Tool widget"/);
    assert.equal((result.details as any).version, 1);

    // The tool-made widget is private: a guest cannot read it through the tool; an unknown requester is refused.
    const guest = app.config.addUser("Tolly", "guest");
    const toolThing = (result.details as { thing: string }).thing;

    await assert.rejects(
        app.things.tool(conv, owner(app).id, "read", { thing: "thg_bad" }, task("read")),
        /widget id/,
    );
    await assert.rejects(
        app.things.tool(conv, guest.user.id, "read", { thing: toolThing }, task("read")),
        /No such thing/,
    );
    await assert.rejects(
        app.things.tool(conv, "missing-person", "list", {}, task("read")),
        /No person who can steer/,
    );

    app.config.removeUser(guest.user.id);
});

test("limits: name, description, versions, shares, and create/list validation", async () => {
    const me = app.config.ownerToken;
    const made = await makeThing(me, "Limits", "<p>l</p>");

    assert.equal(
        (await call(me, "POST", "/api/things", { name: " x ".repeat(50), html: "<p>x</p>" }))
            .status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", "/api/things", {
                name: "ok",
                description: "x".repeat(501),
                html: "<p>x</p>",
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await call(me, "POST", "/api/things", {
                name: "ok",
                html: "x".repeat(2 * 1024 * 1024 + 1),
            })
        ).status,
        413,
    );
    assert.equal(
        (await call(me, "POST", "/api/things", { name: "bad\nname", html: "<p>x</p>" })).status,
        400,
    );
    assert.equal(
        (await call(me, "POST", "/api/things", { name: "ok", html: "<p>x</p>", scope: "weird" }))
            .status,
        400,
    );
    assert.equal(
        (await call(me, "POST", `/api/things/${made.id}/shares`, { hours: 5 })).status,
        400,
    );
    assert.equal(
        (await call(me, "POST", `/api/things/${made.id}/shares`, { version: 99 })).status,
        404,
    );
    assert.equal((await call(me, "GET", "/api/things/nope")).status, 404);
    assert.equal((await call(me, "GET", `/api/things/${made.id}/nope`)).status, 404);
    assert.equal((await call(me, "GET", `/api/things/${made.id}/versions/abc`)).status, 400);
    assert.equal(
        (await call(me, "PATCH", `/api/things/${made.id}`, { description: "x".repeat(501) }))
            .status,
        400,
    );
});

test("expired tickets and shares are swept, and Things, versions, state, shares and tickets survive restart", async () => {
    const me = app.config.ownerToken;
    const made = await makeThing(me, "Restart widget", "<!doctype html><p>restart</p>");
    const share = await call(me, "POST", `/api/things/${made.id}/shares`, { hours: 24 });

    assert.equal(share.status, 201);
    const spent = await call(me, "POST", `/api/things/${made.id}/frame`, {});
    const live = await call(me, "POST", `/api/things/${made.id}/frame`, {});
    const okSpent = await fetch(`${base()}${spent.json.url}`);

    assert.equal(okSpent.status, 200);
    await okSpent.text();
    await call(me, "POST", `/api/things/${made.id}/state`, { ops: [["s", ["saved"], "yes"]] });
    await call(me, "POST", `/api/things/${made.id}/versions`, {
        html: "<!doctype html><p>restart 2</p>",
    });

    // A second ticket for a later expiry sweeps away.
    const later = await call(me, "POST", `/api/things/${made.id}/frame`, {});

    now += 25 * 60 * 60 * 1000;
    const swept = await app.things.sweep();

    assert.ok(swept.tickets >= 1);
    assert.ok(swept.shares >= 1);
    assert.equal((await fetch(`${base()}${later.json.url}`)).status, 410);
    now -= 25 * 60 * 60 * 1000;

    // Build a fresh share and consume-after-restart ticket with the real clock, then restart the app.
    now = Date.now();
    const freshShare = await call(me, "POST", `/api/things/${made.id}/shares`, { hours: 24 });
    const freshTicket = await call(me, "POST", `/api/things/${made.id}/frame`, {});
    const spentTicket = await call(me, "POST", `/api/things/${made.id}/frame`, {});
    const consumed = await fetch(`${base()}${spentTicket.json.url}`);

    assert.equal(consumed.status, 200);
    await consumed.text();
    await call(me, "POST", `/api/things/${made.id}/state`, { ops: [["s", ["after"], 2]] });

    const dataDir2 = join(root, "data-things-restart");
    const first = await openApp(scriptedModel(), dataDir2);
    const firstServer = createServer(createHandlerBridge(first));

    await new Promise<void>((resolve) => firstServer.listen(0, "127.0.0.1", resolve));
    const firstPort = (firstServer.address() as { port: number }).port;
    const firstBase = `http://127.0.0.1:${firstPort}`;
    const ownerToken = first.config.ownerToken;
    const created = await fetch(`${firstBase}/api/things`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Persisted", html: "<p>p1</p>" }),
    }).then((response) => response.json());
    const id = created.thing.id;

    await fetch(`${firstBase}/api/things/${id}/versions`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ html: "<p>p2</p>" }),
    });
    await fetch(`${firstBase}/api/things/${id}/state`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ ops: [["s", ["count"], 5]] }),
    });
    const firstShare = await fetch(`${firstBase}/api/things/${id}/shares`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ hours: 24 }),
    }).then((response) => response.json());
    const firstTicket = await fetch(`${firstBase}/api/things/${id}/frame`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({}),
    }).then((response) => response.json());
    const firstSpent = await fetch(`${firstBase}/api/things/${id}/frame`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({}),
    }).then((response) => response.json());
    const used = await fetch(`${firstBase}${firstSpent.url}`);

    assert.equal(used.status, 200);
    await used.text();
    await first.harness.commit(async (tx) => {
        await tx.doc(ThingBodyDoc, id + "@01", { html: "orphan" });
        await tx.doc(ThingBodyDoc, "orphan@1", { html: "orphan" });
        await tx.doc(ThingStateDoc, "orphan", { value: {}, revision: 0, updatedAt: now });
    }, context);
    firstServer.closeAllConnections();
    firstServer.close();
    await first.close();

    // Reopen the same data folder (restart).
    now = Date.now();
    const second = await openApp(scriptedModel(), dataDir2);
    const secondServer = createServer(createHandlerBridge(second));

    await new Promise<void>((resolve) => secondServer.listen(0, "127.0.0.1", resolve));
    const secondPort = (secondServer.address() as { port: number }).port;
    const secondBase = `http://127.0.0.1:${secondPort}`;
    const headers = {
        authorization: `Bearer ${ownerToken}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };

    try {
        const detail = await fetch(`${secondBase}/api/things/${id}`, { headers }).then((r) =>
            r.json(),
        );

        await until(
            async () =>
                !(await second.harness.snapshot(ThingBodyDoc, id + "@01", context)) &&
                !(await second.harness.snapshot(ThingBodyDoc, "orphan@1", context)) &&
                !(await second.harness.snapshot(ThingStateDoc, "orphan", context)),
            "startup orphan sweep",
        );
        assert.equal(detail.thing.name, "Persisted");
        assert.equal(detail.thing.newestVersion, 2);
        const state = await fetch(`${secondBase}/api/things/${id}/state`, { headers }).then((r) =>
            r.json(),
        );

        assert.deepEqual(state, { value: { count: 5 }, revision: 1 });
        assert.equal(
            await fetch(`${secondBase}${firstShare.share.path}`).then((r) => r.text()),
            "<p>p2</p>",
        );
        assert.equal((await fetch(`${secondBase}${firstSpent.url}`)).status, 410);
        const reopened = await fetch(`${secondBase}${firstTicket.url}`);

        assert.equal(reopened.status, 200);
        const html = await reopened.text();

        assert.match(html, /<p>p2<\/p>/);
        assert.equal((await fetch(`${secondBase}${firstTicket.url}`)).status, 410);
    } finally {
        secondServer.closeAllConnections();
        secondServer.close();
        await second.close();
    }

    // The original app's data still holds its share; cleanup of its files is shared, so leave its own checks simple.
    assert.ok(freshShare.json.share.token);
    assert.ok(live.json.url);
    assert.ok(freshTicket.json.url);
    assert.equal(made.id.startsWith("thg_"), true);
});

function createHandlerBridge(target: App) {
    // Synchronous require of createHandler via a module-level cache set in before().
    return (request: any, response: any) => handler(target, request, response);
}

let handler: (target: App, request: any, response: any) => Promise<void>;

before(async () => {
    const { createHandler } = await import("../src/server/http.ts");

    handler = (target, request, response) =>
        createHandler({
            app: target,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        })(request, response);
});
