import assert from "node:assert/strict";

const title = "The Secret Garden";

export default async function test({ request }) {
    const { data } = await request("manage");

    if (!data.rows.length) {
        const body = { revision: data.revision, title };

        assert.equal((await request("add", { method: "POST", body })).status, 200);
    }

    assert.deepEqual((await request("books", { as: "guest" })).data.rows, []);
    assert.equal((await request("manage", { as: "guest2" })).status, 404);
}

export async function browser({ as, request, userIds }) {
    const owner = await as("owner");
    const guest = await as("guest");
    const open = (tab) => tab.press("Alt+Shift+B");
    const shows = async (tab, text) => assert.ok(await tab.waitFor({ text }), `Missing: ${text}`);

    const empty = async (tab) => {
        await shows(tab, "No books shared yet");
        assert.equal(await tab.waitFor({ text: title, timeoutMs: 0 }), false);
    };

    await open(owner);
    await shows(owner, title);
    await open(guest);
    await empty(guest);

    await owner.click({ label: "Guest: Share book" });
    await shows(owner, "Guest: Stop sharing");
    const { data } = await request("manage");

    assert.deepEqual(data.rows[0].grants, { [userIds.guest]: "read" });
    const shared = await request("books", { as: "guest" });

    assert.deepEqual(
        shared.data.rows.map((row) => row.fields.title),
        [title],
    );
    await guest.click({ label: "Refresh books" });
    await shows(guest, title);
    assert.equal(await guest.waitFor({ text: "Stop sharing", timeoutMs: 0 }), false);

    const other = await as("guest2");

    await open(other);
    await empty(other);
    assert.deepEqual((await request("books", { as: "guest2" })).data.rows, []);
    assert.equal((await request("share", { as: "guest2", method: "POST" })).status, 404);

    await owner.click({ label: "Guest: Stop sharing" });
    await shows(owner, "Guest: Share book");
    await guest.click({ label: "Refresh books" });
    await empty(guest);
    assert.deepEqual((await request("books", { as: "guest" })).data.rows, []);
    await shows(owner, title);
}
