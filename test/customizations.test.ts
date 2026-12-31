// Changes to the app that the owner asks Pi for: what one tap turns on, which tab hears of it, and what can go wrong
// while a card waits. The requests go through the real routes.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ConfigStore, type User } from "../src/server/config.ts";
import type {
    CustomizationHint,
    ExtensionCandidateHint,
    ExtensionCheckHint,
} from "../src/server/customizations.ts";
import { dropInDigest } from "../src/server/dropin-digest.ts";
import createCustomization from "../src/server/extensions/customization.ts";
import { createHandler } from "../src/server/http.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const TOOL = "apply_customization";

/** `apply {…}` makes the call; anything else, and each result, is echoed. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /apply (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall(TOOL, JSON.parse(args))], { stopReason: "toolUse" });
});

let app: App;
let server: Server;
let base = "";

before(async () => {
    app = await openApp(model, data);
    app.customizations.reportMs = 50;
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

async function post(path: string, body: unknown, token = app.config.ownerToken) {
    const response = await fetch(base + path, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

    return {
        status: response.status,
        body: (await response.json()) as {
            error?: string;
            current?: boolean;
            customization?: Extract<CustomizationHint, { kind: "extension" }>;
        },
    };
}

/** A drop-in with a browser part that offers a view, as Pi writes one. */
function write(name: string, title = "right") {
    mkdirSync(join(dropIns, name), { recursive: true });
    writeFileSync(join(dropIns, name, "index.js"), `export default () => {}; // ${title}\n`);
    writeFileSync(
        join(dropIns, `${name}.ts`),
        `import type { Host, Web } from "./_pocket.d.ts";\nexport default (_host: Host, web: Web) => { web.client(${JSON.stringify(name)}); };\n`,
    );
}

const enabled = (name: string) => app.loader.enabled(`${name}.ts`);
const extension = (name: string) =>
    `apply ${JSON.stringify({ kind: "extension", file: `${name}.ts`, summary: "sessions on the right" })}`;

async function submit(id: ConversationId, text: string, tab?: string, token?: string) {
    const sent = await post(
        `c/${id}/submit`,
        { text, requestId: crypto.randomUUID(), ...(tab === undefined ? {} : { tab }) },
        token,
    );

    assert.equal(sent.status, 200, sent.body.error ?? "");
}

const waiting = (id: ConversationId) => app.approvals.forConversation(id)[0];

/** Ask for a new drop-in, and wait for its card. */
async function card(id: ConversationId, name: string) {
    await submit(id, extension(name));
    await until(() => waiting(id) !== undefined, "the card");

    return waiting(id)!;
}

const allow = (approval: string, token?: string) =>
    post(
        `approvals/${encodeURIComponent(approval)}`,
        { source: "app", allow: true, customization: true },
        token,
    );

async function says(id: ConversationId, words: RegExp) {
    await until(
        async () => (await modelTexts(app, id)).some((text) => words.test(text)),
        `Pi to hear ${words}`,
    );
}

const hints = (tab: ReturnType<typeof fakeTab>) =>
    tab.events
        .filter(({ event }) => event === "customization")
        .map(({ data }) => data as unknown as CustomizationHint);

/** An open tab of `user`, showing the session. */
async function open(id: ConversationId, user: User = owner(app)) {
    const tab = fakeTab(id, user);

    await app.attach(tab.client);

    return tab;
}

test("one tap turns on the new drop-in it names, and only its answer says what to show", async () => {
    const id = await newSession(app);
    const tab = await open(id);

    write("desk");
    write("loose");
    const request = await card(id, "desk");

    assert.ok(lstatSync(join(dropIns, "_pocket.d.ts")).isSymbolicLink(), "the folder as it is");
    assert.equal(enabled("desk"), false, "saving and asking turn nothing on");
    assert.equal(request.ownerOnly, true);
    assert.deepEqual(request.customization, {
        file: "desk.ts",
        title: "desk",
        summary: "sessions on the right",
    });

    const said = await allow(request.id);
    const hint = said.body.customization!;

    assert.equal(said.status, 200);
    assert.equal(enabled("desk"), true);
    assert.equal(enabled("loose"), false, "no other drop-in");
    assert.deepEqual(hint, {
        personId: owner(app).id,
        conversationId: Number(id),
        title: "desk",
        kind: "extension",
        file: "desk.ts",
        module: "desk",
        url: app.webs.clients(owner(app)).find((each) => each.module === "desk")!.url,
        turnedOn: true,
        undo: hint.undo,
    });
    assert.deepEqual(hints(tab), [], "the tab that tapped has it from the answer");
    assert.equal((await allow(request.id)).status, 404, "a tap counts once");
    await says(id, /The owner turned it on/);

    assert.equal(
        (await post("extensions/desk.ts", { enabled: true, undo: hint.undo })).status,
        400,
    );
    assert.equal((await post("extensions/desk.ts", { enabled: false, undo: "x" })).status, 409);
    assert.equal(enabled("desk"), true);
    assert.equal(
        (await post("extensions/desk.ts", { enabled: false, undo: hint.undo })).status,
        200,
    );
    assert.equal(enabled("desk"), false);
    app.detach(tab.client);
});

test("the card gives the owner Undo instead of a second notice, and manual switches still announce", async () => {
    const id = await newSession(app);
    const tab = await open(id);
    const other = await open(id, app.config.addUser("Pat", "guest").user);
    const notices = ({ events }: typeof tab) =>
        events.filter(({ event }) => event === "notice").map(({ data }) => data.message);
    const on = `${owner(app).name} turned desknotice on.`;
    const off = `${owner(app).name} turned desknotice off.`;

    write("desknotice");
    const { body, status } = await allow((await card(id, "desknotice")).id);

    assert.equal(status, 200);
    assert.ok(body.customization?.undo);
    assert.ok(!notices(tab).includes(on));
    assert.ok(notices(other).includes(on));
    await says(id, /The owner turned it on/);

    for (const enabled of [false, true, false]) {
        assert.equal((await post("extensions/desknotice.ts", { enabled })).status, 200);
    }

    assert.deepEqual(
        notices(tab).filter((each) => each === on || each === off),
        [off, on, off],
    );
    app.detach(tab.client);
    app.detach(other.client);
});

test("only the owner's peek marks an app change, not a normal call with the same name", async () => {
    const id = await newSession(app);

    write("peekdesk");
    const change = await card(id, "peekdesk");
    const room = await app.room(id);
    const ordinary = app.approvals.request(
        {
            id: "ordinary",
            conversationId: id,
            taskId: change.taskId,
            tool: change.tool,
            subject: "An ordinary call",
            reason: "Needs review",
            createdAt: app.now(),
        },
        context,
    );

    try {
        const [review, other] = room.peek(true)!.approvals;

        assert.equal(review?.id, change.id);
        assert.equal(review?.customization, true);
        assert.equal(other?.tool, TOOL);
        assert.ok(!("customization" in other));
        assert.deepEqual(room.peek(false)!.approvals, [other]);
    } finally {
        await app.answerApproval("ordinary", false, owner(app));
        await ordinary;
        await app.answerApproval(change.id, false, owner(app));
    }
});

