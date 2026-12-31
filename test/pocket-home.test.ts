import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error A browser file, with no types.
import * as sessions from "../src/server/extensions/pocket-home/sessions.js";

test("Home counts what works, waits, and needs the person, and leaves archived sessions out", () => {
    const work: Record<number, { state: string | null; active: boolean }> = {
        1: { state: "working", active: true },
        2: { state: "waiting", active: false },
        // Its linked sessions work: it shows as working, and is not at work itself.
        3: { state: "working", active: false },
        4: { state: null, active: false },
        5: { state: "working", active: true },
    };
    const each = (id: number, more = {}) => ({
        id,
        archived: false,
        pinned: false,
        needsYou: null,
        ...more,
    });
    const counts = sessions.countSessions(
        [
            each(1),
            each(2, { needsYou: "ask" }),
            each(3),
            each(4, { pinned: true, needsYou: "agents" }),
            each(5, { archived: true, needsYou: "ask" }),
            each(6),
        ],
        (id: number) => work[id] ?? null,
    );

    assert.deepEqual(counts, {
        all: 5,
        working: 2,
        waiting: 1,
        pinnedOrWorking: 2,
        requests: 1,
        failures: 1,
    });
});
