// What `worker-space.ts` does with files, in a process of its own: a drive or a cloud folder that does not answer stops
// this process, and the server ends it. It gets one job as JSON on its input and prints one JSON line for each result.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { dirname, join, sep } from "node:path";

const job = JSON.parse(readFileSync(0, "utf8"));
const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

/** What a read gives, or undefined for what is gone or cannot be read. */
const tryTo = (read) => {
    try {
        return read();
    } catch {
        return undefined;
    }
};

const list = (folder) => tryTo(() => readdirSync(folder, { withFileTypes: true })) ?? [];

/** The space that `path` takes on the disk, up to the time `until`. No link is followed. */
function sizeOf(path, until) {
    const waiting = [path];
    const linked = new Set();
    let bytes = 0;

    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
        if (Date.now() > until) {
            return { path, bytes, truncated: true };
        }

        const info = tryTo(() => lstatSync(next));

        if (info === undefined || (info.nlink > 1 && !info.isDirectory() && linked.has(info.ino))) {
            continue;
        }

        if (info.nlink > 1) {
            linked.add(info.ino);
        }

        // Windows says no blocks.
        bytes += info.blocks === undefined ? info.size : info.blocks * 512;

        if (info.isDirectory()) {
            for (const entry of list(next)) {
                waiting.push(join(next, entry.name));
            }
        }
    }

    return { path, bytes, truncated: false };
}

/** For when nobody can tell: the folder counts as in use. */
const UNKNOWN = "unknown, as the list of programs could not be read";

/** The name of a program that has a file or its working folder in `folder`. */
function userOf(folder) {
    const isIn = (path) => path === folder || path?.startsWith(folder + sep);

    if (process.platform === "linux") {
        const programs = list("/proc");

        if (!programs.some(({ name }) => name === String(process.pid))) {
            return UNKNOWN;
        }

        for (const { name: pid } of programs) {
            if (!/^\d+$/.test(pid) || Number(pid) === process.pid) {
                continue;
            }

            const links = [
                `/proc/${pid}/cwd`,
                `/proc/${pid}/exe`,
                ...list(`/proc/${pid}/fd`).map((entry) => `/proc/${pid}/fd/${entry.name}`),
            ];

            if (links.some((link) => isIn(tryTo(() => readlinkSync(link))))) {
                return `process ${pid}`;
            }
        }

        return undefined;
    }

    // Windows itself refuses to move a folder that a program uses.
    if (process.platform === "win32") {
        return undefined;
    }

    const { stdout, status, error } = spawnSync(
        "lsof",
        ["-w", "-n", "-P", "-u", process.getuid(), "-Fcn"],
        {
            encoding: "utf8",
            maxBuffer: 256 * 1024 * 1024,
        },
    );

    // A complete list has this program too.
    if (
        error !== undefined ||
        status !== 0 ||
        !stdout.endsWith("\n") ||
        !stdout.split("\n").includes(`p${process.pid}`)
    ) {
        return UNKNOWN;
    }

    let program = "";

    for (const line of stdout.split("\n")) {
        if (line.startsWith("c")) {
            program = line.slice(1);
        } else if (line.startsWith("n") && isIn(line.slice(1))) {
            return program;
        }
    }

    return undefined;
}

/** Delete `path`, except for the folders in `keep` and the way to them. It never goes through a link. */
function remove(path, keep) {
    if (keep.includes(path)) {
        return;
    }

    if (!keep.some((each) => each.startsWith(path + sep))) {
        rmSync(path, { recursive: true, force: true, maxRetries: 3 });

        return;
    }

    for (const { name } of list(path)) {
        if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) {
            throw new Error(`${path} is a link`);
        }

        remove(join(path, name), keep);
    }
}

tryTo(() => setPriority(constants.priority.PRIORITY_LOW));

if (job.do === "sizes") {
    const until = Date.now() + job.ms;

    for (const parent of job.parents) {
        for (const entry of list(parent)) {
            if (entry.isDirectory()) {
                say(sizeOf(join(parent, entry.name), until));
            }
        }
    }
} else if (job.do === "user") {
    say({ user: userOf(realpathSync(job.path)) });
} else if (job.do === "remove") {
    remove(job.path, job.keep);

    // What git ignores in the repositories that stay.
    for (const path of job.ignored) {
        if (tryTo(() => realpathSync.native(dirname(path))) === dirname(path)) {
            remove(path, job.keep);
        }
    }
} else if (job.do === "read") {
    for (const path of job.paths) {
        tryTo(() => (lstatSync(path).isDirectory() ? readdirSync(path) : undefined));
    }
}
