/**
 * A thread that runs the Durable checkpoint of the intent journal's barrier (`DurableBarrier`, `owned-store-intents.ts`)
 * off the server's event loop (design §4, F bug 5): `PRAGMA wal_checkpoint(PASSIVE)` on its own connection to
 * `pocket.sqlite`. A checkpoint copies the WAL into the database file and syncs it; on the server's thread, that held
 * every other request. It answers each message `{ id, path }` with `{ id, busy, log, checkpointed }` or `{ id, error }`.
 */
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";

let db: DatabaseSync | undefined;
let opened: string | undefined;

parentPort?.on("message", ({ id, path }: { id: number; path: string }) => {
    try {
        if (opened !== path) {
            db?.close();
            db = new DatabaseSync(path, { timeout: 5000 });
            opened = path;
        }

        const result = db!.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
            busy: number;
            log: number;
            checkpointed: number;
        };

        parentPort!.postMessage({ id, ...result });
    } catch (error) {
        parentPort!.postMessage({ id, error: String(error) });
    }
});
