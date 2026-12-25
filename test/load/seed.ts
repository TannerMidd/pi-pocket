/**
 * Fills a data folder for the load test: `node test/load/seed.ts <data folder> <megabytes>`. One long session with 30% of
 * the text, 10 that will be busy with a context of about 2 MB each, and 30 quiet ones.
 */
import { cleanUp, context, newSession, openApp, scriptedModel } from "../helpers.ts";
import {
    AssistantEntry,
    CompactionEntry,
    ToolResultEntry,
    UserEntry,
    type EntryId,
} from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.argv[2]!;
const total = Number(process.argv[3] ?? 1000) * 1e6;
const app = await openApp(scriptedModel(), dataDir);
const TURN = 8800;
let salt = 0;

/** Text that looks like code output: words with changing numbers. */
function text(length: number): string {
    let out = "";

    while (out.length < length) {
        out += `line ${salt++} const value${salt % 977} = await read("src/file-${salt % 311}.ts"); // handles case ${salt % 89}\n`;
    }

    return out.slice(0, length);
}

const usage = {
    input: 10,
    output: 200,
    cacheRead: 150_000,
    cacheWrite: 900,
    totalTokens: 151_110,
    cost: { input: 0.0001, output: 0.003, cacheRead: 0.045, cacheWrite: 0.003, total: 0.0511 },
};

async function fill(title: string, turns: number, tailTurns: number, every = 230): Promise<number> {
    const id = await newSession(app);

    let written = 0;
    let sinceHead = 0;

    while (written < turns) {
        const count = Math.min(100, turns - written);
        const compactNow: boolean = sinceHead >= every && turns - written > tailTurns;

        await app.harness.commit(async (tx) => {
            let first: EntryId | undefined;

            if (written === 0) {
                await tx.appendEntry(UserEntry, id, {
                    model: [
                        {
                            role: "user",
                            content: `${title}: please do the work`,
                            timestamp: Date.now(),
                        },
                    ],
                });
            }

            for (let turn = 0; turn < count; turn++) {
                const callId = `toolu_seed_${id}_${written + turn}`;
                const assistant = await tx.appendEntry(AssistantEntry, id, {
                    model: [
                        {
                            role: "assistant",
                            api: "anthropic-messages",
                            provider: "load",
                            model: "load-1",
                            stopReason: "toolUse",
                            timestamp: Date.now(),
                            usage,
                            content: [
                                { type: "text", text: text(300) },
                                {
                                    type: "toolCall",
                                    id: callId,
                                    name: "bash",
                                    arguments: { command: `sed -n 1,80p src/file-${turn}.ts` },
                                },
                            ],
                        } as never,
                    ],
                });

                first ??= assistant.id;
                await tx.appendEntry(ToolResultEntry, id, {
                    data: { diagnostics: [] },
                    model: [
                        {
                            role: "toolResult",
                            toolCallId: callId,
                            toolName: "bash",
                            isError: false,
                            timestamp: Date.now(),
                            content: [
                                {
                                    type: "text",
                                    text:
                                        text(7600) +
                                        ((written + turn) % 5000 === 17 ? " zebra needle" : ""),
                                },
                            ],
                        } as never,
                    ],
                });
            }

            if (compactNow) {
                await tx.appendEntry(CompactionEntry, id, {
                    head: first!,
                    data: { reason: "threshold" },
                    model: [
                        {
                            role: "user",
                            content: `<summary>${text(6000)}</summary>`,
                            timestamp: Date.now(),
                        },
                    ],
                });
            }
        }, context);
        written += count;
        sinceHead = compactNow ? count : sinceHead + count;
    }

    return Number(id);
}

const started = Date.now();
const long = await fill("Long", Math.round((total * 0.3) / TURN), 100);
const busy: number[] = [];
const quiet: number[] = [];

for (let each = 0; each < 10; each++) {
    busy.push(await fill(`Busy ${each}`, Math.round((total * 0.04) / TURN), 250));
}

for (let each = 0; each < 30; each++) {
    quiet.push(await fill(`Quiet ${each}`, Math.round((total * 0.01) / TURN), 100));
}

writeFileSync(join(dataDir, "load.json"), JSON.stringify({ long, busy, quiet }));
await app.close();
cleanUp();
console.log(`seeded in ${Math.round((Date.now() - started) / 1000)} s`);