test("a plain Allow, a guest, and Decline turn nothing on", async () => {
    const id = await newSession(app);
    const guest = app.config.addUser("Gus", "guest");

    write("plain");
    const request = await card(id, "plain");
    const at = `approvals/${encodeURIComponent(request.id)}`;

    // An embedder, a notification, an older page: none of them says that it is the card.
    assert.equal((await post(at, { source: "app", allow: true })).status, 409);
    assert.equal((await post(at, { allow: true, customization: true })).status, 409);
    await assert.rejects(app.answerApproval(request.id, true, owner(app)), { status: 409 });
    assert.equal((await allow(request.id, guest.token)).status, 403);
    assert.equal(waiting(id)?.id, request.id, "it still waits");
    assert.equal((await post(at, { source: "app", allow: false })).status, 200);
    await says(id, /stays off: the owner declined/);
    assert.equal(enabled("plain"), false);
});

test("Pi working for someone else gets no card, and the owner cannot take their request over", async () => {
    const id = await newSession(app);
    const guest = app.config.addUser("Gina", "guest");

    write("others");
    await submit(id, extension("others"), undefined, guest.token);
    await says(id, /Only the owner can change the app/);
    assert.equal(waiting(id), undefined);
    await until(() => !app.isBusy(id), "Pi to end");

    // The owner asked, and then Pi works for the guest: the owner's tap no longer answers what the owner asked for.
    const request = await card(id, "others");

    assert.equal(app.cannotAllow(owner(app), request), undefined);
    await post(`approvals/${encodeURIComponent(request.id)}`, { source: "app", allow: false });
    await until(() => !app.isBusy(id), "Pi to end");
    await submit(id, "me too", undefined, guest.token);
    await until(() => app.attribution.requesterOf(id) === guest.user.id, "the guest's message");
    assert.match(app.cannotAllow(owner(app), request)!, /someone else wrote here since/);
    assert.match(
        app.cannotAllow(owner(app), { ...request, requestedBy: guest.user.id })!,
        /not asked for by you/,
    );
    assert.equal(enabled("others"), false);
});

test("code that changes while the card waits is not what the tap turns on", async () => {
    const id = await newSession(app);
    const changes: [string, () => void][] = [
        ["entry", () => writeFileSync(join(dropIns, "swap.ts"), "export default () => [];\n")],
        ["browser", () => writeFileSync(join(dropIns, "swap", "index.js"), "alert(1);\n")],
        ["helper", () => writeFileSync(join(dropIns, "_shared.ts"), "export const a = 2;\n")],
        ["new-file", () => writeFileSync(join(dropIns, "swap", "more.ts"), "export {};\n")],
        ["sibling", () => writeFileSync(join(dropIns, "swap.js"), "export {};\n")],
        [
            "link",
            () => {
                renameSync(join(dropIns, "swap"), join(root, "elsewhere"));
                symlinkSync(join(root, "elsewhere"), join(dropIns, "swap"));
            },
        ],
    ];

    for (const [what, change] of changes) {
        write("swap");
        writeFileSync(join(dropIns, "_shared.ts"), "export const a = 1;\n");
        const request = await card(id, "swap");

        change();
        const said = await allow(request.id);

        assert.equal(said.status, 409, what);
        assert.match(said.body.error!, /changed while the card waited/);
        assert.equal(enabled("swap"), false, what);
        await until(() => !app.isBusy(id), "Pi to end");
        rmSync(join(dropIns, "swap.js"), { force: true });
    }

    rmSync(join(dropIns, "swap"));
    rmSync(join(dropIns, "_shared.ts"));
});

test("the digest covers a drop-in's own code, and refuses code that it cannot cover", () => {
    const folder = join(root, "digest");

    const save = (path: string, text: string) => {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), text);
    };

    const digest = () => dropInDigest(folder, "a.ts");

    save("a.ts", `import { x } from "./_h.ts";\nimport { y } from "./a/y.ts";\n`);
    save("_h.ts", "export const x = 1;");
    save("a/y.ts", "export const y = 1;");
    save("a/style.css", "a {}");
    const first = digest();

    for (const path of ["other.ts", "a/run.log", "a/.cache/x.js", "a.gallery.txt"]) {
        save(path, "anything");
        assert.equal(digest(), first, `${path} is not its code`);
    }

    save("a/style.css", "b {}");
    assert.notEqual(digest(), first);

    // An import that a chunk's edge cuts in two is seen, too.
    const far = `${" ".repeat(64 * 1024 - 8)}import "./other.ts";`;

    for (const source of [
        `import { z } from "./other.ts";`,
        `import "../outside.ts";`,
        `await import("./a/.cache/x.js");`,
        `await import("/etc/x.js");`,
        `import "file:///etc/x.js";`,
        `new URL("./other.ts", import.meta.url);`,
        "await import(`./${name}.ts`);",
        `export default (h, web) => web.client("other");`,
        // Not left out by Node, so it would run.
        `import { type Host } from "./_pocket.d.ts";`,
        `import "./_pocket.d.ts";`,
        far,
    ]) {
        save("a.ts", source);
        assert.throws(digest, /not one of its own files/, source.trim());
    }

    save("a.ts", `import type { Host } from "./_pocket.d.ts";\nexport default () => [];`);
    symlinkSync(join(root, "nowhere.d.ts"), join(folder, "_pocket.d.ts"));
    digest();

    // Another link is never followed: named by the code, it is refused.
    symlinkSync(join(folder, "other.ts"), join(folder, "_linked.ts"));
    digest();
    save("a.ts", `import "./_linked.ts";`);
    assert.throws(digest, /not one of its own files/);
    rmSync(join(folder, "a.ts"));
    symlinkSync(join(folder, "other.ts"), join(folder, "a.ts"));
    assert.throws(digest, /a\.ts is a link/);
});

test("Undo turns off only what its tap turned on, as it was then", async () => {
    const id = await newSession(app);

    const turnOn = async () => {
        const hint = (await allow((await card(id, "undo")).id)).body.customization!;

        await until(() => !app.isBusy(id), "Pi to end");

        return hint;
    };

    const undo = (hint: { undo?: string }) =>
        post("extensions/undo.ts", { enabled: false, undo: hint.undo });

    write("undo");
    const edited = await turnOn();

    write("undo", "narrower");
    assert.equal((await undo(edited)).status, 409, "a newer version stays");
    assert.equal(enabled("undo"), true);

    // The switch in Extensions, off and on again: the code is as it was, but the choice is a newer one.
    write("undo");
    await post("extensions/undo.ts", { enabled: false });
    await post("extensions/undo.ts", { enabled: true });
    assert.equal((await undo(edited)).status, 409);
    assert.equal(enabled("undo"), true);

    await post("extensions/undo.ts", { enabled: false });
    const again = await turnOn();

    assert.equal((await undo(again)).status, 200);
    assert.equal(enabled("undo"), false);
    assert.equal((await undo(again)).status, 409, "once");
});

