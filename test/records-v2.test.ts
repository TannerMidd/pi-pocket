/** Tier A records v2 (`recordsV2`): the shared schema width and history budget, multi-join queries and live deltas. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../src/server/errors.ts";
import {
    HISTORY_BYTES,
    LEGACY_LIMITS,
    recordLimits,
    useRecordsV2,
    WIDTH,
} from "../src/server/record-fields.ts";
import { checkOps } from "../src/server/record-ops.ts";
import { history } from "../src/server/record-schema.ts";
import type { RecordVersion } from "../types/pocket.d.ts";

const field = (n: number) => `field_${String(n).padStart(2, "0")}_with_a_long_descriptive_name`;
const text = { type: "string", optional: true } as const;

/** `count` versions; the last has `count` fields, each version adds one optional field. */
function widest(count: number): RecordVersion[] {
    const versions: RecordVersion[] = [];
    const fields: RecordVersion["fields"] = {};

    for (let version = 1; version <= count; version++) {
        fields[field(version)] = text;
        versions.push(
            version === 1
                ? { version, fields: { ...fields } }
                : { version, fields: { ...fields }, migrate: {}, earlier: "project" },
        );
    }

    return versions;
}

/** One version step of `count` ops: rename the one field and add the rest. */
function wideOps(count: number) {
    const prior = { [field(0)]: text };
    const next: RecordVersion["fields"] = { renamed: text };
    const ops: object[] = [{ rename: field(0), to: "renamed" }];

    for (let n = 1; n < count; n++) {
        next[field(n)] = text;
        ops.push({ add: field(n) });
    }

    return { prior, next, ops };
}

const refused = (run: () => unknown) =>
    assert.throws(run, (error) => error instanceof HttpError && error.status === 409);

test("a maximal 48-field, 48-version schema passes the schema and its ops and fits the history budget", () => {
    try {
        useRecordsV2(true);
        assert.equal(recordLimits().width, WIDTH);
        assert.equal(WIDTH, 48);
        assert.equal(HISTORY_BYTES, 128 * 1024);

        const checked = history("tasks", widest(WIDTH));
        const bytes = Buffer.byteLength(JSON.stringify(checked));

        assert.equal(checked.versions.length, 48);
        assert.equal(Object.keys(checked.versions.at(-1)!.fields).length, 48);
        assert.ok(bytes <= HISTORY_BYTES, `${bytes} bytes`);
        assert.ok(bytes > LEGACY_LIMITS.historyBytes, "the old budget could not hold it");

        // record-ops.ts takes the same width as record-schema.ts: 48 ops in one step.
        const { prior, next, ops } = wideOps(WIDTH);

        assert.equal(checkOps(ops, prior, next, "project").length, 48);
        assert.equal(
            history("ops", [
                { version: 1, fields: prior },
                { version: 2, fields: next, ops, earlier: "project" } as RecordVersion,
            ]).versions.length,
            2,
        );
        refused(() => history("tasks", widest(WIDTH + 1)));
        refused(() => checkOps(wideOps(WIDTH + 1).ops, prior, wideOps(WIDTH + 1).next, "project"));
    } finally {
        useRecordsV2(false);
    }

    // With the flag off, the beta 3 bounds hold exactly.
    assert.equal(recordLimits(), LEGACY_LIMITS);
    refused(() => history("tasks", widest(33)));
    refused(() => checkOps(wideOps(33).ops, wideOps(33).prior, wideOps(33).next, "project"));
    assert.equal(history("tasks", widest(32)).versions.length, 32);
    assert.equal(
        checkOps(wideOps(32).ops, wideOps(32).prior, wideOps(32).next, "project").length,
        32,
    );
});
