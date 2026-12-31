import assert from "node:assert/strict";

export default async function test({ sessionId, userIds, request, peer, provider }) {
    assert.ok(provider("cap:fruit-table"), "Needs a fruit table");
    const table = peer("@orchard/table");
    const rowsPath = `rows/${sessionId}`;
    const chartPath = `chart/${sessionId}`;
    const add = (as) => table.request(rowsPath, { as, method: "POST", body: { fruit: "plum" } });

    const check = async (as, rows, bars) => {
        assert.deepEqual(await table.request(rowsPath, { as }), { status: 200, data: { rows } });
        assert.deepEqual(await request(chartPath, { as }), { status: 200, data: { bars } });
    };

    assert.equal((await add("guest")).status, 405);
    const initial = await table.request(rowsPath);

    assert.equal(initial.status, 200);

    // With --from, all 3 phases use the same table. Add the plums only once.
    if (initial.data.rows.length === 0) {
        assert.equal((await add("owner")).status, 200);
        assert.equal((await add("owner")).status, 200);
    }

    await check("owner", ["plum", "plum"], ["plum ▇▇"]);
    await check("guest", [], []);

    const recipientsPath = `recipients/${sessionId}`;
    const recipients = await table.request(recipientsPath);

    assert.equal((await table.request(recipientsPath, { as: "guest" })).status, 404);
    assert.equal(recipients.status, 200);
    const guest = recipients.data.recipients.find(({ id }) => id === userIds.guest);

    assert.ok(guest, "The first guest must be a sharing recipient");

    const sharePath = `share/${sessionId}`;
    const page = await table.request(sharePath);

    assert.equal(page.status, 200);
    const row = page.data.rows[0].id;
    const share = (revision, access) =>
        table.request(sharePath, {
            method: "POST",
            body: { revision, row, user: guest.id, access },
        });
    const shared = await share(page.data.revision, "read");

    assert.equal(shared.status, 200);
    await check("guest", ["plum"], ["plum ▇"]);
    await check("guest2", [], []);
    assert.equal((await share(shared.data.revision, null)).status, 200);
    await check("guest", [], []);
    await check("owner", ["plum", "plum"], ["plum ▇▇"]);
}

// In the paired examples the provider also supplies a table panel for the owner.
export async function browser({ as, userIds }) {
    const owner = await as("owner");
    const guest = await as("guest");

    for (const tab of [owner, guest]) {
        // The trial has a single session, Water schedule.
        await tab.click({ selector: '[data-part~="session-button"]' });
        assert.ok(
            await tab.waitFor({ selector: '[data-part~="transcript"]' }),
            "Open the sample session",
        );
    }

    await guest.press("F8");

    const empty = async () => {
        assert.ok(await guest.waitFor({ text: "No fruit shared yet" }));
        assert.equal(await guest.waitFor({ text: "plum", timeoutMs: 0 }), false);
    };

    await empty();
    await owner.press("F9");
    assert.ok(await owner.waitFor({ text: "2. plum" }));
    await owner.click({ label: "Share 1. plum" });
    assert.ok(await owner.waitFor({ text: "Share with" }));
    await owner.press("Tab"); // Close
    await owner.press("Tab"); // Share with
    await owner.press("g"); // Guest
    assert.ok(
        await owner.waitFor({ selector: `select:has(option[value="${userIds.guest}"]:checked)` }),
    );
    await owner.click({ label: "Share" });
    assert.ok(await guest.waitFor({ text: "plum ▇" }));
    assert.equal(await guest.waitFor({ text: "plum ▇▇", timeoutMs: 0 }), false);
    assert.ok(await owner.waitFor({ text: "Revoke" }), "The host saved the grant");
    assert.ok(await owner.waitFor({ text: "Manage access" }), "The table updated");
    await owner.click({ label: "Revoke access for Guest" });
    await empty();
}
