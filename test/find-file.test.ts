// A path in a message opens the file it means: with the folder's name repeated, from the repository's top, from a folder
// Pi used, or by its ending. What it finds is held to the same rights as a path given in full.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FileLists } from "../src/server/files.ts";
import {
    directPlaces,
    ENTRIES_READ,
    isAnchored,
    joinPlaces,
    sameEnding,
    toolPlaces,
    usedPlaces,
    withoutRepeat,
    writtenForms,
} from "../src/server/find-file.ts";
import type { ClientEntry } from "../src/server/projection.ts";
import type { App } from "./helpers.ts";

after(cleanUp);

const repo = join(work, "hptnet");
const elsewhere = join(root, "elsewhere");

function files(dir: string, paths: string[]): void {
    for (const path of paths) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), path);
    }
}

files(repo, [
    "AGENTS.md",
    "packages/app/src/main.ts",
    "packages/app/src/index.ts",
    "packages/lib/src/index.ts",
    "packages/lib/new/moved.ts",
    "docs/Q2 review/plan one.md",
    "docs/guide.md",
]);
execFileSync("git", ["init", "-q"], { cwd: repo });

/** Where `path` leads for a person: the file's path, or the names offered, or the folder. */
async function found(
    app: App,
    id: Awaited<ReturnType<typeof newSession>>,
    path: string,
    who = owner(app),
) {
    const result = await app.workspace.findFile(id, who, path);

    if (result.kind === "matches") {
        return { whole: result.whole, matches: result.matches.map((each) => each.display) };
    }

    return result.kind === "missing" ? { folder: result.folder?.path } : result.path;
}

test("written forms, repeated folders, and endings", () => {
    assert.deepEqual(writtenForms('"src/a.ts".'), ['"src/a.ts".', "src/a.ts"]);
    assert.deepEqual(writtenForms("src/a.ts."), ["src/a.ts.", "src/a.ts"]);
    assert.deepEqual(writtenForms("../.."), ["../.."]);
    assert.equal(withoutRepeat("/workspace/hptnet", "hptnet/AGENTS.md"), "AGENTS.md");
    assert.equal(withoutRepeat("/workspace/hptnet", "./workspace/hptnet/a/b.ts"), "a/b.ts");
    assert.equal(withoutRepeat("/workspace/hptnet", "hptnet"), undefined);
    assert.equal(withoutRepeat("/workspace/hptnet", "other/AGENTS.md"), undefined);

    const names = ["a/src/x.ts", "b/src/x.ts", "x.ts", "c/ax.ts"];

    assert.deepEqual(sameEnding(names, "src/x.ts"), {
        whole: true,
        paths: ["a/src/x.ts", "b/src/x.ts"],
    });
    assert.deepEqual(sameEnding(names, "gone/x.ts"), {
        whole: false,
        paths: ["x.ts", "a/src/x.ts", "b/src/x.ts"],
    });
    assert.deepEqual(sameEnding(names, "a/src/"), { whole: true, paths: ["a/src"] });
    assert.deepEqual(sameEnding(names, "none.ts").paths, []);
});

