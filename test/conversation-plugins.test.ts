// The conversation's shipped modules use the public contract alone: their own files, as drop-ins with names of their
// own, take their place in the app. And what the host offers them stays core's to allow: an owner's live request, a
// call that runs now, and its own session.
import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { GoalDoc, PlanDraftDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type { Host, ToolCallRef, Web, WebRequest } from "../types/pocket.d.ts";

const shipped = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));
const dataDir = join(root, "plugins");
const dropIns = join(dataDir, "extensions");

/** `run <tool> <JSON>` calls that tool; told that a check fails, it writes the file; anything else it answers. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = /^(?:\[from: \w+\] )?run (\w+) (\{.*\})/.exec(text);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`result: ${text}`)]);
    }

    if (call !== null) {
        return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!) as never)], {
            stopReason: "toolUse",
        });
    }

    return text.startsWith("[goal] ")
        ? fauxAssistantMessage([fauxToolCall("write", { path: "done.txt", content: "done\n" })], {
              stopReason: "toolUse",
          })
        : fauxAssistantMessage([fauxText("answered")]);
});

/** The module's files as they ship, but for the names that Pi Pocket keeps for its own extensions and tools. */
function copy(name: string, tools: Record<string, string> = {}): void {
    const own = (source: string) =>
        Object.entries(tools).reduce(
            (text, [from, to]) =>
                text.replaceAll(
                    new RegExp(`(?<!capability: |web\\.client\\()"${from}"`, "g"),
                    `"${to}"`,
                ),
            source.replaceAll('name: "pocket-', 'name: "my-'),
        );

    writeFileSync(
        join(dropIns, `my-${name}.ts`),
        own(readFileSync(join(shipped, `${name}.ts`), "utf8")),
    );
    cpSync(join(shipped, name), join(dropIns, name), { recursive: true });

    if (name === "plan") {
        const drafts = join(dropIns, "plan", "drafts.ts");

        writeFileSync(drafts, own(readFileSync(drafts, "utf8")));
    }
}

let app: App;
let http: Server;
/** What a drop-in holds now: the real host and its own `web`, as any module gets them. */
const probe = () => app.webs.serviceOf("probe") as { host: Host; web: Web; requests: WebRequest[] };

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    copy("goals");
    copy("plan", { read_plan: "my_read_plan", write_plan: "my_write_plan" });
    copy("memory", { memory: "my_memory" });
    copy("transcript-recall", {
        transcript_search: "my_search",
        transcript_read: "my_read",
    });
    copy("session-cleanup");
    copy("gallery");
    copy("updates");
    copy("customization", { apply_customization: "my_customization" });
    writeFileSync(
        join(dropIns, "probe.ts"),
        `export default (host, web) => {
    const requests = [];
    web.settings([{ name: "auto", label: "Auto", type: "boolean", default: false }]);
    web.provide({ host, web, requests });
    web.route("GET", "seen", (request) => (requests.push(request), {}), { access: "view" });
    web.route("GET", "owned", (request) => (requests.push(request), {}));
    const may = (request) => {
        try {
            return typeof host.sessionCleanup.autoStatus(request) === "object";
        } catch (error) {
            return error.status;
        }
    };
    const during = (request) => ({ real: may(request), copied: may({ ...request }) });
    web.route("GET", "during", during);
    web.route("GET", "during-seen", during, { access: "view" });
};`,
    );
    app = await openApp(model, dataDir);
    await turn("probe.ts", true);
    http = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
});

after(async () => {
    http?.closeAllConnections();
    await new Promise<void>((done) => (http === undefined ? done() : http.close(() => done())));
    await app?.close();
    cleanUp();
});

const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

/** Run `check` with the shipped module off and its copy on, after `off` with neither, and put both back. */
async function replaced(
    name: string,
    check: () => Promise<void>,
    off: () => Promise<void> = async () => {},
): Promise<void> {
    const on = app.loader.list().find((each) => each.file === `${name}.ts`)?.enabled === true;

    await turn(`${name}.ts`, false);

    try {
        await off();
        await turn(`my-${name}.ts`, true);
        await check();
    } finally {
        await turn(`my-${name}.ts`, false);
        await turn(`${name}.ts`, on);
    }
}

