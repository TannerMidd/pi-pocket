// Home's module: it stands on what any module gets, and what it says of the sessions.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";
// @ts-expect-error A browser file, with no types.
import * as sessions from "../src/server/extensions/pocket-home/sessions.js";

const folder = new URL("../src/server/extensions/pocket-home/", import.meta.url);

test("Home's module imports nothing but its own files", () => {
    const files = readdirSync(folder).filter((file) => file.endsWith(".js"));
    const taken: string[] = [];

    for (const file of files) {
        const { importedFiles } = ts.preProcessFile(
            readFileSync(new URL(file, folder), "utf8"),
            true,
            true,
        );

        taken.push(...importedFiles.map((each) => each.fileName));
    }

    assert.ok(taken.length > 0);
    assert.deepEqual(
        taken.filter((name) => !/^\.\/[a-z]+\.js$/.test(name) || !files.includes(name.slice(2))),
        [],
    );
    assert.equal(
        existsSync(fileURLToPath(new URL("../web/home.js", import.meta.url))),
        false,
        "the app has no Home of its own beside it",
    );
});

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
    assert.equal(sessions.summaryOf(counts), "5 · 2 working · 1 waiting");
    assert.equal(sessions.attentionOf(counts), "1 waiting · 1 failed");

    const none = sessions.countSessions([], () => null);

    assert.equal(sessions.summaryOf(none), "0");
    assert.equal(sessions.attentionOf(none), "");
});