test("a session's places come from its tool calls: paths, cd, git -C, and codemode's calls", () => {
    const call = (name: string, args: Record<string, unknown>) => ({
        type: "toolCall",
        id: name,
        name,
        args,
    });
    const entries = [
        {
            id: 1,
            kind: "assistant",
            blocks: [
                call("read", { path: "src/a.ts" }),
                call("bash", {
                    command: `cd "/tmp/my wt" && cat lib/b.ts; git -C ../up log > *.log`,
                }),
                call("background", { command: "npm test", cwd: "/srv/app" }),
            ],
        },
        {
            id: 2,
            kind: "toolResult",
            details: { calls: [{ name: "edit", status: "ok", path: "/x/c.ts" }, null] },
        },
    ] as unknown as ClientEntry[];

    assert.deepEqual(toolPlaces(entries, "/w"), {
        files: ["/w/src/a.ts", "/tmp/my wt/lib/b.ts", "/x/c.ts"],
        folders: ["/tmp/my wt", "/tmp/up", "/srv/app"],
    });
    // Only the owner sees what a script called.
    assert.deepEqual(toolPlaces(entries.slice(1), "/w", false), { files: [], folders: [] });
    assert.deepEqual(
        joinPlaces({ files: ["/a", "/b"], folders: [] }, { files: ["/a"], folders: [] }).files,
        ["/b", "/a"],
    );
    // The working folder is always first, and a whole path is never taken for another place.
    assert.deepEqual(directPlaces("w/a.ts", "/w"), ["/w/w/a.ts", "/w/a.ts"]);
    assert.deepEqual(usedPlaces("a.ts", { files: ["/z/a.ts"], folders: ["/y"] }), [
        "/z/a.ts",
        "/y/a.ts",
    ]);
    assert.deepEqual(directPlaces("/q/a.ts", "/w"), ["/q/a.ts"]);
    // In a folder of a repository, `./` and `../` still mean that folder.
    assert.deepEqual(directPlaces("./app/a.ts", join(repo, "packages/app")), [
        join(repo, "packages/app/app/a.ts"),
    ]);
    assert.deepEqual(directPlaces("../a.ts", join(repo, "packages/app")), [
        join(repo, "packages/a.ts"),
    ]);

    for (const path of [
        "/a.ts",
        '"/a.ts"',
        `"'/a.ts'"`,
        "~/a.ts",
        "./a.ts",
        "../a.ts",
        "b/../../a.ts",
    ]) {
        assert.ok(isAnchored(path), path);
        assert.deepEqual(usedPlaces(path, { files: ["/z/a.ts"], folders: ["/z"] }), [], path);
    }

    assert.ok(!isAnchored('".github/a.yml"') && !isAnchored("a..b/c.ts"));
    assert.deepEqual(directPlaces("~/a.ts", "/w"), [join(homedir(), "a.ts")]);
});

test("a path opens the file it means, from the folder, its name, the repository, or its ending", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());

    const top = await newSession(app, repo);
    const inner = await newSession(app, join(repo, "packages/app"));
    const agents = join(repo, "AGENTS.md");

    // The owner's case: the folder's own name repeated.
    assert.equal(await found(app, top, "hptnet/AGENTS.md"), agents);
    assert.equal(await found(app, top, "work/hptnet/AGENTS.md"), agents);
    assert.equal(await found(app, top, "hptnet/docs/"), join(repo, "docs"));
    // `./` says where it starts, so what the repeated name could mean is offered, not opened.
    assert.deepEqual(await found(app, top, "./hptnet/AGENTS.md"), {
        whole: false,
        matches: ["AGENTS.md"],
    });
    assert.deepEqual(await found(app, inner, "./docs/guide.md"), {
        whole: false,
        matches: [join(repo, "docs/guide.md")],
    });
    // From the top of the repository, in a session in a folder of it.
    assert.equal(
        await found(app, inner, "packages/app/src/main.ts"),
        join(repo, "packages/app/src/main.ts"),
    );
    assert.equal(await found(app, inner, "docs/guide.md"), join(repo, "docs/guide.md"));
    assert.equal(await found(app, inner, "hptnet/AGENTS.md"), agents);
    // As written: ./ and ../ and a whole path; quotes, spaces, and a full stop.
    assert.equal(await found(app, top, "./AGENTS.md"), agents);
    assert.equal(
        await found(app, inner, "../lib/src/index.ts"),
        join(repo, "packages/lib/src/index.ts"),
    );
    assert.equal(await found(app, top, agents), agents);
    assert.equal(await found(app, top, "AGENTS.md."), agents);
    assert.equal(
        await found(app, top, '"docs/Q2 review/plan one.md"'),
        join(repo, "docs/Q2 review/plan one.md"),
    );
    // By its name or its ending: the only one opens, several are offered.
    assert.equal(await found(app, top, "main.ts"), join(repo, "packages/app/src/main.ts"));
    assert.equal(
        await found(app, top, "lib/src/index.ts"),
        join(repo, "packages/lib/src/index.ts"),
    );
    assert.deepEqual(await found(app, top, "src/index.ts"), {
        whole: true,
        matches: ["packages/app/src/index.ts", "packages/lib/src/index.ts"],
    });
    writeFileSync(join(homedir(), "home-note.md"), "home");
    assert.equal(await found(app, top, "~/home-note.md"), join(homedir(), "home-note.md"));
    // Moved: only the name is the same, so it is offered, not opened. So is any file for a whole path.
    assert.deepEqual(await found(app, top, "packages/lib/old/moved.ts"), {
        whole: false,
        matches: ["packages/lib/new/moved.ts"],
    });
    assert.deepEqual(await found(app, top, join(repo, "src/main.ts")), {
        whole: false,
        matches: ["packages/app/src/main.ts"],
    });

    // A path that says where it starts opens no other file by itself, in quotes or not.
    for (const path of ['"/etc/main.ts"', "./main.ts", "../../main.ts", '"../main.ts"']) {
        assert.deepEqual(
            await found(app, top, path),
            { whole: false, matches: ["packages/app/src/main.ts"] },
            path,
        );
    }

    // Gone: the nearest folder there is.
    assert.deepEqual(await found(app, top, "hptnet/docs/old/gone.md"), {
        folder: join(repo, "docs"),
    });
    assert.deepEqual(await found(app, top, "/no-such-top/gone.md"), { folder: repo });
    // The tree's own look stays exact.
    await assert.rejects(app.workspace.viewFile(top, owner(app), "hptnet/AGENTS.md"), {
        status: 404,
    });
});

