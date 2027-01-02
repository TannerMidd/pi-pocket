/** Owner terminal, using the launcher's local address and the existing signed-in API. Never pass a token as an argument. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Agent, fetch } from "undici";
import { readRunning } from "../src/launcher/desktop.ts";
import { ConfigStore, dataDir } from "../src/server/config.ts";

const usage = "Usage: pi-pocket plugin install|update|remove <npm-name[@version]> [--preview]";
const start = "Start Pi Pocket with the local launcher first, or ask Pi in an owner conversation.";

/** Use numeric loopback only, with no redirects or proxy. Never log a request or echo terminal control characters. */
async function request(action, spec, digest) {
    const data = dataDir();
    const running = readRunning(data);

    if (
        !running ||
        running.version !== 1 ||
        running.pid < 1 ||
        !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(running.url) ||
        !existsSync(join(data, "config.json"))
    ) {
        throw new Error(start);
    }

    try {
        process.kill(running.pid, 0);
    } catch {
        throw new Error(start);
    }

    const token = new ConfigStore(data).ownerToken;
    const direct = new Agent({ pipelining: 0 });
    const response = await fetch(`${running.url}/api/extensions/npm`, {
        dispatcher: direct,
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ action, spec, digest }),
        redirect: "error",
        signal: AbortSignal.timeout(60000),
    })
        .finally(() => {
            void direct.close();
        })
        .catch(() => {
            throw new Error(start);
        });
    const answer = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(answer.error ?? "Update Pi Pocket and try again.");
    }

    return answer;
}

function plain(text) {
    return String(text).replace(/[^\x20-\x7e\n·]/gu, "?");
}

async function main([action, spec, flag, ...rest]) {
    if (
        !spec ||
        spec.startsWith("-") ||
        (flag !== undefined && flag !== "--preview") ||
        rest.length
    ) {
        throw new Error(usage);
    }

    const { title, summary, reason, digest } = await request(action, spec);

    if (
        ![title, summary, reason, digest].every(
            (value) => typeof value === "string" && value.length,
        )
    ) {
        throw new Error(
            "The launcher did not return a package preview. Update Pi Pocket and try again.",
        );
    }

    console.log(plain(`${title}\n${summary}\n${reason}`));

    if (flag === "--preview") {
        return;
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error(
            "Nothing changed. Review and confirm in an interactive terminal, or ask Pi in an owner conversation.",
        );
    }

    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    let answer;

    try {
        answer = await terminal.question("Type yes to continue: ");
    } finally {
        terminal.close();
    }

    if (answer.trim() !== "yes") {
        console.log("Nothing changed.");

        return;
    }

    const { result } = await request(action, spec, digest);

    console.log(plain(result));
}

try {
    await main(process.argv.slice(3));
} catch (error) {
    console.error(plain(error.message));
    process.exitCode = 1;
}
