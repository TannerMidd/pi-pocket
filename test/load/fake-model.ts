/**
 * A model server for load tests: Anthropic's streaming Messages API, scripted, in a process of its own, so that its work
 * does not count as the server's. A message that has `[turns=N]` gets N tool calls and then an answer; `[run=COMMAND]`
 * is the first of them.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const EVENT_MS = 25;
const words = "the agent reads a file and thinks about what to change next in the code ".repeat(40);

type Block = { type: string; text?: string };
type Message = { role: string; content: string | Block[] };

const textOf = (message: Message) =>
    typeof message.content === "string"
        ? message.content
        : message.content
              .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
              .join("");

/** The tool call of a turn: a mix of a command with output, a read, a write of 8 KB, and a search in the transcript. */
function callOf(turn: number, tools: Set<string>): { name: string; input: unknown } {
    const kinds = ["bash", "read", "write", "bash", "transcript_search"].filter((each) =>
        tools.has(each),
    );

    switch (kinds[turn % kinds.length]) {
        case "read":
            return { name: "read", input: { path: "sample.txt" } };
        case "write":
            return {
                name: "write",
                input: { path: `out-${turn % 7}.txt`, content: words.repeat(3).slice(0, 8000) },
            };
        case "transcript_search":
            return { name: "transcript_search", input: { query: "zebra needle", limit: 5 } };
        default:
            return {
                name: "bash",
                input: {
                    // Each call leaves a line of its own: one that ran twice shows.
                    command: `echo ${randomUUID()} >> ran.txt; for i in 1 2 3 4 5; do head -c 3000 sample.txt; sleep 0.05; done`,
                },
            };
    }
}

const server = createServer((request, response) => {
    const chunks: Buffer[] = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
        const raw = Buffer.concat(chunks);
        const body = JSON.parse(raw.toString()) as {
            messages: Message[];
            tools?: { name: string }[];
        };
        const last = body.messages.findLastIndex((each) => /\[turns=\d+\]/.test(textOf(each)));
        const turns =
            last < 0 ? 0 : Number(/\[turns=(\d+)\]/.exec(textOf(body.messages[last]!))![1]);
        const done = body.messages
            .slice(last + 1)
            .filter((each) => each.role === "assistant").length;
        const tokens = Math.round(raw.length / 4);
        const send = (type: string, data: object) =>
            response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        const pause = () => new Promise((resolve) => setTimeout(resolve, EVENT_MS));

        response.writeHead(200, { "content-type": "text/event-stream" });
        send("message_start", {
            message: {
                id: `msg_${Date.now()}`,
                type: "message",
                role: "assistant",
                content: [],
                model: "load",
                stop_reason: null,
                stop_sequence: null,
                usage: {
                    input_tokens: 10,
                    cache_read_input_tokens: tokens,
                    cache_creation_input_tokens: 100,
                    output_tokens: 1,
                },
            },
        });
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });

        for (let at = 0; at < 1200; at += 30) {
            send("content_block_delta", {
                index: 0,
                delta: { type: "text_delta", text: words.slice(at, at + 30) },
            });
            await pause();
        }

        send("content_block_stop", { index: 0 });

        if (done < turns) {
            const first = /\[run=([^\]]+)\]/.exec(textOf(body.messages[last]!))?.[1];
            const call =
                done === 0 && first !== undefined
                    ? {
                          name: "bash",
                          input: { command: `echo ${randomUUID()} >> ran.txt; ${first}` },
                      }
                    : callOf(done, new Set((body.tools ?? []).map((tool) => tool.name)));
            const input = JSON.stringify(call.input);

            send("content_block_start", {
                index: 1,
                content_block: {
                    type: "tool_use",
                    id: `toolu_${Date.now()}_${Math.random().toString(36).slice(2)}`,
                    name: call.name,
                    input: {},
                },
            });

            for (let at = 0; at < input.length; at += 60) {
                send("content_block_delta", {
                    index: 1,
                    delta: { type: "input_json_delta", partial_json: input.slice(at, at + 60) },
                });

                if (at % 240 === 0) {
                    await pause();
                }
            }

            send("content_block_stop", { index: 1 });
        }

        send("message_delta", {
            delta: { stop_reason: done < turns ? "tool_use" : "end_turn", stop_sequence: null },
            usage: { output_tokens: 300 },
        });
        send("message_stop", {});
        response.end();
    });
});

server.listen(0, "127.0.0.1", () => {
    console.log(`fake-model ${(server.address() as { port: number }).port}`);
});
