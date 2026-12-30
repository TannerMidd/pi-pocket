import assert from "node:assert/strict";
import { test } from "node:test";
import { peer, PeerUnavailableError } from "../contrib/app-parts/peer.js";

// The web app's own service lookup, with the example's own setup.
const { offer, provideCore, serviceOf, withdraw } = await import(
    new URL("../web/points.js", import.meta.url).href
);
const { default: setup } = await import(
    new URL("../contrib/app-parts/examples/numbered-shelf.js", import.meta.url).href
);

type V1 = { module: "shelf"; api: 1; methods: { pin(id: number): void } };
type V2 = { module: "shelf"; api: 2; methods: { pin(key: number): void } };

const owner = { module: "shelf" };
const old = () => peer<V1>({ use: serviceOf }, "shelf", 1, { pin: true });
const next = () => peer<V2>({ use: () => serviceOf("shelf")?.v2 }, "shelf", 2, { pin: true });

/** Sessions whose ids are also keys, of other sessions. */
let sessions: { id: number; title: string }[] = [];
const pinned: number[] = [];
const notices: string[] = [];

provideCore("session-list", {
    get: () => ({ sessions }),
    pin: (id: number) => pinned.push(id),
});

const load = () =>
    setup({
        use: serviceOf,
        provide: (service: object) => offer(owner, service),
        notify: (_: string, text: string) => notices.push(text),
    } as never);

test("each old session id reaches that session, whatever keys the sessions have now", () => {
    load();
    const { pin } = old()!;
    // An old client from before `peer`: the plain service, as it is.
    const plain = (id: number) => serviceOf("shelf").pin(id);

    for (let turn = 0; turn < 9; ++turn) {
        sessions = Array.from({ length: 9 }, (_, i) => ({
            id: i + 1,
            title: `T${(i + turn) % 9}`,
        }));

        for (const { id } of sessions) {
            pinned.length = 0;
            pin(id);
            plain(id);
            assert.deepEqual(pinned, [id, id]);
        }
    }

    // The same number is a key for a version 2 client: here, of the session with id 2.
    pinned.length = 0;
    next()!.pin(1);
    assert.deepEqual(pinned, [2]);
});

test("an old client reads what version 1 gave: every session, in the list's order, and no key", () => {
    sessions = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, title: `T${99 - i}` }));
    load();
    assert.deepEqual(serviceOf("shelf").read(), { title: "Reading shelf", rows: sessions });
});

test("a session that left, or is there twice, is refused aloud and nothing is pinned", () => {
    load();
    sessions = [2, 3, 4].map((id) => ({ id, title: `T${id}` }));
    pinned.length = notices.length = 0;
    // Key 1 is session 2.
    assert.equal(old()!.pin(1), undefined);
    assert.deepEqual([pinned, notices.length], [[], 1]);
    // Nor is one of two with the same id picked.
    sessions.push({ id: 3, title: "T0" });
    old()!.pin(3);
    assert.deepEqual([pinned, notices.length], [[], 2]);
    assert.throws(() => next()!.pin(5), RangeError);
    assert.deepEqual(pinned, []);
});

test("a call kept from one setup of Shelf reaches no other setup, in either version", () => {
    load();
    const kept = [old()!, next()!];

    load();
    pinned.length = 0;

    for (const { pin } of kept) {
        assert.throws(() => pin(2), PeerUnavailableError);
    }

    // The author ends version 1. Version 2 keeps its place.
    offer(owner, Object.freeze({ v2: serviceOf("shelf").v2 }));
    assert.equal(old(), undefined);
    next()!.pin(2);
    assert.equal(pinned.length, 1);
    const { pin } = next()!;

    withdraw(owner);
    assert.equal(next(), undefined);
    assert.throws(() => pin(2), PeerUnavailableError);
    assert.equal(pinned.length, 1);
});
