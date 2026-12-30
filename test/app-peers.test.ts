import assert from "node:assert/strict";
import { test } from "node:test";
import { peer, PeerUnavailableError } from "../contrib/app-parts/peer.js";

// Use the web app's actual service lookup, including withdrawal and replacement.
const { offer, serviceOf, withdraw } = await import(
    new URL("../web/points.js", import.meta.url).href
);
const pocket = { use: serviceOf };
const owner = { module: "shelf" };
const lookup = () =>
    peer<{ module: "shelf"; api: 1; methods: { pin(id: number): void } }>(pocket, "shelf", 1, {
        pin: true,
    });

test("peer looks for an exact positive api and own data properties, not getters", () => {
    const pin = () => assert.fail("not a call");

    for (const wrong of [
        {},
        { pin },
        { api: 1 },
        { api: 1, pin: 0 },
        { api: "1", pin },
        { api: 2, pin },
        Object.create({ api: 1, pin }),
        Object.assign([], { api: 1, pin }),
        {
            api: 1,
            get pin() {
                return assert.fail("read a getter");
            },
        },
    ]) {
        offer(owner, wrong);
        assert.equal(lookup(), undefined);
    }

    for (const api of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        offer(owner, { api, pin });
        assert.equal(peer(pocket, "shelf", api, { pin: true }), undefined);
    }

    withdraw(owner);
});

test("a successful void call is distinct from a stale call, even across a compatible replacement", () => {
    const calls: number[] = [];
    const service = {
        api: 1,
        pin(id: number) {
            calls.push(id);
        },
    };

    assert.equal(lookup(), undefined);
    offer(owner, service);
    const { pin } = lookup()!;
    const stale = { name: "PeerUnavailableError", code: "PEER_UNAVAILABLE" };

    assert.equal(pin(6), undefined);
    service.pin = () => assert.fail("method changed");
    assert.throws(() => pin(6), stale);
    const copy = Object.freeze({ api: 1, pin: (id: number) => calls.push(id) });

    offer(owner, copy);
    const saved = lookup()!;

    offer(owner, { ...copy });
    assert.throws(() => saved.pin(6), PeerUnavailableError);
    offer(owner, { api: 2, pin: (key: number) => calls.push(-key) });
    assert.throws(() => saved.pin(6), stale);
    withdraw(owner);
    assert.throws(() => saved.pin(6), stale);
    assert.deepEqual(calls, [6]);
});

test("a stale async method throws synchronously; a started read keeps its original promise", async () => {
    const value = Promise.resolve("Zebra");
    const shelf = {
        api: 1,
        value,
        read() {
            return this.value;
        },
    };

    offer(owner, shelf);
    const service = peer<{ module: "shelf"; api: 1; methods: { read(): Promise<string> } }>(
        pocket,
        "shelf",
        1,
        { read: true },
    )!;
    const started = service.read();

    withdraw(owner);
    assert.throws(() => service.read(), PeerUnavailableError);
    assert.equal(started, value);
    assert.equal(await started, "Zebra");
});
