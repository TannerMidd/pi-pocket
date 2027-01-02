/** Exercise the real recovery JSON limit without putting large test fixtures in SQLite. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@earendil-works/pi-durable";
import { checkpointDocuments, checkpointRecords } from "../src/server/record-checkpoint.ts";
import { stamp } from "../src/server/record-rows.ts";
import { history, type History } from "../src/server/record-schema.ts";

test("a batch that fits by itself cannot displace a point when their combined payload exceeds 16 MiB", async () => {
    const versions = [
        { version: 1, fields: { label: "string" } },
        {
            version: 2,
            fields: { name: "string" },
            earlier: "refuse",
            ops: [{ rename: "label", to: "name" }],
        },
    ];
    const sets = (version: number) =>
        ["first", "a", "b", "c", "d"].map((name) =>
            history(name, versions.slice(0, version), undefined, { scope: "app" }),
        );
    const before = sets(1);
    const after = sets(2);
    const partial = [after[0]!, ...before.slice(1)];
    const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const row = { label: "x".repeat(4000) };
    const originals = (lists: History[], size: number) =>
        new Map(
            lists.map((set) => [
                set.name,
                {
                    revision: id(0),
                    version: 1,
                    schema: stamp(set, 1),
                    rows: Object.fromEntries(
                        Array.from({ length: size }, (_, i) => [id(i + 1), row]),
                    ),
                },
            ]),
        );
    let point: { payload: string; seal: string } | undefined;
    const tx = {
        doc: async (token: ReturnType<typeof checkpointDocuments>["shared"]) =>
            (point ??= token.definition.initial()),
    } as unknown as Tx;

    await checkpointRecords(
        tx,
        "trip",
        undefined,
        before,
        partial,
        originals(before.slice(0, 1), 250),
        after,
    );
    const first = { ...point };
    const batch = originals(before.slice(1), 1000);

    await assert.rejects(
        checkpointRecords(tx, "trip", undefined, partial, after, batch, after),
        /exceeds 16 MiB/,
    );
    assert.deepEqual(point, first);
});
