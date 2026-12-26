/**
 * When the server's thread stops, most often in an extension's code that never ends, a thread of this file ends the
 * process after a minute. The launcher then starts the server again, and running work goes on, as after a crash.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { url as debuggerUrl } from "node:inspector";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { APP_ROOT } from "./config.ts";
import { readPending } from "./update-state.ts";

const BEAT_MS = 200;
const HOUR_MS = 3_600_000;
/** After so many restarts in an hour, one more would not help. */
const MOST_RESTARTS = 3;

type Watched = { beats: Int32Array; file: string; endMs: number };

/** Watch this thread until the returned function is called. `file` keeps when the server was ended. */
export function startWatchdog(file: string, endMs = 60_000): () => void {
    const beats = new Int32Array(new SharedArrayBuffer(4));

    const beat = () => {
        // 0: a debugger can hold this thread for as long as a person wants.
        if (debuggerUrl() === undefined) {
            Atomics.add(beats, 0, 1);
        } else {
            Atomics.store(beats, 0, 0);
        }
    };

    const timer = setInterval(beat, BEAT_MS).unref();
    const worker = new Worker(new URL(import.meta.url), {
        workerData: { beats, file, endMs } satisfies Watched,
    });

    worker.unref();
    worker.on("error", (error) => console.error("The watchdog stopped:", error));

    return () => {
        clearInterval(timer);
        void worker.terminate();
    };
}

/** Whether the server may be ended now, which is noted first. */
function mayEnd(file: string): boolean {
    try {
        const now = Date.now();
        const all = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as number[]) : [];
        const last = all.filter((at) => now - at < HOUR_MS);

        if (last.length >= MOST_RESTARTS || readPending(APP_ROOT) !== undefined) {
            return false;
        }

        writeFileSync(`${file}.tmp`, JSON.stringify([...last, now]), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);

        return true;
    } catch {
        return false;
    }
}

if (!isMainThread) {
    const { beats, file, endMs } = workerData as Watched;
    let seen = 0;
    let still = 0;
    let looked = performance.now();

    const timer = setInterval(() => {
        const now = performance.now();
        const beat = Atomics.load(beats, 0);

        // Not the time in which this thread did not run either: the computer slept.
        still = beat === 0 || beat !== seen ? 0 : still + Math.min(now - looked, BEAT_MS * 2);
        seen = beat;
        looked = now;

        if (still >= endMs) {
            clearInterval(timer);

            if (mayEnd(file)) {
                process.kill(process.pid, "SIGKILL");
            }
        }
    }, BEAT_MS);
}
