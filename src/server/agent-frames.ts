/**
 * What the server and an agent's process (`agent-process.ts`, `agent-worker.ts`) say to each other: frames of a length
 * and a value, on the process's stdin and stdout. All that the process says goes out in one order, so the end of a call
 * never comes before its last output.
 */
import { deserialize, serialize } from "node:v8";
import type { ShellExecOptions, ShellOutputSkip } from "@earendil-works/pi-durable/env";

/** The tools that run whole in the process, with their diffs. */
export type FileTool = "edit" | "write";

export type Ask =
    /** First of all: what its commands get besides the process's own environment. */
    | { kind: "begin"; shellEnv: NodeJS.ProcessEnv }
    /** A method of the file system or a command; `handle` names what an earlier call opened. */
    | { kind: "call"; id: number; cwd: string; method: string; args: unknown[]; handle?: number }
    | {
          kind: "exec";
          id: number;
          cwd: string;
          command: string | readonly string[];
          options: Omit<ShellExecOptions, "onOutput"> | undefined;
          /** Whether anyone reads the output. */
          output: boolean;
      }
    | { kind: "tool"; id: number; cwd: string; tool: FileTool; args: unknown }
    | { kind: "stop"; id: number }
    /** The place in the queue of the file that a tool asked for is its own now, or why it does not get it. */
    | { kind: "locked"; id: number; refused?: string }
    /** Nobody took what a call opened. */
    | { kind: "drop"; handle: number }
    | { kind: "ping" };

/** An error as its class and fields, since a class does not cross. */
export type SentError = {
    type: "file" | "execution" | "other";
    message: string;
    code?: string;
    path?: string;
    spillPath?: string;
};

export type Sent = { ok: true; value: unknown } | { ok: false; error: SentError };

export type Say =
    | { kind: "alive" }
    | {
          kind: "output";
          id: number;
          stream: "stdout" | "stderr";
          text: string;
          /** What was left out right before, of output that nobody keeps. */
          skipped?: ShellOutputSkip;
      }
    /** The command of this call starts now. */
    | { kind: "began"; id: number }
    | { kind: "change"; id: number; change: unknown }
    /** A command started (`on`) or ended: its process group goes when this process has to be ended. */
    | { kind: "command"; pid: number; on: boolean }
    /** A file is written beside the one it replaces (`on`), and is in its place: it goes when this process has to. */
    | { kind: "aside"; path: string; on: boolean }
    /** `target` is written in place (`on`): its copy is put back when this process has to go. */
    | { kind: "copy"; path: string; target: string; on: boolean }
    | { kind: "lock"; id: number; key: string }
    /** The call is over: nothing of it runs anymore. `handle` stands for what it opened. */
    | { kind: "done"; id: number; result: Sent; handle?: number };

export function frame(value: Ask | Say): Buffer {
    const body = serialize(value);
    const head = Buffer.allocUnsafe(4);

    head.writeUInt32LE(body.length);

    return Buffer.concat([head, body]);
}

/** Gives each whole frame of a stream's chunks to `take`, up to one that is none: then nothing more, but `broken`. */
export function frames<T extends Ask | Say>(
    take: (value: T) => void,
    broken: () => void,
): (chunk: Buffer) => void {
    let parts: Buffer[] = [];
    let held = 0;
    let needed = 4;
    let over = false;

    return (chunk) => {
        if (over) {
            return;
        }

        parts.push(chunk);
        held += chunk.length;

        if (held < needed) {
            return;
        }

        let data = parts.length === 1 ? parts[0]! : Buffer.concat(parts);

        needed = 4;

        while (data.length >= 4) {
            const end = 4 + data.readUInt32LE();

            if (data.length < end) {
                needed = end;
                break;
            }

            let value: T;

            try {
                value = deserialize(data.subarray(4, end)) as T;
            } catch {
                over = true;
                parts = [];
                broken();

                return;
            }

            take(value);
            data = data.subarray(end);
        }

        parts = data.length === 0 ? [] : [data];
        held = data.length;
    };
}
