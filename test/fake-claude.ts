#!/usr/bin/env node
/**
 * A stand-in for Claude Code, as `src/server/extensions/claude-code/` talks to it: it needs no sign-in and asks no model. Its
 * lines have the shapes that Claude Code 2.1.358 prints. It answers by the newest text it is given (`answerTo`), and
 * notes each start and each model request in the folder `FAKE_CLAUDE`, whose files `status.json` and `mode` a test sets.
 * `usage.json` is its answer to `get_usage`, and `limits.json` the `rate_limit_info` after each answer; none without it.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Block = {
    thinking?: string;
    signature?: string;
    name?: string;
    input?: unknown;
    type: string;
    id?: string;
    tool_use_id?: string;
    text?: string;
    content?: unknown;
};
type Message = { role: string; content: Block[] };

const dir = process.env.FAKE_CLAUDE!;
const argv = process.argv.slice(2);
const option = (name: string) => argv[argv.indexOf(name) + 1]!;
const read = (name: string) => readFileSync(join(dir, name), "utf8").trim();
const note = (line: Record<string, unknown>) =>
    appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ pid: process.pid, ...line })}\n`);
const print = (line: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(line)}\n`);
const uuid = () => crypto.randomUUID();

if (argv[0] === "--version") {
    process.stdout.write("2.1.358 (Claude Code)\n");
    process.exit(0);
}

if (argv[0] === "auth") {
    const status = read("status.json");

    process.stdout.write(status);
    process.exit(status.includes("true") ? 0 : 1);
}

const mode = read("mode");
const messages: Message[] = [];
let tools: { name: string }[] = [];
let url = "";

const mcp = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: uuid(), method, params }),
    });

    return ((await response.json()) as { result: Record<string, unknown> }).result;
};

const say = (role: string, content: Block[]) => {
    const last = messages.at(-1);

    if (role === "user" && last?.role === "user") {
        last.content.push(...content);
    } else {
        messages.push({ role, content });
    }
};

const textOf = (block: Block | undefined): string =>
    typeof block?.content === "string"
        ? block.content
        : Array.isArray(block?.content)
          ? (block.content as Block[]).map((part) => part.text ?? "").join("")
          : (block?.text ?? "");

/** `call <tool> <JSON>` calls a tool, several with one on each line; other text is said back. */
function answerTo(message: Message): Block[] {
    const block = message.content.findLast((each) => each.type !== "image");
    const text = textOf(block);
    const calls = block?.type === "text" ? [...text.matchAll(/^call (\w+) (\{.*\})$/gm)] : [];

    return calls.length > 0
        ? calls.map(([, name, input]) => ({
              type: "tool_use",
              id: `toolu_${uuid().slice(0, 8)}`,
              name: `mcp__pi__${name}`,
              input: JSON.parse(input!) as unknown,
          }))
        : [
              { type: "thinking", thinking: "hm", signature: "signed" },
              { type: "text", text: `echo: ${text}` },
          ];
}

function printAnswer(blocks: Block[]): void {
    const event = (inner: Record<string, unknown>) => print({ type: "stream_event", event: inner });

    event({
        type: "message_start",
        message: {
            id: `msg_${uuid()}`,
            model: "claude-opus-5-6",
            usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 40 },
        },
    });

    for (const [index, block] of blocks.entries()) {
        const { input, text, thinking, signature, ...rest } = block as Record<string, unknown>;

        event({ type: "content_block_start", index, content_block: { ...rest, input: {} } });

        for (const delta of [
            text === undefined ? undefined : { type: "text_delta", text },
            thinking === undefined ? undefined : { type: "thinking_delta", thinking },
            signature === undefined ? undefined : { type: "signature_delta", signature },
            input === undefined
                ? undefined
                : { type: "input_json_delta", partial_json: JSON.stringify(input) },
        ]) {
            if (delta !== undefined) {
                event({ type: "content_block_delta", index, delta });
            }
        }

        event({ type: "content_block_stop", index });
    }

    const stop_reason = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";

    event({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 20 } });
    event({ type: "message_stop" });
}

/** What it was started with, noted with its first request. */
let start: Record<string, unknown> | undefined;
/** It names a session (`titles.ts`), which happens beside a test's own requests: not noted. */
let names = false;

