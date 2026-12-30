// What a new install gets: every feature off but the look for updates, a walkthrough that waits for the owner, and a
// server that works in that state. Profiles from before keep what they had.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    modelTexts,
    newSession,
    oldProfile,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { createRegistry } from "@earendil-works/pi-durable";
import { ConfigStore } from "../src/server/config.ts";
import type { PocketHost } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";
import { ExtensionLoader } from "../src/server/reload.ts";

after(cleanUp);

const openNew = (dataDir: string) =>
    openApp(scriptedModel(), dataDir, undefined, undefined, { newProfile: true });

const enabled = (app: App) =>
    app.loader
        .list()
        .filter((module) => module.enabled)
        .map((module) => module.file);

const saved = (dataDir: string) =>
    JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as Record<string, unknown>;

async function serverState(app: App, user = owner(app)) {
    return (await app.hello(user)).server as {
        onboarding?: string;
        choices: { on?: string[]; off: string[] };
    };
}

/** The app over HTTP: each call answers the status and the body. */
async function serve(t: TestContext, app: App) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as { port: number };

    return async (path: string, body?: unknown, token: string | null = app.config.ownerToken) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                "x-pocket": "1",
                "content-type": "application/json",
                ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

        return { status: response.status, text: await response.text() };
    };
}

test("a new profile starts with the required modules, app changes, shipped screens and updates on, and choices survive a restart", async () => {
    const data = join(root, "new");
    let app = await openNew(data);

    try {
        assert.deepEqual(enabled(app), [
            "prompt.ts",
            "pocket-home.ts",
            "pocket-navigation.ts",
            "pocket-workspace.ts",
            "pocket-topbar.ts",
            "pocket-sessions.ts",
            "pocket-transcript.ts",
            "pocket-composer.ts",
            "pocket-artifact-views.ts",
            "pocket-widget-views.ts",
            "pocket-files.ts",
            "pocket-session-menu.ts",
            "pocket-diff-fences.ts",
            "pocket-running.ts",
            "pocket-peeks.ts",
            "pocket-progress.ts",
            "pocket-automations.ts",
            "claude-code.ts",
            "customization.ts",
            "updates.ts",
        ]);
        assert.deepEqual(
            app.loader.list().flatMap((module) => module.error ?? []),
            [],
        );
        assert.equal(saved(data).cleanSlate, true);
        assert.equal(saved(data).onboarding, "pending");
        assert.deepEqual(saved(data).enabledExtensions, ["updates.ts"]);
        assert.equal(saved(data).disabledExtensions, undefined);
        assert.equal((await serverState(app)).onboarding, "pending");
        assert.equal(app.sessions().length, 0);

        await app.setExtensionEnabled(owner(app), "memory.ts", true);
        await app.setExtensionEnabled(owner(app), "updates.ts", false);
        await assert.rejects(
            app.setExtensionEnabled(owner(app), "prompt.ts", false),
            /required and cannot be turned off/,
        );
        await app.close();
        app = await openNew(data);
        assert.deepEqual(enabled(app), [
            "prompt.ts",
            "pocket-home.ts",
            "pocket-navigation.ts",
            "pocket-workspace.ts",
            "pocket-topbar.ts",
            "pocket-sessions.ts",
            "pocket-transcript.ts",
            "pocket-composer.ts",
            "pocket-artifact-views.ts",
            "pocket-widget-views.ts",
            "pocket-files.ts",
            "pocket-session-menu.ts",
            "pocket-diff-fences.ts",
            "pocket-running.ts",
            "pocket-peeks.ts",
            "pocket-progress.ts",
            "pocket-automations.ts",
            "claude-code.ts",
            "memory.ts",
            "customization.ts",
        ]);
        assert.equal((await serverState(app)).onboarding, "pending", "until the owner finishes");
    } finally {
        await app.close();
    }
});

