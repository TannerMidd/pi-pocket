/** Prototype for the plan: Pi Durable's SQLite storage in a worker thread, behind the same `Storage` interface. */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { idFromNumber } from "../../node_modules/@earendil-works/pi-durable/dist/ids.js";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const METHODS = [
    "conversation",
    "scanConversations",
    "entry",
    "findLatestHeadMarker",
    "scanEntries",
    "task",
    "scanTasks",
    "submission",
    "scanSubmissions",
    "submissionByRequest",
    "findDocument",
    "document",
    "scanDocuments",
];

if (!isMainThread && workerData?.path !== undefined) {
    const storage = (await SqliteStorage.open(
        await openNodeSqliteDatabase(workerData.path),
    )) as never as Record<string, (...args: unknown[]) => Promise<unknown>> & { nextId: number };

    parentPort!.on("message", async ({ id, method, args, nextId }) => {
        try {
            if (method === "commit") {
                storage.nextId = Math.max(storage.nextId, nextId);
                const seqs: number[] = [];
                const result = await storage.commit!(
                    args[0],
                    (index: number, seq: number) => {
                        seqs[index] = seq;
                    },
                    BACKGROUND_CONTEXT,
                );

                parentPort!.postMessage({ id, value: { result, seqs } });
            } else {
                const value = await storage[method]!(...args, BACKGROUND_CONTEXT);

                // As text: the main thread parses it faster than it clones it.
                parentPort!.postMessage({
                    id,
                    text: value === undefined ? undefined : JSON.stringify(value),
                });
            }
        } catch (error) {
            parentPort!.postMessage({ id, error });
        }
    });
    parentPort!.postMessage({ ready: storage.nextId });
}

export async function openStorageThread(path: string) {
    const worker = new Worker(new URL(import.meta.url), { workerData: { path }, execArgv: [] });
    let next = await new Promise<number>((resolve, reject) => {
        worker.once("message", (message) => resolve(message.ready));
        worker.once("error", reject);
    });
    const waiting = new Map<
        number,
        { resolve: (value: never) => void; reject: (error: unknown) => void }
    >();
    let calls = 0;

    worker.on("message", ({ id, value, text, error }) => {
        const call = waiting.get(id)!;

        waiting.delete(id);

        if (error !== undefined) {
            call.reject(error);
        } else {
            call.resolve((text === undefined ? value : JSON.parse(text)) as never);
        }
    });
    const ask = (method: string, args: unknown[], nextId?: number) =>
        new Promise<never>((resolve, reject) => {
            waiting.set(++calls, { resolve, reject });
            worker.postMessage({ id: calls, method, args, nextId });
        });
    const storage: Record<string, unknown> = {
        mintId: async () => idFromNumber(next++),
        commit: async (batches: unknown, receive: (index: number, seq: number) => void) => {
            const { result, seqs } = (await ask("commit", [batches], next)) as {
                result: unknown;
                seqs: number[];
            };

            seqs.forEach((seq, index) => receive(index, seq));

            return result;
        },
        close: async () => {
            await ask("close", []);
            await worker.terminate();
        },
    };

    for (const method of METHODS) {
        // The last argument is the call's context, which does not cross.
        storage[method] = (...args: unknown[]) => ask(method, args.slice(0, -1));
    }

    return storage;
}
