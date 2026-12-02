#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function splitKeyPath(keyPath) {
    const parts = keyPath
        .split(".")
        .map((part) => part.trim())
        .filter((part) => part !== "");

    if (parts.length === 0) {
        throw new Error(`Invalid empty key path: "${keyPath}"`);
    }

    for (const part of parts) {
        if (FORBIDDEN_KEYS.has(part)) {
            throw new Error(`Forbidden key segment "${part}" in path "${keyPath}"`);
        }
    }

    return parts;
}

/** Deep-merge `source` into `target`, preserving all unknown keys at every object level. */
export function deepMerge(target, source) {
    if (!isPlainObject(target) || !isPlainObject(source)) {
        return structuredClone(source);
    }

    const out = structuredClone(target);

    for (const [key, value] of Object.entries(source)) {
        if (FORBIDDEN_KEYS.has(key)) {
            throw new Error(`Forbidden key "${key}" in merge payload`);
        }

        if (isPlainObject(value) && isPlainObject(out[key])) {
            out[key] = deepMerge(out[key], value);
        } else {
            out[key] = structuredClone(value);
        }
    }

    return out;
}

function setAtPath(root, keyPath, value) {
    const parts = splitKeyPath(keyPath);
    let cursor = root;

    for (let i = 0; i < parts.length - 1; i++) {
        const segment = parts[i];
        const next = cursor[segment];

        if (next === undefined) {
            cursor[segment] = {};
        } else if (!isPlainObject(next)) {
            throw new Error(
                `Cannot descend through non-object at "${parts.slice(0, i + 1).join(".")}"`,
            );
        }

        cursor = cursor[segment];
    }

    const leaf = parts[parts.length - 1];

    if (isPlainObject(value) && isPlainObject(cursor[leaf])) {
        cursor[leaf] = deepMerge(cursor[leaf], value);
    } else {
        cursor[leaf] = structuredClone(value);
    }
}

function deleteAtPath(root, keyPath) {
    const parts = splitKeyPath(keyPath);
    let cursor = root;

    for (let i = 0; i < parts.length - 1; i++) {
        const next = cursor[parts[i]];

        if (!isPlainObject(next)) {
            return;
        }

        cursor = next;
    }

    delete cursor[parts[parts.length - 1]];
}

function hasAtPath(root, keyPath) {
    const parts = splitKeyPath(keyPath);
    let cursor = root;

    for (const segment of parts) {
        if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) {
            return false;
        }

        cursor = cursor[segment];
    }

    return cursor !== undefined;
}

function acquireLock(lockPath, timeoutMs = 5000, staleMs = 30_000) {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        try {
            const fd = openSync(lockPath, "wx", 0o600);

            writeSync(fd, `${process.pid}\n`);
            closeSync(fd);

            return;
        } catch (error) {
            if (error?.code !== "EEXIST") {
                throw error;
            }

            try {
                const info = statSync(lockPath);

                if (Date.now() - info.mtimeMs > staleMs) {
                    unlinkSync(lockPath);
                    continue;
                }
            } catch {
                // Lock disappeared between EEXIST and stat: retry immediately.
                continue;
            }

            if (Date.now() >= deadline) {
                throw new Error(`Timed out waiting for lock ${lockPath} after ${timeoutMs}ms.`);
            }

            sleepSync(25);
        }
    }
}