test("a clean profile from before app changes has them too, and a choice against them stays", async () => {
    const data = join(root, "upgraded");
    let app = await openNew(data);

    // Nothing is saved for it: the profile is as 0.37.0 made it, and the module's own default holds.
    assert.deepEqual(saved(data).enabledExtensions, ["updates.ts"]);
    assert.ok(enabled(app).includes("customization.ts"));
    writeFileSync(join(data, "extensions", "mine.ts"), "export default () => [];\n");
    await app.close();
    app = await openNew(data);

    try {
        assert.ok(!enabled(app).includes("mine.ts"), "a drop-in stays off");
        await app.setExtensionEnabled(owner(app), "customization.ts", false);
        await app.close();
        app = await openNew(data);
        assert.deepEqual(enabled(app), [
            "prompt.ts",
            "pocket-home.ts",
            "pocket-navigation.ts",
            "pocket-workspace.ts",
            "pocket-topbar.ts",
            "pocket-sessions.ts",
            "pocket-transcript.ts",
            "pocket-composer.ts",
            "pocket-artifact-views.ts",
            "pocket-widget-views.ts",
            "pocket-files.ts",
            "pocket-session-menu.ts",
            "pocket-diff-fences.ts",
            "pocket-running.ts",
            "pocket-peeks.ts",
            "pocket-progress.ts",
            "pocket-automations.ts",
            "claude-code.ts",
            "updates.ts",
        ]);
        assert.deepEqual(saved(data).disabledExtensions, ["customization.ts"]);
    } finally {
        await app.close();
    }
});

test("profiles from before the walkthrough keep their features, and it never opens by itself", async () => {
    // With no choices at all, as before 0.31.0, and with some.
    for (const [index, choices] of [
        {},
        { enabledExtensions: ["guard.ts"], disabledExtensions: ["memory.ts"] },
    ].entries()) {
        const data = join(root, `old-${index}`);

        await oldProfile(data);
        const { enabledExtensions: _seeds, ...config } = saved(data);
        const text = JSON.stringify({ ...config, ...choices });

        writeFileSync(join(data, "config.json"), text);
        const app = await openApp(scriptedModel(), data);

        try {
            const on = enabled(app);

            for (const file of ["subagents.ts", "browser.ts", "pip.ts", "updates.ts"]) {
                assert.ok(on.includes(file), `${file} is on without a choice`);
            }

            for (const file of ["agent-teams.ts", "pocket-relay.ts", "hush.ts"]) {
                assert.ok(!on.includes(file), `${file} is off without a choice`);
            }

            assert.equal(on.includes("guard.ts"), index === 1);
            assert.equal(on.includes("memory.ts"), index === 0);
            assert.ok(!("onboarding" in (await serverState(app))));
            assert.equal(readFileSync(join(data, "config.json"), "utf8"), text, "no migration");
        } finally {
            await app.close();
        }
    }
});

test("a built-in module that a later version adds is off in a new profile, and on in an old one", async () => {
    const builtIn = join(root, "later-built-in");

    mkdirSync(builtIn);
    writeFileSync(join(builtIn, "later.ts"), 'export default () => ({ name: "later" });\n');

    const loaderOf = (config: ConfigStore) =>
        new ExtensionLoader(createRegistry(), {} as PocketHost, { builtIn }, (file) =>
            config.extensionChoice(file),
        );
    const fresh = new ConfigStore(join(root, "later-new"));

    await oldProfile(join(root, "later-old"));
    assert.equal(loaderOf(fresh).enabled("later.ts"), false);
    assert.equal(
        loaderOf(new ConfigStore(join(root, "later-old"))).enabled("later.ts"),
        true,
        "an old profile takes the module's own default",
    );
    fresh.setExtensionEnabled("later.ts", true);
    assert.equal(loaderOf(new ConfigStore(join(root, "later-new"))).enabled("later.ts"), true);
});

test("a damaged config.json names the file, and nothing of what it has", () => {
    const { file, ownerToken } = new ConfigStore(join(root, "damaged"));
    const text = readFileSync(file, "utf8");

    for (const damaged of ["", ownerToken, text.slice(0, -4), text.replace(":", ownerToken)]) {
        writeFileSync(file, damaged);
        assert.throws(
            () => new ConfigStore(join(root, "damaged")),
            (error: Error) =>
                error.message === `${file} is damaged: it is not valid JSON.` &&
                !("cause" in error),
        );
        assert.equal(readFileSync(file, "utf8"), damaged);
    }
});

