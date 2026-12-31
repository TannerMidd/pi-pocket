import assert from "node:assert/strict";

export default async function test({ request, provider }) {
    const options = { method: "POST", body: { title: "Tokyo 東京" } };

    assert.equal(provider("cap:poster-width"), "poster");
    assert.deepEqual(await request("measure", options), { status: 200, data: { columns: 10 } });
    assert.equal((await request("measure", { ...options, as: "guest" })).status, 404);
}

export async function browser({ press, click, waitFor }) {
    await press("Alt+Shift+J");
    assert.ok(await waitFor({ text: "Make poster" }));
    await click({ label: "Make poster" });
    assert.ok(await waitFor({ text: "10 columns · rgb(204,153,102)" }));
}

export function removed({ provider }) {
    assert.equal(provider("cap:poster-width"), undefined);
}
