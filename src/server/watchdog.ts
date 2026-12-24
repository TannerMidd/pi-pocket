/**
 * What happens when the server stops answering: code in it that never ends, most often of an extension. A thread
 * (`watchdog-worker.ts`) looks whether the server's own thread still moves. After a second it logs where that one is, and
 * after a minute it keeps the place in `stalls.json` and ends the process: the launcher starts the server again, and
 * running work goes on. An extension that stopped the server twice is off after the restart.
 *
 * `PI_POCKET_WATCHDOG=off` turns it off. Without the launcher nobody would start the server again: then it only logs.
 */
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { url as inspectorUrl } from "node:inspector";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { APP_ROOT } from "./config.ts";

/** Times; tests make them small. */
export type WatchdogLimits = {
    /** How often the server's thread says that it moves, and how often the watchdog looks. */
    beatMs: number;
    /** A stop this long is logged, with the code that ran. */
    noteMs: number;
    /** After a stop this long, the server starts again. */
    endMs: number;
    /** How long the look at the running code may take: a call to the system cannot be looked into. */
    stackMs: number;
    /** The pause between two looks for the log. */
    quietMs: number;
};

export const WATCHDOG_LIMITS: WatchdogLimits = {
    beatMs: 200,
    noteMs: 1000,
    endMs: 60_000,
    stackMs: 2000,
    quietMs: 30_000,
};

/** So many restarts in an hour, and the watchdog only logs: one more would not help. */
export const MOST_RESTARTS = 3;
/** So many stops, and an extension is off. */
const MOST_STALLS = 2;
const KEPT_STALLS = 20;
const HOUR_MS = 3_600_000;
/** An older stop no longer counts against its extension. */
const DAY_MS = 24 * HOUR_MS;

/**
 * Modules that stay on whatever they do, as only a person turns them off: the system prompt, and those that hold work
 * back (Lancet Guard, plan mode, sandboxes).
 */
const PROTECTS: ReadonlySet<string> = new Set(["prompt.ts", "guard.ts", "plan.ts", "gondolin.ts"]);

/** Where the running code is: a function and its place, innermost first. */
export type Frame = { name: string; url: string; line: number };
export type Blamed = { extension: string; hook?: string };

/** A stop that ended the server. */
export type Stall = {
    at: string;
    /** The extension's file, `notes.ts`, when its code ran. */
    extension?: string;
    hook?: string;
    stack: string[];
    /** Before the server was ready: the extension cannot get another try. */
    starting?: true;
    /** It counted: the extension was turned off for it, or the owner was told. */
    told?: true;
    off?: true;
};

/** What the server's thread shares with the watchdog: `Int32Array` places. */
export const BEATS = 0;
export const STATE = 1;
/** Before the server answers its first request: some steps of a start may take long. */
export const STARTING = 0;
export const READY = 1;
/** A person looks at it with a debugger: a stop is theirs. */
export const DEBUGGED = 2;

export type WatchdogData = {
    shared: SharedArrayBuffer;
    dataDir: string;
    /** The folders of extension modules. */
    folders: string[];
    restarts: boolean;
    limits: WatchdogLimits;
};

/**
 * The extension whose code runs, and the function it was entered by. Nobody, when the innermost code is the server's or a
 * package's of it (a slow database, say), whoever called that.
 */
export function blame(frames: readonly Frame[], folders: readonly string[]): Blamed | undefined {
    const moduleOf = ({ url }: Frame): string | undefined => {
        if (!url.startsWith("file:")) {
            return undefined;
        }

        const path = fileURLToPath(url);

        for (const folder of folders) {
            if (path.startsWith(`${folder}${sep}`)) {
                // `notes.ts`, or a file in the folder `notes` beside it.
                const file = `${path
                    .slice(folder.length + 1)
                    .split(sep)[0]!
                    .replace(/\.ts$/, "")}.ts`;

                return existsSync(join(folder, file)) ? file : undefined;
            }
        }

        return undefined;
    };

    const innermost = frames.find((frame) => frame.url.startsWith("file:"));

    if (
        innermost === undefined ||
        !folders.some((folder) => fileURLToPath(innermost.url).startsWith(`${folder}${sep}`))
    ) {
        return undefined;
    }

    const extension = frames.map(moduleOf).find((file) => file !== undefined);
    const hook = frames
        .filter((frame) => extension !== undefined && moduleOf(frame) === extension)
        .findLast((frame) => frame.name !== "")?.name;

    return extension === undefined
        ? undefined
        : { extension, ...(hook === undefined ? {} : { hook }) };
}

const fileOf = (dataDir: string) => join(dataDir, "stalls.json");

export function readStalls(dataDir: string): Stall[] {
    try {
        const read = JSON.parse(readFileSync(fileOf(dataDir), "utf8")) as unknown;

        return Array.isArray(read)
            ? read.filter((each) => typeof (each as Stall | null)?.at === "string")
            : [];
    } catch {
        return [];
    }
}

