import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

const { artifactFacts, shownArtifacts } = await import(
    join(import.meta.dirname, "../web/artifact-service.js")
);

test("artifact facts are frozen copies for this person, session and version list only", () => {
    const version = { version: 3, createdAt: 49, size: 280 };
    const row = { id: "map", title: "Map", type: "html" };
    const artifact = { ...row, versions: [{ ...version, assets: 2 }], group: "maps" };
    const view = { conversation: { id: 8 }, artifacts: [artifact] };
    const state = { view, conversationId: 8, me: { id: "a", role: "owner" } };
    const list = shownArtifacts(state);
    const facts = artifactFacts(state, artifact);

    assert.deepEqual(facts, { conversationId: 8, ...row, versions: [version], shareable: true });
    assert.equal(list[0], facts);
    assert.equal(list, shownArtifacts({ ...state, view: { ...view } }));

    for (const item of [list, facts, facts.versions, facts.versions[0]]) {
        assert.ok(Object.isFrozen(item));
    }

    assert.ok(!Object.isFrozen(artifact.versions[0]));
    assert.equal(artifactFacts(state, { ...artifact }), null);
    assert.equal(artifactFacts(state, undefined), null);
    assert.equal(artifactFacts({ ...state, conversationId: 9 }, artifact), null);
    assert.equal(artifactFacts({ ...state, me: null }, artifact), null);
    assert.equal(artifactFacts({ ...state, missing: "Unavailable" }, artifact), null);

    const guest = { id: "b", role: "guest" };
    const as = (me: object) => artifactFacts({ ...state, me }, artifact);

    assert.equal(as(guest).shareable, true);
    assert.equal(as({ ...guest, sessions: [8] }).shareable, false);
    assert.equal(as({ ...guest, sessions: [9] }), null);
    assert.equal(as({ ...guest, role: "viewer" }).shareable, false);
});
