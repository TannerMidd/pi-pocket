/** A provider with its own editor routes, connector, and scheduler; no stock Relay, network, or real credentials. */
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { createHandler } from "../src/server/http.ts";

const moduleSource = `/** An independent, local-only queue. */
import { RelayError } from "pi-pocket/api/relay";
export const pocketApi = 2;
export default (host, web) => {
    const policy = { run: (connection) => connection.connect(), instructions: () => "Local poll" };
    const relay = host.relay.open(web, policy, () => {});
    const connector = {
        kind: "local", label: "Local", shape: "stream",
        fields: [{type: "secret", name: "value", label: "Fixture", required: true}],
        async run({signal}) {
            await new Promise((resolve) => signal.addEventListener("abort", resolve, {once: true}));
        },
    };
    relay.register(connector);
    web.provide({ RelayError, register: relay.register }, {capability: "relay"});
    web.route("GET", "queue", async request => {
        globalThis.testQueue = {
            expired: () => relay.list(request),
            stopped: () => relay.register({...connector, kind: "extra"}),
            spoof: () => host.relay.open({...web, module: "pocket-relay"}, policy, () => {}),
        };
        return { items: await relay.list(request) };
    });
    web.route("GET", "fake", request => relay.list({...request}));
    web.route("GET", "wide", request => relay.list(request), {access: "view"});
    web.route("GET", "change", request => relay.remove(request, "not-a-connector"));
    web.route("POST", "queue", request => relay.create(request, {
        name: "Demo", kind: "local", enabled: true, target: request.body.target,
        instructions: "", ownerIds: [], mentionOnly: false, perHour: 20, perAuthor: 1,
        values: { value: "fixture-placeholder" },
    }));
};`;

test("a second relay uses only its own storage and real owner requests, including across an off/on switch", async () => {
    const dir = join(root, "local-queue");
    const dropIns = join(dir, "extensions");
    const probe = globalThis as {
        testQueue?: { expired(): Promise<unknown>; stopped(): void; spoof(): void };
    };

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "local-queue.ts"), moduleSource);
    const app = await openApp(scriptedModel(), dir);
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer(handler);

    try {
        const target = await newSession(app);

        await app.setExtensionEnabled(owner(app), "pocket-relay.ts", false);
        const former = join(dir, "x.pocket-relay", "connectors.json");
        // Stopping the stock relay can finish its final write after setExtensionEnabled returns.
        const stock = () =>
            existsSync(former)
                ? (JSON.parse(readFileSync(former, "utf8")) as { connectors: object }).connectors
                : {};

        await app.setExtensionEnabled(owner(app), "local-queue.ts", true);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/local-queue/`;

        const call = async (path: string, body?: unknown) => {
            const response = await fetch(`${base}${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });

            return { status: response.status, text: await response.text() };
        };

        assert.equal(app.webs.provider("cap:relay"), "local-queue");
        assert.equal((await call("fake")).status, 403);
        assert.equal((await call("wide")).status, 403);
        assert.equal((await call("change")).status, 403);
        assert.equal((await call("queue", { target: 999999999 })).status, 400);
        const saved = await call("queue", { target });

        assert.equal(saved.status, 200, saved.text);
        assert.doesNotMatch(saved.text, /fixture-placeholder/);
        assert.match(saved.text, /"secrets":\{"value":true\}/);
        assert.ok(existsSync(join(dir, "x.local-queue", "connectors.json")));
        assert.deepEqual(
            stock(),
            {},
            "a new provider must not put its connections in the stock provider's store",
        );
        assert.doesNotMatch((await call("queue")).text, /fixture-placeholder/);
        const handle = probe.testQueue!;

        assert.throws(handle.spoof, /not active/);
        await assert.rejects(handle.expired());
        await app.setExtensionEnabled(owner(app), "local-queue.ts", false);
        assert.throws(handle.stopped, /not active/);
        assert.equal(app.webs.provider("cap:relay"), undefined);
        await app.setExtensionEnabled(owner(app), "local-queue.ts", true);
        const restored = await call("queue");

        assert.match(restored.text, /"name":"Demo"/);
        assert.doesNotMatch(restored.text, /fixture-placeholder/);
        await assert.rejects(handle.expired());
    } finally {
        delete probe.testQueue;
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    }
});