function atomicWriteJson(filePath, data, indent = 2) {
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify(data, null, indent)}\n`;
    let fd;

    try {
        fd = openSync(tmpPath, "wx", 0o600);
        writeSync(fd, serialized, undefined, "utf8");
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(tmpPath, filePath);
    } catch (error) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // Ignore close failure on error path.
            }
        }

        try {
            unlinkSync(tmpPath);
        } catch {
            // Ignore cleanup failure.
        }

        throw error;
    }
}

/**
 * Lock, read, deep-merge / set / delete keys while preserving unknown keys, validate required
 * keys, and atomically write back `filePath`.
 */
export function patchJsonFile(filePath, options = {}) {
    const target = resolve(filePath);
    const parent = dirname(target);

    if (options.create === true) {
        mkdirSync(parent, { recursive: true });
    }

    const lockPath = `${target}.lock`;

    acquireLock(lockPath, options.lockTimeoutMs ?? 5000, options.staleLockMs ?? 30_000);

    try {
        let current;

        if (!existsSync(target)) {
            if (options.create !== true) {
                throw new Error(`File does not exist: ${target} (pass --create to initialize it).`);
            }

            current = {};
        } else {
            const raw = readFileSync(target, "utf8");
            const parsed = JSON.parse(raw);

            if (!isPlainObject(parsed)) {
                throw new Error(`Root JSON value in ${target} must be an object.`);
            }

            current = parsed;
        }

        let next = structuredClone(current);

        for (const mergeObj of options.merges ?? []) {
            if (!isPlainObject(mergeObj)) {
                throw new Error("Merge payload must be a JSON object.");
            }

            next = deepMerge(next, mergeObj);
        }

        for (const entry of options.sets ?? []) {
            setAtPath(next, entry.path, entry.value);
        }

        for (const keyPath of options.deletes ?? []) {
            deleteAtPath(next, keyPath);
        }

        const missing = [];

        for (const reqPath of options.requires ?? []) {
            if (!hasAtPath(next, reqPath)) {
                missing.push(reqPath);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `Required key(s) missing after patch: ${missing.join(", ")}. File was not modified.`,
            );
        }

        atomicWriteJson(target, next, options.indent ?? 2);

        return next;
    } finally {
        try {
            unlinkSync(lockPath);
        } catch {
            // Lock already removed.
        }
    }
}

function usage() {
    return [
        "Usage: node patch-json.mjs <file> [options]",
        "",
        "Safely lock, deep-merge, validate, and atomically update a shared JSON file while",
        "preserving all unknown keys.",
        "",
        "Options:",
        "  --set <path>=<json>          Set dot-path to a JSON value (objects are deep-merged)",
        "  --set-string <path>=<text>   Set dot-path to a plain string value",
        "  --merge <json-object>        Deep-merge a JSON object into the root",
        "  --merge-file <path>          Deep-merge a JSON object read from a file",
        "  --delete <path>              Delete a key at dot-path",
        "  --require <path>             Fail without writing if dot-path is missing after patch",
        "  --create                     Create the file as {} if it does not exist yet",
        "  --indent <n>                 JSON indentation spaces (default: 2)",
        "  -h, --help                   Show this help",
    ].join("\n");
}

function splitAssignment(raw, flagName) {
    const eq = raw.indexOf("=");

    if (eq <= 0) {
        throw new Error(`${flagName} expects <path>=<value>, got "${raw}"`);
    }

    return {
        path: raw.slice(0, eq),
        rawValue: raw.slice(eq + 1),
    };
}

function parseCliArgs(argv) {
    const options = {
        merges: [],
        sets: [],
        deletes: [],
        requires: [],
        create: false,
        indent: 2,
    };
    let filePath;

    const takeNext = (i, flag) => {
        if (i + 1 >= argv.length) {
            throw new Error(`${flag} requires a value.`);
        }

        return argv[i + 1];
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === "-h" || arg === "--help") {
            return { help: true };
        }

        if (arg === "--create") {
            options.create = true;
            continue;
        }

        if (arg === "--set") {
            const raw = takeNext(i, arg);
            const { path, rawValue } = splitAssignment(raw, arg);

            options.sets.push({ path, value: JSON.parse(rawValue) });
            i += 1;
            continue;
        }

        if (arg === "--set-string") {
            const raw = takeNext(i, arg);
            const { path, rawValue } = splitAssignment(raw, arg);

            options.sets.push({ path, value: rawValue });
            i += 1;
            continue;
        }

        if (arg === "--merge") {
            const raw = takeNext(i, arg);

            options.merges.push(JSON.parse(raw));
            i += 1;
            continue;
        }

        if (arg === "--merge-file") {
            const mergePath = takeNext(i, arg);

            options.merges.push(JSON.parse(readFileSync(mergePath, "utf8")));
            i += 1;
            continue;
        }

        if (arg === "--delete") {
            options.deletes.push(takeNext(i, arg));
            i += 1;
            continue;
        }

        if (arg === "--require") {
            options.requires.push(takeNext(i, arg));
            i += 1;
            continue;
        }

        if (arg === "--indent") {
            const parsed = Number(takeNext(i, arg));

            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 8) {
                throw new Error("--indent must be an integer between 0 and 8.");
            }

            options.indent = parsed;
            i += 1;
            continue;
        }

        if (arg.startsWith("-")) {
            throw new Error(`Unknown option: ${arg}`);
        }

        if (filePath !== undefined) {
            throw new Error(`Unexpected extra positional argument: ${arg}`);
        }

        filePath = arg;
    }

    if (filePath === undefined) {
        throw new Error("Missing target <file> argument.");
    }

    return { help: false, filePath, options };
}

const isMain =
    process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    try {
        const parsed = parseCliArgs(process.argv.slice(2));

        if (parsed.help) {
            process.stdout.write(`${usage()}\n`);
            process.exit(0);
        }

        patchJsonFile(parsed.filePath, parsed.options);
    } catch (error) {
        process.stderr.write(
            `patch-json error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exit(1);
    }
}
