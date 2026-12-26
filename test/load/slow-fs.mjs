/**
 * `--import` this to act as a folder that does not answer (iCloud, a network folder): every synchronous call of
 * `node:fs` on the main thread for a path in `SLOW_FOLDER` is recorded with its caller, and waits `slowFs.ms`; so is
 * each process that starts there. In a process that `folders.ts` started a call waits for as long as the file
 * `SLOW_FLAG` is there, or the milliseconds that the file holds.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread } from "node:worker_threads";

const folder = process.env.SLOW_FOLDER;
const names = [
    "readFileSync",
    "readdirSync",
    "statSync",
    "lstatSync",
    "existsSync",
    "openSync",
    "accessSync",
    "readlinkSync",
    "opendirSync",
    "realpathSync",
    "writeFileSync",
    "mkdirSync",
];

const flag = process.argv[1]?.endsWith("folder-helper.ts") ? process.env.SLOW_FLAG : undefined;
const { existsSync, readFileSync } = fs;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

globalThis.slowFs = { ms: 0, calls: new Map() };

if (folder && isMainThread) {
    const inFolder = (path) => String(path) === folder || String(path).startsWith(`${folder}/`);

    const record = (name) => {
        const at = new Error().stack
            .split("\n")
            .slice(3)
            .filter((line) => !line.includes("node:"))
            .slice(0, 3)
            .map((line) =>
                line
                    .trim()
                    .replace(/^at (async )?/, "")
                    .replace(
                        /file:\/\/.*\/(src\/server|pi-coding-agent\/dist|@earendil-works|node_modules)\//,
                        "",
                    )
                    .replace(/:\d+\)?$/, ""),
            );
        const key = `${name} | ${at.join(" < ")}`;

        globalThis.slowFs.calls.set(key, (globalThis.slowFs.calls.get(key) ?? 0) + 1);
    };

    const wrap = (name, original) =>
        function (path, ...rest) {
            if (inFolder(path)) {
                record(name);

                if (globalThis.slowFs.ms > 0) {
                    pause(globalThis.slowFs.ms);
                }

                if (flag !== undefined && existsSync(flag)) {
                    const ms = Number(readFileSync(flag, "utf8"));

                    const end = performance.now() + (ms || Infinity);

                    // By the clock: a machine with too much to do sleeps longer than it is asked to.
                    while (existsSync(flag) && performance.now() < end) {
                        pause(20);
                    }
                }
            }

            return original.call(fs, path, ...rest);
        };

    for (const name of names) {
        const original = fs[name];

        fs[name] = wrap(name, original);

        if (original.native) {
            fs[name].native = wrap(`${name}.native`, original.native);
        }
    }

    // Starting a process in a folder waits for it as well.
    for (const name of ["spawn", "execFile", "fork"]) {
        const original = childProcess[name];

        const wrapped = function (...args) {
            const cwd = args.find((each) => each?.cwd !== undefined)?.cwd;

            if (cwd !== undefined && inFolder(cwd)) {
                record(name);
            }

            return original.apply(this, args);
        };

        // `promisify` of `execFile` is on the function itself.
        childProcess[name] = Object.defineProperties(
            wrapped,
            Object.getOwnPropertyDescriptors(original),
        );
    }

    syncBuiltinESMExports();
}