test("a file git still lists but that was deleted is not offered", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());

    const id = await newSession(app, repo);

    files(repo, ["packages/app/old/tracked.ts"]);
    execFileSync("git", ["add", "packages/app/old/tracked.ts"], { cwd: repo });
    rmSync(join(repo, "packages/app/old"), { recursive: true });
    assert.deepEqual(await found(app, id, "tracked.ts"), { folder: repo });
});

test("a folder Pi moved to, a file its tools named, and a worker's worktree are looked in", async (t) => {
    files(elsewhere, ["wt/src/only-here.ts", "wt/src/beside.ts", "worker/src/from-worker.ts"]);
    mkdirSync(join(elsewhere, "wt/.git"), { recursive: true });

    const app = await openApp(
        scriptedModel(({ messages }) =>
            messages.at(-1)?.role === "toolResult"
                ? fauxAssistantMessage([fauxText("done")])
                : fauxAssistantMessage(
                      [
                          fauxToolCall("bash", { command: `cd ${elsewhere}/wt && ls` }),
                          fauxToolCall("read", { path: `${elsewhere}/wt/src/beside.ts` }),
                      ],
                      { stopReason: "toolUse" },
                  ),
        ),
    );

    t.after(() => app.close());

    const id = await newSession(app, repo);

    assert.deepEqual(await found(app, id, "src/only-here.ts"), { folder: repo });
    await say(app, id, "look");
    assert.equal(await found(app, id, "src/only-here.ts"), join(elsewhere, "wt/src/only-here.ts"));
    assert.equal(await found(app, id, "beside.ts"), join(elsewhere, "wt/src/beside.ts"));

    await app.linkedSessions.start(
        id,
        { title: "Worker", message: "a task", cwd: join(elsewhere, "worker") },
        "find-file-worker",
    );
    assert.equal(
        await found(app, id, "src/from-worker.ts"),
        join(elsewhere, "worker/src/from-worker.ts"),
    );

    const guest = app.config.addUser("Gale", "guest", [String(id)]).user;

    // Someone invited to this session only stays in its folder, and does not learn that the file is there.
    assert.deepEqual(await found(app, id, "beside.ts", guest), { folder: repo });
    assert.deepEqual(await found(app, id, `${elsewhere}/wt/src/beside.ts`, guest), {
        folder: repo,
    });
    assert.deepEqual(await found(app, id, `${elsewhere}/wt/src/not-there.ts`, guest), {
        folder: repo,
    });
    // The rest of the repository is above their folder.
    const inner = await newSession(app, join(repo, "packages/app"));
    const innerGuest = app.config.addUser("Gina", "guest", [String(inner)]).user;

    assert.deepEqual(await found(app, inner, "docs/guide.md", innerGuest), {
        folder: join(repo, "packages/app"),
    });
    assert.equal(
        await found(app, inner, "app/src/main.ts", innerGuest),
        join(repo, "packages/app/src/main.ts"),
    );
});

