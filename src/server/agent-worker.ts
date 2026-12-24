/**
 * The process of one agent (`agent-process.ts` starts it): its commands, its file calls, and the diffs of `edit`. It
 * may hang, use up its memory, or end: the server and the other agents go on. It keeps nothing, and it ends with the
 * server.
 */
import childProcess, { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, writeSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/chord/context";
import {
    ExecutionError,
    type ExecutionEnv,
    FileError,
    type Result,
    type ShellExecOptions,
    type ShellOutputSkip,
} from "@earendil-works/pi-durable/env";
import {
    type Ask,
    type FileTool,
    frame,
    frames,
    type Say,
    type Sent,
    type SentError,
} from "./agent-frames.ts";

/** Live output goes out together, at most this often. */
const OUTPUT_MS = 25;
const OUTPUT_BYTES = 64 * 1024;
const ALIVE_MS = 10_000;

const pause = new Int32Array(new SharedArrayBuffer(4));

/** At once, and it waits while the server does not read: a command that prints without an end fills no memory. */
function say(value: Say): void {
    const data = frame(value);

    for (let sent = 0; sent < data.length;) {
        try {
            sent += writeSync(1, data, sent);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EAGAIN") {
                // The server is gone.
                end();
            }

            Atomics.wait(pause, 0, 0, 1);
        }
    }
}

// Stdout is the frames' alone.
for (const name of ["log", "info", "debug"] as const) {
    console[name] = console.error;
}

const commands = new Set<number>();
const { spawn } = childProcess;

// Which commands run is known in the server too: only it can end them when this process hangs.
childProcess.spawn = ((...given: Parameters<typeof spawn>): ChildProcess => {
    const child = spawn(...given);
    const { pid } = child;

    if (pid !== undefined) {
        commands.add(pid);
        say({ kind: "command", pid, on: true });
        child.once("exit", () => {
            commands.delete(pid);
            say({ kind: "command", pid, on: false });
        });
    }

    return child;
}) as typeof spawn;
syncBuiltinESMExports();

const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { createEditTool, createWriteTool } = await import("@earendil-works/pi-durable/tools");
const tools = { edit: createEditTool(), write: createWriteTool() };

let shellEnv: NodeJS.ProcessEnv = {};
const envs = new Map<string, ExecutionEnv>();
const calls = new Map<number, { cancel: (reason?: unknown) => void; locked?: () => void }>();
const handles = new Map<number, object>();

function end(): never {
    for (const pid of commands) {
        // Each one's number is its own while this process, which started it, is there.
        if (process.platform === "win32") {
            childProcess.spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
                stdio: "ignore",
                windowsHide: true,
                timeout: 5000,
            });
            continue;
        }

        try {
            process.kill(-pid, "SIGKILL");
        } catch {
            // It ended.
        }
    }

    process.exit();
}

/** Replace a file in one step, so that a process that ends in the middle never leaves half of one. */
async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
    const target = await realpath(path).catch(() => path);
    const there = await lstat(target).catch(() => undefined);
    const aside = join(dirname(target), `.${basename(target).slice(0, 100)}.${randomUUID()}.tmp`);

    // A file with a second name, or what is no file, keeps its place on disk.
    if (there !== undefined && (!there.isFile() || there.nlink > 1)) {
        return writeFile(target, content);
    }

    say({ kind: "aside", path: aside, on: true });

    try {
        if (there !== undefined) {
            // A copy has the mode, and what else the system keeps with the file.
            await copyFile(target, aside, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            const copy = await stat(aside);

            if (copy.uid !== there.uid || copy.gid !== there.gid) {
                throw new Error("another owner");
            }
        }

        await writeFile(aside, content, there === undefined ? { flag: "wx" } : {});
        await rename(aside, target);
    } catch {
        await rm(aside, { force: true }).catch(() => {});
        // Its folder takes no new file, or the system does not replace one that is open: in place, as before.
        await writeFile(target, content);
    } finally {
        say({ kind: "aside", path: aside, on: false });
    }
}

