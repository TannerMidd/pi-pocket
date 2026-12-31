import assert from "node:assert/strict";

export default async function test({ sessionId, request, peer }) {
    const table = peer("@orchard/table");
    const add = (as) =>
        table.request(`rows/${sessionId}`, { as, method: "POST", body: { fruit: "plum" } });

    assert.equal((await add("guest")).status, 405);
    assert.equal((await add("owner")).status, 200);
    assert.equal((await add("owner")).status, 200);
    assert.deepEqual(await request(`chart/${sessionId}`), {
        status: 200,
        data: { bars: ["plum ▇▇"] },
    });
}