test("only the owner sees and finishes the walkthrough, and it closes in all of their tabs", async (t) => {
    const data = join(root, "route");
    let app = await openNew(data);

    t.after(() => app.close());
    const guest = app.config.addUser("Guest", "guest");
    const viewer = app.config.addUser("Viewer", "viewer");
    const others = [guest, viewer].map(({ token }) => app.config.userByToken(token)!);
    const call = await serve(t, app);

    for (const user of others) {
        assert.ok(!("onboarding" in (await serverState(app, user))), user.role);
    }

    for (const { token } of [guest, viewer]) {
        assert.equal((await call("onboarding", { status: "done" }, token)).status, 403);
    }

    assert.equal((await call("onboarding", { status: "done" }, null)).status, 401);

    for (const body of [{}, { status: "pending" }, { status: true }, []]) {
        assert.equal((await call("onboarding", body)).status, 400, JSON.stringify(body));
    }

    assert.equal(saved(data).onboarding, "pending", "nothing refused was saved");

    const tabs = [owner(app), owner(app), ...others].map((user) => fakeTab(undefined, user));

    for (const tab of tabs) {
        await app.attach(tab.client);
    }

    // Twice: the second changes nothing.
    for (let times = 0; times < 2; times++) {
        const answer = await call("onboarding", { status: "done" });

        assert.equal(answer.status, 200);
        assert.deepEqual(JSON.parse(answer.text), { onboarding: "done" });
    }

    for (const { last } of tabs.slice(0, 2)) {
        assert.equal((last("hello")?.server as { onboarding?: string }).onboarding, "done");
    }

    for (const { events } of tabs.slice(2)) {
        for (const { event, data } of events) {
            assert.ok(event !== "hello" || !("onboarding" in (data.server as object)));
        }
    }

    assert.equal(saved(data).onboarding, "done");

    for (const tab of tabs) {
        app.detach(tab.client);
    }

    await app.close();
    app = await openNew(data);
    assert.equal((await serverState(app)).onboarding, "done");
    assert.deepEqual(
        enabled(app),
        [
            "prompt.ts",
            "pocket-home.ts",
            "pocket-navigation.ts",
            "pocket-workspace.ts",
            "pocket-topbar.ts",
            "pocket-sessions.ts",
            "pocket-transcript.ts",
            "pocket-composer.ts",
            "pocket-artifact-views.ts",
            "pocket-widget-views.ts",
            "pocket-files.ts",
            "pocket-session-menu.ts",
            "pocket-diff-fences.ts",
            "pocket-running.ts",
            "pocket-peeks.ts",
            "pocket-progress.ts",
            "pocket-automations.ts",
            "claude-code.ts",
            "customization.ts",
            "updates.ts",
        ],
        "finishing turns nothing on",
    );
});

test("a choice that cannot be saved is not made, and trying again makes it", async (t) => {
    const data = join(root, "full");
    const app = await openNew(data);

    t.after(() => app.close());
    const errors = t.mock.method(console, "error", () => {});
    const call = await serve(t, app);
    // What a full disk does: the new file cannot be written.
    const blocked = join(data, `config.json.${process.pid}.tmp`);

    mkdirSync(blocked);
    assert.equal((await call("onboarding", { status: "done" })).status, 500);
    assert.equal((await call("extensions/memory.ts", { enabled: true })).status, 500);
    assert.ok(errors.mock.callCount() > 0);
    assert.equal((await serverState(app)).onboarding, "pending");
    assert.deepEqual(enabled(app), [
        "prompt.ts",
        "pocket-home.ts",
        "pocket-navigation.ts",
        "pocket-workspace.ts",
        "pocket-topbar.ts",
        "pocket-sessions.ts",
        "pocket-transcript.ts",
        "pocket-composer.ts",
        "pocket-artifact-views.ts",
        "pocket-widget-views.ts",
        "pocket-files.ts",
        "pocket-session-menu.ts",
        "pocket-diff-fences.ts",
        "pocket-running.ts",
        "pocket-peeks.ts",
        "pocket-progress.ts",
        "pocket-automations.ts",
        "claude-code.ts",
        "customization.ts",
        "updates.ts",
    ]);

    rmSync(blocked, { recursive: true });

    // Nor is it in the file when a later step of the save fails.
    const chmod = t.mock.method(fs, "chmodSync", () => {
        throw new Error("EPERM");
    });

    syncBuiltinESMExports();

    try {
        assert.equal((await call("onboarding", { status: "done" })).status, 500);
        assert.equal(chmod.mock.callCount(), 1);
        assert.equal(saved(data).onboarding, "pending");
        assert.equal((await serverState(app)).onboarding, "pending");
    } finally {
        chmod.mock.restore();
        syncBuiltinESMExports();
    }

    assert.equal((await call("onboarding", { status: "done" })).status, 200);
    assert.equal((await call("extensions/memory.ts", { enabled: true })).status, 200);
    assert.equal(saved(data).onboarding, "done");
    assert.deepEqual(saved(data).enabledExtensions, ["memory.ts", "updates.ts"]);
});

