// The tool point alone has a fallback choice and prefers the actual tool's owner to the shipped default.
import assert from "node:assert/strict";
import { test } from "node:test";

const { checkContribution, toolCards } = await import(
    new URL("../web/points.js", import.meta.url).href
);

function cards() {
    const transcript = { module: "pocket-transcript", shipped: true };
    const owner = { module: "clock", tools: ["world_time"] };
    const other = { module: "other", tools: ["read"] };
    const choice = { module: "cards" };
    const failed = new WeakSet();

    const card = (record: { module: string }, id: string, key: string | string[]) => {
        const spec = { id, title: id, key, component() {} };

        checkContribution(spec);

        return { record, spec };
    };

    const keys = ["world_time", "read"];
    const entries = [
        card(transcript, "base", "*"),
        card(other, "notMine", "world_time"),
        card(owner, "ownDefault", "*"),
        card(owner, "own", "world_time"),
        card(choice, "all", "*"),
        card(choice, "two", keys),
    ];
    const select = (key = "world_time", id: string | null = null, fallback: string | null = null) =>
        toolCards(entries, key, transcript, id, fallback, failed);

    return { select, entries, owner, keys, failed, transcript };
}

test("only supplied keys are choices, and a wildcard cannot replace a later specific choice", () => {
    const { select, keys } = cards();
    const all = "ext:cards:all";
    const two = "ext:cards:two";

    keys.push("edit"); // A checked registration cannot move without an update.
    assert.equal(select("edit", two).chosen, undefined);
    assert.equal(select("edit", null, two).chosen, undefined);
    assert.equal(select("read", two, all).chosen.spec.id, "two");
    assert.equal(select("edit", two, all).chosen.spec.id, "all");
    assert.equal(select("read").chosen, undefined);
    assert.equal(select("read").options.length, 1);
    assert.equal(select("*").options.length, 3);
    assert.equal(select("world_time", null, all).chosen.spec.id, "all");
    assert.equal(select("world_time", "ext:other:notMine", all).chosen.spec.id, "notMine");
});

test("failed, removed and no-longer-owned cards fall through by role, not registration order", () => {
    const { select, entries, owner, failed, transcript } = cards();
    const chosen = () => select("world_time", "ext:cards:two", "ext:cards:all").chosen;

    assert.equal(select().chosen.spec.id, "own");
    assert.equal(chosen().spec.id, "two");
    failed.add(chosen().spec);
    assert.equal(chosen().spec.id, "all");
    failed.add(chosen().spec);
    assert.equal(chosen().spec.id, "own");
    entries.splice(3, 1);
    assert.equal(chosen().spec.id, "ownDefault");
    owner.tools.length = 0;
    assert.equal(chosen(), undefined);
    assert.equal(select().standard.spec.id, "base");
    transcript.shipped = false;
    assert.equal(select().standard, undefined);
    transcript.shipped = true;
    failed.add(select().standard.spec);
    assert.equal(select().standard, undefined);
});
