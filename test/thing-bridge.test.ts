// The injected widget frame bridge: first-script ready with a transferred MessagePort, pi.state optimism/rollback,
// full snapshots, state deltas, presence, sends, and error reporting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

import {
    framedThingPage,
    THING_BRIDGE_SCRIPT,
    THING_FRAME_CSP,
    THING_SHARE_CSP,
} from "../src/server/http/thing-frame.ts";

const CHANNEL = "pocket-html-widget";

type PortMessage = {
    channel: string;
    kind: string;
    [key: string]: any;
};

function waitFor<T>(
    messages: PortMessage[],
    predicate: (message: PortMessage) => boolean,
    what: string,
    timeoutMs = 2000,
): Promise<PortMessage> {
    return new Promise((resolve, reject) => {
        const started = Date.now();

        const check = () => {
            const found = messages.find(predicate);

            if (found !== undefined) {
                resolve(found);

                return true;
            }

            if (Date.now() - started > timeoutMs) {
                reject(new Error(`Timed out waiting for ${what}: ${JSON.stringify(messages)}`));

                return true;
            }

            return false;
        };

        if (check()) {
            return;
        }

        const timer = setInterval(() => {
            if (check()) {
                clearInterval(timer);
            }
        }, 5);
    });
}

test("the bridge injects before widget scripts and parses under the frame CSP", () => {
    const html = "<!doctype html><html><body><script>window.x = 1;</script></body></html>";
    const page = framedThingPage(html);

    assert.match(page, /^<!doctype html><script>/);
    const comments = " <!--ok-->".repeat(20_000);

    assert.ok(framedThingPage(comments + html).startsWith(comments + "<!doctype html><script>"));
    assert.ok(framedThingPage(comments + "<!--").startsWith("<script>"));
    assert.ok(page.indexOf(CHANNEL) < page.indexOf("window.x = 1"));
    const start = page.indexOf("<script>");
    const end = page.indexOf("</script>", start) + "</script>".length;

    assert.equal(page.slice(0, start) + page.slice(end), html);
    assert.ok(!page.slice(0, page.indexOf("window.x = 1")).includes("</script></script>"));
    assert.match(THING_FRAME_CSP, /sandbox allow-scripts allow-modals/);
    assert.ok(!THING_FRAME_CSP.includes("allow-same-origin"));
    assert.match(THING_FRAME_CSP, /frame-ancestors 'self'/);
    assert.match(THING_SHARE_CSP, /frame-ancestors 'none'/);
    assert.ok(!THING_BRIDGE_SCRIPT.includes("</script"));
});