test("the owner's tabs have every choice, and others only those with saved work", async () => {
    const app = await openNew(join(root, "choices"));

    try {
        const { id } = app.config.addUser("Guest", "guest").user;

        app.config.setExtensionEnabled("things.ts", false);
        app.config.setExtensionEnabled("a-private-drop-in.ts", false);
        app.config.setExtensionEnabled("another.ts", true);
        assert.deepEqual((await serverState(app)).choices, {
            on: ["another.ts", "updates.ts"],
            off: ["a-private-drop-in.ts", "things.ts"],
        });
        assert.deepEqual((await serverState(app, app.config.userById(id)!)).choices, {
            off: ["things.ts"],
        });
    } finally {
        await app.close();
    }
});

test("with every feature off, a message gets its answer and no request fails in the server", async (t) => {
    const app = await openNew(join(root, "all-off"));
    const errors = t.mock.method(console, "error", () => {});

    t.after(() => app.close());
    const call = await serve(t, app);

    // The one feature that a new profile has on, next to updates.
    await app.setExtensionEnabled(owner(app), "customization.ts", false);
    const id = await newSession(app);
    const { tools } = await (await app.conversation(id)).agent(context);

    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["bash", "edit", "read", "write"]);
    await say(app, id, "Hello");
    assert.match((await modelTexts(app, id)).join("\n"), /echo: .*Hello/s);

    for (const path of [
        "me",
        "users",
        "folder-favorites",
        "extensions",
        "subagents",
        "hooks",
        "running",
        "running/board",
        "usage",
        "spend",
        "sessions",
        "artifacts",
        "things",
        "themes",
        "theme",
        "pi-sessions",
        "classifier-models",
        "classifier/local",
        "providers",
        "custom-providers",
        ...[
            "history",
            "messages",
            "changes",
            "files",
            "prompts",
            "shares",
            "trust",
            "background",
            "background/jobs",
            "memory",
            "export",
        ].map((each) => `c/${id}/${each}`),
    ]) {
        const { status, text } = await call(path);

        assert.equal(status, 200, `${path}: ${text.slice(0, 200)}`);
    }

    // What needs a module that is off is refused, in words.
    for (const [path, body] of [
        [`c/${id}/plan`, { on: true }],
        [`c/${id}/goal`, { command: "true" }],
        [`c/${id}/schedules`, { when: "in 1h", text: "Later" }],
        [`c/${id}/watch`, { pr: "1" }],
        ["hooks", { target: Number(id), name: "Build" }],
        ["pip", { connection: "none", on: true }],
        ["pip/ask", { text: "Hello", requestId: crypto.randomUUID() }],
    ] as const) {
        const { status, text } = await call(path, body);

        assert.equal(status, 409, `${path}: ${text}`);
        assert.match(text, /turned off in Extensions/, path);
    }

    // What core does without modules.
    for (const [path, body] of [
        [`c/${id}/instructions`, { text: "Be brief" }],
        [`c/${id}/chat`, { text: "Hi all", requestId: crypto.randomUUID() }],
        [`c/${id}/shell`, { command: "true", requestId: crypto.randomUUID() }],
        [`c/${id}/fork`, {}],
        [`c/${id}/compact`, {}],
        [`c/${id}/reset`, {}],
        [`sessions/${id}`, { archived: true }],
    ] as const) {
        const { status, text } = await call(path, body);

        assert.equal(status, 200, `${path}: ${text}`);
    }

    assert.deepEqual(
        errors.mock.calls.map((each) => each.arguments),
        [],
    );
});
