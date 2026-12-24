// A project folder that does not answer (iCloud, a network folder): the server and the other sessions go on, the session
// in it waits and says so, and no old instructions are used in its place.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
    cleanUp,
    context,
    fakeTab,
    home,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { SystemChange } from "../src/server/design/system-types.ts";
import { ChatDoc, SessionsDoc } from "../src/server/docs.ts";
import { FolderWaits, LEFT_OUT, SKIPPED_READ, UNREAD_AGAIN } from "../src/server/folder-waits.ts";
import {
    FileUnread,
    FOLDER_LIMITS,
    Folders,
    folders,
    FolderSilent,
} from "../src/server/folders.ts";
import { createHandler } from "../src/server/http.ts";
import { leadsTo, lookAtPaths } from "../src/server/worktrees.ts";

const project = join(root, "far-away");
const flag = join(root, "hangs");
const slowFs = pathToFileURL(join(import.meta.dirname, "load", "slow-fs.mjs")).href;

mkdirSync(join(project, ".pi", "skills", "one"), { recursive: true });
writeFileSync(join(project, "AGENTS.md"), "Rule one.\n");
writeFileSync(
    join(project, ".pi", "skills", "one", "SKILL.md"),
    "---\nname: one\ndescription: One.\n---\nText.\n",
);

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
        cwd,
        encoding: "utf8",
    });

gitIn(project, "init", "-q");
gitIn(project, "add", "-A");
gitIn(project, "commit", "-qm", "one");

// Every helper has the folder that hangs; here the calls for it are only counted.
process.env.SLOW_FOLDER = project;
process.env.SLOW_FLAG = flag;
process.env.NODE_OPTIONS = `--import=${slowFs}`;
await import(slowFs);
const { calls } = (globalThis as never as { slowFs: { calls: Map<string, number> } }).slowFs;

const hang = () => writeFileSync(flag, "");
const answer = () => rmSync(flag, { force: true });
/** From now on, each call in the folder takes this long. */
const drag = (ms: number) => writeFileSync(flag, String(ms));

/** A session in the far folder, while that still answers. */
async function farSession(): Promise<ConversationId> {
    const { readMs } = FOLDER_LIMITS;

    FOLDER_LIMITS.readMs = 10_000;

    try {
        return await newSession(app, project);
    } finally {
        FOLDER_LIMITS.readMs = readMs;
    }
}

/** What a scripted answer does first, for the message it is for. */
let before: ((asked: string) => void) | undefined;

/** The system prompt of the newest request to Pi. */
let prompt = "";
const app = await openApp(
    scriptedModel((asked) => {
        prompt = JSON.stringify(asked.messages.filter((each) => each.role === ("system" as never)));

        before?.(JSON.stringify(asked.messages.at(-1)));

        return fauxAssistantMessage([fauxText("ok")]);
    }),
);
const waits = (id: ConversationId) => app.folderWaits.of(id);

beforeEach(() => {
    answer();
    before = undefined;
    SKIPPED_READ.ms = 200;
    Object.assign(FOLDER_LIMITS, { readMs: 400, longestMs: 1600, spreadMs: 20, restMs: 100 });
    UNREAD_AGAIN.ms = 100;
});

after(async () => {
    answer();
    await app.close();
    cleanUp();
});

test("the server itself makes no synchronous call in a project's folder", async () => {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    try {
        calls.clear();
        FOLDER_LIMITS.readMs = 10_000;
        const id = await farSession();

        await say(app, id, "hello");

        for (const path of ["changes", "commands", "files?path=", "skills", "trust"]) {
            const answered = await fetch(`http://127.0.0.1:${port}/api/c/${id}/${path}`, {
                headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
            });

            await answered.text();
        }

        assert.deepEqual([...calls], []);
        assert.match(prompt, /Rule one/);
    } finally {
        server.close();
    }
});