async function turn(): Promise<void> {
    names ||= textOf(messages[0]!.content[0]).startsWith("You name chat sessions");

    if (start !== undefined && !names) {
        note(start);
        start = undefined;
    }

    print({
        type: "system",
        subtype: "init",
        tools: [
            ...tools.map((tool) => `mcp__pi__${tool.name}`),
            ...(mode === "own-tool" ? ["Bash"] : []),
        ],
    });

    for (;;) {
        if (!names) {
            note({ request: messages });
        }

        const newest = textOf(messages.at(-1)!.content.at(-1));

        if (newest === "hang") {
            return;
        }

        if (newest === "nothing") {
            print({ type: "result", subtype: "error_max_turns", is_error: false });

            return;
        }

        if (newest === "limit") {
            print({
                type: "rate_limit_event",
                rate_limit_info: {
                    status: "rejected",
                    resetsAt: Math.floor(Date.now() / 1000) + 3600,
                },
            });
            print({
                type: "result",
                subtype: "success",
                is_error: true,
                api_error_status: 429,
                result: "You've hit your session limit",
            });

            return;
        }

        const answer = answerTo(messages.at(-1)!);

        printAnswer(answer);

        if (existsSync(join(dir, "limits.json"))) {
            // A moment after the answer's end, as the real one does.
            await new Promise((resolve) => setTimeout(resolve, 20));
            print({
                type: "rate_limit_event",
                rate_limit_info: JSON.parse(read("limits.json")) as unknown,
            });
        }

        say("assistant", answer);
        const calls = answer.filter((block) => block.type === "tool_use") as {
            id: string;
            name: string;
            input: unknown;
        }[] &
            Block[];

        if (calls.length === 0) {
            print({ type: "result", subtype: "success", is_error: false });

            return;
        }

        const results = await Promise.all(
            calls.map(async ({ id, name, input }) => {
                const known = tools.some((tool) => name === `mcp__pi__${tool.name}`);
                const { content, isError } = known
                    ? await mcp("tools/call", {
                          name: name.slice("mcp__pi__".length),
                          arguments: input,
                          _meta: { "claudecode/toolUseId": id },
                      })
                    : { content: "No such tool", isError: true };

                return { type: "tool_result", tool_use_id: id, content, is_error: isError };
            }),
        );

        say("user", results);
        say("user", waiting.splice(0));
        print({ type: "user", message: { role: "user", content: results } });
    }
}

/** What was sent for the running work. */
const waiting: Block[] = [];

if (argv.includes("--mcp-config")) {
    const config = JSON.parse(readFileSync(option("--mcp-config"), "utf8")) as {
        mcpServers: { pi: { url: string } };
    };

    ({ url } = config.mcpServers.pi);
    start = {
        argv,
        system: readFileSync(option("--system-prompt-file"), "utf8"),
        settings: JSON.parse(readFileSync(option("--settings"), "utf8")) as unknown,
        env: process.env,
    };
    await mcp("initialize");
    ({ tools } = (await mcp("tools/list")) as { tools: { name: string }[] });
}

const input = createInterface({ input: process.stdin });

input.on("line", (text) => {
    const line = JSON.parse(text) as {
        type: string;
        uuid?: string;
        shouldQuery?: boolean;
        priority?: string;
        request?: { subtype: string };
        message: Message;
    };

    if (line.request?.subtype === "get_usage") {
        note({ asked: "usage" });
        print({
            type: "control_response",
            response: existsSync(join(dir, "usage.json"))
                ? { subtype: "success", response: JSON.parse(read("usage.json")) as unknown }
                : { subtype: "error", error: "Unsupported control request subtype: get_usage" },
        });
    } else if (line.type === "control_request") {
        const row = (value: string, resolvedModel: string) => ({
            value,
            resolvedModel,
            displayName: value,
            supportedEffortLevels: ["low", "medium", "high"],
        });

        print({
            type: "control_response",
            response: {
                response: {
                    models: [
                        row("default", "claude-opus-5-6"),
                        row("opus", "claude-opus-5-6"),
                        row("haiku", "claude-haiku-5-5"),
                    ],
                },
            },
        });
    } else if (line.type === "assistant") {
        // A version that no longer takes these drops them without a word.
        if (mode !== "no-history") {
            say("assistant", line.message.content);
            print({ type: "assistant", message: line.message });
        }
    } else if (line.priority === "next") {
        waiting.push(...line.message.content);
        print({ type: "system", subtype: "command_lifecycle", command_uuid: line.uuid });
    } else {
        say("user", line.message.content);

        if (line.shouldQuery === false) {
            print({ type: "result", subtype: "success", is_error: false, num_turns: 0 });
        } else {
            void turn();
        }
    }
});
input.on("close", () => process.exit(0));
