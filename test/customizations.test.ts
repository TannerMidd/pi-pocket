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
import { lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../src/server/config.ts";
import type { CustomizationHint } from "../src/server/customizations.ts";
import { dropInDigest } from "../src/server/dropin-digest.ts";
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
    await submit(id, extension("shown"), tab.client.id);
    await says(id, /Its browser part started in a tab of the owner's/);
    await ready();
    assert.equal(hints(tab).length, 3);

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