export function writeStalls(dataDir: string, stalls: readonly Stall[]): void {
    const file = fileOf(dataDir);

    writeFileSync(`${file}.tmp`, `${JSON.stringify(stalls.slice(-KEPT_STALLS), null, 2)}\n`, {
        mode: 0o600,
    });
    renameSync(`${file}.tmp`, file);
}

/** Whether another restart can help. */
export const mayRestart = (stalls: readonly Stall[], now = Date.now()): boolean =>
    stalls.filter((each) => now - Date.parse(each.at) < HOUR_MS).length < MOST_RESTARTS;

/** The extension that stopped a server which began at `since` before it was ready, and is off at the next start. */
export function stalledAtStart(dataDir: string, since: number): string | undefined {
    const last = readStalls(dataDir).at(-1);

    return last?.starting === true &&
        last.extension !== undefined &&
        !PROTECTS.has(last.extension) &&
        Date.parse(last.at) >= since
        ? last.extension
        : undefined;
}

/**
 * At a start: turn off each extension that stopped the server twice in a day since it was last turned off, or once while
 * it started. Gives the line for the
 * owner, when the server stopped since they were last told, and why each extension that is still off is so.
 */
export function settleStalls(
    dataDir: string,
    extensions: { isOn: (file: string) => boolean; turnOff: (file: string) => void },
    now = Date.now(),
): { line?: string; off: Map<string, string> } {
    const stalls = readStalls(dataDir);
    const news = stalls.findLast((each) => each.told !== true);
    const off = new Map<string, string>();
    let line: string | undefined;

    if (news !== undefined) {
        const { extension, hook } = news;
        const mine = stalls.filter(
            (each) =>
                extension !== undefined &&
                each.extension === extension &&
                each.off !== true &&
                now - Date.parse(each.at) < DAY_MS,
        );
        const place = extension === undefined ? "" : `${extension}${hook ? ` (${hook})` : ""}`;
        const turnedOff =
            extension !== undefined &&
            (news.starting === true || mine.length >= MOST_STALLS) &&
            !PROTECTS.has(extension) &&
            extensions.isOn(extension);

        if (turnedOff) {
            extensions.turnOff(extension);
            mine.forEach((each) => (each.off = true));
        }

        line =
            extension === undefined
                ? "Pi Pocket did not answer for a minute and started again. The log and stalls.json say where it was."
                : turnedOff
                  ? `The extension ${place} stopped Pi Pocket ${news.starting ? "as it started" : "twice"}, so it is off now.`
                  : `The extension ${place} stopped Pi Pocket for a minute, so Pi Pocket started again.`;
        stalls.forEach((each) => (each.told = true));
        writeStalls(dataDir, stalls);
    }

    for (const { extension, hook, off: was, starting } of stalls) {
        if (was === true && extension !== undefined && !extensions.isOn(extension)) {
            off.set(
                extension,
                `It stopped Pi Pocket ${starting ? "as it started" : "twice"}${hook ? ` (${hook})` : ""}.`,
            );
        }
    }

    return { ...(line === undefined ? {} : { line }), off };
}

/** Watch this thread from now on; `ready` once the server answers. */
export function startWatchdog(
    dataDir: string,
    restarts: boolean,
    limits: WatchdogLimits = WATCHDOG_LIMITS,
): { ready: () => void; stop: () => Promise<void> } {
    if (process.env.PI_POCKET_WATCHDOG === "off") {
        return { ready: () => {}, stop: async () => {} };
    }

    const shared = new SharedArrayBuffer(8);
    const seen = new Int32Array(shared);
    let state = STARTING;

    const beat = () => {
        Atomics.add(seen, BEATS, 1);
        Atomics.store(seen, STATE, inspectorUrl() === undefined ? state : DEBUGGED);
    };

    // Now, as a debugger can wait for this thread from the start.
    beat();

    // A module's address has its real path.
    const dropIn = join(realpathSync(dataDir), "extensions");
    const worker = new Worker(new URL("./watchdog-worker.ts", import.meta.url), {
        workerData: {
            shared,
            dataDir,
            folders: [
                join(APP_ROOT, "src", "server", "extensions"),
                dropIn,
                ...(existsSync(dropIn) ? [realpathSync(dropIn)] : []),
            ],
            restarts,
            limits,
        } satisfies WatchdogData,
        resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    const timer = setInterval(beat, limits.beatMs);

    timer.unref();
    worker.unref();
    worker.on("error", (error) => console.error("The watchdog stopped:", error));

    return {
        ready: () => {
            state = READY;
            beat();
        },
        stop: async () => {
            clearInterval(timer);
            await worker.terminate();
        },
    };
}
