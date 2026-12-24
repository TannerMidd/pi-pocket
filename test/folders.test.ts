// A project folder that does not answer (iCloud, a network folder): the server and the other sessions go on, the session
// in it waits and says so, and no old instructions are used in its place.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
    cleanUp,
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
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { UNREAD_AGAIN } from "../src/server/folder-waits.ts";
import { FOLDER_LIMITS, Folders, folders, FolderSilent } from "../src/server/folders.ts";
import { createHandler } from "../src/server/http.ts";

const project = join(root, "far-away");
const flag = join(root, "hangs");
const slowFs = pathToFileURL(join(import.meta.dirname, "load", "slow-fs.mjs")).href;

mkdirSync(join(project, ".pi", "skills", "one"), { recursive: true });
execFileSync("git", ["init", "-q", project]);
writeFileSync(join(project, "AGENTS.md"), "Rule one.\n");
writeFileSync(
    join(project, ".pi", "skills", "one", "SKILL.md"),
    "---\nname: one\ndescription: One.\n---\nText.\n",
);

// Every helper has the folder that hangs; here the calls for it are only counted.
process.env.SLOW_FOLDER = project;
process.env.SLOW_FLAG = flag;
process.env.NODE_OPTIONS = `--import=${slowFs}`;
await import(slowFs);
const { calls } = (globalThis as never as { slowFs: { calls: Map<string, number> } }).slowFs;

const hang = () => writeFileSync(flag, "");
const answer = () => rmSync(flag, { force: true });

/** The system prompt of the newest request to Pi. */
let prompt = "";
const app = await openApp(
    scriptedModel((asked) => {
        prompt = JSON.stringify(asked.messages.filter((each) => each.role === ("system" as never)));

        return fauxAssistantMessage([fauxText("ok")]);
    }),
);
const waits = (id: ConversationId) => app.folderWaits.of(id);

beforeEach(() => {
    answer();
    Object.assign(FOLDER_LIMITS, { readMs: 400, longestMs: 800, spreadMs: 20 });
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
        const id = await newSession(app, project);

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
    const [id, other] = [await newSession(app, project), await newSession(app)];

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
            const id = await newSession(app, project);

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
    const id = await newSession(app, project);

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
    assert.equal(app.folderWaits.skip(id), true);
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
