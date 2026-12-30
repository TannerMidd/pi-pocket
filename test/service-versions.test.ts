import assert from "node:assert/strict";
import { test } from "node:test";

const { prepareService, resolveVersion, serviceProblem } = await import(
    new URL("../web/service-versions.js", import.meta.url).href
);
const shelf = await import(new URL("../docs/examples/versions/shelf.js", import.meta.url).href);
const numbered = await import(
    new URL("../docs/examples/versions/numbered.js", import.meta.url).href
);
const shape = { read: true, pin: true };
const v1 = prepareService(shelf);
const v2 = prepareService(numbered, v1);

function revised(pin: unknown) {
    const { pocketService: spec } = numbered;

    return {
        pocketService: {
            ...spec,
            accepts: { 1: { read: spec.accepts[1].read, pin } },
        },
    };
}

test("prepare checks all claimed contracts, even before any reader asks", () => {
    assert.equal(prepareService({}), undefined);
    const spec = numbered.pocketService;

    for (const bad of [
        null,
        { ...spec, version: 0 },
        { ...spec, version: "2" },
        { ...spec, version: Number.MAX_SAFE_INTEGER + 1 },
        { ...spec, methods: { read() {} } },
        { ...spec, methods: Object.create(spec.methods) },
        { ...spec, contracts: { 2: shape, "01": shape } },
        { ...spec, accepts: {} },
        { ...spec, accepts: { 1: { read: spec.accepts[1].read } } },
        { ...spec, accepts: { 1: null, 2: null } },
        { ...spec, accepts: { 1: null, 3: null } },
        ...[
            null,
            {},
            { to: "missing", args() {} },
            { to: "pin", args: 1 },
            { to: "pin", args: class {} },
            { to: "pin", args: async () => [] },
            { to: "pin", args: () => [], result: false },
        ].map((pin) => revised(pin).pocketService),
    ]) {
        assert.throws(() => prepareService({ pocketService: bad }), /pocketService/);
    }

    // Even shrinking both lists cannot break a contract a previous provider still offers.
    const incomplete = {
        pocketService: {
            ...spec,
            contracts: { 1: { read: true }, 2: shape },
            accepts: { 1: { read: spec.accepts[1].read } },
        },
    };

    assert.throws(() => prepareService(incomplete, v1), /changed its methods/);
    assert.throws(() => prepareService(incomplete, v2), /changed its methods/);
});

test("a refusal says where in the declaration, and only its own refusals do", () => {
    const spec = numbered.pocketService;

    const problem = (pocketService: unknown, previous?: unknown) => {
        try {
            prepareService({ pocketService }, previous);
        } catch (error) {
            return serviceProblem(error);
        }

        return "none";
    };

    const pin = { version: 1, method: "pin", position: 2 };

    assert.deepEqual(problem({ ...spec, accepts: { 1: { read: spec.accepts[1].read } } }), {
        code: "mapping",
        ...pin,
    });
    assert.deepEqual(problem(revised({ to: "pin", args: 1 }).pocketService), {
        code: "mapping-args",
        ...pin,
    });
    assert.deepEqual(problem({ ...spec, accepts: {} }), { code: "adapter", version: 1 });
    assert.deepEqual(problem({ ...spec, methods: { read: spec.methods.read } }), {
        code: "method",
        ...pin,
        version: 2,
    });
    assert.deepEqual(
        problem({ version: 1, contracts: { 1: { read: true } }, methods: { read() {} } }, v1),
        { code: "changed", version: 1 },
    );
    assert.deepEqual(problem(null), { code: "declaration" });

    // What a module throws by itself, here from a proxy, has nothing to say.
    const loud = new Proxy(
        {},
        {
            getPrototypeOf() {
                throw new Error("hunter2");
            },
        },
    );

    assert.equal(problem(loud), undefined);
    assert.equal(serviceProblem(new TypeError("pocketService: hunter2")), undefined);
});

test("no foreign getter runs at preparation, lookup or dispatch", () => {
    let reads = 0;
    const trap = {
        get read() {
            reads++;

            return () => [];
        },
    };

    for (const bad of [
        {
            get pocketService() {
                reads++;

                return numbered.pocketService;
            },
        },
        { pocketService: { ...shelf.pocketService, methods: trap } },
        revised({
            to: "pin",
            get args() {
                reads++;

                return () => [];
            },
        }),
    ]) {
        assert.throws(() => prepareService(bad));
    }

    const versions = prepareService({
        pocketService: { ...shelf.pocketService, methods: { read: () => trap, pin: () => true } },
    });
    const record = { versions };

    assert.throws(() => resolveVersion(() => record, 1, trap));
    const { service } = resolveVersion(() => record, 1, shape);

    assert.throws(() => service.read());
    assert.throws(() => service.pin(trap));
    assert.equal(reads, 0);
});