function envIn(cwd: string): ExecutionEnv {
    let env = envs.get(cwd);

    if (env === undefined) {
        env = new NodeExecutionEnv({ cwd, shellEnv });
        const plain = env.writeFile.bind(env);

        env.writeFile = async (path, content, context) => {
            if (context.abortSignal?.aborted === true) {
                return plain(path, content, context);
            }

            const target = resolve(cwd, path);

            try {
                await mkdir(dirname(target), { recursive: true });
                await replaceFile(target, content);

                return { ok: true, value: undefined };
            } catch {
                // The same once more, for the error as the environment words it.
                return plain(path, content, context);
            }
        };

        envs.set(cwd, env);
    }

    return env;
}

/** Where a path leads, also when it is not there yet: the nearest folder above it that is there may be a link's. */
async function placeOf(env: ExecutionEnv, path: string, context: Context): Promise<string> {
    const found = await env.canonicalPath(path, context);
    const parent = dirname(path);

    return found.ok
        ? found.value
        : parent === path
          ? path
          : join(await placeOf(env, parent, context), basename(path));
}

/** `env`, whose first look at, read, or write of a file waits for the file's place in the server's queue. */
function lockingEnv(id: number, env: ExecutionEnv): ExecutionEnv {
    let held: Promise<void> | undefined;

    const lock = async (path: string, context: Context) => {
        held ??= (async () => {
            const key = await placeOf(env, path, context);

            await new Promise<void>((locked, stopped) => {
                const stop = () => stopped(new Error("Operation aborted"));

                if (context.abortSignal?.aborted === true) {
                    stop();

                    return;
                }

                context.abortSignal?.addEventListener("abort", stop, { once: true });
                calls.get(id)!.locked = locked;
                say({ kind: "lock", id, key });
            });
        })();
        await held;
    };

    return new Proxy(env, {
        get(target, property) {
            const value = Reflect.get(target, property, target) as unknown;

            if (typeof value !== "function") {
                return value;
            }

            const run = (value as (...args: unknown[]) => unknown).bind(target);

            return property === "fileInfo" ||
                property === "readTextFile" ||
                property === "writeFile"
                ? async (...args: unknown[]) => {
                      await lock(args[0] as string, args.at(-1) as Context);

                      return run(...args);
                  }
                : run;
        },
    });
}

function sentError(error: unknown): SentError {
    if (error instanceof FileError) {
        return {
            type: "file",
            message: error.message,
            code: error.code,
            ...(error.path === undefined ? {} : { path: error.path }),
        };
    }

    if (error instanceof ExecutionError) {
        return {
            type: "execution",
            message: error.message,
            code: error.code,
            ...(error.spillPath === undefined ? {} : { spillPath: error.spillPath }),
        };
    }

    return { type: "other", message: error instanceof Error ? error.message : String(error) };
}

const sent = (result: Result<unknown, unknown>): Sent =>
    result.ok ? result : { ok: false, error: sentError(result.error) };

/** What a chunk after an omission has more than its reader keeps: a value hidden from it can make it shorter. */
const TAIL_MORE = 4096;

/**
 * Output of a command, gathered: each stream's pieces in the order they came. A reader that keeps only the end
 * (`window`) gets no more than that each time, with how much was left out: a command that prints without an end costs
 * the server little.
 */
function gather(id: number, window: ShellExecOptions["window"]) {
    const most = window === undefined ? Infinity : window.maxBytes + TAIL_MORE;
    let stream: "stdout" | "stderr" = "stdout";
    let text = "";
    let skipped: ShellOutputSkip | undefined;
    let timer: NodeJS.Timeout | undefined;

    /** Keep the end: more characters than the reader keeps bytes. */
    const cut = () => {
        let at = text.length - most;

        // Not between the two halves of one character.
        if (at > 0 && (text.charCodeAt(at) & 0xfc00) === 0xdc00) {
            at--;
        }

        if (at <= 0) {
            return;
        }

        const left = text.slice(0, at);
        let newlines = skipped?.newlines ?? 0;

        for (let next = left.indexOf("\n"); next !== -1; next = left.indexOf("\n", next + 1)) {
            newlines++;
        }

        skipped = {
            bytes: (skipped?.bytes ?? 0) + Buffer.byteLength(left),
            newlines,
            endsWithNewline: left.endsWith("\n"),
        };
        text = text.slice(at);
    };

    const flush = () => {
        clearTimeout(timer);
        timer = undefined;
        cut();

        if (text !== "") {
            say({
                kind: "output",
                id,
                stream,
                text,
                ...(skipped === undefined ? {} : { skipped }),
            });
            text = "";
            skipped = undefined;
        }
    };

    return {
        flush,
        add(more: string, from: "stdout" | "stderr") {
            if (from !== stream) {
                flush();
                stream = from;
            }

            text += more;

            if (window === undefined && text.length >= OUTPUT_BYTES) {
                flush();
            } else {
                if (text.length > most * 8) {
                    cut();
                }

                timer ??= setTimeout(flush, OUTPUT_MS);
            }
        },
    };
}