test("the search gives a guest no private file, no link out, and a viewer nothing", async (t) => {
    const project = join(work, "with-store");
    const app = await openApp(scriptedModel(), join(project, "records"));

    t.after(() => app.close());

    const id = await newSession(app, project);
    const other = await newSession(app);

    writeFileSync(join(app.workspace.uploadDirectory(other), "secret-plan.txt"), "private");
    files(project, ["notes/secret-plan.txt"]);
    files(elsewhere, ["outside.txt"]);
    symlinkSync(join(elsewhere, "outside.txt"), join(project, "notes/linked-out.txt"));

    const guest = app.config.addUser("Gale", "guest", [String(id)]).user;
    const everywhere = app.config.addUser("Gabe", "guest").user;
    const viewer = app.config.addUser("Vera", "viewer").user;

    for (const who of [guest, everywhere]) {
        // The owner has two of that name; a guest has one, and hears of no other.
        assert.equal(
            await found(app, id, "secret-plan.txt", who),
            join(project, "notes/secret-plan.txt"),
        );
        assert.deepEqual(await found(app, id, "config.json", who), { folder: project });
        assert.deepEqual(await found(app, id, "records/config.json", who), { folder: project });
    }

    assert.deepEqual(await found(app, id, "linked-out.txt", guest), { folder: project });
    await assert.rejects(app.workspace.findFile(id, viewer, "secret-plan.txt"), {
        status: 403,
    });
    await assert.rejects(
        app.workspace.findFile(other, guest, "secret-plan.txt"),
        (error: { status?: number }) => error.status === 403 || error.status === 404,
    );
});

test("a session on a workspace URI finds no file of this machine", async (t) => {
    const app = await openApp(scriptedModel());
    const remove = app.registerWorkspaceProvider("ssh", {
        env: () => {
            throw new Error("not used");
        },
        resolveCwd: async (cwd: string) => cwd,
    } as unknown as Parameters<App["registerWorkspaceProvider"]>[1]);

    t.after(async () => {
        remove();
        await app.close();
    });

    const id = await newSession(app, "ssh://host/srv/hptnet");

    await assert.rejects(app.workspace.findFile(id, owner(app), "AGENTS.md"), { status: 400 });
});

test("a large project answers with a short list, and reads each name once or twice", async (t) => {
    // The work, not the time, which says more of the machine: how often the search reads a name of the project.
    let reads = 0;
    const size = 10_000;
    const big = new Proxy(
        Array.from({ length: size }, (_, at) => `pkg/${at % 1000}/src/${at}/index.ts`),
        {
            get: (names, key, receiver) => {
                reads += typeof key === "string" && /^\d+$/.test(key) ? 1 : 0;

                return Reflect.get(names, key, receiver) as unknown;
            },
        },
    );

    // Each name once for a file, and once more for the folders when no file fits.
    for (const [written, found, passes] of [
        ["src/7/index.ts", 1, 1],
        ["index.ts", size, 1],
        ["gone/", 0, 1],
        ["gone.ts", 0, 2],
    ] as const) {
        reads = 0;
        assert.equal(sameEnding(big, written).paths.length, found, written);
        assert.equal(reads, passes * size, written);
    }

    const app = await openApp(scriptedModel());
    const project = join(work, "many");

    files(
        project,
        Array.from({ length: 80 }, (_, at) => `p${at}/same.ts`),
    );
    t.after(() => app.close());

    const id = await newSession(app, project);
    const result = await app.workspace.findFile(id, owner(app), "same.ts");

    assert.ok(result.kind === "matches");
    assert.equal(result.matches.length, 12);
    assert.equal(result.more, 68);
});

/** A model that makes these tool calls for its first answer in a turn, then is done. */
const calling = (calls: () => ReturnType<typeof fauxToolCall>[]) =>
    scriptedModel(({ messages }) => {
        const made = messages.at(-1)?.role === "toolResult" ? [] : calls();

        return made.length === 0
            ? fauxAssistantMessage([fauxText("done")])
            : fauxAssistantMessage(made, { stopReason: "toolUse" });
    });

