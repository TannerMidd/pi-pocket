/** Starts Pi Pocket's own code in another process: the helpers that read folders, and the processes of agents. */
import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APP_ROOT } from "./config.ts";

/** In an npm install (a node_modules folder) Node strips no types without this hook; a checkout does not need it. */
const HOOK = APP_ROOT.split(sep).includes("node_modules")
    ? ["--import", pathToFileURL(join(APP_ROOT, "bin", "strip-types.js")).href]
    : [];

/**
 * Where the server's own processes work. Not in the server's folder, which may be a project that does not answer, nor in
 * the app's: Windows does not rename a folder that a process works in, and an update renames the app's.
 */
export const WORK_FOLDER = dirname(process.execPath);

/** Run a file of Pi Pocket's, `new URL("./helper.ts", import.meta.url)`, with the Node that runs the server. */
export function startOwnProcess(
    file: URL,
    args: readonly string[],
    options: SpawnOptions,
): ChildProcess {
    return spawn(
        process.execPath,
        // Not the server's own flags, as its memory limit.
        ["--disable-warning=ExperimentalWarning", ...HOOK, fileURLToPath(file), ...args],
        {
            cwd: WORK_FOLDER,
            windowsHide: true,
            ...options,
        },
    );
}