test("bridge: ready transfers one port, state is optimistic with rollback, snapshots win, presence, sends, errors", async () => {
    const windowListeners = new Map<string, ((event: unknown) => void)[]>();
    let ready: any;
    let framePort: any;
    const parent = {
        postMessage(message: any, _target: string, transfer?: any[]) {
            if (message?.kind === "ready") {
                ready = message;
                framePort = transfer?.[0];
            }
        },
    };
    const ports: any[] = [];

    class CaptureChannel extends MessageChannel {
        constructor() {
            super();
            ports.push(this);
        }
    }
    const fakeConsole = { error: (..._values: unknown[]) => {} };
    const context: Record<string, unknown> = {
        window: { parent },
        parent,
        addEventListener(type: string, listener: (event: unknown) => void) {
            windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
        },
        location: {
            search: "?t=ticket-123",
            pathname: "/widget/frame/thg_test/2",
            href: "http://127.0.0.1:9/widget/frame/thg_test/2?t=ticket-123",
        },
        URLSearchParams,
        MessageChannel: CaptureChannel,
        console: fakeConsole,
        setTimeout,
        clearTimeout,
    };

    runInNewContext(THING_BRIDGE_SCRIPT, context);

    assert.equal(ready?.channel, CHANNEL);
    assert.equal(ready?.kind, "ready");
    assert.equal(ready?.ticket, "ticket-123");

    const closePorts = () => {
        for (const channel of ports) {
            try {
                channel.port1.close();
                channel.port2.close();
            } catch {}
        }
    };

    try {
        assert.equal(ready?.thing, "thg_test");
        assert.equal(ready?.version, 2);
        assert.ok(framePort);
        // After ready the bridge listens only on its port, never on window messages.
        assert.equal(windowListeners.get("message"), undefined);

        const messages: PortMessage[] = [];

        framePort.on("message", (message: PortMessage) => messages.push(message));
        framePort.start();

        const send = (message: Record<string, unknown>) => framePort.postMessage(message);
        const api = runInNewContext("pi", context) as any;

        assert.equal(api.state.value, undefined);
        assert.equal(api.state.pending, 0);

        const seen: { value: any; pending: number }[] = [];
        const stop = api.state.watch((value: any, info: { pending: number }) => {
            seen.push({ value, pending: info.pending });
        });
        const loaded = api.state.get();

        send({
            channel: CHANNEL,
            kind: "state",
            value: { count: 1, list: [] },
            revision: 1,
        });
        const first = await loaded;

        assert.deepEqual(plain(first), { count: 1, list: [] });
        assert.deepEqual(plain(api.state.value), { count: 1, list: [] });
        assert.equal(seen.length, 1);

        // Optimistic change: drawn locally at once, ops posted, settled by the matching ack.
        const changing = api.state.change((draft: any) => {
            draft.count = 2;
            draft.list.push("a");
        });
        const changeMessage = await waitFor(
            messages,
            (message) => message.kind === "change",
            "change message",
        );

        assert.deepEqual(plain(api.state.value), { count: 2, list: ["a"] });
        assert.equal(api.state.pending, 1);
        assert.ok(
            changeMessage.ops.some(
                (op: any) => op[0] === "s" && op[1][0] === "count" && op[2] === 2,
            ),
        );
        assert.ok(changeMessage.ops.some((op: any) => op[0] === "p" && op[1][0] === "list"));
        assert.equal(changeMessage.revision, 1);
        assert.equal(api.state.value.count, 2);

        // The full snapshot carries the requestId of the frame's own change and settles it.
        send({
            channel: CHANNEL,
            kind: "state",
            value: { count: 2, list: ["a"] },
            revision: 2,
            requestId: changeMessage.id,
        });
        await changing;
        assert.equal(api.state.pending, 0);
        send({ channel: CHANNEL, kind: "changed", id: changeMessage.id, ok: true, revision: 2 });

        // Refused change rolls back.
        const refused = api.state.change((draft: any) => {
            draft.count = 99;
        });
        const refusedMessage = await waitFor(
            messages,
            (message) => message.kind === "change" && message.id !== changeMessage.id,
            "second change message",
        );

        assert.equal(api.state.value.count, 99);
        send({
            channel: CHANNEL,
            kind: "changed",
            id: refusedMessage.id,
            ok: false,
            error: "nope",
        });
        await assert.rejects(refused, /nope/);
        assert.equal(api.state.value.count, 2);
        assert.equal(api.state.pending, 0);

        // A full snapshot for this frame's own change carries its requestId and settles it without double-applying.
        const matched = api.state.change((draft: any) => {
            draft.count = 3;
        });
        const matchedMessage = await waitFor(
            messages,
            (message) =>
                message.kind === "change" &&
                message.id !== changeMessage.id &&
                message.id !== refusedMessage.id,
            "third change message",
        );

        send({
            channel: CHANNEL,
            kind: "state",
            value: { count: 3, list: ["a"] },
            revision: 3,
            requestId: matchedMessage.id,
        });
        await matched;
        assert.equal(api.state.pending, 0);
        assert.deepEqual(plain(api.state.value), { count: 3, list: ["a"] });
        send({ channel: CHANNEL, kind: "changed", id: matchedMessage.id, ok: true, revision: 3 });

        // Optional incremental delta.
        send({
            channel: CHANNEL,
            kind: "state-delta",
            revision: 4,
            ops: [["s", ["extra"], true]],
        });

        for (let tries = 0; tries < 100 && api.state.value.extra !== true; tries++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        assert.deepEqual(plain(api.state.value), { count: 3, list: ["a"], extra: true });
        assert.equal(api.state.pending, 0);

        // A stale snapshot is ignored; a value with a non-object draft is refused.
        send({ channel: CHANNEL, kind: "state", value: { count: 1 }, revision: 2 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(api.state.value.count, 3);
        await assert.rejects(
            api.state.change(() => {
                throw new Error("boom");
            }),
            /boom/,
        );
        await assert.rejects(
            api.state.change((draft: any) => {
                const loop: any = {};

                loop.self = loop;
                draft.bad = loop;
            }),
            /must be JSON/,
        );

        stop();

        const initialChange = api.state.change((draft: any) => {
            draft.count++;
        });
        const second = api.state.change((draft: any) => {
            draft.count++;
        });
        const queued = await waitFor(
            messages,
            (m) => m.kind === "change" && m.revision === 5,
            "dependent draft",
        );
        const preceding = messages.find((m) => m.kind === "change" && m.revision === 4);

        assert.ok(preceding);
        assert.equal(queued.after, preceding.id);
        assert.equal(api.state.pending, 2);
        send({
            channel: CHANNEL,
            kind: "state",
            revision: 5,
            value: { count: 4 },
            requestId: preceding.id,
        });
        await initialChange;
        assert.equal(api.state.value.count, 5);
        send({
            channel: CHANNEL,
            kind: "state",
            revision: 6,
            value: { count: 5 },
            requestId: queued.id,
        });
        await second;
        assert.equal(api.state.pending, 0);

        // Presence: set posts throttled JSON; people arrive from the parent; watchers hear them.
        const presenceSeen: any[] = [];

        api.presence.watch((people: any) => presenceSeen.push(people));
        api.presence.set({ cursor: { x: 1 } });
        const presenceMessage = await waitFor(
            messages,
            (message) => message.kind === "presence-set",
            "presence-set message",
        );

        assert.equal(presenceMessage.json, '{"cursor":{"x":1}}');
        send({
            channel: CHANNEL,
            kind: "presence",
            people: [
                { person: "p1", name: "Pat", me: true, since: 1, value: { cursor: { x: 1 } } },
            ],
        });

        for (let tries = 0; tries < 100 && api.presence.people.length !== 1; tries++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        assert.equal(api.presence.people.length, 1);
        assert.equal(api.presence.me.name, "Pat");
        assert.equal(presenceSeen.at(-1)[0].name, "Pat");
        assert.throws(() => api.presence.set("x".repeat(4097)), /at most 4096/);

        // Sends: posts JSON and settles on `sent`; oversized values reject at once.
        const sending = api.send({ hello: "world" });
        const sendMessage = await waitFor(
            messages,
            (message) => message.kind === "send",
            "send message",
        );

        assert.equal(sendMessage.json, '{"hello":"world"}');
        send({ channel: CHANNEL, kind: "sent", id: sendMessage.id, ok: true });
        await sending;
        await assert.rejects(api.send("x".repeat(65537)), /at most 65536/);

        // Error reporting: console errors, scrubbing the one-use frame address, once per distinct text.
        fakeConsole.error("boom at http://127.0.0.1:9/widget/frame/thg_test/2?t=ticket-123");
        const errorMessage = await waitFor(
            messages,
            (message) => message.kind === "error",
            "error message",
        );

        assert.equal(errorMessage.source, "console");
        assert.match(errorMessage.text, /boom at widget/);
        assert.ok(!errorMessage.text.includes("ticket-123"));
        fakeConsole.error("boom at widget");
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(messages.filter((message) => message.kind === "error").length, 1);

        // A second ready/window message is ignored: the port is the only channel.
        const before = messages.length;

        parent.postMessage(
            { channel: CHANNEL, kind: "state", value: { hacked: true }, revision: 99 },
            "*",
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(messages.length, before);
        assert.equal(api.state.value.hacked, undefined);
    } finally {
        closePorts();
    }
});