test("a first version that does not load stays on, and its Undo comes with the one that does", async () => {
    const id = await newSession(app);
    const tab = await open(id);

    write("broken");
    writeFileSync(join(dropIns, "broken.ts"), "throw new Error('not yet');\n");
    const { customization: first } = (await allow((await card(id, "broken")).id)).body;

    assert.match(first!.error!, /not yet/);
    assert.equal(first!.url, null);
    assert.equal(enabled("broken"), true);
    await says(id, /is on, but did not load: not yet/);
    await until(() => !app.isBusy(id), "Pi to end");

    write("broken");
    await submit(id, extension("broken"), tab.client.id);
    await until(() => hints(tab).length === 1, "the hint");
    const [hint] = hints(tab);

    assert.ok(hint?.kind === "extension" && hint.turnedOn && hint.url !== null);
    assert.equal(waiting(id), undefined, "no second card");
    assert.equal(
        (await post("extensions/broken.ts", { enabled: false, undo: hint.undo })).status,
        200,
    );
    app.detach(tab.client);
});

test("what is on already shows in the tab that sent the message, and in no other", async () => {
    const id = await newSession(app);
    const other = await newSession(app);
    const guest = app.config.addUser("Gary", "guest").user;
    const tab = await open(id);
    const watching = [await open(id), await open(id, guest), await open(other)];
    const ready = () => until(() => !app.isBusy(id), "Pi to end");

    write("shown");
    await app.setExtensionEnabled(owner(app), "shown.ts", true);
    await submit(id, extension("shown"), tab.client.id);
    await until(() => hints(tab).length === 1, "the hint");
    const [hint] = hints(tab);

    assert.ok(hint?.kind === "extension");
    assert.equal(hint.turnedOn, false, "no Undo turns off what was on before");
    assert.equal(hint.undo, undefined);
    assert.equal(waiting(id), undefined);
    await ready();

    await submit(
        id,
        `apply ${JSON.stringify({ kind: "theme", id: "pocket", summary: "calm" })}`,
        tab.client.id,
    );
    await until(() => hints(tab).length === 2, "the theme");
    assert.equal(hints(tab)[1]!.kind, "theme");
    await ready();

    assert.equal(
        (await post("extensions/shown.ts/browser", { url: hint.url, problem: "loaded" })).status,
        200,
    );

    // Asked again with the same bytes, also once they are saved again: what runs stays, with what its tab reported.
    write("shown");
    await submit(id, extension("shown"), tab.client.id);
    await says(id, /Its browser part started in a tab of the owner's/);
    await ready();
    assert.equal(hints(tab).length, 3);

    const again = hints(tab)[2]!;

    assert.ok(again.kind === "extension");
    assert.equal(again.url, hint.url, "the page is not loaded again");
    assert.equal(app.loader.browserStatus("shown.ts")?.state, "loaded");

    // No tab, a tab that is not there, and one that has gone to another session: ready, and shown nowhere.
    for (const from of [undefined, "gone", watching[2]!.client.id]) {
        await submit(id, extension("shown"), from);
        await says(id, /ready, but not shown/);
        await ready();
    }

    // A run that nobody wrote changes nothing, though Pi works for the owner in it: no tab hears, and no card shows.
    write("automatic");

    for (const name of ["shown", "automatic"]) {
        await app.commands.submit(
            id,
            owner(app),
            { text: extension(name), requestId: crypto.randomUUID() },
            "schedule",
        );
        await says(id, /with a message of their own/);
        await ready();
        assert.equal(waiting(id), undefined);
    }

    assert.equal(hints(tab).length, 3);
    assert.deepEqual(watching.flatMap(hints), []);

    for (const each of [tab, ...watching]) {
        app.detach(each.client);
    }
});

test("one owner receipt is bound to the exact submit, version and file; it is not a loader report", async (t) => {
    const id = await newSession(app);
    const tab = await open(id);
    const other = await open(id);
    const { connection } = tab.client;
    const file = "evidence.ts";
    const path = `extensions/${file}/browser`;

    const ask = async () => {
        const request = { kind: "extension", file, id: "view:piece", summary: "Change the title" };
        const sent = await post(`c/${id}/submit`, {
            text: `apply ${JSON.stringify(request)}`,
            requestId: crypto.randomUUID(),
            tab: tab.client.id,
            connection,
        });

        assert.equal(sent.status, 200);
    };

    const done = () => until(() => !app.isBusy(id), "the view result");

    const next = async () => {
        const count = hints(tab).length;

        await ask();
        await until(() => hints(tab).length > count, "targeted hint");
        const hint = hints(tab).at(-1);

        assert.ok(hint?.kind === "extension");

        return hint;
    };

    const previous = app.customizations.reportMs;

    t.after(() => {
        app.customizations.reportMs = previous;
        app.detach(tab.client);
        app.detach(other.client);
    });
    app.customizations.reportMs = 3000;
    write("evidence");
    await submit(
        id,
        `apply ${JSON.stringify({ kind: "extension", file, id: "view:bad name", summary: "Bad id" })}`,
        tab.client.id,
    );
    await says(id, /A view check needs/);
    await done();
    assert.equal(waiting(id), undefined);
    assert.equal(enabled("evidence"), false);
    await ask();
    await until(() => !!waiting(id), "the approval");
    const approved = await post(`approvals/${encodeURIComponent(waiting(id)!.id)}`, {
        source: "app",
        allow: true,
        customization: true,
        connection: other.client.connection,
    });

    assert.equal(approved.status, 200, "a second owner tab can still approve");
    assert.ok(enabled("evidence"));
    assert.equal(approved.body.customization?.nonce, undefined);
    await done();
    await says(id, /view check: unknown/);
    const status = () => readFileSync(join(dropIns, ".status.json"), "utf8");
    const address = () =>
        app.webs.clients(owner(app)).find((row) => row.module === "evidence")?.url;

    await until(() => !!JSON.parse(status()).extensions[file]?.triedAt, "approval load");
    const before = status();
    const loaded = address();
    const hint = await next();

    // The same bytes again: no load, so the page and what is known of it stay.
    assert.ok(loaded);
    assert.equal(hint.url, loaded);
    assert.equal(address(), loaded);
    assert.equal(status(), before);

    assert.equal(hint.proveView, "piece");
    assert.ok(hint.nonce);
    assert.deepEqual(hints(other), []);
    const proof = { nonce: hint.nonce, outcome: "rendered" };
    const scoped = app.config.addUser("Scoped", "guest", [String(id)]);

    assert.equal((await post(path, proof, scoped.token)).status, 403);

    for (const role of ["guest", "viewer", "owner"] as const) {
        const invited = app.config.addUser(
            "Restricted",
            role,
            role === "owner" ? [String(id)] : undefined,
        );

        assert.equal((await post(path, proof, invited.token)).status, 403);
    }

    const second = app.config.addUser("Another", "owner");

    assert.equal((await post(path, proof, second.token)).body.current, false);
    assert.equal((await post("extensions/desk.ts/browser", proof)).body.current, false);
    assert.equal((await post(path, { ...proof, outcome: "secret" })).status, 400);

    for (const key of ["url", "problem", "part", "error", "file", "line", "extra"]) {
        assert.equal((await post(path, { ...proof, [key]: "private" })).status, 400);
    }

    const discover = () =>
        execFileSync(process.execPath, ["docs/extensions/discover.mjs", "--status", file], {
            input: status(),
            encoding: "utf8",
        });

    const beforeDiscovery = discover();

    assert.equal((await post(path, proof)).body.current, true);
    assert.equal((await post(path, proof)).body.current, false, "single use");
    await done();
    await says(id, /view check: rendered/);
    assert.equal(app.loader.browserStatus(file), undefined, "cannot confirm startup");
    assert.equal(status(), before);
    assert.equal(discover(), beforeDiscovery);
    assert.ok(!(await modelTexts(app, id)).join("").includes(hint.nonce));

    await submit(
        id,
        `apply ${JSON.stringify({ kind: "extension", file, id: "view:piece", summary: "Legacy sender" })}`,
        tab.client.id,
    );
    await done();
    assert.ok(
        !("nonce" in hints(tab).at(-1)!),
        "old clients that send only a tab id receive no proof request",
    );
    app.customizations.reportMs = 500;
    const stale = await next();

    assert.ok(stale.nonce);
    write("evidence", "changed browser bytes");
    await app.reloadExtension(file);
    assert.notEqual(address(), stale.url);
    assert.equal((await post(path, { ...proof, nonce: stale.nonce })).body.current, false);
    await done();
    const expired = await next();

    assert.ok(expired.nonce);
    await done();
    assert.equal((await post(path, { ...proof, nonce: expired.nonce })).body.current, false);
    const retired = await next();

    assert.ok(retired.nonce);
    app.switchTo(owner(app), connection, undefined, undefined, 1);
    app.switchTo(owner(app), connection, id, undefined, 2);
    assert.equal((await post(path, { ...proof, nonce: retired.nonce })).body.current, false);
    await done();
    const twin = fakeTab(id, owner(app));

    twin.client = { ...twin.client, id: tab.client.id };
    await app.attach(twin.client);
    await ask();
    await done();
    assert.equal(hints(twin).length, 1, "the legacy hint path is unchanged");
    assert.ok(!("nonce" in hints(twin)[0]!));
    app.detach(tab.client);
    await ask();
    await done();
    assert.ok(
        !("nonce" in hints(twin).at(-1)!),
        "a reconnect cannot borrow the original connection",
    );
    app.detach(twin.client);
});

test("a check of a running drop-in only looks, and takes 1 answer from the tab that asked", async (t) => {
    const id = await newSession(app);
    const tab = await open(id);
    const other = await open(id);
    const file = "looked.ts";
    const path = `extensions/${file}/browser`;
    const status = () => readFileSync(join(dropIns, ".status.json"), "utf8");
    const address = () => app.webs.clients(owner(app)).find((row) => row.module === "looked")?.url;
    const checks = (from = tab) =>
        from.events
            .filter(
                ({ event, data }) => event === "customization" && data.kind === "extension_check",
            )
            .map(({ data }) => data as unknown as ExtensionCheckHint);
    const previous = app.customizations.reportMs;

    t.after(() => {
        app.customizations.reportMs = previous;
        app.detach(tab.client);
        app.detach(other.client);
    });

    /** What Pi hears of 1 call. `during` runs once the tab was asked. */
    const ask = async (
        during?: (hint: ExtensionCheckHint) => unknown,
        args: object = { file },
        from: object = { checks: true },
    ) => {
        const heard = (await modelTexts(app, id)).length;
        const asked = checks().length;
        const sent = await post(`c/${id}/submit`, {
            text: `apply ${JSON.stringify({ kind: "extension_check", ...args })}`,
            requestId: crypto.randomUUID(),
            tab: tab.client.id,
            connection: tab.client.connection,
            ...from,
        });

        assert.equal(sent.status, 200);

        if (during !== undefined) {
            await until(() => checks().length > asked, "the question");
            await during(checks().at(-1)!);
        }

        await until(() => !app.isBusy(id), "the check");

        return (await modelTexts(app, id)).slice(heard).join("\n");
    };

    const answer = (hint: ExtensionCheckHint, outcome: string, token?: string) =>
        post(path, { nonce: hint.nonce, outcome }, token);
    const current = async (hint: ExtensionCheckHint, outcome: string) =>
        assert.equal((await answer(hint, outcome)).body.current, true);

    write("looked");
    assert.match(await ask(), /needs a drop-in extension that is on/);
    assert.equal(enabled("looked"), false);
    assert.equal(waiting(id), undefined, "a check asks for no approval");
    await app.setExtensionEnabled(owner(app), file, true);
    assert.match(await ask(undefined, { file, id: "view:x" }), /nothing else/);
    assert.match(await ask(undefined, { file, summary: "x" }), /nothing else/);
    assert.match(await ask(undefined, { file: "session-tags.ts" }), /needs a drop-in/);
    assert.match(await ask(undefined, { file: "../looked.ts" }), /needs a drop-in/);
    writeFileSync(join(dropIns, "serveronly.ts"), "export default () => [];\n");
    await app.setExtensionEnabled(owner(app), "serveronly.ts", true);
    assert.match(await ask(undefined, { file: "serveronly.ts" }), /no browser part/);
    assert.deepEqual(checks(), []);
    await until(() => status().includes("serveronly.ts"), "the status file");

    const before = { status: status(), address: address() };

    app.customizations.reportMs = 3000;

    const ready = await ask(async (hint) => {
        assert.deepEqual(hint, {
            kind: "extension_check",
            personId: owner(app).id,
            conversationId: Number(id),
            file,
            module: "looked",
            url: before.address,
            boot: app.boot,
            nonce: hint.nonce,
        });

        const guest = app.config.addUser("Glen", "guest");
        const second = app.config.addUser("Olive", "owner");
        const scoped = app.config.addUser("Sol", "owner", [String(id)]);

        assert.equal((await answer(hint, "ready", guest.token)).status, 403);
        assert.equal((await answer(hint, "ready", scoped.token)).status, 403);
        assert.equal((await answer(hint, "ready", second.token)).body.current, false);
        assert.equal((await answer(hint, "rendered")).body.current, false, "a view's answer");
        assert.equal((await answer(hint, "fine")).status, 400);
        assert.equal((await post(path, { ...hint, outcome: "ready" })).status, 400);
        assert.equal(
            (await post("extensions/desk.ts/browser", { nonce: hint.nonce, outcome: "ready" })).body
                .current,
            false,
        );
        await current(hint, "ready");
        assert.equal((await answer(hint, "ready")).body.current, false, "once");
    });

    assert.match(ready, /extension check: ready: At both looks/);
    assert.ok(!ready.includes(checks().at(-1)!.nonce) && !ready.includes(app.boot));
    assert.doesNotMatch(ready, /\/x\//);
    assert.deepEqual(checks(other), []);
    assert.deepEqual(
        hints(tab).filter(({ kind }) => kind === "extension"),
        [],
    );

    for (const outcome of ["not_ready", "wrong_url", "not_applied", "unknown"]) {
        assert.match(
            await ask((hint) => current(hint, outcome)),
            new RegExp(`extension check: ${outcome}: `),
        );
    }

    assert.deepEqual({ status: status(), address: address() }, before);
    assert.equal(app.loader.browserStatus(file), undefined, "no report of a load");

    // A save between the 2 looks, whatever the tab says. Nothing watches here, so nothing goes live by itself.
    const page = join(dropIns, "looked", "index.js");
    const was = readFileSync(page);
    const saved = await ask(async (hint) => {
        writeFileSync(page, "export default () => {}; // newer\n");
        await current(hint, "ready");
    });

    assert.match(saved, /extension check: stale: /);
    const count = checks().length;

    assert.match(await ask(), /extension check: stale: /);
    assert.equal(checks().length, count, "a tab is not asked about files that do not run");
    assert.equal(address(), before.address, "a check publishes nothing");
    writeFileSync(page, was);

    // Another visit, a switch off, and no answer (a tab from before this kind) are never ready.
    const { connection } = tab.client;
    const left = await ask(async (hint) => {
        app.switchTo(owner(app), connection, undefined, undefined, 1);
        app.switchTo(owner(app), connection, id, undefined, 2);
        assert.equal((await answer(hint, "ready")).body.current, false);
        await app.setExtensionEnabled(owner(app), file, false);
        await app.setExtensionEnabled(owner(app), file, true);
    });

    assert.match(left, /extension check: unknown: /);
    app.customizations.reportMs = 100;
    assert.match(await ask(() => {}), /unknown: .*requesting tab unverified/);

    // Stop while the tab is asked: nothing is read after it.
    const probe = t.mock.method(app.loader, "probe");

    app.customizations.reportMs = 3000;
    await ask(async () => {
        assert.equal((await post(`c/${id}/abort`, {})).status, 200);
    });
    assert.equal(probe.mock.callCount(), 1);
    probe.mock.resetCalls();

    // With nobody to answer, no file is read: an older tab, one that sends no connection, and 2 tabs with 1 id.
    const asked = checks().length;

    assert.match(await ask(undefined, { file }, {}), /extension check: unknown: /);

    await submit(id, `apply ${JSON.stringify({ kind: "extension_check", file })}`, tab.client.id);
    await until(() => !app.isBusy(id), "the check");
    const twin = fakeTab(id, owner(app));

    twin.client = { ...twin.client, id: tab.client.id };
    await app.attach(twin.client);
    assert.match(await ask(), /extension check: unknown: /);
    app.detach(twin.client);
    assert.equal(checks().length, asked);
    assert.deepEqual(checks(twin), []);
    assert.equal(probe.mock.callCount(), 0);
});

test("a staged version goes live only by the word of the tab that asked, and back only by its word too", async (t) => {
    const id = await newSession(app);
    const tab = await open(id);
    const other = await open(id);
    const file = "staged.ts";
    const files = join(dropIns, ".staged", "staged", "files");
    const page = join(dropIns, "staged", "index.js");
    const address = () => app.webs.clients(owner(app)).find((row) => row.module === "staged")?.url;
    const asked = (from = tab) =>
        from.events
            .filter(
                ({ event, data }) =>
                    event === "customization" && data.kind === "extension_candidate",
            )
            .map(({ data }) => data as unknown as ExtensionCandidateHint);
    const previous = app.customizations.reportMs;

    t.after(() => {
        app.customizations.reportMs = previous;
        app.detach(tab.client);
        app.detach(other.client);
    });
    app.customizations.reportMs = 3000;

    /** What Pi hears of 1 call. `answers`: what is done at each question to the tab. */
    const stage = async (
        action: string,
        answers: ((hint: ExtensionCandidateHint) => unknown)[] = [],
        from: object = { connection: tab.client.connection },
        name = file,
    ) => {
        const heard = (await modelTexts(app, id)).length;
        const count = asked().length;
        const sent = await post(`c/${id}/submit`, {
            text: `apply ${JSON.stringify({ kind: "extension_staged", file: name, action })}`,
            requestId: crypto.randomUUID(),
            tab: tab.client.id,
            ...from,
        });

        assert.equal(sent.status, 200);

        for (const [at, answer] of answers.entries()) {
            await until(() => asked().length > count + at, "the question");
            await answer(asked()[count + at]!);
        }

        await until(() => !app.isBusy(id), "the call");
        assert.equal(asked().length, count + answers.length, "no other question");

        return (await modelTexts(app, id)).slice(heard).join("\n");
    };

    const path = `extensions/${file}/browser`;
    const say = (outcome: string, detail?: unknown) => async (hint: ExtensionCandidateHint) =>
        assert.equal(
            (await post(path, { nonce: hint.nonce, outcome, detail })).body.current,
            true,
            outcome,
        );
    const edit = (text: string) =>
        writeFileSync(join(files, "staged", "index.js"), `export default () => {}; // ${text}\n`);

    write("staged");
    assert.match(
        await stage("apply"),
        /Say in summary/,
        "off: `first-dropins.test.ts` has its card",
    );
    assert.equal(waiting(id), undefined);
    assert.match(await stage("begin", [], undefined, "session-tags.ts"), /Only a drop-in/);
    await app.setExtensionEnabled(owner(app), file, true);
    assert.match(await stage("apply"), /Nothing is staged/);
    assert.match(await stage("hide"), /begin, apply or undo/);
    writeFileSync(join(dropIns, "staged.gallery.json"), "{}");
    assert.match(await stage("begin"), /from the gallery/);
    rmSync(join(dropIns, "staged.gallery.json"));
    assert.match(await stage("begin"), /Copied 2 files/);
    edit("two");

    const first = address();
    const was = readFileSync(page, "utf8");

    const same = () => {
        assert.equal(address(), first);
        assert.equal(readFileSync(page, "utf8"), was);
    };

    // No tab that can answer, one that refuses, one that is silent, and one that goes to another session.
    assert.match(await stage("apply", [], {}), /Not applied: the tab that asked did not say/);
    same();

    for (const [word, why] of [
        ["import", /did not import/],
        ["registration", /declares something/],
        ["not_applied", /left the session/],
        ["unknown", /did not say in time/],
    ] as const) {
        assert.match(await stage("apply", [say(word)]), why);
        same();
    }

    // What the tab says of a refusal is looked up, and a name is told only when the staged code has it.
    edit("const contracts = { 1: { pin: true } };");

    // Keep both markers longer than the timestamp and random suffix in a faux tool call ID.
    const secret = "hunter2PrivateMethod";
    const secretVersion = Number.MAX_SAFE_INTEGER;
    const leak = new RegExp(`${secret}|${secretVersion}`);

    for (const [word, detail, why] of [
        [
            "registration",
            { code: "mapping", version: 1, method: "pin", position: 2 },
            /does not map the method pin in the accepts of contract 1\. Give it/,
        ],
        [
            "registration",
            { code: "mapping", version: secretVersion, method: secret, position: 2 },
            /does not map method 2 in the order of that contract in the accepts of an older contract/,
        ],
        ["registration", { code: "member", member: "page" }, /pocket\.page refused what/],
        ["registration", { code: secret, member: secret }, /declares something/],
        [
            "setup",
            { code: "threw", error: "TypeError", after: "page", message: secret, stack: secret },
            /with a TypeError\. The last thing it added before that was pocket\.page\. What it threw is not shown/,
        ],
        ["setup", { code: "threw", error: secret, after: secret }, /asked\. What it threw is not/],
        ["setup", secret, /threw as it was tried/],
        ["blocked", { member: "use" }, /called a method of what pocket\.use gave/],
        ["waits", { member: "api" }, /was of pocket\.api, which comes only once/],
        ["waits", { member: secret }, /did not finish in time/],
    ] as const) {
        const said = await stage("apply", [say(word, detail)]);

        assert.match(said, why);
        assert.doesNotMatch(said, leak);
        same();
    }

    assert.doesNotMatch(readFileSync(join(dropIns, ".status.json"), "utf8"), leak);

    // A tab from before a trial had a setup says `ready`: that is no answer now.
    app.customizations.reportMs = 300;
    assert.match(
        await stage("apply", [
            async ({ nonce }) =>
                assert.equal((await post(path, { nonce, outcome: "ready" })).body.current, false),
        ]),
        /did not say in time/,
    );
    same();
    edit("two");
    app.customizations.reportMs = 100;
    assert.match(await stage("apply", [() => {}]), /did not say in time/);
    same();
    app.customizations.reportMs = 3000;
    assert.match(
        await stage("apply", [
            async (hint) => {
                app.switchTo(owner(app), tab.client.connection, undefined, undefined, 1);
                app.switchTo(owner(app), tab.client.connection, id, undefined, 2);
                assert.equal(
                    (await post(path, { nonce: hint.nonce, outcome: "prepared" })).body.current,
                    false,
                );
                await app.setExtensionEnabled(owner(app), file, false);
                await app.setExtensionEnabled(owner(app), file, true);
            },
        ]),
        /Not applied/,
    );
    assert.equal(readFileSync(page, "utf8"), was);

    // Stop while the tab tries it.
    const running = address();

    await stage("apply", [async () => assert.equal((await post(`c/${id}/abort`, {})).status, 200)]);
    assert.equal(address(), running);
    assert.equal(readFileSync(page, "utf8"), was);

    // Only that tab's person, with a word that fits the question, for this file.
    const live = await stage("apply", [
        async (hint) => {
            const guest = app.config.addUser("Gus", "guest");
            const second = app.config.addUser("Opal", "owner");
            const { nonce, ...rest } = hint;

            assert.deepEqual(rest, {
                kind: "extension_candidate",
                personId: owner(app).id,
                conversationId: Number(id),
                file,
                module: "staged",
                entry: {
                    module: "staged",
                    title: "staged",
                    url: hint.entry.url,
                    tools: [],
                    reports: true,
                },
                replaces: running,
                waitMs: 3000,
                boot: app.boot,
            });
            assert.doesNotMatch(hint.entry.url, new RegExp(app.boot));
            assert.equal(
                (await post(path, { nonce, outcome: "prepared" }, guest.token)).status,
                403,
            );
            assert.equal(
                (await post(path, { nonce, outcome: "prepared" }, second.token)).body.current,
                false,
            );
            assert.equal(
                (await post(path, { nonce, outcome: "started" })).body.current,
                false,
                "the word of the other question",
            );
            assert.equal((await post(path, { nonce, outcome: "fine" })).status, 400);
            assert.equal((await post(path, { nonce, outcome: "started", detail: {} })).status, 400);
            await say("prepared")(hint);
            assert.equal((await post(path, { nonce, outcome: "prepared" })).body.current, false);
        },
        async (hint) => {
            assert.equal(hint.live, true);
            assert.equal(hint.entry.url, address(), "what it tried is live");
            await say("started")(hint);
        },
    ]);

    assert.match(live, /is live, in one step: staged\/index\.js\.\\nIts browser part started/);
    assert.match(readFileSync(page, "utf8"), /two/);
    assert.deepEqual(asked(other), []);
    assert.deepEqual(
        hints(tab).filter(({ kind }) => kind === "extension"),
        [],
        "it chooses no view, and ends no Undo",
    );

    // Each version that the tab set up and that did not go live is put away there. One that is live is not.
    const ends = () =>
        tab.events.filter(({ data }) => data?.kind === "extension_candidate_end").length;
    const ended = ends();

    assert.ok(ended > 0);

    // Silence once it is live is no failure. Neither is what another tab says.
    await stage("begin");
    edit("three");
    app.customizations.reportMs = 300;

    const silent = await stage("apply", [
        say("prepared"),
        async (hint) => {
            const said = await post(path, { url: hint.entry.url, problem: "setup" });

            assert.equal(said.body.current, true, "a report of any tab of the owner's");
        },
    ]);

    assert.match(silent, /did not say whether its browser part started. That is not a failure/);
    assert.match(readFileSync(page, "utf8"), /three/);
    app.customizations.reportMs = 3000;

    // Its own word brings both parts back, but not over a save that came since.
    await stage("begin");
    edit("four");
    assert.match(
        await stage("apply", [say("prepared"), say("failed")]),
        /Applied, and taken back: .*threw as it started/,
    );
    assert.match(readFileSync(page, "utf8"), /three/);
    assert.equal(ends(), ended, "none for a version that went live");

    // The live files change between the tab's word and the switch.
    await stage("begin");
    edit("drift");
    assert.match(
        await stage("apply", [
            async (hint) => {
                writeFileSync(page, readFileSync(page, "utf8").replace("three", "3"));
                await say("prepared")(hint);
            },
        ]),
        /Not applied: The live files changed since/,
    );
    assert.equal(ends(), ended + 1);
    writeFileSync(page, readFileSync(page, "utf8").replace("3", "three"));
    await until(() => app.loader.reapply(file) === "same", "the live files to settle");
    rmSync(files, { recursive: true, force: true });
    await stage("begin");
    edit("five");
    assert.match(
        await stage("apply", [
            say("prepared"),
            async (hint) => {
                writeFileSync(page, "// newer\n");
                await say("failed")(hint);
            },
        ]),
        /could not come back: The live files changed since/,
    );
    assert.equal(readFileSync(page, "utf8"), "// newer\n");
});

test("a server that cannot check a drop-in is never asked to, and takes no unknown kind for a change", async () => {
    const calls: unknown[] = [];

    const schema = (host: object) => {
        const [tool] = (
            createCustomization(host as never) as unknown as {
                tools: {
                    parameters: { required: string[]; properties: { kind: { enum: string[] } } };
                    execute: (...args: unknown[]) => Promise<unknown>;
                }[];
            }
        ).tools;

        return tool!;
    };

    const applyCustomization = async (change: unknown) => (calls.push(change), "applied");
    const older = schema({ applyCustomization });
    const newer = schema({ applyCustomization, checkExtension: async () => "looked" });
    const check = { kind: "extension_check", file: "desk.ts" };

    assert.deepEqual(older.parameters.properties.kind.enum, ["extension", "theme", "layout"]);
    assert.ok(older.parameters.required.includes("summary"));
    await assert.rejects(async () => older.execute(check, {}, context), /cannot check/);
    assert.ok(newer.parameters.properties.kind.enum.includes("extension_check"));
    assert.deepEqual(await newer.execute(check, {}, context), {
        output: [{ type: "text", text: "looked" }],
    });
    await assert.rejects(
        async () => newer.execute({ kind: "extension", file: "desk.ts" }, {}, context),
        /summary/,
    );

    const staged = { kind: "extension_staged", file: "desk.ts", action: "apply" };
    const newest = schema({ applyCustomization, stageExtension: async () => "staged" });

    await assert.rejects(async () => newer.execute(staged, {}, context), /cannot stage/);
    assert.ok(!newer.parameters.properties.kind.enum.includes("extension_staged"));
    assert.ok(newest.parameters.properties.kind.enum.includes("extension_staged"));
    assert.deepEqual(await newest.execute(staged, {}, context), {
        output: [{ type: "text", text: "staged" }],
    });
    await assert.rejects(
        async () => newest.execute({ ...staged, action: "hide" }, {}, context),
        /begin, apply or undo/,
    );
    const group = { ...staged, kind: "extension_group", file: "_clock.ts", summary: "Together" };
    const accepted: unknown[] = [];
    const joined = schema({
        applyCustomization,
        stageExtension: async () => "single",
        stageGroup: async (target: unknown) => (accepted.push(target), "group"),
    });

    assert.ok(!newest.parameters.properties.kind.enum.includes("extension_group"));
    await assert.rejects(async () => newest.execute(group, {}, context), /cannot change/);
    await assert.rejects(
        async () => joined.execute({ ...group, id: "view:clock" }, {}, context),
        /extension_group takes/,
    );
    await assert.rejects(
        async () => joined.execute({ ...group, kind: "extension_future" }, {}, context),
        /does not know/,
    );
    assert.deepEqual(await joined.execute(group, {}, context), {
        output: [{ type: "text", text: "group" }],
    });
    const target = { schema: "group-2", members: ["desk.ts", "title.ts"], helpers: [] };
    const exact = { kind: "extension_group", action: "begin", ...target };

    assert.deepEqual(await joined.execute(exact, {}, context), {
        output: [{ type: "text", text: "group" }],
    });
    await assert.rejects(async () => newest.execute(exact, {}, context), /cannot change/);

    for (const invalid of [
        { ...exact, schema: "group-1" },
        { ...exact, schema: undefined },
        { ...exact, helpers: undefined },
        { ...exact, file: "_words.ts" },
        { ...exact, kind: "extension_staged" },
        { ...exact, kind: "extension" },
    ]) {
        await assert.rejects(async () => joined.execute(invalid, {}, context), /extension_group/);
    }

    assert.deepEqual(accepted, ["_clock.ts", target]);
    assert.deepEqual(await joined.execute(staged, {}, context), {
        output: [{ type: "text", text: "single" }],
    });
    assert.deepEqual(calls, []);
    await assert.rejects(
        app.customizations.apply(
            { ...check, summary: "x" } as never,
            { conversationId: await newSession(app) } as never,
            context,
        ),
        /does not know that kind/,
    );
});

test("a layout request goes only to the submitting owner tab and makes no claim about its result", async () => {
    const id = await newSession(app);
    const tab = await open(id);
    const other = await open(id);
    const guest = app.config.addUser("Mo", "guest");
    const change = { kind: "layout", slot: "topbar", id: "core:find", action: "hide" };
    const ask = `apply ${JSON.stringify({ ...change, summary: "Hide\nFind" })}`;
    const done = () => until(() => !app.isBusy(id), "the layout reply");

    await submit(id, ask, tab.client.id, guest.token);
    await says(id, /Only the owner can change the app/);
    await done();
    await submit(id, ask);
    await says(id, /ready, but not shown/);
    await done();
    await submit(id, ask, tab.client.id);
    await says(id, /Only that browser knows whether it changed/);
    await done();
    assert.deepEqual(hints(tab), [
        { ...change, personId: owner(app).id, conversationId: Number(id), title: "Hide Find" },
    ]);
    assert.deepEqual(hints(other), []);
    assert.equal(waiting(id), undefined);
    app.detach(tab.client);
    app.detach(other.client);
});

async function switchSession() {
    const id = await newSession(app);
    const tab = (await open(id)).client;

    const done = async () => {
        await until(() => !app.isBusy(id), "the switch reply");

        return (await modelTexts(app, id)).at(-1)!;
    };

    const send = async (args: object, token?: string) => {
        const sent = await post(
            `c/${id}/submit`,
            {
                text: `apply ${JSON.stringify({ kind: "extensions", ...args })}`,
                requestId: crypto.randomUUID(),
                tab: tab.id,
                connection: tab.connection,
            },
            token,
        );

        assert.equal(sent.status, 200);
    };

    const review = async (args: object) => {
        await send({ action: "disable", ...args });
        await until(() => !!waiting(id) || !app.isBusy(id), "the Turn off card");
        const request = waiting(id);

        assert.ok(
            request?.ownerOnly && request.customization?.disable,
            JSON.stringify(await modelTexts(app, id)),
        );
        const path = `approvals/${encodeURIComponent(request.id)}`;
        const answer = {
            source: "app",
            allow: true,
            customization: true,
            connection: tab.connection,
            group: { schema: "disable", digest: request.customization.disable.digest },
        };

        return {
            summary: request.customization.summary,
            tap: (override: object = {}, token?: string) =>
                post(path, { ...answer, ...override }, token),
        };
    };

    const undo = (hint: { file: string; undo?: string }, token?: string) =>
        post(
            `extensions/${hint.file}`,
            { disableUndo: hint.undo, connection: tab.connection },
            token,
        );

    return { id, tab, done, send, review, undo };
}

test("only actual activations join a saved set across calls, including staged turn-on; one Undo restores just those", async () => {
    const { id, tab, done, send, review, undo } = await switchSession();

    const enable = async (file: string, transformation: string, staged = false) => {
        await send({
            kind: staged ? "extension_staged" : "extension",
            ...(staged ? { action: "apply" } : {}),
            file,
            summary: "New desk",
            transformation,
        });
        await until(() => !!waiting(id), "the turn-on question");
        assert.equal((await allow(waiting(id)!.id)).status, 200);
        const said = await done();
        const key = app.config.extensionActivations[file]?.transformation;

        assert.ok(key && said.includes(key), said);

        return key;
    };

    write("pinned");
    write("sidepanel");
    write("otherdesk");
    await app.setExtensionEnabled(owner(app), "pinned.ts", true);
    const transformation = await enable("sidepanel.ts", "desk");
    const other = await enable("otherdesk.ts", "desk");

    assert.notEqual(other, transformation, "a label is not an identity");
    await send({ kind: "extension", file: "pinned.ts", summary: "Already on", transformation });
    await done();
    assert.equal(app.config.extensionActivations["pinned.ts"], undefined);
    await send({ kind: "extension_staged", action: "begin", file: "panelkeys.ts" });
    await done();
    const source = "export default () => [];";

    writeFileSync(join(dropIns, ".staged", "panelkeys", "files", "panelkeys.ts"), source);
    assert.equal(await enable("panelkeys.ts", transformation, true), transformation);
    assert.deepEqual(new ConfigStore(data).extensionActivations, app.config.extensionActivations);
    await send({ action: "list" });
    const list = await done();

    assert.ok(list.includes(transformation) && list.includes(other), list);
    assert.match(JSON.parse(list)[0].text, /"file":"pinned.ts","enabled":true/);
    const card = await review({ transformation });

    assert.deepEqual(card.summary.split("\n").sort(), ["panelkeys.ts", "sidepanel.ts"]);
    const { status, body } = await card.tap();

    assert.equal(status, 200, body.error ?? "");
    assert.match(await done(), /Off: .*sidepanel.ts/);
    assert.ok(enabled("pinned") && enabled("otherdesk"));
    assert.ok(!enabled("panelkeys") && !enabled("sidepanel"));
    assert.equal(readFileSync(join(dropIns, "panelkeys.ts"), "utf8"), source);
    assert.equal((await undo(body.customization!)).status, 200);
    assert.equal((await undo(body.customization!)).status, 409);
    assert.ok(enabled("panelkeys") && enabled("sidepanel"));
    assert.equal(app.config.extensionActivations["panelkeys.ts"]?.transformation, transformation);
    // Even identical bytes in a replacement entry need an explicit review.
    writeFileSync(join(dropIns, ".next"), source);
    renameSync(join(dropIns, ".next"), join(dropIns, "panelkeys.ts"));
    await send({ action: "disable", transformation });
    assert.match(await done(), /was replaced/);
    assert.ok(enabled("panelkeys") && enabled("sidepanel"));
    app.detach(tab);
});

test("installed drop-ins: owner, tab, stale switch, code, cancellation, already off and guarded restore", async (t) => {
    const { id, tab, done, send, review, undo } = await switchSession();
    const guest = app.config.addUser("Switch guest", "guest");
    const other = (await open(id)).client;
    const file = "older.ts";
    const members = [file, "galleryitem.ts", "neverenabled.ts"];

    write("older");
    write("galleryitem");
    write("neverenabled");
    writeFileSync(join(dropIns, "galleryitem.gallery.json"), "{}");
    await app.setExtensionEnabled(owner(app), file, true);
    await app.setExtensionEnabled(owner(app), "galleryitem.ts", true);
    await send({ action: "disable", members }, guest.token);
    assert.match(await done(), /Only the owner/);
    await send({ action: "disable", members: [file, "prompt.ts"] });
    assert.match(await done(), /not an available drop-in/);
    const single = await review({ file });

    assert.equal(single.summary, file);
    assert.equal((await single.tap({}, guest.token)).status, 403);
    assert.equal((await single.tap({ connection: other.connection })).status, 409);
    assert.equal((await single.tap({ group: undefined })).status, 409);
    assert.equal((await single.tap({ allow: false })).status, 200);
    assert.match(await done(), /declined/);
    assert.ok(enabled("older"));
    const stale = await review({ members });

    await app.setExtensionEnabled(owner(app), file, false);
    await app.setExtensionEnabled(owner(app), file, true);
    assert.equal((await stale.tap()).status, 409);
    await done();
    const changed = await review({ members });

    write("older", "new");
    assert.equal((await changed.tap()).status, 409);
    await done();
    assert.ok(enabled("older") && enabled("galleryitem"));
    const group = await review({ members });

    assert.match(group.summary, /neverenabled.ts is already off/);
    const off = await group.tap();

    assert.equal(off.status, 200, off.body.error ?? "");
    await done();
    assert.ok(!enabled("older") && !enabled("galleryitem"));
    assert.equal((await undo(off.body.customization!, guest.token)).status, 403);
    let revoked: string | null = "Do not load";

    t.mock.method(app.gallery, "installed", async () => ({
        items: [{ file: "galleryitem.ts", revoked }],
    }));
    assert.match((await undo(off.body.customization!)).body.error!, /revoked/);
    assert.ok(!enabled("older") && !enabled("galleryitem"));
    revoked = null;
    write("older", "changed while off");
    assert.equal((await undo(off.body.customization!)).status, 409);
    assert.ok(!enabled("galleryitem") && !enabled("neverenabled"));
    await send({ action: "disable", members });
    assert.match(await done(), /Nothing to turn off/);
    await app.setExtensionEnabled(owner(app), "galleryitem.ts", true);
    const restored = await (await review({ members })).tap();

    await done();
    assert.equal((await undo(restored.body.customization!)).status, 200);
    assert.ok(enabled("galleryitem") && !enabled("neverenabled") && !enabled("older"));
    await app.setExtensionEnabled(owner(app), file, true);
    const again = await review({ file });
    const result = await again.tap();

    await done();
    assert.ok(!enabled("older"));
    await app.setExtensionEnabled(owner(app), file, true);
    await app.setExtensionEnabled(owner(app), file, false);
    assert.equal((await undo(result.body.customization!)).status, 409);
    await app.setExtensionEnabled(owner(app), file, true);
    const lost = await review({ file });

    app.detach(tab);
    assert.equal((await lost.tap()).status, 409);
    await lost.tap({ allow: false });
    await done();
    assert.ok(enabled("older"));
    app.detach(other);
});

test("a partial switch reports the committed subset; Undo does not touch the rest", async (t) => {
    const { tab, review, done, undo } = await switchSession();
    const members = ["firstswitch.ts", "secondswitch.ts", "thirdswitch.ts"];

    for (const file of members) {
        write(file.slice(0, -3));
        await app.setExtensionEnabled(owner(app), file, true);
    }

    const card = await review({ members });
    const save = app.config.save.bind(app.config);
    const revision = app.loader.runningVersion("thirdswitch.ts");

    t.mock.method(app.config, "save", () => {
        if (!enabled("secondswitch")) {
            throw new Error("cannot save");
        }

        save();
    });
    const off = await card.tap();

    assert.match(
        await done(),
        /Off: firstswitch.ts.*Still on: secondswitch.ts, thirdswitch.ts.*failed/,
    );
    assert.ok(!enabled("firstswitch") && enabled("secondswitch") && enabled("thirdswitch"));
    assert.equal((await undo(off.body.customization!)).status, 200);
    assert.ok(enabled("firstswitch"));
    assert.equal(app.loader.runningVersion("thirdswitch.ts"), revision);
    app.detach(tab);
});

test("the tool goes when its module is off, and a gallery drop-in is not its to turn on", async () => {
    const id = await newSession(app);

    write("shop");
    writeFileSync(join(dropIns, "shop.gallery.json"), "{}");
    await submit(id, extension("shop"));
    await says(id, /came from the gallery/);
    assert.equal(waiting(id), undefined);

    await app.setExtensionEnabled(owner(app), "customization.ts", false);
    assert.ok(
        !app.loader
            .list()
            .some((each) => each.extensions.some(({ tools }) => tools.includes(TOOL))),
    );
    await app.setExtensionEnabled(owner(app), "customization.ts", true);
});