type Close = (context: Context) => Promise<void>;
type Work = Extract<Ask, { id: number; cwd: string }>;

async function run(ask: Work, context: Context): Promise<{ result: Sent; handle?: number }> {
    const env = envIn(ask.cwd);

    if (ask.kind === "exec") {
        const output = gather(ask.id, ask.options?.window);

        say({ kind: "began", id: ask.id });
        const result = await env.exec(
            ask.command,
            {
                ...ask.options,
                ...(ask.output
                    ? { onOutput: (text, _context, info) => output.add(text, info.stream) }
                    : {}),
            },
            context,
        );

        output.flush();

        return { result: sent(result) };
    }

    if (ask.kind === "tool") {
        const { [ask.tool]: tool }: Record<FileTool, { execute: unknown }> = tools;
        const value = await (
            tool.execute as (args: unknown, api: unknown, context: Context) => Promise<unknown>
        )(ask.args, { env: lockingEnv(ask.id, env) }, context);

        return { result: { ok: true, value } };
    }

    const on = ask.handle === undefined ? env : handles.get(ask.handle);
    const method = (on as Record<string, unknown> | undefined)?.[ask.method];

    if (typeof method !== "function") {
        throw new Error(`Nothing to ${ask.method} here`);
    }

    const args =
        ask.method === "watch"
            ? [ask.args[0], (change: unknown) => say({ kind: "change", id: ask.id, change })]
            : ask.args;
    const given: unknown = await (method as (...args: unknown[]) => unknown).apply(on, [
        ...args,
        context,
    ]);

    if (ask.handle !== undefined && (ask.method === "close" || ask.method === "stop")) {
        handles.delete(ask.handle);
    }

    // `close` and `cleanup` give nothing; all else gives a result.
    const result = (given as Result<unknown, unknown> | undefined) ?? {
        ok: true,
        value: undefined,
    };

    if (result.ok && (ask.method.startsWith("open") || ask.method === "watch")) {
        handles.set(ask.id, result.value as object);

        return {
            result: { ok: true, value: (result.value as { mode?: string }).mode },
            handle: ask.id,
        };
    }

    return { result: sent(result) };
}

async function drop(handle: number): Promise<void> {
    const opened = handles.get(handle) as { close?: Close; stop?: Close } | undefined;

    handles.delete(handle);
    await (opened?.close ?? opened?.stop)?.call(opened, BACKGROUND_CONTEXT);
}

process.stdin.on(
    "data",
    frames<Ask>((ask) => {
        switch (ask.kind) {
            case "begin":
                shellEnv = ask.shellEnv;
                break;

            case "ping":
                say({ kind: "alive" });
                break;

            case "stop":
                calls.get(ask.id)?.cancel(new Error("stopped"));
                break;

            case "drop":
                void drop(ask.handle);
                break;

            case "locked":
                calls.get(ask.id)?.locked?.();
                break;

            default: {
                const { context, cancel } = withCancel(BACKGROUND_CONTEXT);

                calls.set(ask.id, { cancel });
                run(ask, context)
                    .catch((error: unknown) => ({
                        result: { ok: false, error: sentError(error) } satisfies Sent,
                    }))
                    .then((answer) => {
                        calls.delete(ask.id);
                        say({ kind: "done", id: ask.id, ...answer });
                    });
            }
        }
    }, end),
);
// A Ctrl+C in the server's terminal is for the server, which then ends this process.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
process.stdin.on("end", end);
process.stdin.on("error", end);
setInterval(() => say({ kind: "alive" }), ALIVE_MS);
say({ kind: "alive" });