test("prepared functions are snapshots, not live properties or provider capabilities", () => {
    const pocket = { api() {} };
    const methods = { read: () => 42, pin: () => pocket };
    const candidate = { pocketService: { ...shelf.pocketService, methods } };
    const versions = prepareService(candidate);
    const record = { versions, pocket };

    methods.read = () => 100;
    assert.equal(prepareService(candidate), versions);
    const { service } = resolveVersion(() => record, 1, shape);

    assert.equal(Object.isFrozen(service), true);
    assert.equal(service.read(), 42);
    assert.throws(() => service.pin(2));
    assert.throws(() => service.pin(() => {}));
});

test("a method cannot cross a setup, withdrawal, or visit; refresh looks up that exact version", () => {
    const calls: string[] = [];
    const sessions = [{ id: 6, title: "Zebra" }];
    const load = (name: string, versions: unknown) => ({
        versions,
        pocket: { use: () => ({ get: () => ({ sessions }), pin: () => calls.push(name) }) },
    });
    let running: ReturnType<typeof load> | undefined = load("one", v1);
    let sameVisit = true;
    const current = () => (sameVisit ? running : undefined);
    const first = resolveVersion(current, 1, shape);
    const { pin } = first.service;

    assert.equal(resolveVersion(current, 2, shape).status, "incompatible");
    assert.equal(resolveVersion(current, 1, { other: true }).status, "incompatible");
    pin(6);
    running = load("two", v2);
    assert.throws(() => pin(6), { code: "SERVICE_UNAVAILABLE" });
    first.refresh().service.pin(6);
    const second = resolveVersion(current, 2, shape);
    const only = prepareService({
        pocketService: { ...numbered.pocketService, accepts: { 1: null } },
    });

    running = load("only two", only);
    assert.equal(first.refresh().status, "incompatible");
    assert.throws(() => second.service.pin(1, 6), { code: "SERVICE_UNAVAILABLE" });
    second.refresh().service.pin(1, 6);
    running = undefined;
    assert.equal(first.refresh().status, "unavailable");
    assert.throws(() => pin(6), { code: "SERVICE_UNAVAILABLE" });
    running = load("returned", v2);
    assert.throws(() => pin(6), { code: "SERVICE_UNAVAILABLE" });
    const back = first.refresh();

    back.service.pin(6);
    sameVisit = false;
    assert.equal(back.refresh().status, "unavailable");
    assert.throws(() => back.service.pin(6), { code: "SERVICE_UNAVAILABLE" });
    assert.deepEqual(calls, ["one", "two", "only two", "returned"]);
});

test("a bad synchronous adapter result or withdrawal during mapping never starts a pin", () => {
    let live = true;
    let calls = 0;

    for (const args of [
        () => Promise.resolve([null, 6]),
        () => Promise.reject(new Error("no")),
        () => ({ then() {} }),
        () => ({ 0: null, 1: 6 }),
        () => {
            live = false;

            return [null, 6];
        },
    ]) {
        const candidate = revised({ to: "pin", args });

        candidate.pocketService.methods = { read: () => [], pin: () => ++calls };
        const owner = { versions: prepareService(candidate) };
        const { service } = resolveVersion(() => (live ? owner : undefined), 1, shape);

        assert.throws(() => service.pin(6));
    }

    assert.equal(calls, 0);
});

test("a structurally valid wrong mapping cannot pin another session in Shelf", () => {
    const sessions = [
        { id: 2, title: "Zebra" },
        { id: 3, title: "Alpha" },
    ];
    const pins: number[] = [];
    const pocket = {
        use: () => ({ get: () => ({ sessions }), pin: (id: number) => pins.push(id) }),
    };
    const versions = prepareService(revised({ to: "pin", args: (id: number) => [id, id] }), v1);
    const broken = { versions, pocket };
    const working = { versions: v2, pocket };
    const { service } = resolveVersion(() => working, 1, shape);

    assert.equal(resolveVersion(() => broken, 1, shape).service.pin(2), true);
    sessions.push({ id: 4, title: "Beta" });
    assert.equal(resolveVersion(() => broken, 1, shape).service.pin(2), false);
    assert.equal(service.pin(2), true);
    sessions.push({ id: 2, title: "Collision" });
    assert.equal(service.pin(2), false);
    assert.deepEqual(pins, [2, 2]);
});
