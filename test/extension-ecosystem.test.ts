// Events, services, and settings for extensions (since 0.22.0): `host.on` hears sessions, messages, and runs; one
// module's service (`web.provide`) is used by another (`web.use`) and follows it as it goes and comes back; and a
// module's settings (`web.settings`) are kept by core, set by the owner alone, read by the module, and never give a
// secret to a browser.
import {
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ConfigStore } from "../src/server/config.ts";
import { checkSettings } from "../src/server/extension-settings.ts";
import { createHandler } from "../src/server/http.ts";

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");
let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
const tokens: Record<string, string> = {};
const PEOPLE = ["owner", "guest", "viewer", "limited"] as const;
/** Modules by who loads their screen, what they say of their settings, and who reads those then. */
const SCREENS = [
    ["view-plain", "view", undefined, ["owner", "guest", "viewer"]],
    ["view-owner", "view", "owner", ["owner"]],
    ["view-steer", "view", "steer", ["owner", "guest"]],
    ["steer-view", "steer", "view", ["owner", "guest"]],
    ["owner-view", "owner", "view", ["owner"]],
] as const;

const module = (name: string, body: string) =>
    writeFileSync(join(dropIns, `${name}.ts`), `/** ${name}: for tests. */\n${body}`);

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    module(
        "watcher",
        `export default (host, web) => {
    const seen = [];

    for (const event of ["session.created", "session.renamed", "session.archived", "message.sent", "run.started", "run.ended"]) {
        web.onDispose(host.on(event, (data) => { seen.push({ event, ...data }); }));
    }

    // A listener that throws hurts no one.
    web.onDispose(host.on("message.sent", () => { throw new Error("listener boom"); }));
    web.route("GET", "seen", () => seen);
};
`,
    );
    module(
        "provider",
        `export default (_host, web) => {
    web.provide({ greet: (name) => "hello " + String(name) });
};
`,
    );
    module(
        "consumer",
        `export default (_host, web) => {
    let heard = 0;

    web.onService("provider", () => { heard++; });
    web.route("GET", "call", () => {
        const service = web.use("provider");

        return { said: typeof service?.greet === "function" ? service.greet("Tevis") : null, heard };
    });
};
`,
    );
    module(
        "configured",
        `export default (_host, web) => {
    let changes = 0;

    web.settings([
        { name: "every", label: "Every (minutes)", type: "number", default: 15, min: 1, max: 60 },
        { name: "loud", label: "Loud", type: "boolean", default: false },
        { name: "region", label: "Region", type: "choice", default: "eu", choices: [{ value: "eu", label: "Europe" }, { value: "us", label: "United States" }] },
        { name: "apiKey", label: "API key", type: "text", secret: true },
        { name: "token", label: "Token", type: "text", secret: true, default: "env-secret-default" },
    ]);
    web.onSettings(() => { changes++; });
    web.preferences([
        { name: "loud", label: "My sound", type: "boolean", default: true },
        { name: "size", label: "Size", type: "number", min: 1, max: 20, default: 3 },
        { name: "title", label: "Title", type: "text" },
        { name: "order", label: "Order", type: "choice", choices: [{ value: "a", label: "A" }] },
    ]);
    web.client("configured.js", { access: "view" });
    web.route("GET", "values", () => ({
        every: web.setting("every"),
        loud: web.setting("loud"),
        region: web.setting("region"),
        apiKey: web.setting("apiKey") ?? null,
        changes,
    }));
};
`,
    );
    writeFileSync(join(dropIns, "configured.js"), "export default () => {};\n");

    // One screen for each audience, and settings kept to an audience of their own.
    for (const [name, client, settings] of SCREENS) {
        module(
            name,
            `export default (_host, web) => {
    web.settings([
        { name: "model", label: "Model", type: "text", default: "" },
        { name: "key", label: "Key", type: "text", secret: true },
    ]${settings === undefined ? "" : `, { access: "${settings}" }`});
    web.client("configured.js", { access: "${client}" });
};
`,
        );
    }

    module(
        "misnamed-audience",
        `export default (_host, web) => {
    web.settings([{ name: "a", label: "A", type: "boolean" }], { access: "everyone" });
};
`,
    );
    module(
        "broken",
        `export default (_host, web) => {
    web.settings([
        { name: "a", label: "A", type: "boolean" },
        { name: "a", label: "Again", type: "boolean" },
    ]);
};
`,
    );

    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    tokens.owner = app.config.ownerToken;
    tokens.guest = app.config.addUser("Gus", "guest").token;
    tokens.viewer = app.config.addUser("Vic", "viewer").token;
    tokens.limited = app.config.addUser("Lee", "guest", ["1"]).token;

    for (const file of ["watcher.ts", "provider.ts", "consumer.ts", "configured.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

async function call(path: string, who = "owner", body?: unknown, method?: string) {
    const response = await fetch(`${base}${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            authorization: `Bearer ${tokens[who]}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

test("host.on hears sessions made, renamed, and archived, messages, and runs", async () => {
    const id = await newSession(app);

    await say(app, id, "hello there");
    await app.commands.updateSession(id, owner(app), { title: "Renamed" });
    await app.commands.updateSession(id, owner(app), { archived: true });

    const seen = async () =>
        ((await call("/api/x/watcher/seen")).data as unknown as Record<string, unknown>[]).filter(
            (each) => each.conversationId === Number(id),
        );

    await until(
        async () => (await seen()).some((each) => each.event === "session.archived"),
        "the events",
    );

    const events = await seen();
    const names = events.map((each) => String(each.event));

    // The first message gives the session its title, then the rename.
    assert.deepEqual(
        names.filter((name) => name.startsWith("session.")),
        ["session.created", "session.renamed", "session.renamed", "session.archived"],
    );
    assert.ok(names.includes("run.started") && names.includes("run.ended"));

    const sent = events.find((each) => each.event === "message.sent")!;

    assert.equal(sent.by, owner(app).id);
    assert.equal(sent.text, "hello there");
    assert.equal(events.find((each) => each.event === "run.ended")!.session, Number(id));
    assert.deepEqual(
        events.filter((each) => each.event === "session.renamed").map((each) => each.title),
        ["hello there", "Renamed"],
    );
    assert.equal(events.find((each) => each.event === "session.archived")!.archived, true);
});

test("a message sent again with the same request is one message, and one event", async () => {
    const id = await newSession(app);
    const requestId = crypto.randomUUID();

    await app.commands.submit(id, owner(app), { text: "only once", requestId });
    await app.commands.submit(id, owner(app), { text: "a retry with other words", requestId });
    await Promise.all([
        app.commands.submit(id, owner(app), { text: "twice at once", requestId: "same-moment" }),
        app.commands.submit(id, owner(app), { text: "twice at once", requestId: "same-moment" }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const sent = ((await call("/api/x/watcher/seen")).data as unknown as Record<string, unknown>[])
        .filter((each) => each.event === "message.sent" && each.conversationId === Number(id))
        .map((each) => each.text);

    assert.deepEqual(sent, ["only once", "twice at once"]);
});

test("settings that nothing could fill are a mistake, and a secret is text only", () => {
    const number = { name: "every", label: "Every", type: "number" };

    assert.throws(() => checkSettings([{ ...number, min: 5, max: 1 }]), /min is more than its max/);
    assert.throws(() => checkSettings([{ ...number, min: 1, max: 5, default: 9 }]), /outside/);
    assert.throws(() => checkSettings([{ ...number, secret: true }]), /secret only as text/);
    assert.throws(
        () => checkSettings([{ name: "on", label: "On", type: "boolean", secret: true }]),
        /secret only as text/,
    );
    assert.equal(checkSettings([{ ...number, min: 1, max: 5, default: 5 }]).length, 1);
});

test("an unknown event, or a listener that is not a function, throws", () => {
    assert.throws(() => app.events.on("session.exploded" as never, () => {}), /no event/);
    assert.throws(() => app.events.on("run.ended", null as never), /a function/);
});

test("one module uses another's service, and follows it as it goes and comes back", async () => {
    const first = (await call("/api/x/consumer/call")).data;

    assert.equal(first.said, "hello Tevis");

    await app.setExtensionEnabled(owner(app), "provider.ts", false);

    const gone = (await call("/api/x/consumer/call")).data;

    assert.equal(gone.said, null);
    assert.ok((gone.heard as number) > (first.heard as number), "it heard the service go");

    await app.setExtensionEnabled(owner(app), "provider.ts", true);
    assert.equal((await call("/api/x/consumer/call")).data.said, "hello Tevis");
});

test("settings: core keeps the owner's values, the module reads them, and secrets stay on the server", async () => {
    const values = async () => (await call("/api/x/configured/values")).data;

    assert.deepEqual(await values(), {
        every: 15,
        loud: false,
        region: "eu",
        apiKey: null,
        changes: 0,
    });

    // Only the owner changes them, each to a value that fits.
    assert.equal(
        (await call("/api/extension-settings/configured", "guest", { every: 5 }, "PUT")).status,
        403,
    );

    for (const bad of [
        { every: 0 },
        { every: "5" },
        { region: "mars" },
        { nope: 1 },
        { loud: "yes" },
    ]) {
        assert.equal(
            (await call("/api/extension-settings/configured", "owner", bad, "PUT")).status,
            400,
            JSON.stringify(bad),
        );
    }

    const saved = await call(
        "/api/extension-settings/configured",
        "owner",
        { every: 5, loud: true, region: "us", apiKey: "sk-very-secret" },
        "PUT",
    );

    assert.equal(saved.status, 200);
    assert.doesNotMatch(JSON.stringify(saved.data), /sk-very-secret/);
    assert.ok((saved.data.set as string[]).includes("apiKey"));
    assert.deepEqual(await values(), {
        every: 5,
        loud: true,
        region: "us",
        apiKey: "sk-very-secret",
        changes: 1,
    });
    assert.equal(app.config.extensionSettings("configured").every, 5);

    // A viewer, whom its browser module is for, reads them without the secret, or a secret's default.
    const read = await call("/api/extension-settings/configured", "viewer");

    assert.equal(read.status, 200);
    assert.equal((read.data.values as Record<string, unknown>).every, 5);
    assert.doesNotMatch(JSON.stringify(read.data), /sk-very-secret|env-secret-default/);
    assert.doesNotMatch(
        JSON.stringify((await call("/api/extension-settings/configured", "owner")).data),
        /sk-very-secret|env-secret-default/,
    );

    // Null puts the default back.
    await call("/api/extension-settings/configured", "owner", { every: null, apiKey: null }, "PUT");
    assert.equal((await values()).every, 15);
    assert.equal((await values()).apiKey, null);

    // A module that declares none has none here.
    assert.equal((await call("/api/extension-settings/consumer", "owner")).status, 404);
});

/** Whose tab hears that the settings of `module` changed, while `act` runs. */
async function heard(module: string, act: () => Promise<unknown>) {
    const got: string[] = [];
    const tabs = PEOPLE.map((who) => ({
        user: app.config.userByToken(tokens[who]!)!,
        connectionId: who,
        send: (event: string, data: unknown) => {
            const sent = data as { module?: string; event?: string };

            if (event === "ext" && sent.module === module && sent.event === "pocket:settings") {
                got.push(who);
            }
        },
    }));

    for (const tab of tabs) {
        await app.attach(tab as never);
    }

    try {
        await act();
    } finally {
        for (const tab of tabs) {
            await app.detach(tab as never);
        }
    }

    return got;
}

test("a module can keep its settings to fewer people than load its screen, never open them to more", async () => {
    for (const [name, client, , readers] of SCREENS) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);

        const at = `/api/extension-settings/${name}`;
        const loads = {
            owner: ["owner"],
            steer: ["owner", "guest"],
            view: ["owner", "guest", "viewer"],
        };

        for (const who of PEOPLE) {
            const person = app.config.userByToken(tokens[who]!)!;

            assert.equal(
                app.webs.clients(person).some((each) => each.module === name),
                loads[client].includes(who),
                `${who} loads the screen of ${name}`,
            );
            assert.equal(
                (await call(at, who)).status,
                (readers as readonly string[]).includes(who) ? 200 : 404,
                `${who} reads the settings of ${name}`,
            );

            if (who !== "owner") {
                assert.equal((await call(at, who, { model: "theirs" }, "PUT")).status, 403);
            }
        }

        assert.deepEqual(
            await heard(name, () => call(at, "owner", { model: "x", key: "sk-hidden" }, "PUT")),
            readers,
            `who hears that the settings of ${name} changed`,
        );
        assert.doesNotMatch(JSON.stringify((await call(at)).data), /sk-hidden/);
        await app.setExtensionEnabled(owner(app), `${name}.ts`, false);
    }

    await assert.rejects(
        app.setExtensionEnabled(owner(app), "misnamed-audience.ts", true),
        /access is "owner", "steer", or "view"/,
    );
});

test("Browser's settings are the owner's, to read, to change, and to hear of", async () => {
    const at = "/api/extension-settings/browser";

    await app.setExtensionEnabled(owner(app), "browser.ts", true);

    for (const who of PEOPLE) {
        const person = app.config.userByToken(tokens[who]!)!;
        const screen = app.webs.clients(person).find((each) => each.module === "browser");

        assert.equal(screen?.shipped, true, `${who} loads the shipped screen`);
        assert.equal((await call(at, who)).status, who === "owner" ? 200 : 404, who);

        if (who !== "owner") {
            assert.equal((await call(at, who, { triageScreenshots: true }, "PUT")).status, 403);
        }
    }

    assert.deepEqual(
        await heard("browser", () => call(at, "owner", { triageScreenshots: true }, "PUT")),
        ["owner"],
    );
    assert.equal(app.config.extensionSettings("browser").triageScreenshots, true);
    await app.setExtensionEnabled(owner(app), "browser.ts", false);
});

test("no shipped module's settings open to more people than are written down here", async () => {
    const open: Record<string, string> = {};

    for (const { file, enabled, source } of app.loader.list()) {
        if (source !== "built-in") {
            continue;
        }

        if (!enabled) {
            await app.setExtensionEnabled(owner(app), file, true);
        }

        const name = file.replace(/\.ts$/, "");
        const access = app.webs.settingsAccess(name);

        if (app.webs.settingsOf(name) !== undefined && access !== undefined && access !== "owner") {
            open[name] = access;
        }

        if (!enabled) {
            await app.setExtensionEnabled(owner(app), file, false);
        }
    }

    assert.deepEqual(open, { "agent-teams": "view", hush: "steer" });
});

test("personal fields require a client, reject secrets and are declared only once", () => {
    const { part, web } = app.webs.stage("bad-prefs.ts", dropIns, "Bad");
    const field = { name: "text", type: "text", label: "Text" } as const;

    try {
        assert.throws(
            () => web.preferences([{ ...field, secret: true } as never]),
            /cannot be secret/,
        );
        assert.throws(() => web.preferences([{ ...field, default: "z".repeat(4097) }]), /4096/);
        assert.throws(() => web.preferences([field, field]), /same name/);
        web.preferences([field]);
        assert.throws(() => web.preferences([field]), /once/);
        assert.throws(() => app.webs.check(part), /web.client/);
        assert.throws(() => web.setting("text"), /not one of/);
    } finally {
        app.webs.discard(part);
    }
});

test("preferences: a reload rechecks client access, fields and defaults; off means no API", async () => {
    const path = "/api/extension-preferences/restricted";

    const install = (access: "owner" | "steer", max: number) => {
        const { part, web } = app.webs.stage("restricted.ts", dropIns, "Restricted");

        web.client("configured.js", { access });
        web.preferences([{ name: "n", label: "N", type: "number", default: 1, max }]);
        app.webs.check(part);
        app.webs.commit(part);
    };

    try {
        install("steer", 10);
        assert.equal((await call(path, "guest", { n: 9 }, "PUT")).status, 200);
        assert.equal((await call(path, "viewer")).status, 404);
        assert.equal((await call(path, "viewer", { n: 1 }, "PUT")).status, 404);
        install("owner", 10);
        assert.equal((await call(path, "guest")).status, 404);
        assert.equal((await call(path, "guest", { n: null }, "PUT")).status, 404);
        assert.deepEqual((await call(path, "owner")).data.values, { n: 1 });
        install("steer", 5);
        assert.deepEqual((await call(path, "guest")).data.values, { n: 1 });
        install("steer", 10);
        assert.deepEqual((await call(path, "guest")).data.values, { n: 9 });
    } finally {
        app.webs.remove("restricted.ts");
    }

    assert.equal((await call(path, "owner")).status, 404);
    assert.equal((await call(path, "guest", { n: 2 }, "PUT")).status, 404);
});

test("a person's preference storage is bounded across modules", async () => {
    const fields = Array.from({ length: 6 }, (_, index) => ({
        type: "text" as const,
        name: `field${index}`,
        label: "Title",
    }));
    const patch = Object.fromEntries(fields.map(({ name }) => [name, "書".repeat(4096)]));
    const modules = ["large-a", "large-b"];

    try {
        for (const name of modules) {
            const { part, web } = app.webs.stage(`${name}.ts`, dropIns, name);

            web.client("configured.js", { access: "view" });
            web.preferences(fields);
            app.webs.check(part);
            app.webs.commit(part);
        }

        const a = "/api/extension-preferences/large-a";
        const b = "/api/extension-preferences/large-b";

        assert.equal((await call(a, "guest", patch, "PUT")).status, 200);
        assert.equal((await call(b, "guest", patch, "PUT")).status, 413);
        assert.deepEqual((await call(b, "guest")).data.set, []);
        assert.deepEqual((await call(a, "guest")).data.values, patch);
    } finally {
        for (const name of modules) {
            app.webs.remove(`${name}.ts`);
        }
    }
});

const personal = "/api/extension-preferences/configured";

test("preferences: access follows the browser module and a bad patch changes nothing", async () => {
    const person = app.config.userByToken(tokens.limited!)!;

    assert.equal((await call(personal, "limited")).status, 404);
    assert.equal((await call(personal, "limited", { size: 4 }, "PUT")).status, 404);
    assert.equal((await call("/api/extension-preferences/consumer")).status, 404);
    assert.equal((await call(personal, "signed-out")).status, 401);
    assert.equal(
        app.webs.clients(person).some((each) => each.module === "configured"),
        false,
    );
    assert.equal(
        (await call("/api/extension-settings/configured", "viewer", { loud: false }, "PUT")).status,
        403,
    );

    for (const change of [
        { size: 4, apiKey: "not personal" },
        { size: 21 },
        { size: "2" },
        { title: "a".repeat(4097) },
        { order: "b" },
        { loud: 0 },
        { user: owner(app).id },
        { constructor: null },
    ]) {
        assert.equal((await call(personal, "viewer", change, "PUT")).status, 400);
    }

    const noHeader = await fetch(`${base}${personal}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokens.viewer}` },
        body: JSON.stringify({ size: 5 }),
    });

    assert.equal(noHeader.status, 403);
    const read = await call(personal, "viewer");

    assert.deepEqual(read.data.set, []);
    assert.deepEqual(read.data.values, { size: 3, title: null, loud: true, order: null });
    assert.doesNotMatch(JSON.stringify(read.data), /apiKey|token|env-secret-default/);
});

test("preferences: only the same person's tabs hear a save, and reset restores defaults", async () => {
    const person = app.config.userByToken(tokens.viewer!)!;
    const tabs = [person, person, owner(app)].map((user) => fakeTab(undefined, user));
    const ownerValues = (await call("/api/x/configured/values")).data;
    const messages = () =>
        tabs.map(({ events }) => events.filter((e) => e.event === "ext").map((e) => e.data));
    const change = { module: "configured", event: "pocket:preferences", data: null };

    for (const tab of tabs) {
        await app.attach(tab.client);
    }

    try {
        assert.equal(
            app.webs.clients(person).find((each) => each.module === "configured")?.preferences,
            true,
        );
        const values = { title: "Only Vic", size: 9, loud: false, order: "a" };
        const saved = await call(personal, "viewer", values, "PUT");

        assert.equal(saved.status, 200);
        assert.deepEqual(saved.data.values, values);
        assert.deepEqual(messages(), [[change], [change], []]);
        assert.deepEqual((await call(personal, "viewer")).data.values, values);
        assert.deepEqual((await call(personal, "guest")).data.set, []);
        assert.deepEqual((await call(personal, "owner")).data.set, []);
        assert.deepEqual((await call("/api/x/configured/values")).data, ownerValues);
        assert.doesNotMatch(JSON.stringify((await call("/api/me", "owner")).data), /Only Vic/);
        assert.deepEqual(
            new ConfigStore(dataDir).userById(person.id)?.extensionPreferences?.configured,
            values,
        );

        await call(personal, "viewer", values, "PUT");
        assert.deepEqual(messages(), [[change], [change], []], "a no-op sends nothing");
        const reset = await call(personal, "viewer", { size: null }, "PUT");

        assert.deepEqual(reset.data.values, { ...values, size: 3 });
        assert.deepEqual(messages(), [[change, change], [change, change], []]);
        const cleared = await call(
            personal,
            "viewer",
            { title: null, order: null, loud: null },
            "PUT",
        );

        assert.deepEqual(cleared.data.set, []);
        assert.equal(new ConfigStore(dataDir).userById(person.id)?.extensionPreferences, undefined);
    } finally {
        for (const tab of tabs) {
            app.detach(tab.client);
        }
    }
});

test("a module whose settings are wrong does not load, and says why", async () => {
    await assert.rejects(
        app.setExtensionEnabled(owner(app), "broken.ts", true),
        /two settings have the same name/,
    );
});
