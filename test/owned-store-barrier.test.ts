// Step 2.5 of the owned-store intent journal: a Durable commit counts as on disk only after a PASSIVE checkpoint that
// left no WAL frame behind. Pi Pocket's Durable connection runs `synchronous = NORMAL`, which syncs nothing per commit.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DurableBarrier } from "../src/server/owned-store-intents.ts";

const Marker = defineDoc<{ marker: string }>({
    kind: "test.barrier-marker",
    version: 1,
    scope: "session",
    initial: () => ({ marker: "" }),
    checkpointWhen: () => true,
});

/** Whether the database file alone (without its WAL) holds `marker`: what a power cut leaves after a checkpoint. */
function inMainFile(directory: string, marker: string): boolean {
    const copy = join(directory, `main-${marker}.sqlite`);

    copyFileSync(join(directory, "pocket.sqlite"), copy);

    const db = new DatabaseSync(copy, { readOnly: true });

    try {
        return (
            (
                db
                    .prepare("SELECT count(*) AS n FROM document_revisions WHERE content LIKE ?")
                    .get(`%${marker}%`) as { n: number }
            ).n > 0
        );
    } finally {
        db.close();
    }
}

test("the checkpoint barrier proves a Durable commit is in the database file, and waits behind a reader", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pocket-barrier-"));
    const db = await openNodeSqliteDatabase(join(directory, "pocket.sqlite"));
    const storage = await SqliteStorage.open(db);
    const harness = await Harness.open(
        storage,
        { models: { getAuth: () => undefined } as never, registry: createRegistry() },
        context,
    );
    const barrier = new DurableBarrier(() => db, { delayMs: 20 });
    const mark = (marker: string) =>
        harness.commit(async (tx) => {
            (await tx.doc(Marker)).marker = marker;
        }, context);

    try {
        // The schema itself starts in the WAL: put it in the file, so the file alone can be read below.
        await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        await mark("first-commit-marker");
        assert.equal(
            inMainFile(directory, "first-commit-marker"),
            false,
            "NORMAL leaves it in the WAL",
        );
        assert.equal(await barrier.wait(barrier.ticket(), true), true);
        assert.equal(inMainFile(directory, "first-commit-marker"), true);

        // A reader on another connection holds an old snapshot: the checkpoint cannot copy every frame.
        const reader = new DatabaseSync(join(directory, "pocket.sqlite"), { readOnly: true });

        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM documents").get();
        await mark("held-commit-marker");

        const ticket = barrier.ticket();
        let reached: boolean | undefined;
        const waiting = barrier.wait(ticket, true).then((value) => (reached = value));

        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(reached, undefined, "no proof while a reader holds frames back");
        assert.ok(barrier.checkpointed < ticket);

        reader.exec("COMMIT");
        reader.close();
        await waiting;
        assert.equal(reached, true);
        assert.equal(inMainFile(directory, "held-commit-marker"), true);
    } finally {
        await barrier.close();
        await harness.close(context);
        await storage.close(context);
        rmSync(directory, { recursive: true, force: true });
    }
});
