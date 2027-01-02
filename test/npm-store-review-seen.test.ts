// What the npm review of an owned store reads (Neon R3): a read with no review after it (a listing, a gallery bundle
// check) never counts in a later review of other bytes.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCode } from "../src/server/dropin-code.ts";
import { storeReviewHook } from "../src/server/npm-store-review.ts";

const source = (version: number, purpose: string) => `import { str, table } from "pi-pocket/store";

const Events = table("events", { version: ${version}, columns: { id: str() }, key: ["id"] });

export default (_host: any, web: any) => {
    web.store({ optIn: true, purpose: ${JSON.stringify(purpose)}, tables: [Events] });
};
`;

const read = (hook: ReturnType<typeof storeReviewHook>, text: string) =>
    hook.reviewCode!({
        module: "ledger",
        path: "ledger.ts",
        text,
        program: parseCode("ledger.ts", text, 400).program,
        helper: false,
        browser: false,
    });

test("a stale read of other bytes never counts in a later review", () => {
    const hook = storeReviewHook(mkdtempSync(join(tmpdir(), "store-review-")));
    const v2 = source(2, "Version two.");

    // A listing reads version 1, with no review after it.
    read(hook, source(1, "Version one."));

    // The update's review reads version 2 and reviews its files.
    read(hook, v2);

    const review = hook.review!({
        module: "ledger",
        manifest: {},
        files: new Map([["ledger.ts", Buffer.from(v2)]]),
    });
    const facts = review?.facts as {
        purpose: string;
        dynamicDeclaration: boolean;
        tables: { name: string; nextVersion: number }[];
    };

    assert.equal(facts.purpose, "Version two.");
    assert.equal(facts.dynamicDeclaration, false);
    assert.deepEqual(
        facts.tables.map(({ name, nextVersion }) => [name, nextVersion]),
        [["events", 2]],
    );

    // A stale read alone, of bytes that the review's files do not have: no store.
    read(hook, source(1, "Version one."));
    assert.equal(
        hook.review!({
            module: "ledger",
            manifest: {},
            files: new Map([["ledger.ts", Buffer.from("export default () => {};\n")]]),
        }),
        undefined,
    );
});
