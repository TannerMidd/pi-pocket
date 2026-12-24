/** The thread of `watchdog.ts`: it goes on when the server's own thread does not. */
import { writeSync } from "node:fs";
import { Session } from "node:inspector";
import { workerData } from "node:worker_threads";
import {
    BEATS,
    blame,
    DEBUGGED,
    type Frame,
    mayRestart,
    readStalls,
    READY,
    STATE,
    type WatchdogData,
    writeStalls,
} from "./watchdog.ts";

const { shared, dataDir, folders, restarts, limits } = workerData as WatchdogData;
const seen = new Int32Array(shared);
const session = new Session();
const scripts = new Map<string, string>();
let found: ((frames: Frame[]) => void) | undefined;

// Not through `console`, which needs the server's thread.
const log = (line: string) => {
    try {
        writeSync(2, `${line}\n`);
    } catch {
        // Nobody reads it.
    }
};

session.on("Debugger.scriptParsed", ({ params }) => scripts.set(params.scriptId, params.url));
session.on("Debugger.paused", ({ params }) => {
    session.post("Debugger.resume");
    found?.(
        params.callFrames.map((frame) => ({
            name: frame.functionName,
            url: scripts.get(frame.location.scriptId) ?? "",
            line: frame.location.lineNumber + 1,
        })),
    );
});

/** The code that the server's thread runs now; nothing while it is in a call to the system. */
async function look(): Promise<Frame[]> {
    try {
        session.connectToMainThread();
    } catch {
        return [];
    }

    try {
        return await new Promise<Frame[]>((resolve) => {
            found = resolve;
            setTimeout(() => resolve([]), limits.stackMs);
            session.post("Debugger.enable");
            session.post("Debugger.pause");
        });
    } finally {
        found = undefined;
        session.disconnect();
        scripts.clear();
    }
}

/** The same, a few times: an extension that calls the server in a loop without an end is often in the server's code. */
async function lookClosely(): Promise<Frame[]> {
    let frames = await look();

    for (let more = 0; more < 5 && frames.length > 0; more++) {
        if (blame(frames, folders) !== undefined) {
            break;
        }

        await new Promise((resolve) => setTimeout(resolve, limits.beatMs));
        const again = await look();

        frames = again.length === 0 ? frames : again;
    }

    return frames;
}

/** Where the frames are, in a few words. */
function placeOf(frames: readonly Frame[]): string {
    const blamed = blame(frames, folders);
    const at = frames.find((each) => each.url.startsWith("file:"));

    return frames.length === 0
        ? "in a call to the system"
        : blamed === undefined
          ? `in ${at === undefined ? frames[0]!.name : lineOf(at)}`
          : `in the extension ${blamed.extension}${blamed.hook === undefined ? "" : `, ${blamed.hook}`}`;
}

const lineOf = ({ name, url, line }: Frame) =>
    `${name === "" ? "(anonymous)" : name} ${url}:${line}`;

let beats = -1;
/** How long the server's thread has not moved, without the time in which this one did not run either (sleep). */
let still = 0;
let looked = performance.now();
let noted: number | undefined;
let lastNote = -Infinity;
let gaveUp = false;

async function tick(): Promise<void> {
    const now = performance.now();
    const gap = Math.min(now - looked, limits.beatMs * 2);

    looked = now;

    if (Atomics.load(seen, BEATS) !== beats || Atomics.load(seen, STATE) === DEBUGGED) {
        beats = Atomics.load(seen, BEATS);

        if (noted !== undefined) {
            log(`Pi Pocket answers again after ${Math.round(still / 100) / 10} s.`);
        }

        still = 0;
        noted = undefined;
        gaveUp = false;

        return;
    }

    still += gap;

    const ready = Atomics.load(seen, STATE) === READY;

    if (ready && still >= limits.noteMs && noted === undefined && now - lastNote > limits.quietMs) {
        noted = lastNote = now;
        log(`Pi Pocket does not answer: ${placeOf(await look())}.`);

        return;
    }

    if (still < limits.endMs || gaveUp) {
        return;
    }

    const frames = await lookClosely();
    const blamed = blame(frames, folders);
    const stalls = readStalls(dataDir);

    // It moved meanwhile.
    if (Atomics.load(seen, BEATS) !== beats) {
        return;
    }

    const place = placeOf(frames);
    const waited = `Pi Pocket did not answer for ${Math.round(still / 1000)} s, ${place}`;

    // A start may have a long step of its own, such as the compaction of the database.
    if (!restarts || (!ready && blamed === undefined) || !mayRestart(stalls)) {
        gaveUp = true;
        log(`${waited}. It is not started again.\n${frames.map(lineOf).join("\n")}`);

        return;
    }

    try {
        writeStalls(dataDir, [
            ...stalls,
            {
                at: new Date().toISOString(),
                ...blamed,
                ...(ready ? {} : { starting: true as const }),
                stack: frames.slice(0, 30).map(lineOf),
            },
        ]);
    } catch (error) {
        // Nothing would count the restarts: it could start again and again.
        gaveUp = true;
        log(
            `${waited}. It is not started again, as stalls.json cannot be written: ${String(error)}\n${frames.map(lineOf).join("\n")}`,
        );

        return;
    }

    log(`${waited}: starting it again.\n${frames.map(lineOf).join("\n")}`);
    process.kill(process.pid, "SIGKILL");
}

const run = () =>
    void tick()
        .catch((error: unknown) => log(`The watchdog could not look: ${String(error)}`))
        .finally(() => setTimeout(run, limits.beatMs));

run();
