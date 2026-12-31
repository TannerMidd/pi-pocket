import assert from "node:assert/strict";

export default function test({ declares }) {
    assert.equal(declares.client, "owner");
}

export async function browser({ press, click, waitFor }) {
    await press("Alt+Shift+J");
    assert.ok(await waitFor({ text: "Invert color" }));
    await click({ label: "Invert color" });
    assert.ok(await waitFor({ text: "#cc9966" }), "Expected Photon to invert #336699");
}
