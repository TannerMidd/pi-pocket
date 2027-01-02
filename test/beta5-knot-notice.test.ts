// A knot notice of the start reaches the owner (design §2.2, steps 1 and 2): the knots of a beta 4 data folder with no
// verified backup stay read-only, and the app says so while no tab is connected. The owner's first tab gets it when it
// connects; a later tab does not get it again.
import { cleanUp, fakeTab, owner, root } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

after(cleanUp);

test("the owner's first tab gets the knots' start notice that no tab received", async () => {
    const data = join(root, "knot-notice");

    // A real beta 4 folder: knots in the catalog, and no backup marker.
    cpSync(join(import.meta.dirname, "fixtures/beta4-folder/data"), data, { recursive: true });

    const world = await openWorld(
        ["recordsV2", "ownedStores", "agentFacets", "depBuilder", "universalKnots"],
        undefined,
        data,
    );

    try {
        // The first knot call at the start decides the move: read-only, with no tab connected.
        assert.equal((await world.call("knots?limit=1")).status, 200);

        const notices = (tab: ReturnType<typeof fakeTab>) =>
            tab.events
                .filter(({ event }) => event === "notice")
                .map(({ data: notice }) => String(notice.message));
        const first = fakeTab(undefined, owner(world.app));

        await world.app.attach(first.client);
        assert.ok(
            notices(first).some((message) => message.startsWith("Knots are read-only")),
            notices(first).join("\n"),
        );

        const second = fakeTab(undefined, owner(world.app));

        await world.app.attach(second.client);
        assert.equal(
            notices(second).some((message) => message.startsWith("Knots are read-only")),
            false,
        );
    } finally {
        await world.close();
    }
});