test("a corrected path wins over a file of that name elsewhere, and several of those are listed", async (t) => {
    const other = join(root, "other/hptnet");
    const link = join(root, "other/link");

    files(other, ["AGENTS.md", "docs/guide.md", "only/one.md", "src/main.ts"]);
    files(repo, ["pkg/a/README.md", "pkg/b/README.md"]);
    symlinkSync(other, link);

    const read = [
        ...["AGENTS.md", "docs/guide.md", "only/one.md"].map((path) => join(other, path)),
        join(link, "only/one.md"),
        "pkg/a/README.md",
        join(repo, "pkg/b/README.md"),
        join(other, "src/main.ts"),
    ];
    const app = await openApp(calling(() => read.map((path) => fauxToolCall("read", { path }))));

    t.after(() => app.close());

    const top = await newSession(app, repo);
    const inner = await newSession(app, join(repo, "packages/app"));

    await say(app, top, "look");
    read[4] = join(repo, "pkg/a/README.md");
    await say(app, inner, "look");
    assert.equal(await found(app, top, "hptnet/AGENTS.md"), join(repo, "AGENTS.md"));
    assert.equal(await found(app, inner, "docs/guide.md"), join(repo, "docs/guide.md"));
    assert.equal(await found(app, inner, "hptnet/docs/guide.md"), join(repo, "docs/guide.md"));
    // The same file through a link is one file.
    assert.equal(await found(app, top, "only/one.md"), join(link, "only/one.md"));

    // A file of a tool call and another in the project: a person chooses, unless Pi wrote the whole path.
    const mixed = await app.workspace.findFile(top, owner(app), "src/main.ts");

    assert.ok(mixed.kind === "matches");
    assert.deepEqual(
        mixed.matches.map((each) => each.path),
        [join(other, "src/main.ts"), join(repo, "packages/app/src/main.ts")],
    );
    assert.equal(await found(app, top, join(other, "src/main.ts")), join(other, "src/main.ts"));

    for (const id of [top, inner]) {
        const several = await app.workspace.findFile(id, owner(app), "README.md");

        assert.ok(several.kind === "matches");
        assert.deepEqual(several.matches.map((each) => each.path).sort(), [
            join(repo, "pkg/a/README.md"),
            join(repo, "pkg/b/README.md"),
        ]);
    }
});

test("the only match in a list that was cut short is offered, not opened", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());

    const id = await newSession(app, repo);
    const get = FileLists.prototype.get;

    assert.equal(await found(app, id, "main.ts"), join(repo, "packages/app/src/main.ts"));
    t.mock.method(
        FileLists.prototype,
        "get",
        async function (this: FileLists, ...args: Parameters<typeof get>) {
            return { ...(await get.apply(this, args)), truncated: true };
        },
    );
    assert.deepEqual(await found(app, id, "main.ts"), {
        whole: true,
        matches: ["packages/app/src/main.ts"],
    });
});

test("a look costs little: one read of the history, one listing for a guest, no long path", async (t) => {
    const project = join(work, "records-beside");
    const app = await openApp(scriptedModel(), join(project, "records"));

    files(project, ["app/a.md", "lib/only.md"]);
    execFileSync("git", ["init", "-q"], { cwd: project });
    t.after(() => app.close());

    const id = await newSession(app, join(project, "app"));
    const guest = app.config.addUser("Gabe", "guest").user;
    const { transcripts } = app;
    const entriesAfter = transcripts.entriesAfter.bind(transcripts);

    for (let count = 0; count < 300; count++) {
        await app.commands.note(id, owner(app), `note ${count}`);
    }

    const all = await entriesAfter(id, 0, false);
    const part = await entriesAfter(id, 0, false, 1);

    assert.equal(part.last, all.last);
    assert.ok(part.entries.length > 0 && part.entries.length < all.entries.length);
    assert.deepEqual(part.entries, all.entries.slice(-part.entries.length));

    const read = t.mock.method(
        transcripts,
        "entriesAfter",
        async (...args: Parameters<typeof entriesAfter>) => {
            await new Promise((done) => setTimeout(done, 200));

            return entriesAfter(...args);
        },
    );
    const lists = t.mock.method(FileLists.prototype, "get");

    await found(app, id, "app/a.md");
    await found(app, id, "/no-such-top/gone.md");
    assert.equal(read.mock.callCount(), 0);
    lists.mock.resetCalls();
    assert.deepEqual(
        new Set(
            await Promise.all(Array.from({ length: 8 }, () => found(app, id, "only.md", guest))),
        ),
        new Set([join(project, "lib/only.md")]),
    );
    assert.equal(read.mock.callCount(), 1);
    assert.equal(read.mock.calls[0]!.arguments[3], ENTRIES_READ);
    assert.equal(new Set(await Promise.all(lists.mock.calls.map((call) => call.result))).size, 1);
    // Pi Pocket's data is beside the guest's folder, so git's own list is not used there.
    assert.equal(lists.mock.calls[0]!.arguments[1]?.ordinaryTree, false);
    assert.deepEqual(await found(app, id, "config.json", guest), {
        folder: join(project, "app"),
    });

    for (const path of [`${"a/".repeat(7000)}b.ts`, ",".repeat(15_000)]) {
        const start = performance.now();

        await assert.rejects(app.workspace.findFile(id, owner(app), path), { status: 400 });
        assert.ok(performance.now() - start < 500);
    }
});