async function call(token: string, path: string, body?: unknown) {
    const { port } = http.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/x/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const extensions = async () =>
    ((await app.hello(owner(app))).server as unknown as { extensions: string[] }).extensions;
const last = async (id: ConversationId) => (await modelTexts(app, id)).at(-1) ?? "";

test("a goals module of someone's own checks a goal, and the app offers goals for it", async () => {
    const folder = join(root, "goal");
    const id = await (mkdirSync(folder, { recursive: true }), newSession(app, folder));

    await replaced(
        "goals",
        async () => {
            assert.ok((await extensions()).includes("pocket-goals"));
            await app.goals.set(id, owner(app).id, "test -f done.txt");
            await say(app, id, "go");

            const goal = (await app.harness.snapshot(GoalDoc, id, context))?.goal;

            assert.equal(goal?.status, "met");
            assert.equal(goal?.tries, 2);
            assert.ok(existsSync(join(folder, "done.txt")));
        },
        async () => {
            await assert.rejects(
                app.goals.set(id, owner(app).id, "test -f done.txt"),
                /turned off/,
            );
            assert.ok(!(await extensions()).includes("pocket-goals"));
        },
    );
});

test("a plan module of someone's own holds Pi to Plan mode, and none leaves the mode off", async () => {
    const folder = join(root, "plan");
    const id = await (mkdirSync(folder, { recursive: true }), newSession(app, folder));

    await replaced(
        "plan",
        async () => {
            assert.ok((await extensions()).includes("pocket-plan"));
            assert.ok(!app.loader.extensionNames().includes("pocket-plan"));
            assert.equal(app.webs.provider("cap:plan"), "my-plan");
            assert.equal(app.webs.serviceOf("plan"), undefined);
            assert.equal(app.config.extensionChoice("plan.ts"), false);
            await turn("freehand.ts", true);

            try {
                assert.equal(app.webs.provider("cap:plan"), "my-plan");
                assert.ok(!(await extensions()).includes("pocket-plan"));
                await assert.rejects(app.commands.setPlan(id, owner(app), true), /turned off/);
            } finally {
                await turn("freehand.ts", false);
            }

            assert.ok((await extensions()).includes("pocket-plan"));
            await app.commands.setPlan(id, owner(app), true);
            await say(app, id, 'run write {"path":"no.txt","content":"no"}');
            assert.ok(!existsSync(join(folder, "no.txt")), "the copy's guard held the write");
            assert.match(await last(id), /plan mode/i);
            await say(app, id, 'run my_write_plan {"text":"Step 1","expectedRev":0}');
            assert.match(await last(id), /rev.*:1,.*saved.*:true/);
            assert.equal((await app.harness.snapshot(PlanDraftDoc, id, context))?.text, "Step 1");
            await app.commands.setPlan(id, owner(app), false);
        },
        async () => {
            assert.ok(!(await extensions()).includes("pocket-plan"));
            await assert.rejects(app.commands.setPlan(id, owner(app), true), /turned off/);
        },
    );
});

test("a memory module of someone's own proposes lessons for whom Pi works for, and the owner approves", async () => {
    const id = await newSession(app);

    await replaced("memory", async () => {
        assert.ok((await extensions()).includes("pocket-memory"));
        assert.equal(app.webs.provider("cap:memory"), "my-memory");
        assert.equal(
            app.webs.file("my-memory", ["index.js"], owner(app))?.file,
            join(dropIns, "memory", "index.js"),
        );
        await say(app, id, 'run my_memory {"action":"add","text":"Run npm test."}');
        assert.match(await last(id), /Saved \[\w+\].*approv/);

        const { project, lessons } = await probe().host.memory.inForce(id, app.cwdOf(id));

        assert.equal(typeof project, "string");
        assert.deepEqual(lessons, [], "not in force before the owner approves");
        await say(app, id, 'run my_memory {"action":"list"}');
        assert.match(await last(id), /Run npm test\. \(waiting for the owner's approval\)/);
    });
});

test("a recall module of someone's own searches its session by the owner's choices in its settings", async () => {
    const id = await newSession(app);
    const other = await newSession(app);

    await say(app, id, "KEEP_THIS_FACT");
    await say(app, other, "OTHER_SESSION_FACT");
    await replaced(
        "transcript-recall",
        async () => {
            assert.equal(app.transcriptRecall.enabled(), true);
            assert.equal(app.transcriptRecall.crossProviderEnabled(), true);
            app.setExtensionSettings(owner(app), "my-transcript-recall", {
                crossProviderRecall: false,
                compactionCitations: false,
            });
            assert.equal(app.transcriptRecall.crossProviderEnabled(), false);
            assert.equal(app.transcriptRecall.crossProviderSettingEnabled(), false);
            assert.equal(app.transcriptRecall.compactionCitationsEnabled(), false);
            await say(app, id, 'run my_search {"query":"KEEP_THIS_FACT"}');
            assert.match(await last(id), /KEEP_THIS_FACT/);
            await say(app, id, 'run my_search {"query":"OTHER_SESSION"}');
            assert.doesNotMatch(await last(id), /OTHER_SESSION_FACT/);
        },
        async () => assert.equal(app.transcriptRecall.enabled(), false),
    );
});

test("the owner's screens work from copies, for the owner alone", async () => {
    const guest = app.config.addUser("Gale", "guest").token;
    const { ownerToken } = app.config;

    for (const [name, path, body] of [
        ["session-cleanup", "plan", { olderThanDays: 0 }],
        ["session-cleanup", "job", undefined],
        ["gallery", "settings", undefined],
        ["updates", "status", undefined],
    ] as const) {
        await replaced(name, async () => {
            const answer = await call(ownerToken, `my-${name}/${path}`, body);

            assert.equal(answer.status, 200, `${name}/${path}: ${JSON.stringify(answer.body)}`);
            assert.notEqual((await call(guest, `my-${name}/${path}`, body)).status, 200);
            assert.notEqual((await call(ownerToken, `${name}/${path}`, body)).status, 200);
        });
    }
});

test("a change of the app from a copy keeps the owner, card, and tab checks", async () => {
    const id = await newSession(app);

    await replaced("customization", async () => {
        const change = { kind: "extension", file: "probe.ts", summary: "Look again" };

        // The words came through no tab of the owner's: it stays out of sight, and Pi is told.
        await say(app, id, `run my_customization ${JSON.stringify(change)}`);
        assert.match(await last(id), /probe\.ts is ready, but not shown/);
    });
});

test("a request that is made up, over, or not the owner's gives no owner's action", async () => {
    const { host, requests } = probe();
    const id = await newSession(app);
    const guest = app.config.addUser("Finn", "guest").token;
    const refused = (error: { status?: number }) => error.status === 403 || error.status === 409;
    const forged = {
        user: { id: owner(app).id, name: "Owner", role: "owner" },
        body: {},
        query: new URLSearchParams(),
        params: {},
        signal: new AbortController().signal,
    } as unknown as WebRequest;

    await call(guest, "probe/seen");
    await call(app.config.ownerToken, "probe/seen");

    // A route that others may call is no owner's route, also when the owner calls it.
    // And the owner's own is good only while it is answered.
    await call(app.config.ownerToken, "probe/owned");
    assert.equal(requests.length, 3);

    for (const request of [forged, ...requests.splice(0)]) {
        await assert.rejects(host.sessionCleanup.remove(request, [id]), refused);
        await assert.rejects(host.gallery.install(request, "x", "y"), refused);
        await assert.rejects(host.gallery.uninstall(request, "x"), refused);
        await assert.rejects(host.updates.apply(request), refused);
        assert.throws(() => host.sessionCleanup.setAuto(request, { enabled: true }), refused);
    }

    // While it is answered, the real one is the owner's, a copy of it is nobody's, and a viewer's route gives nothing.
    assert.deepEqual((await call(app.config.ownerToken, "probe/during")).body, {
        real: true,
        copied: 403,
    });
    assert.deepEqual((await call(app.config.ownerToken, "probe/during-seen")).body, {
        real: 403,
        copied: 403,
    });
});

test("an install by itself takes a setting that the owner turned on", async () => {
    const { host, web } = probe();

    await assert.rejects(host.updates.applyUnattended(web, "auto"), { status: 403 });
    await assert.rejects(host.updates.applyUnattended({ ...web }, "auto"), { status: 403 });
    assert.equal(host.updates.followBetas(web, "auto"), false);
});

test("a call that is over, or of another session, reads and changes nothing", async () => {
    const { host } = probe();
    const id = await newSession(app);
    const command = "echo ran >> ran.txt";

    await app.goals.set(id, owner(app).id, command);

    for (const call of [
        { conversationId: id, taskId: "none" as unknown as TaskId, callId: "c" },
        { conversationId: 999_999 as unknown as ConversationId, taskId: "x", callId: "c" },
    ] as unknown as ToolCallRef[]) {
        const over = /over/;

        await assert.rejects(host.memory.add(call, { text: "No." }, context), over);
        await assert.rejects(host.memory.list(call, context), over);
        await assert.rejects(host.memory.remove(call, "x", context), over);
        await assert.rejects(host.transcriptRecall.search(call, { query: "a" }, context), over);
        await assert.rejects(host.transcriptRecall.read(call, { entryId: 1 }, context), over);
        await assert.rejects(host.goals.run(call, command, context), over);
        await assert.rejects(
            host.applyCustomization({ kind: "theme", id: "x", summary: "x" }, call, context),
            over,
        );
    }

    assert.ok(!existsSync(join(app.cwdOf(id), "ran.txt")));
});
