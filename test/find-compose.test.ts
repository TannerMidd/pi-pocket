/** Screen composition is an opt-in on an existing host contract. It creates no public point or new callback. */
import assert from "node:assert/strict";
import { test } from "node:test";

const { checkContribution, createPoints, acceptedData } = await import(
    new URL("../web/points.js", import.meta.url).href
);
const { screenInfo, screenSlots, screenSlot } = await import(
    new URL("../web/screens.js", import.meta.url).href
);

test("one public target, two choices, different providers only for private rule results", () => {
    const sheet = (id: string) => screenInfo("core", "sheet", id);
    const find = sheet("find");
    const session = sheet("session");
    const points = createPoints({ record: () => undefined });

    assert.deepEqual(find.composition, { alongside: "data", differentModules: true });
    assert.deepEqual(session.composition, { alongside: "behavior", differentModules: false });
    assert.equal(sheet("branch").composition, undefined);
    assert.equal(sheet("extensions"), undefined);
    assert.ok(find.protected.includes("switches"));
    assert.deepEqual(screenSlots(session), [
        "screen:core:sheet:session",
        "behavior:core:sheet:session",
    ]);

    for (const screen of [find, session]) {
        const [view, policy] = screenSlots(screen);
        const point = screen.target;

        assert.equal(screenSlot({ point, component() {} }), view);
        assert.equal(screenSlot({ point, [screen.composition.alongside]: () => {} }), policy);
        assert.equal(points.definition(policy), undefined);
        assert.equal(points.definition(view)?.info, screen === find ? undefined : session);
    }
});

test("a rule stays inert between registration and first selection, and a mixed contribution cannot win", () => {
    const from = { module: "mine" };
    const point = "screen:core:sheet:find";
    const match = { text: "word" };
    const spec = { point, id: "a", title: "A", data: { match } };
    const errors: string[] = [];
    const points = createPoints({
        record: () => undefined,
        rejected: (_: unknown, __: unknown, error: Error) => errors.push(error.message),
    });

    checkContribution(spec);
    match.text = "part";
    Object.defineProperty(spec.data, "match", {
        get: () => assert.fail("read after registration"),
    });
    assert.ok(points.takes(point, from, spec));
    assert.equal(acceptedData(spec).match.text, "word");

    const fresh = { ...spec, data: { match } };

    assert.throws(() => checkContribution({ ...fresh, behavior() {} }), /behavior goes alone/);

    for (const mixed of [
        { ...fresh, component() {} },
        { ...fresh, run() {} },
    ]) {
        checkContribution(mixed);
        assert.equal(points.takes(point, from, mixed), false);
        assert.equal(acceptedData(mixed), undefined);
    }

    assert.equal(errors.length, 2);
});
