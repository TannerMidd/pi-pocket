/**
 * The process of one agent (`agent-process.ts` starts it): its commands, its file calls, and the diffs of `edit`. It
 * may hang, use up its memory, or end: the server and the other agents go on. It keeps nothing, and it ends with the
 * server.
 */
import childProcess, { type ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { stat } from "node:fs/promises";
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
import type { FacetRuntime } from "./agent-facet-worker.ts";
import { replaceFile } from "./replace-file.ts";

/** The server set a memory limit for this process alone (`AgentProcesses.facets`): its commands get what was there. */
const NODE_OPTIONS = process.env.PI_POCKET_FACET_NODE_OPTIONS;

if (NODE_OPTIONS !== undefined) {
    if (NODE_OPTIONS === "") {
        delete process.env.NODE_OPTIONS;
    } else {
        process.env.NODE_OPTIONS = NODE_OPTIONS;
    }

    delete process.env.PI_POCKET_FACET_NODE_OPTIONS;
}

/** Live output goes out together, at most this often. */
const OUTPUT_MS = 25;
const OUTPUT_BYTES = 64 * 1024;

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
const calls = new Map<
    number,
    { cancel: (reason?: unknown) => void; locked?: (refused?: string) => void }
>();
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

function envIn(cwd: string): ExecutionEnv {
    let env = envs.get(cwd);

    if (env === undefined) {
        env = new NodeExecutionEnv({ cwd, shellEnv });
        const inPlace = env.writeFile.bind(env);

        env.writeFile = async (path, content, context) =>
            context.abortSignal?.aborted !== true &&
            (await replaceFile(resolve(cwd, path), content, context.abortSignal))
                ? { ok: true, value: undefined }
                : inPlace(path, content, context);

        envs.set(cwd, env);
    }

    return env;
}

/** Where a path leads, also when it is not there yet: the nearest folder above it that is there may be a link's. */
async function placeOf(env: ExecutionEnv, path: string, context: Context): Promise<string> {
    const found = await env.canonicalPath(path, context);
    const parent = dirname(path);

    if (!found.ok) {
        return parent === path ? path : join(await placeOf(env, parent, context), basename(path));
    }

    const file = await stat(found.value, { bigint: true }).catch(() => undefined);

    // One file with more names than one has one place.
    return file?.isFile() === true && file.nlink > 1n
        ? `file ${file.dev}:${file.ino}`
        : found.value;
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
                calls.get(id)!.locked = (refused) =>
                    refused === undefined ? locked() : stopped(new Error(refused));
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

/** The agent facets of this process: loaded with the first of them, so a process without one stays as it was. */
let facets: Promise<FacetRuntime> | undefined;

const facetRuntime = () =>
    (facets ??= import("./agent-facet-worker.ts").then(
        ({ FacetRuntime }) => new FacetRuntime(say, envIn, end),
    ));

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
                calls.get(ask.id)?.locked?.(ask.refused);
                break;

            case "rpc-done":
                void facetRuntime().then((runtime) => runtime.rpcDone(ask.id, ask.result));
                break;

            case "facet": {
                const { context, cancel } = withCancel(BACKGROUND_CONTEXT);

                calls.set(ask.id, { cancel });
                facetRuntime()
                    .then((runtime) => runtime.run(ask.id, ask.ask, context.abortSignal!))
                    .then(
                        (value): Sent => ({ ok: true, value }),
                        (error: unknown): Sent => ({ ok: false, error: sentError(error) }),
                    )
                    .then((result) => {
                        calls.delete(ask.id);

                        try {
                            say({ kind: "done", id: ask.id, result });
                        } catch (error) {
                            // A value that does not cross.
                            say({
                                kind: "done",
                                id: ask.id,
                                result: { ok: false, error: sentError(error) },
                            });
                        }
                    });
                break;
            }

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
