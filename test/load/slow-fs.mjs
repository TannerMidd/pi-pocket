/**
 * `--import` this to act as a folder that does not answer (iCloud, a network folder): every synchronous call of
 * `node:fs` on the main thread for a path in `SLOW_FOLDER` is recorded with its caller, and waits `slowFs.ms`. In a
 * process that `folders.ts` started it waits for as long as the file `SLOW_FLAG` is there.
 */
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
const { existsSync } = fs;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

globalThis.slowFs = { ms: 0, calls: new Map() };

if (folder && isMainThread) {
    const wrap = (name, original) =>
        function (path, ...rest) {
            const text = String(path);

            if (text === folder || text.startsWith(`${folder}/`)) {
                const at = new Error().stack
                    .split("\n")
                    .slice(2)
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

                if (globalThis.slowFs.ms > 0) {
                    pause(globalThis.slowFs.ms);
                }

                while (flag !== undefined && existsSync(flag)) {
                    pause(20);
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

    syncBuiltinESMExports();
}
