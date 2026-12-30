/** The public example and the data the host accepts use one set of identities. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandBindings, OpenCommand, Pocket } from "../types/pocket.d.ts";

const {
    COMMANDS,
    COMMAND_SCREEN,
    BINDINGS_SCHEMA,
    bindingFor,
    readBindings,
    readCommandPieces,
    launcherCommand,
} = await import(new URL("../web/command-bindings.js", import.meta.url).href);
const { checkContribution, createPoints, acceptedData } = await import(
    new URL("../web/points.js", import.meta.url).href
);
const { screenInfo, screenSlot, screenSlots } = await import(
    new URL("../web/screens.js", import.meta.url).href
);

function libraries(pocket: Pick<Pocket, "contribute">) {
    pocket.contribute<object, CommandBindings>("screen:core:panel:launcher", {
        id: "libraries",
        title: "All artifacts on my phone, this session on wide screens",
        data: {
            bindings: [
                { from: "core:artifacts", to: "core:all-artifacts", when: { layout: "phone" } },
                {
                    from: "core:all-artifacts",
                    to: "core:artifacts",
                    when: { layout: "wide", context: "session" },
                },
            ],
        },
    });
}

test("the app accepts a data-only contribution in its own launcher choice and freezes the copy", () => {
    const screen = screenInfo("core", "panel", "launcher");
    const points = createPoints({ record: () => undefined, rejected: () => {} });
    const from = { module: "mine" };
    const [view, rule] = screenSlots(screen);

    assert.deepEqual([view, rule], [COMMAND_SCREEN, "behavior:core:panel:launcher"]);
    assert.deepEqual(screen.composition, { alongside: "data", differentModules: false });
    assert.equal(screen.data.bindings, BINDINGS_SCHEMA);
    assert.equal(points.definition(rule), undefined);
    assert.equal(screenSlot({ point: view, component() {} }), view);
    libraries({
        contribute(point: string, given: { data: CommandBindings }) {
            const spec = { point, ...given };

            assert.equal(point, COMMAND_SCREEN);
            assert.equal(screenSlot(spec), rule);
            checkContribution(spec);
            given.data.bindings[0]!.when!.layout = "wide";
            assert.ok(points.takes(point, from, spec));
            const { bindings } = acceptedData(spec);

            assert.equal(bindings[0].when.layout, "phone");

            for (const item of [bindings, bindings[0], bindings[0].when]) {
                assert.ok(Object.isFrozen(item));
            }

            for (const mixed of [
                { ...spec, component() {} },
                { ...spec, run() {} },
            ]) {
                checkContribution(mixed);
                assert.equal(points.takes(point, from, mixed), false);
                assert.equal(acceptedData(mixed), undefined);
            }

            assert.throws(
                () => checkContribution({ ...spec, behavior() {} }),
                /behavior goes alone/,
            );
            assert.equal(
                points.takes(point, from, { ...spec, data: { match: { text: "word" } } }),
                false,
            );
        },
    } as unknown as Pick<Pocket, "contribute">);
});

test("screen references use exact public screen syntax; opening still needs both registrations", () => {
    const route: CommandBindings = {
        bindings: [
            { from: "screen:one:page:a.b", to: "screen:two-2:panel:read:notes" },
            { from: "screen:two-2:panel:read:notes", to: "screen:one:sheet:guide" },
            { from: "core:find", to: "screen:one:page:a.b" },
        ],
    };
    const rules = readBindings(route.bindings);

    assert.equal(bindingFor(rules, "screen:one:page:a.b", {})?.to, "screen:two-2:panel:read:notes");
    assert.equal(bindingFor(rules, "screen:one:page:a", {}), undefined);
    assert.equal(
        bindingFor(rules, "screen:two-2:panel:read:notes", {})?.to,
        "screen:one:sheet:guide",
    );
    assert.equal(bindingFor(rules, "core:find", {})?.to, "screen:one:page:a.b");
});

test("only a static public name can select a deeper view, and only in to", () => {
    const page = "screen:review:page:index";
    const from = "core:find";
    const piece = "review/pending";
    const names = [piece, "needs-me"];
    const declared = readCommandPieces(names);
    const to = { page, piece } as const;
    const data: CommandBindings<"review/pending" | "review/done"> = { bindings: [{ from, to }] };
    const rules = readBindings(data.bindings);

    names[0] = "different";
    assert.deepEqual(declared, [piece, "needs-me"]);
    assert.ok(Object.isFrozen(declared));
    assert.ok(Object.isFrozen(rules[0].to));
    assert.notEqual(rules[0].to, to);
    assert.deepEqual({ ...bindingFor(rules, from, {})?.to }, to);
    assert.throws(() => readBindings([{ from: to, to: from }]));

    for (const value of [
        "",
        "review?key=word",
        "review/#a",
        "review//key",
        "review/%2e",
        "../private",
        "https://example.invalid",
        "session/123",
        "\u202eview",
        "word\n",
        "x".repeat(65),
        null,
        1,
        { query: "test" },
        () => piece,
    ]) {
        assert.throws(() => readCommandPieces([value]));
        assert.throws(() => readBindings([{ from, to: { page, piece: value } }]));
    }

    for (const value of [
        piece,
        [],
        Array(1),
        Array.from({ length: 33 }, (_, index) => "a".repeat(index + 1)),
        [piece, piece],
        Object.defineProperty([], 0, { enumerable: true, get: () => piece }),
    ]) {
        assert.throws(() => readCommandPieces(value));
    }

    for (const target of [
        { page },
        { piece },
        { ...to, replace: true },
        { ...to, run: () => {} },
        { ...to, page: from },
        { ...to, page: "screen:core:page:index" },
        { ...to, page: "screen:review:sheet:index" },
        { ...to, page: "screen:review:panel:index" },
        { ...to, page: "screen:review:page:index#path" },
    ]) {
        assert.throws(() => readBindings([...data.bindings, { from, to: target }]));
    }
});

test("only host opens or external screen names, not a shortcut, argument or arbitrary action", () => {
    const catalog: Record<OpenCommand, true> = {
        "core:find": true,
        "core:artifacts": true,
        "core:all-artifacts": true,
        "core:widgets": true,
        "core:background": true,
        "core:schedules": true,
    };
    const good = { from: "core:find", to: "core:widgets" };

    assert.deepEqual(Object.keys(COMMANDS), Object.keys(catalog));
    assert.equal(launcherCommand("core:next-widget"), "core:widgets");
    assert.equal(launcherCommand("ext:pocket-widget-views:widgets"), undefined);

    for (const id of [
        "core:next-widget",
        "core:watch",
        "core:schedule",
        "core:running",
        "core:stop",
        "core:send",
        "core:providers",
        "core:extensions",
        "core:sign-out",
        "core:invite",
        "core:settings",
        "core:share",
        "core:approvals",
        "ext:mine:find",
        "screen:core:sheet:extensions",
        "screen:core:panel:launcher",
        "screen:core:sheet:find",
        "screen:desk:launcher:open",
        "screen:desk:page:*",
        "screen:desk:page:",
        "screen:desk:page:../x",
        "screen:desk:page:all?note=secret",
        "screen:desk:page:all#x",
        "screen:desk:sheet:" + "x".repeat(65),
        "https://example.invalid",
        { page: "all" },
        "__proto__",
        "constructor",
    ]) {
        assert.throws(() => readBindings([good, { ...good, from: id }]));
        assert.throws(() => readBindings([good, { ...good, to: id }]));
    }

    for (const invalid of [
        [],
        Array(33).fill(good),
        Array(1),
        null,
        [null],
        [good, { ...good, query: "mine" }],
        [good, { ...good, to: "screen:mine:page:all", piece: "x" }],
        [good, { ...good, to: "screen:mine:sheet:all", props: {} }],
        [good, { ...good, when: { sessionId: 1 } }],
        [{ ...good, when: { surface: "key" } }],
        [{ ...good, when: { layout: "tablet" } }],
        [{ ...good, when: { context: "board" } }],
    ]) {
        assert.throws(() => readBindings(invalid));
    }
});

test("first matching rule wins, including an explicit stock exception; no chaining", () => {
    const bindings = readBindings([
        { from: "core:find", to: "core:find", when: { layout: "phone", surface: "menu" } },
        { from: "core:find", to: "core:widgets", when: { context: "session" } },
        { from: "core:widgets", to: "core:find" },
    ]);
    const scope = { layout: "phone", surface: "menu", context: "session" };
    const match = (when: object) => bindingFor(bindings, "core:find", { ...scope, ...when })?.to;

    assert.equal(match({}), "core:find");
    assert.equal(match({ layout: "wide" }), "core:widgets");
    assert.equal(match({ surface: "places" }), "core:widgets");
    assert.equal(match({ surface: "launcher", context: "home" }), undefined);
});
