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

    // Use the host's sheet. The first eligible account in this trial is Guest.
    await owner.click({ label: `Share ${title}` });
    await shows(owner, "Share with");
    await owner.press("Tab"); // Close
    await owner.press("Tab"); // Share with
    const picker = `select:has(option[value="${userIds.guest}"])`;

    assert.ok(await owner.waitFor({ selector: `${picker}:focus` }), "Focus the person picker");
    await owner.press("g");
    assert.ok(
        await owner.waitFor({ selector: `select:has(option[value="${userIds.guest}"]:checked)` }),
        "Select Guest",
    );
    await owner.click({ label: "Share" });
    await shows(owner, "Revoke");
    const { data } = await request("manage");

    assert.deepEqual(data.rows[0].grants, { [userIds.guest]: "read" });
    const shared = await request("books", { as: "guest" });

    assert.deepEqual(
        shared.data.rows.map((row) => row.fields.title),
        [title],
    );
    await shows(guest, title);
    assert.equal(
        await guest.waitFor({ selector: `button[aria-label="Share ${title}"]`, timeoutMs: 0 }),
        false,
    );

    const other = await as("guest2");

    await open(other);
    await empty(other);
    assert.deepEqual((await request("books", { as: "guest2" })).data.rows, []);
    assert.equal((await request("share", { as: "guest2", method: "POST" })).status, 404);

    await owner.click({ label: "Revoke access for Guest" });
    await empty(guest);
    assert.deepEqual((await request("books", { as: "guest" })).data.rows, []);
    await shows(owner, title);
}
