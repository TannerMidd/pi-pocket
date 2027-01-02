import assert from "node:assert/strict";
import { test } from "node:test";
import { peer } from "../contrib/app-parts/peer.js";

// The web app's own service lookup, with the example's own setup.
const { offer, provideCore, serviceOf } = await import(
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

test("a v1 session id and a v2 key with the same number select different sessions", () => {
    load();
    const { pin } = old()!;
    // An old client from before `peer`: the plain service, as it is.
    const plain = (id: number) => serviceOf("shelf").pin(id);

    sessions = [
        { id: 1, title: "Zebra" },
        { id: 2, title: "Alpha" },
    ];
    pinned.length = 0;
    pin(1);
    plain(1);
    next()!.pin(1);
    assert.deepEqual(pinned, [1, 1, 2]);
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
