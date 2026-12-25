/** What a project folder that does not answer does to the server, and which main-thread calls touch such a folder. */
import {
    cleanUp,
    context,
    openApp,
    owner,
    root,
    scriptedModel,
    newSession,
    say,
} from "../helpers.ts";
import { execFileSync, fork } from "node:child_process";
import { mkdirSync, promises, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createHandler } from "../../src/server/http.ts";

void context;
const slow = (globalThis as never as { slowFs: { ms: number; calls: Map<string, number> } }).slowFs;
const project = process.env.SLOW_FOLDER!;

execFileSync("git", ["init", "-q", project]);
writeFileSync(join(project, "AGENTS.md"), "Rules.\n");
mkdirSync(join(project, ".pi", "skills", "one"), { recursive: true });
mkdirSync(join(project, ".pi", "prompts"), { recursive: true });
writeFileSync(
    join(project, ".pi", "skills", "one", "SKILL.md"),
    "---\nname: one\ndescription: One.\n---\nText.\n",
);
writeFileSync(join(project, ".pi", "settings.json"), "{}");
execFileSync("git", ["-C", project, "add", "-A"]);
execFileSync("git", [
    "-C",
    project,
    "-c",
    "user.name=a",
    "-c",
    "user.email=a@b",
    "commit",
    "-qm",
    "one",
]);

const app = await openApp(scriptedModel());
const server = createServer(
    createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
);

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = String((server.address() as { port: number }).port);
const token = app.config.ownerToken;
const probe = fork(join(import.meta.dirname, "probe.ts"), [port, token], { execArgv: [] });
const take = () =>
    new Promise((resolve) => {
        probe.once("message", resolve);
        probe.send("take");
    });

const ask = async (path: string) => {
    const at = performance.now();
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
        signal: AbortSignal.timeout(4000),
    })
        .then((response) => response.text().then(() => response.status))
        .catch((error: Error) => error.name);

    return `${path}: ${answer} in ${Math.round(performance.now() - at)} ms`;
};

const list = (what: string) => {
    console.log(
        `\n## ${what}: ${[...slow.calls.values()].reduce((a, b) => a + b, 0)} synchronous calls, ${slow.calls.size} places`,
    );

    for (const [key, count] of [...slow.calls].sort((a, b) => b[1] - a[1])) {
        console.log(`${count}x ${key}`);
    }

    slow.calls.clear();
};

slow.calls.clear();
const id = await newSession(app, project);

list("a session made");
await say(app, id, "hello");
list("a first message");
await ask(`/api/c/${id}/changes`);
await ask(`/api/c/${id}/commands`);
await ask(`/api/c/${id}/files?path=`);
await ask(`/api/sessions`);
list("its panels");
await new Promise((resolve) => setTimeout(resolve, 300));
await take();
// The folder does not answer for 15 s: a call in the server would wait 1.5 s, one in a helper until the flag goes.
slow.ms = 1500;
const near = await newSession(app);

// A decision makes the copy of the instructions old.
await app.setProjectTrust(id, app.config.users[0]!, "trust");
writeFileSync(process.env.SLOW_FLAG!, "");
const started = performance.now();
const since = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
const far = say(app, id, "again").then(() => since());

setTimeout(() => rmSync(process.env.SLOW_FLAG!), 15_000);
let turns = 0;

while (performance.now() - started < 14_500) {
    await say(app, near, "near");
    turns++;
}

console.log(
    `\n## the folder does not answer for 15 s: probe ${JSON.stringify(await take())}; line: ${JSON.stringify(app.folderWaits.of(id))}; ${turns} answers in another session; its own answer after ${await far}`,
);
slow.ms = 0;
list("in that time");

// Asynchronous reads of files that never answer: named pipes with nobody at the other end.
for (const count of [3, 4]) {
    for (let each = 0; each < count; each++) {
        execFileSync("mkfifo", [join(root, `pipe-${count}-${each}`)]);
        void promises.readFile(join(root, `pipe-${count}-${each}`)).catch(() => {});
    }

    console.log(`\n## ${count === 3 ? 3 : 7} asynchronous reads that hang`);
    console.log(await ask("/api/me"));
    console.log(await ask("/"));
    console.log(await ask("/app.js"));
    console.log(
        await Promise.race([
            promises.stat(root).then(() => "fs.promises.stat works"),
            new Promise((resolve) =>
                setTimeout(() => resolve("fs.promises.stat: no answer in 2 s"), 2000),
            ),
        ]),
    );
}

void owner;
probe.kill();
cleanUp();
process.kill(process.pid, "SIGKILL");
