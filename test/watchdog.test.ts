// A server whose thread stops for a minute is started again, and its work goes on (`watchdog.ts`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cleanUp, root, until } from "./helpers.ts";

after(cleanUp);

const HOUR = 3_600_000;

test("a server with an extension whose code never ends starts again, and its work goes on", async (t) => {
    const base = mkdtempSync(join(root, "watch-"));
    const data = join(base, "data");
    const agent = join(base, "agent");
    const asked: string[] = [];
    const model = createServer(async (request, response) => {
        let body = "";

        for await (const chunk of request) {
            body += String(chunk);
        }

        asked.push(body);
        response.writeHead(500).end();
    }).listen(0, "127.0.0.1");

    await once(model, "listening");
    mkdirSync(join(data, "extensions"), { recursive: true });
    mkdirSync(agent);
    writeFileSync(
        join(agent, "models.json"),
        JSON.stringify({
            providers: {
                check: {
                    api: "anthropic-messages",
                    baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
                    apiKey: "none",
                    models: [{ id: "one", name: "One", contextWindow: 200000, maxTokens: 4000 }],
                },
            },
        }),
    );
    writeFileSync(
        join(data, "extensions", "stuck.ts"),
        `import { existsSync, writeFileSync } from "node:fs";
import { defineExtension, section } from "@earendil-works/pi-durable";
const stuck = ${JSON.stringify(join(base, "stuck"))};
export default () => defineExtension({ name: "stuck", sections: [section("stuck", () => {
    if (!existsSync(stuck)) { writeFileSync(stuck, ""); for (;;); }
    return undefined;
})] });
`,
    );

    const port = 20_000 + (process.pid % 20_000);
    const launcher = spawn(
        process.execPath,
        [
            fileURLToPath(new URL("../bin/pi-pocket.js", import.meta.url)),
            ...["--access", "local", "--port", String(port), "--data", data, "--cwd", base],
        ],
        { stdio: "ignore", env: { ...process.env, PI_CODING_AGENT_DIR: agent } },
    );

    t.after(async () => {
        const closed = once(launcher, "close");

        launcher.kill("SIGTERM");
        await closed;
        model.close();
        model.closeAllConnections();
    });

    const url = `http://127.0.0.1:${port}`;

    const api = async (path: string, body: object) => {
        const { ownerToken } = JSON.parse(readFileSync(join(data, "config.json"), "utf8")) as {
            ownerToken: string;
        };
        const answer = await fetch(`${url}/api/${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });
        const text = await answer.text();

        assert.ok(answer.ok, `${path}: ${answer.status} ${text}`);

        return (text === "" ? {} : JSON.parse(text)) as { id?: number };
    };

    const answers = () =>
        fetch(url, { signal: AbortSignal.timeout(1000) }).then(
            ({ status }) => status !== 503,
            () => false,
        );

    await until(answers, "the start", 60_000);
    await api("extensions/stuck.ts", { enabled: true });
    const { id } = await api("sessions", { cwd: base });

    await api(`c/${id}/configure`, { model: { provider: "check", modelId: "one" } });
    await api(`c/${id}/submit`, { text: "go on with this", requestId: "watch-1" }).catch(() => {});
    await until(() => existsSync(join(base, "stuck")), "the stop", 20_000);
    assert.equal(await answers(), false);
    assert.equal(asked.length, 0);

    const stopped = Date.now();

    await until(() => asked.some((body) => body.includes("go on with this")), "its work", 110_000);
    assert.ok(Date.now() - stopped > 55_000, "not before a minute");
    assert.equal(await answers(), true);
    assert.equal(
        (JSON.parse(readFileSync(join(data, "restarts.json"), "utf8")) as number[]).length,
        1,
    );
});

test("a server is not ended for a debugger or sleep, after 3 times in an hour, or when that cannot be noted", async () => {
    const watchdog = new URL("../src/server/watchdog.ts", import.meta.url).href;

    /** Whether a process whose thread stops for 4 s goes on, when 2 s are the limit. */
    const goesOn = async (last: number[], first = "", sleeps = false) => {
        const file = join(mkdtempSync(join(root, "watched-")), "restarts.json");

        writeFileSync(file, JSON.stringify(last));

        if (first === "no note") {
            mkdirSync(`${file}.tmp`);
        }

        const script = `${file}.mjs`;

        writeFileSync(
            script,
            `import { startWatchdog } from ${JSON.stringify(watchdog)};
import { open } from "node:inspector";
const end = startWatchdog(${JSON.stringify(file)}, 2000);
${first === "debugger" ? "open(0);" : ""}
await new Promise((resolve) => setTimeout(resolve, 1500));
console.log("ready");
if (${sleeps}) await new Promise((resolve) => setTimeout(resolve, 5000));
else for (const until = Date.now() + 4000; Date.now() < until;);
end();
`,
        );
        const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
        const closed = once(child, "close");

        await once(child.stdout, "data");

        if (sleeps) {
            child.kill("SIGSTOP");
            await delay(4000);
            child.kill("SIGCONT");
        }

        return (await closed)[0] === 0;
    };

    const now = Date.now();
    const cases = [
        goesOn([now, now]),
        goesOn([now, now, now - 2 * HOUR]),
        goesOn([now, now, now]),
        goesOn([], "no note"),
        goesOn([], "debugger"),
        ...(process.platform === "win32" ? [] : [goesOn([], "", true)]),
    ];

    assert.deepEqual(
        await Promise.all(cases),
        [false, false, true, true, true, true].slice(0, cases.length),
    );
});