test("the owner sees where a link led", async (t) => {
    const project = join(work, "with-link");

    files(project, ["real/a.md"]);
    files(elsewhere, ["linked.md"]);
    symlinkSync(join(elsewhere, "linked.md"), join(project, "link.md"));

    const app = await openApp(scriptedModel());

    t.after(() => app.close());

    const id = await newSession(app, project);
    const guest = app.config.addUser("Gabe", "guest").user;

    const target = async (path: string, who = owner(app)) => {
        const file = await app.workspace.findFile(id, who, path);

        return "target" in file ? file.target : undefined;
    };

    assert.match((await target("link.md")) ?? "", /elsewhere\/linked\.md$/);
    assert.equal(await target("real/a.md"), undefined);
    assert.equal(await target("link.md", guest), undefined);
});

test("what only the owner sees of Pi's calls changes no answer for anyone else", async (t) => {
    const project = join(work, "shared");
    const secret = join(root, "acme-merger");
    const ignored = join(project, "ignored/acme-merger");
    const worker = join(project, "ignored/worker");
    const paths = [
        "team.md",
        "agy.md",
        "script.md",
        "acme-merger/team.md",
        "deep/agy.md",
        "deep/gone.md",
        "both.md",
        "team.md.",
        "./team.md",
        "deep/",
        join(secret, "gone.md"),
    ];

    files(project, ["README.md"]);
    files(secret, ["team.md", "deep/agy.md", "script.md", "both.md"]);
    files(ignored, ["team.md", "deep/agy.md", "script.md", "both.md"]);
    files(project, ["open/seen.md", "ignored/worker/from-worker.md"]);
    writeFileSync(join(project, ".gitignore"), "ignored/\nopen/\n");
    execFileSync("git", ["init", "-q"], { cwd: project });

    let hidden = false;
    const app = await openApp(
        calling(() => [
            fauxToolCall("read", { path: "open/seen.md" }),
            ...(hidden
                ? [secret, ignored].flatMap((folder) => [
                      fauxToolCall("team", {
                          action: "runApproved",
                          command: `cd ${folder} && cat team.md both.md`,
                      }),
                      fauxToolCall("antigravity", {
                          action: "start",
                          folder: join(folder, "deep"),
                          task: "work",
                      }),
                      fauxToolCall("codemode", {
                          code: `await tools.nothing({ path: "${folder}/script.md" })`,
                          path: join(folder, "script.md"),
                      }),
                  ])
                : []),
        ]),
    );

    t.after(() => app.close());

    const plain = await newSession(app, project);
    const holds = await newSession(app, project);

    await say(app, plain, "look");
    hidden = true;
    await say(app, holds, "look");

    const people = {
        guest: app.config.addUser("Gabe", "guest").user,
        invited: app.config.addUser("Gale", "guest", [String(plain), String(holds)]).user,
        viewer: app.config.addUser("Vera", "viewer").user,
        "invited viewer": app.config.addUser("Vic", "viewer", [String(plain), String(holds)]).user,
    };
    const answer = (id: typeof plain, who: ReturnType<typeof owner>, path: string) =>
        app.workspace.findFile(id, who, path).then(
            (result) => ({ result }),
            (error: { status?: number; message: string }) => ({
                status: error.status,
                message: error.message,
            }),
        );

    // The owner's look comes first, so what it read is kept when the others ask.
    const mine = await app.workspace.findFile(holds, owner(app), "both.md");

    assert.ok(mine.kind === "matches");
    assert.equal(mine.matches.length, 2);

    for (const [name, who] of Object.entries(people)) {
        for (const path of paths) {
            assert.deepEqual(
                await answer(holds, who, path),
                await answer(plain, who, path),
                `${name}: ${path}`,
            );
        }
    }

    // Nor does the folder of a linked session that someone is not invited to.
    await app.linkedSessions.start(
        holds,
        { title: "Worker", message: "a task", cwd: worker },
        "find-file-hidden-worker",
    );
    assert.equal(await found(app, holds, "from-worker.md"), join(worker, "from-worker.md"));
    assert.deepEqual(await found(app, holds, "from-worker.md", people.invited), {
        folder: project,
    });

    // What they do see of the calls still helps them.
    for (const who of [people.guest, people.invited]) {
        assert.equal(await found(app, holds, "seen.md", who), join(project, "open/seen.md"));
    }

    await assert.rejects(app.workspace.findFile(holds, people.viewer, "team.md"), {
        status: 403,
    });
});