test("a session waits for its folder and says so, the others work, and it goes on by itself", async () => {
    const [id, other] = [await farSession(), await newSession(app)];

    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    writeFileSync(join(project, "AGENTS.md"), "Rule two.\n");
    // A trust decision makes the copy of the instructions old at once.
    await app.setProjectTrust(id, owner(app), "trust");
    hang();
    let done = false;
    const said = say(app, id, "in the far folder").then(() => (done = true));

    await until(() => waits(id) !== undefined, "the session to wait");
    assert.deepEqual(waits(id), { path: project, reason: "silent" });
    await until(
        () => (tab.field("folderWait") as { path: string } | null)?.path === project,
        "its line in the browser",
    );
    await say(app, other, "near");
    assert.equal(waits(other), undefined);
    assert.equal(done, false);

    answer();
    await said;
    assert.equal(waits(id), undefined);
    assert.match(prompt, /Rule two/);
    await until(() => tab.field("folderWait") === null, "the line to go");
    app.detach(tab.client);
});

test(
    "the browser shows the folder, and a person can go on without its instructions there",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async () => {
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "folders-ui-")),
            load: async () => undefined,
            save: () => {},
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        try {
            const id = await farSession();

            await app.setProjectTrust(id, owner(app), "trust");
            hang();
            const said = say(app, id, "go on without it");

            await until(() => waits(id) !== undefined, "the session to wait");
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const page = await browsers.open(1);

            await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${id}`);
            const shown = await page.waitFor({ selector: "[data-part=folder-wait] button" });

            if (process.env.SHOT !== undefined) {
                writeFileSync(
                    process.env.SHOT,
                    Buffer.from((await page.screenshot()).data, "base64"),
                );
            }

            assert.ok(shown, await page.evaluate(`return document.body.innerText.slice(0, 600)`));
            assert.match(
                await page.evaluate(
                    `return document.querySelector("[data-part=folder-wait]").textContent`,
                ),
                /This folder does not answer:.*far-away.*Continue without it/s,
            );

            await page.evaluate(
                `document.querySelector("[data-part=folder-wait] button").click(); return ""`,
            );
            await said;
            assert.match(prompt, /could not be read/);
            assert.equal(waits(id), undefined);
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
        }
    },
);

test("Stop ends a session that waits for its folder at once", async () => {
    const id = await farSession();

    // Its instructions are read again.
    await app.setProjectTrust(id, owner(app), "trust");
    hang();
    const said = say(app, id, "wait here").catch(() => {});

    await until(() => waits(id) !== undefined, "the session to wait");
    const at = performance.now();

    await app.commands.abort(id, owner(app));
    await said;
    assert.ok(performance.now() - at < 1000);
    assert.equal(waits(id), undefined);
});

test("an AGENTS.md that cannot be read is waited for, until a person goes on without it", async (t) => {
    if (process.getuid?.() === 0 || process.platform === "win32") {
        t.skip("needs a file that its owner may not read");

        return;
    }

    const strict = join(root, "strict");
    const file = join(strict, "AGENTS.md");

    mkdirSync(strict);
    writeFileSync(file, "Strict rule.\n");
    chmodSync(file, 0);
    const id = await newSession(app, strict);
    const said = say(app, id, "go");

    await until(() => waits(id) !== undefined, "the session to wait");
    assert.equal(waits(id)?.reason, "unread");
    assert.equal(waits(id)?.path, file);
    assert.equal(app.folderWaits.skip(id, owner(app)), true);
    await said;
    assert.match(prompt, /could not be read/);
    assert.doesNotMatch(prompt, /Strict rule/);

    // Readable again: its rules count from the next message on.
    chmodSync(file, 0o600);
    await say(app, id, "again");
    assert.match(prompt, /Strict rule/);
    assert.ok((await modelTexts(app, id)).length > 0);
});

test("Lancet Guard refuses a call that it could not check, as its folder does not answer", async () => {
    hang();
    await assert.rejects(app.secrets.blocked("read", { path: "a.txt" }, project), FolderSilent);
    const verdict = await app.guard.judge("read", { path: "a.txt" }, project);

    assert.equal(verdict?.decision.action, "block");
});

test("a read that hangs holds no other folder, and its process ends", async () => {
    const own = new Folders();

    await own.read(home, "exists", home);
    const [first] = own.pids();

    hang();
    const far = own.read(project, "exists", project);
    const failed = assert.rejects(far, (error) => {
        assert.ok(error instanceof FolderSilent);
        assert.match(error.message, new RegExp(`This folder does not answer: ${project}`));

        return true;
    });

    for (let each = 0; each < 5; each++) {
        assert.equal(await own.read(home, "exists", join(home, String(each))), false);
    }

    await failed;
    assert.ok(!own.pids().includes(first!), "the process that hung is gone");
    await until(() => {
        try {
            return !process.kill(first!, 0);
        } catch {
            return true;
        }
    }, "it to end");
    answer();
    await own.back(project, "exists");
    assert.equal(await own.read(project, "exists", project), true);
});

test("an error of a read comes back as it was", async () => {
    await assert.rejects(folders.read(root, "realNative", join(root, "nothing-here")), {
        code: "ENOENT",
    });
});

test("PI_POCKET_FOLDER_HELPER=0 reads in the server, as before", async () => {
    const own = new Folders();

    process.env.PI_POCKET_FOLDER_HELPER = "0";

    try {
        assert.equal(await own.read(home, "exists", home), true);
        assert.deepEqual(own.pids(), []);
    } finally {
        delete process.env.PI_POCKET_FOLDER_HELPER;
    }
});

/** Every synchronous call of the server for the folder, and each process it starts there, while `work` runs. */
async function callsDuring(work: () => Promise<unknown>): Promise<string[]> {
    calls.clear();
    await work();

    return [...calls.keys()];
}

const chatOf = async (id: ConversationId) =>
    ((await app.harness.snapshot(ChatDoc, id, context))?.messages ?? []).map((each) => each.text);

test("a background job goes to its folder in its own process, not in the server", async () => {
    const id = await farSession();

    assert.deepEqual(
        await callsDuring(async () => {
            const job = await app.background.start(id, {
                requestedBy: owner(app).id,
                command: 'printf "in %s, from <%s>" "$PWD" "$OLDPWD"',
            });

            await until(
                async () => (await app.background.output(id, job.id))?.item.status !== "running",
                "the job to end",
            );
            assert.match(
                JSON.stringify(await app.background.output(id, job.id)),
                new RegExp(`in ${project}, from <>`),
            );
        }),
        [],
    );
});

test("a new worktree, and the clean-up on its timer, read the project in a helper", async () => {
    let id: ConversationId | undefined;

    gitIn(project, "add", "-A");
    gitIn(project, "commit", "-qm", "all", "--allow-empty");
    FOLDER_LIMITS.readMs = 10_000;
    assert.deepEqual(
        await callsDuring(async () => {
            ({ id } = await app.commands.createSession(owner(app), {
                cwd: project,
                title: "Old work",
                worktree: true,
            }));
        }),
        [],
    );
    const tree = app.sessionMeta(id!)!.worktree!;

    await app.commands.updateSession(id!, owner(app), { archived: true });
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.updatedAt = Date.now() - 90 * 86_400_000;
    }, context);
    app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { enabled: true, idleDays: 30 });

    try {
        const sweep = () => app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        // Nobody can look, so it stays.
        FOLDER_LIMITS.readMs = 400;
        hang();
        assert.deepEqual(await callsDuring(sweep), []);
        assert.equal(existsSync(tree.path), true);

        answer();
        FOLDER_LIMITS.readMs = 10_000;
        await delay(FOLDER_LIMITS.restMs * 3);
        let outcome: unknown;

        assert.deepEqual(await callsDuring(async () => (outcome = await sweep())), []);
        assert.equal(existsSync(tree.path), false, JSON.stringify(outcome));
    } finally {
        app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { enabled: false });
    }
});

test("one folder that hangs does not hold what `lookAtPaths` says of the others", async () => {
    const near = join(root, "near");

    mkdirSync(near, { recursive: true });
    hang();
    await lookAtPaths([join(project, "a"), join(near, "b"), join(project, "c")]);
    assert.equal(leadsTo(join(near, "b")), join(near, "b"));
    // As it is written: nobody could look.
    assert.equal(leadsTo(join(project, "a")), join(project, "a"));
});

test("a preview, an image, a download, and a mention end when the folder does not answer", async () => {
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
    );
    const big = Buffer.alloc(3 * 1024 * 1024 + 7, "0123456789");

    writeFileSync(join(project, "dot.png"), png);
    writeFileSync(join(project, "big.txt"), big);
    const id = await farSession();
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const get = (path: string) =>
        fetch(`http://127.0.0.1:${port}/api/c/${id}/${path}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });
    const paths = [
        "view?path=AGENTS.md",
        "view?path=.",
        "file?path=dot.png",
        "download?path=big.txt",
    ];

    try {
        FOLDER_LIMITS.readMs = 10_000;
        assert.deepEqual(
            await callsDuring(async () => {
                const [text, folder, image, download] = await Promise.all(paths.map(get));

                assert.match(await text!.text(), /Rule/);
                assert.match(await folder!.text(), /dot\.png/);
                assert.deepEqual(Buffer.from(await image!.arrayBuffer()), png);
                assert.deepEqual(Buffer.from(await download!.arrayBuffer()), big);
            }),
            [],
        );

        FOLDER_LIMITS.readMs = 400;
        hang();
        const at = performance.now();
        const answers = await Promise.all(paths.map(get));

        assert.deepEqual(
            answers.map((each) => each.status),
            [409, 409, 409, 409],
        );
        assert.ok(performance.now() - at < 5000);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test("a folder that hangs in many places never takes every helper", async () => {
    const own = new Folders();

    Object.assign(FOLDER_LIMITS, { readMs: 10_000, longestMs: 10_000 });
    hang();
    const far = Array.from({ length: 24 }, (_, each) => {
        const path = join(project, `part-${each}`);

        return own.read(path, each % 2 ? "exists" : "real", path);
    });

    await delay(500);
    assert.ok(own.pids().length <= FOLDER_LIMITS.perPlace, `${own.pids().length} helpers`);
    const at = performance.now();

    assert.equal(await own.read(home, "exists", home), true);
    assert.ok(performance.now() - at < 5000, "without waiting for one of them");
    answer();
    await Promise.all(far);
});

test("a session that waits for its turn never holds the server's thread", async () => {
    // Every read fails at once here, as behind others that hang. Another process has the time limit: a loop that never
    // gives up the thread would stop a timer of this one as well.
    const url = (name: string) => JSON.stringify(new URL(`../src/server/${name}`, import.meta.url));
    const { stdout } = await promisify(execFile)(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `import { FOLDER_LIMITS, folders } from ${url("folders.ts")};
            import { FolderWaits } from ${url("folder-waits.ts")};
            Object.assign(FOLDER_LIMITS, { perFolder: 0, readMs: 0 });
            void new FolderWaits(() => {}).run(1, "/x", "prompt", () => folders.read("/x", "prompt", "/x", {}));
            setTimeout(() => {
                process.stdout.write("free");
                process.exit();
            }, 1000);`,
        ],
        { timeout: 30_000, killSignal: "SIGKILL" },
    );

    assert.equal(stdout, "free");
});

test("a worker's report goes out when nobody can look at its files, and they are looked at together", async (t) => {
    const lead = await newSession(app);

    await say(app, lead, "ready");
    const looked: string[][] = [];
    const read = folders.read.bind(folders);

    t.mock.method(folders, "read", ((folder: string, name: string, ...args: unknown[]) => {
        if (name === "placesOf") {
            looked.push(args[0] as string[]);

            return Promise.reject(new FileUnread(folder, "The process that reads folders ended."));
        }

        return (read as (...all: unknown[]) => Promise<unknown>)(folder, name, ...args);
    }) as typeof folders.read);

    before = (asked) => {
        if (!asked.includes("change three files")) {
            return;
        }

        const { path } = Object.values(app.sessions())
            .map((each) => app.sessionMeta(each.id as unknown as ConversationId)?.worktree)
            .findLast((each) => each !== undefined)!;

        for (const name of ["a", "b", "c"]) {
            writeFileSync(join(path, name), name);
        }

        gitIn(path, "add", "-A");
        gitIn(path, "commit", "-qm", "three");
        // From here on, its project does not answer either.
        hang();
    };

    await app.linkedSessions.start(
        lead,
        { message: "change three files", cwd: project, worktree: true },
        "three",
    );
    await until(
        async () => (await modelTexts(app, lead)).some((text) => /finished/i.test(text)),
        "the report",
        20_000,
    );
    assert.ok(looked.length <= 1, "one look for all of them");
});

test("a folder that needs longer than the first try still gets its answer, and it is used", async () => {
    const own = new Folders();
    const file = join(project, "AGENTS.md");

    drag(600);
    await assert.rejects(own.read(project, "trustChanged", file), FolderSilent);
    await own.back(project, "trustChanged");
    const at = performance.now();

    assert.ok((await own.read(project, "trustChanged", file)) > 0);
    assert.ok(performance.now() - at < 300, "without another slow read");
});

test("a read whose process ends runs once more, a write never does", async () => {
    const own = new Folders();

    const end = async () => {
        await until(() => own.pids().length > 0, "a helper");
        await delay(500);
        const [pid] = own.pids();

        process.kill(pid!, "SIGKILL");
        await until(() => !own.pids().includes(pid!), "it to end");
    };

    FOLDER_LIMITS.readMs = 10_000;
    hang();
    const read = own.read(project, "exists", project);

    await end();
    answer();
    assert.equal(await read, true);

    hang();
    const twice = assert.rejects(own.read(project, "exists", project), FileUnread);

    await end();
    await end();
    await twice;

    const made = join(project, "made-once");
    const write = assert.rejects(own.read(join(root, "x"), "makeFolder", made), FileUnread);

    await end();
    answer();
    await write;
    assert.equal(existsSync(made), false);
});

test("`/skill:name` is not sent as plain text when the skills cannot be read", async () => {
    const id = await farSession();

    await app.setProjectTrust(id, owner(app), "trust");
    hang();
    await assert.rejects(
        app.commands.submit(id, owner(app), { text: "/skill:one go", requestId: "skill-1" }),
        FolderSilent,
    );
    answer();
    assert.doesNotMatch((await modelTexts(app, id)).join(), /skill:one/);
});

test("two changes of a design system at once are both kept, by whatever name the folder has", async () => {
    const link = join(root, "far-link");
    const change = (name: string, value: string): SystemChange => ({
        set: [{ mode: "light", token: `color.${name}`, value, type: "color" }],
    });

    symlinkSync(project, link, "dir");
    FOLDER_LIMITS.readMs = 10_000;
    await folders.read(project, "writeDesignSystem", project, change("base", "#000000"));
    await Promise.all([
        folders.read(project, "writeDesignSystem", project, change("one", "#111111")),
        folders.read(link, "writeDesignSystem", link, change("two", "#222222")),
    ]);
    const text = JSON.stringify(await folders.read(project, "designSystemWithRaw", project));

    assert.match(text, /111111/);
    assert.match(text, /222222/);
});

test("one choice counts for each read of the folder that does not answer, at once, and says what it left out", async () => {
    const id = await farSession();

    await app.setProjectTrust(id, owner(app), "trust");
    FOLDER_LIMITS.readMs = 3000;
    hang();
    let shown: unknown;

    before = () => (shown = waits(id));
    const said = say(app, id, "go on");

    await until(() => waits(id) !== undefined, "the session to wait");
    const at = performance.now();

    assert.equal(app.folderWaits.skip(id, owner(app)), true);
    await said;
    assert.ok(performance.now() - at < 2500, "without the full time of each read");
    assert.match(JSON.stringify(shown), /"left":\[.*AGENTS\.md and skills/);
    await until(
        async () => (await chatOf(id)).some((text) => /answered without .*AGENTS\.md/.test(text)),
        "the line in the chat",
    );

    // The next message waits again.
    const again = say(app, id, "and now").catch(() => {});

    await until(() => waits(id) !== undefined && waits(id)!.left === undefined, "it to wait");
    answer();
    await again;
});

test("the choice for a folder that does not answer leaves out nothing of one that does", async () => {
    const own = new FolderWaits(() => {});
    const id = 1 as unknown as ConversationId;
    const by = owner(app);
    let fault: Error = new FolderSilent(project);
    const run = () => own.run(id, project, "prompt", () => Promise.reject(fault));
    const first = run();

    await until(() => own.of(id) !== undefined, "it to wait");
    own.skip(id, by);
    assert.equal(await first, LEFT_OUT);

    fault = new FileUnread(join(project, "AGENTS.md"), "No permission.");
    const second = run();

    await until(() => own.of(id)?.reason === "unread", "it to ask about the file");
    own.skip(id, by);
    assert.equal(await second, LEFT_OUT);
    assert.equal(own.runEnded(id).length, 2);
});
