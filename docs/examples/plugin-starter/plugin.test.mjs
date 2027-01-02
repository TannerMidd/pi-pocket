import assert from "node:assert/strict";

export default async function test({ request, declares }) {
    assert.equal(declares.client, "owner");
    assert.deepEqual(await request("latest"), {
        status: 200,
        data: { title: "Water schedule" },
    });
    assert.equal((await request("latest", { as: "guest" })).status, 404);
}

export async function browser({ press, waitFor }) {
    await press("Alt+Shift+J");
    assert.ok(await waitFor({ text: "Latest: Water schedule" }), "The title notice did not appear");
}
