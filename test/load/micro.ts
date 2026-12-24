/** Single worst cases on one thread, each timed alone: `node test/load/micro.ts`. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseStreamingJson } from "../../node_modules/@earendil-works/pi-ai/dist/utils/json-parse.js";
import { generateDiffString } from "../../node_modules/@earendil-works/pi-durable/dist/tools/edit-diff.js";

const dir = mkdtempSync(join(tmpdir(), "micro-"));
const line = (n: number) =>
    `line ${n} const value${n % 977} = await read("src/file-${n % 311}.ts"); // case ${n % 89}\n`;

const text = (size: number) => {
    let out = "";

    for (let n = 0; out.length < size; n++) {
        out += line(n);
    }

    return out.slice(0, size);
};

const time = async (name: string, run: () => unknown) => {
    let worst = 0;
    let last = performance.now();
    const beat = setInterval(() => {
        const at = performance.now();

        worst = Math.max(worst, at - last - 2);
        last = at;
    }, 2);

    await sleep(20);
    worst = 0;
    last = performance.now();
    const at = performance.now();

    await run();
    const took = performance.now() - at;

    await sleep(5);
    clearInterval(beat);
    console.log(`${name}: ${Math.round(took)} ms, longest block ${Math.round(worst)} ms`);
};

const messages = (size: number) =>
    Array.from({ length: Math.round(size / 8000) }, (_, n) => [
        {
            role: "assistant",
            content: [
                { type: "text", text: text(300) },
                { type: "tool_use", id: `t${n}`, name: "bash", input: { command: "ls -la" } },
            ],
        },
        {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: `t${n}`,
                    content: [{ type: "text", text: text(7600) }],
                    is_error: false,
                },
            ],
        },
    ]).flat();

const keeper = (await import("../../src/server/cache-keeper.ts")) as Record<string, unknown>;
const source = (await import("node:fs")).readFileSync(
    new URL("../../src/server/cache-keeper.ts", import.meta.url),
    "utf8",
);
const { stripTypeScriptTypes } = await import("node:module");
const body = stripTypeScriptTypes(/function payloadHash[\s\S]*?\n}\n/.exec(source)![0]);
const payloadHash = new Function("createHash", `${body}; return payloadHash;`)(createHash) as (
    payload: unknown,
) => string;

void keeper;

for (const size of [1e6, 4e6]) {
    const payload = { model: "m", max_tokens: 1, messages: messages(size) };

    await time(`cache keeper hash of a ${size / 1e6} MB request`, () => payloadHash(payload));
    await time(`JSON.stringify of a ${size / 1e6} MB request`, () => JSON.stringify(payload));
    await time(`structuredClone of a ${size / 1e6} MB request`, () => structuredClone(payload));
}

const call = JSON.stringify({ path: "a.ts", content: text(300_000) });

await time("a write call of 300 KB, parsed at each of its 5,000 deltas (in one read)", () => {
    for (let at = 60; at < call.length; at += 60) {
        parseStreamingJson(call.slice(0, at));
    }
});

for (const size of [0.3e6, 2e6]) {
    const old = text(size);
    const changed = old
        .split("\n")
        .map((each, n) => (n % 7 === 0 ? `${each} changed` : each))
        .join("\n");

    await time(`edit's diff of a ${size / 1e6} MB file with changes in each 7th line`, () =>
        generateDiffString(old, changed),
    );
}

writeFileSync(join(dir, "x"), "");
rmSync(dir, { recursive: true });
