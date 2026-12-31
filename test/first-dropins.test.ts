// A staged version of a drop-in that is new or off: nothing of it runs before the owner's tap, the tab that asked tries
// it whichever tab has the tap, and every refusal leaves it off with its files as they were. The routes are real.
import {
    type App,
    cleanUp,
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
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, type ConversationId } from "@earendil-works/pi-durable";
import type { CustomizationHint, ExtensionCandidateHint } from "../src/server/customizations.ts";
import type { PocketHost } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";
import { ExtensionLoader } from "../src/server/reload.ts";
import { beginStage, putLive, readFirst } from "../src/server/staged-dropins.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /apply (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall("apply_customization", JSON.parse(args))], {
              stopReason: "toolUse",
          });
});

let app: App;
let server: Server;
let origin = "";
let id: ConversationId;
/** The tab that asks, and another one of the owner's, in the same session. */
let tab: ReturnType<typeof fakeTab>;
let other: ReturnType<typeof fakeTab>;

before(async () => {
    app = await openApp(model, data);
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(async () => {
    app.customizations.reportMs = 3000;
    id = await newSession(app);
    tab = fakeTab(id, owner(app));
    other = fakeTab(id, owner(app));
    await app.attach(tab.client);
    await app.attach(other.client);
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

type Reply = {
    error?: string;
    current?: boolean;
    customization?: Extract<CustomizationHint, { kind: "extension" }>;
};

async function post(path: string, body: unknown, token = app.config.ownerToken) {
    const response = await fetch(`${origin}/api/${path}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

    return { status: response.status, body: (await response.json()) as Reply };
}

const read = (url: string, token = app.config.ownerToken) =>
    fetch(origin + url, { headers: { authorization: `Bearer ${token}` } });

/** Each version of a module that ran, by name: the import itself says so, before the default export. */
const ran = ((globalThis as { ran?: string[] }).ran = [] as string[]);

const files = (name: string, v: string, more = ""): Record<string, string> => ({
    [`${name}.ts`]: `/** ${name}. */
import { v } from "./${name}/v.ts";
(globalThis as any).ran.push("${name} " + v);
export default (_host: object, web: any) => { web.client("${name}"); web.route("GET", "v", () => ({ v })); ${more} };
`,
    [`${name}/v.ts`]: `export const v = ${JSON.stringify(v)};\n`,
    [`${name}/index.js`]: `export default () => {}; // ${v}\n`,
});

const write = (folder: string, each: Record<string, string>) => {
    for (const [path, text] of Object.entries(each)) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
    }
};

const stagedIn = (name: string, of = "files") => join(dropIns, ".staged", name, of);

/** The files of a drop-in in a folder, by path. */
const disk = (name: string, folder = dropIns) =>
    Object.fromEntries(
        (readdirSync(folder, { recursive: true }) as string[])
            .filter((path) => path.startsWith(`${name}.`) || path.startsWith(`${name}/`))
            .filter((path) => /\.\w+$/.test(path))
            .sort()
            .map((path) => [path, readFileSync(join(folder, path), "utf8")]),
    );

const waiting = () => app.approvals.forConversation(id)[0];
const row = (name: string) => app.loader.list().find((each) => each.file === `${name}.ts`);
const address = (name: string) =>
    app.webs.clients(owner(app)).find((each) => each.module === name)?.url;

const candidates = (from = tab) =>
    from.events
        .filter(
            ({ event, data }) => event === "customization" && data.kind === "extension_candidate",
        )
        .map(({ data }) => data as unknown as ExtensionCandidateHint);

/** Make the call in the tab that asks. */
async function call(name: string, action: string, from: object = {}, summary = "a list of trails") {
    const sent = await post(`c/${id}/submit`, {
        text: `apply ${JSON.stringify({ kind: "extension_staged", file: `${name}.ts`, action, ...(action === "apply" && summary ? { summary } : {}) })}`,
        requestId: crypto.randomUUID(),
        tab: tab.client.id,
        connection: tab.client.connection,
        ...from,
    });

    assert.equal(sent.status, 200);
}

/** What Pi hears of a call that ends by itself. */
async function said(...args: Parameters<typeof call>) {
    const heard = (await modelTexts(app, id)).length;

    await call(...args);

    return ends(heard);
}

async function ends(heard: number) {
    await until(() => !app.isBusy(id), "the call");
    assert.equal(waiting(), undefined);

    return (await modelTexts(app, id)).slice(heard).join("\n");
}

/** Call `apply`, and wait for its card. `end` is what Pi hears once it is answered. */
async function card(name: string) {
    const heard = (await modelTexts(app, id)).length;

    await call(name, "apply");
    await until(() => waiting() !== undefined, "the card");

    return { request: waiting()!, end: () => ends(heard) };
}

const tap = (approval: string, token?: string, from = other) =>
    post(
        `approvals/${encodeURIComponent(approval)}`,
        { source: "app", allow: true, customization: true, connection: from.client.connection },
        token,
    );

const say = async (name: string, hint: ExtensionCandidateHint, outcome: string) =>
    (await post(`extensions/${name}.ts/browser`, { nonce: hint.nonce, outcome })).body.current;

/** Tap, and answer each question to the tab that asked. */
async function tapped(
    name: string,
    approval: string,
    ...answers: ((hint: ExtensionCandidateHint) => unknown)[]
) {
    const count = candidates().length;
    const answer = tap(approval);

    for (const [at, each] of answers.entries()) {
        await until(() => candidates().length > count + at, "the question");
        await each(candidates()[count + at]!);
    }

    const result = await answer;

    assert.equal(candidates().length, count + answers.length, "no other question");

    return result;
}

const outcome = (name: string, word: string) => async (hint: ExtensionCandidateHint) =>
    assert.equal(await say(name, hint, word), true, word);

/** Off, with these files, and nothing that says otherwise. */
function off(name: string, live: Record<string, string>, choice = false) {
    assert.deepEqual(disk(name), live);
    assert.equal(app.loader.enabled(`${name}.ts`), false);
    assert.equal(app.config.extensionChoice(`${name}.ts`) === true, choice);
    assert.equal(address(name), undefined);
    assert.equal(app.webs.match(name, "GET", ["v"], owner(app)), undefined);
    assert.equal(row(name)?.error, undefined);
}

test("a new one runs nothing until the tap, and not after a no, a change, or a tap that does not count", async (t) => {
    const two = files("fresh", "2");

    // A draft that someone has there is never taken over, whatever it is.
    for (const make of [
        () => write(dropIns, { "fresh.css": "theirs" }),
        () => write(dropIns, { "Fresh/notes.md": "theirs" }),
        () => symlinkSync(join(root, "nowhere"), join(dropIns, "fresh")),
    ]) {
        make();
        assert.match(await said("fresh", "begin"), /is in the drop-in folder already, and is not/);
        assert.equal(existsSync(stagedIn("fresh")), false);

        for (const each of ["fresh.css", "Fresh", "fresh"]) {
            rmSync(join(dropIns, each), { recursive: true, force: true });
        }
    }

    assert.match(await said("session-tags", "begin"), /Only a drop-in extension can be staged/);
    assert.match(await said("fresh", "apply"), /Nothing is staged/);
    assert.match(await said("fresh", "undo"), /no staged change of fresh\.ts/);
    assert.match(await said("fresh", "begin"), /Made .*fresh\/files\/ for the new drop-in/);
    write(stagedIn("fresh"), two);
    assert.match(await said("fresh", "begin"), /already has changes that are not live/);
    assert.match(await said("fresh", "apply", {}, ""), /Say in summary/);
    assert.match(
        await said("fresh", "apply", { connection: "gone" }),
        /fresh\.ts stays off: the tab that the owner asked from has to try/,
    );

    write(stagedIn("fresh"), { "fresh.more.ts": "export default 1;" });
    assert.match(await said("fresh", "apply"), /fresh\.more\.ts would be another drop-in/);
    rmSync(join(stagedIn("fresh"), "fresh.more.ts"));

    // While the card waits.
    const guest = app.config.addUser("Gia", "guest");
    const first = await card("fresh");

    assert.deepEqual(first.request.customization, {
        file: "fresh.ts",
        title: "fresh",
        summary: "a list of trails",
    });
    assert.equal(first.request.ownerOnly, true);
    assert.equal(row("fresh"), undefined);
    off("fresh", {});
    assert.equal(
        (
            await post(`approvals/${encodeURIComponent(first.request.id)}`, {
                source: "app",
                allow: true,
            })
        ).status,
        409,
        "a plain Allow",
    );
    assert.equal((await tap(first.request.id, guest.token)).status, 403);
    await post(`approvals/${encodeURIComponent(first.request.id)}`, {
        source: "app",
        allow: false,
    });
    assert.match(await first.end(), /fresh\.ts stays off: the owner declined/);

    // 1 byte of the staged files.
    const second = await card("fresh");

    write(stagedIn("fresh"), { "fresh/v.ts": 'export const v = "3";\n' });
    assert.equal((await tap(second.request.id)).status, 409);
    assert.match(await second.end(), /changed while the card waited, so nothing was turned on/);
    write(stagedIn("fresh"), two);

    // Someone's file of that name.
    const third = await card("fresh");

    write(dropIns, { "fresh.css": "theirs" });
    assert.equal((await tap(third.request.id)).status, 409);
    await third.end();
    off("fresh", { "fresh.css": "theirs" });
    rmSync(join(dropIns, "fresh.css"));

    // Stop.
    const fourth = await card("fresh");

    await post(`c/${id}/abort`, {});
    await fourth.end();
    assert.equal((await tap(fourth.request.id)).status, 404);

    // The tab that asked is gone. The one with the tap does not try it in its place.
    const fifth = await card("fresh");

    app.detach(tab.client);
    assert.equal((await tap(fifth.request.id)).status, 409);
    assert.match(await fifth.end(), /not open in this session now/);

    // Pi works for another person by now.
    await app.attach(tab.client);

    const sixth = await card("fresh");
    const requester = t.mock.method(app.attribution, "requesterOf", () => guest.user.id);

    assert.equal((await tap(sixth.request.id)).status, 403);
    requester.mock.restore();
    await post(`approvals/${encodeURIComponent(sixth.request.id)}`, {
        source: "app",
        allow: false,
    });
    await sixth.end();

    off("fresh", {});
    assert.deepEqual([candidates(), candidates(other)], [[], []]);
    assert.deepEqual(ran, []);
    assert.deepEqual(disk("fresh", stagedIn("fresh")), two, "the staged files stay");
});

test("an approved Web change waits for its unique tab, not a sibling, and cannot outlive its bytes, Cancel or deadline", async (t) => {
    const name = "homeward";
    const appTab = crypto.randomUUID();
    const before = app.customizations.returnMs;
    const probes = (source = tab) =>
        source.events.filter(({ data }) => data?.kind === "extension_ready");
    const ready = (nonce: unknown, connection = tab.client.connection, safeMode = false) =>
        post("customization-ready", { nonce, connection, safeMode }).then(
            ({ body }) => body.current,
        );

    t.after(() => {
        app.customizations.returnMs = before;
    });
    Object.assign(tab.client, { appTab });
    assert.match(await said(name, "begin"), /Made/);
    write(stagedIn(name), files(name, "original"));
    const first = await card(name);

    app.detach(tab.client);
    const approving = tap(first.request.id);

    await until(() => !!waiting()?.customization?.pending, "one tap recorded");
    assert.equal((await tap(first.request.id)).status, 404);
    assert.equal(probes(other).length, 0);
    assert.deepEqual(candidates(other), []);
    assert.equal(
        ran.some((line) => line.startsWith(name)),
        false,
    );
    write(stagedIn(name), files(name, "replacement"));
    tab = fakeTab(id, owner(app));
    Object.assign(tab.client, { appTab });
    await app.attach(tab.client);
    await until(() => probes().length === 1, "the return probe");
    const nonce = probes()[0]!.data.nonce;

    assert.equal(await ready(nonce, other.client.connection), false);
    assert.equal(await ready(nonce), true);
    assert.equal(await ready(nonce), false, "one-use probe");
    assert.equal((await approving).status, 409);
    assert.match(await first.end(), /changed while the card waited/);

    const denied = await card(name);
    const unsafe = tap(denied.request.id);

    await until(() => probes().length === 2, "the second probe");
    assert.equal(await ready(probes()[1]!.data.nonce, tab.client.connection, true), true);
    assert.equal((await unsafe).status, 409);
    assert.match(await denied.end(), /safe mode/);

    const cancelled = await card(name);
    const twin = fakeTab(id, owner(app));

    Object.assign(twin.client, { appTab });
    await app.attach(twin.client);
    const pending = tap(cancelled.request.id);

    await until(() => !!waiting()?.customization?.pending, "an ambiguous address");
    assert.equal(probes(twin).length, 0);
    assert.equal(probes().length, 2);
    await post(`approvals/${encodeURIComponent(cancelled.request.id)}`, {
        source: "app",
        allow: false,
    });
    await cancelled.end();
    app.detach(twin.client);
    assert.equal((await pending).status, 409);

    const expiry = await card(name);

    app.customizations.returnMs = 100;
    app.detach(tab.client);
    assert.equal((await tap(expiry.request.id)).status, 409);
    assert.match(await expiry.end(), /did not return in time/);
    assert.deepEqual(candidates(), []);
    assert.deepEqual(candidates(other), []);
    assert.equal(
        ran.some((line) => line.startsWith(name)),
        false,
    );
    off(name, {});
});

test("a version that is refused once it ran leaves a new drop-in off, and no file of it", async (t) => {
    const name = "tried";

    await said(name, "begin");
    write(stagedIn(name), files(name, "1", 'throw new Error("no");'));
    ran.length = 0;

    // The server's part: no tab is asked.
    let next = await card(name);

    assert.equal((await tapped(name, next.request.id)).status, 409);
    assert.match(await next.end(), /tried\.ts stays off, and its files are as they were: no/);
    off(name, {});
    assert.deepEqual(ran, ["tried 1"]);
    write(stagedIn(name), files(name, "2"));

    // Each turn is a new card.
    const refused = async (
        answer: (hint: ExtensionCandidateHint, approval: string) => unknown,
        why: RegExp,
    ) => {
        next = await card(name);

        const { id: approval } = next.request;
        const result = await tapped(name, approval, (hint) => answer(hint, approval));

        assert.equal(result.status, 409);
        assert.equal(result.body.customization, undefined);
        assert.match(`${result.body.error}\n${await next.end()}`, why);
        off(name, {});

        const last = candidates().at(-1)!;
        const ended = tab.events.findLast(({ data }) => data?.kind === "extension_candidate_end");

        assert.equal(last.waitMs, app.customizations.reportMs);
        assert.deepEqual(ended?.data, {
            kind: "extension_candidate_end",
            module: name,
            url: last.entry.url,
        });
        assert.equal(
            other.events.some(({ data }) => data?.kind === "extension_candidate_end"),
            false,
        );
    };

    await refused(outcome(name, "import"), /stays off, .*did not import/);
    await refused(outcome(name, "registration"), /declares something/);
    // The word of the tab with the tap, which is not the one that asked.
    app.customizations.reportMs = 200;
    await refused(async (hint) => {
        assert.deepEqual(candidates(other), []);
        assert.equal(
            (await read(hint.entry.url)).headers.get("cache-control"),
            "private, no-store",
        );
        assert.equal(
            (await read(hint.entry.url, app.config.addUser("Gil", "guest").token)).status,
            404,
        );
        off(name, {});
        assert.equal(hint.replaces, null);
        assert.equal(hint.live, undefined);
        assert.equal(await say(name, hint, "ready"), false, "an import alone does not count");
    }, /did not say in time/);
    app.customizations.reportMs = 3000;
    // Decline from another tab, Stop, a role that is gone, and a staged file, while the tab tries it.
    await refused(async (hint, approval) => {
        await post(`approvals/${encodeURIComponent(approval)}`, { source: "app", allow: false });
        await say(name, hint, "prepared");
    }, /stays off, .*(answered or taken away|request ended) first/);
    await refused(async () => {
        await post(`c/${id}/abort`, {});
    }, /request ended first/);
    await refused(async (hint) => {
        t.mock.method(app, "steeringUser", () => undefined);
        assert.equal(await say(name, hint, "prepared"), false);
    }, /request ended first|left the session/);
    t.mock.restoreAll();
    await refused(async (hint) => {
        writeFileSync(join(stagedIn(name), name, "index.js"), "// other\n");
        await say(name, hint, "prepared");
    }, /staged files of tried\.ts changed meanwhile/);
    write(stagedIn(name), files(name, "2"));
    await refused(async (hint) => {
        write(dropIns, { "tried.txt": "theirs" });
        await say(name, hint, "prepared");
        await new Promise((done) => setTimeout(done, 50));
        rmSync(join(dropIns, "tried.txt"));
    }, /tried\.txt is in the drop-in folder already/);
    // It cannot be turned on: the files go again.
    await refused(async (hint) => {
        t.mock.method(app.config, "save", () => {
            throw new Error("the disk is full");
        });
        await say(name, hint, "prepared");
    }, /the disk is full/);
    t.mock.restoreAll();
    assert.deepEqual(disk(name, stagedIn(name)), files(name, "2"));
    assert.equal(existsSync(stagedIn(name, "applying")), false);
});

test("a yes from another tab turns on that version in 1 step, once the tab that asked found it good", async () => {
    const name = "trails";
    const one = files(name, "1");

    // A yes for a file of that name that is gone: it is no yes to this one.
    app.config.setExtensionEnabled(`${name}.ts`, true);
    await said(name, "begin");
    write(stagedIn(name), one);
    ran.length = 0;

    const { request, end } = await card(name);

    off(name, {}, true);

    const { status, body } = await tapped(
        name,
        request.id,
        async (hint) => {
            assert.deepEqual(ran, ["trails 1"]);
            off(name, {}, true);
            assert.equal(hint.replaces, null);
            assert.equal((await tap(request.id)).status, 404, "a second tap");
            await outcome(name, "prepared")(hint);
        },
        async (hint) => {
            assert.equal(hint.live, true);
            assert.equal(hint.entry.url, address(name));
            await outcome(name, "started")(hint);
        },
    );

    assert.equal(status, 200);
    assert.deepEqual(candidates(other), [], "the tab with the tap is not asked");
    assert.deepEqual(disk(name), one);
    assert.equal(app.loader.enabled(`${name}.ts`), true);
    assert.deepEqual(ran, ["trails 1"], "it ran 1 time");

    const hint = body.customization!;

    assert.equal(hint.url, address(name));
    assert.equal(hint.turnedOn, true);
    assert.match(
        await end(),
        /turned trails\.ts on: the staged version went live, in one step: trails\.ts, trails\/index\.js, trails\/v\.ts\.[\s\S]*started in the tab that asked/,
    );
    assert.deepEqual(
        tab.events.filter(
            ({ event, data }) => event === "customization" && data.kind === "extension",
        ),
        [],
        "only the tab with the tap chooses views",
    );

    // Undo in the notice: off, and the files stay, as for each drop-in. Then Pi's own puts them away.
    assert.equal(
        (await post(`extensions/${name}.ts`, { enabled: false, undo: "other" })).status,
        409,
    );
    assert.equal(
        (await post(`extensions/${name}.ts`, { enabled: false, undo: hint.undo })).status,
        200,
    );
    off(name, one);
    assert.match(await said(name, "undo"), /trails\.ts is off, as before .*its files are gone/);
    off(name, {});
    assert.equal(existsSync(join(dropIns, name)), false, "the name is free again");
    assert.deepEqual(disk(name, stagedIn(name, "applied/files")), one);
    assert.match(await said(name, "undo"), /taken back already/);
    assert.deepEqual(ran, ["trails 1"]);
});

test("one that is off keeps its own files through each no, and Undo brings them back, but never over newer work", async () => {
    const name = "older";
    const one = files(name, "1");
    const two = files(name, "2");

    write(dropIns, one);
    ran.length = 0;
    assert.match(await said(name, "begin"), /Copied 3 files of older\.ts, which is off/);
    write(stagedIn(name), two);

    let next = await card(name);

    write(dropIns, { "older/index.js": "// newer\n" });
    assert.equal((await tap(next.request.id)).status, 409);
    await next.end();
    assert.match(await said(name, "apply"), /live files changed since: older\/index\.js/);
    write(dropIns, one);

    // The owner turns the version from before on while the card waits.
    next = await card(name);
    await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    assert.equal((await tap(next.request.id)).status, 409);
    assert.match(await next.end(), /was turned on meanwhile\. This tap did not apply/);
    assert.deepEqual(ran, ["older 1"]);
    assert.equal(app.loader.enabled(`${name}.ts`), true, "that choice stays");
    await app.setExtensionEnabled(owner(app), `${name}.ts`, false);
    ran.length = 0;

    next = await card(name);
    assert.equal((await tapped(name, next.request.id, outcome(name, "import"))).status, 409);
    await next.end();
    off(name, one);

    // It starts nowhere: its own files again, and off.
    next = await card(name);

    const back = await tapped(
        name,
        next.request.id,
        outcome(name, "prepared"),
        outcome(name, "failed"),
    );

    assert.equal(back.status, 409);
    assert.match(await next.end(), /was turned on, and is off again: its browser part threw/);
    off(name, one);
    assert.deepEqual(disk(name, stagedIn(name, "applied/files")), two);

    const activate = async (word: string, first: () => void = () => {}) => {
        await said(name, "begin");
        write(stagedIn(name), two);
        next = await card(name);

        const result = await tapped(
            name,
            next.request.id,
            outcome(name, "prepared"),
            async (hint) => {
                first();
                await outcome(name, word)(hint);
            },
        );

        return { ...result, heard: await next.end() };
    };

    // A save since: that word is about another version, and turns nothing off.
    const saved = await activate("failed", () =>
        write(dropIns, { "older/index.js": "// newer\n" }),
    );

    assert.match(saved.heard, /was not turned off again: The live files changed since/);
    assert.equal(app.loader.enabled(`${name}.ts`), true);
    assert.equal(readFileSync(join(dropIns, name, "index.js"), "utf8"), "// newer\n");
    assert.match(await said(name, "undo"), /Not taken back: .*older\/index\.js[\s\S]*is on/);
    assert.equal(app.loader.enabled(`${name}.ts`), true);
    write(dropIns, two);
    assert.match(await said(name, "undo"), /is off, as before .*its files from before are back/);
    off(name, one);

    // Silence turns nothing off. A later staged change of it is an ordinary one, and so is its undo.
    app.customizations.reportMs = 300;
    await said(name, "begin");
    write(stagedIn(name), two);
    next = await card(name);
    assert.equal(
        (await tapped(name, next.request.id, outcome(name, "prepared"), () => {})).status,
        200,
    );
    assert.match(await next.end(), /That is not a failure/);
    app.customizations.reportMs = 3000;

    // The files as they are can go on this way too.
    await said(name, "undo");
    await said(name, "begin");
    next = await card(name);
    ran.length = 0;
    assert.equal(
        (await tapped(name, next.request.id, outcome(name, "prepared"), outcome(name, "started")))
            .status,
        200,
    );
    await next.end();
    assert.deepEqual(ran, ["older 1"]);
    assert.deepEqual(disk(name), one);
});

test("a shared helper binds the off card, the final choice, withdrawal and manual Undo", async (t) => {
    const name = "alpine";
    const initial = files(name, "1");
    const next = files(name, "2");
    const helper = "_alpine.js";
    const path = join(dropIns, helper);
    const original = 'export const label = "A";';
    const newer = 'export const label = "B";';
    const meta = stagedIn(name, "base.json");

    t.after(() => rmSync(path, { force: true }));
    ran.length = 0;
    write(dropIns, { ...initial, [helper]: original });
    next["alpine/v.ts"] = 'import { label } from "../_alpine.js"; export const v = label;';
    assert.match(await said(name, "begin"), /Copied 3 files/);
    write(stagedIn(name), next);

    // Even if the draft metadata now matches the replacement, the tap covers the previous inputs.
    const record = readFileSync(meta, "utf8");
    const changed = JSON.parse(record);
    const first = await card(name);

    assert.deepEqual(ran, []);
    assert.doesNotMatch(JSON.stringify(first.request), /_alpine|sharedDigests/);
    writeFileSync(path, newer);
    changed.sharedDigests[helper] = createHash("sha256").update(newer).digest("hex");
    writeFileSync(meta, JSON.stringify(changed));
    assert.equal((await tapped(name, first.request.id)).status, 409);
    assert.match(await first.end(), /changed while the card waited/);
    off(name, initial);
    assert.deepEqual(ran, []);
    assert.equal(readFileSync(path, "utf8"), newer);
    writeFileSync(meta, record);
    writeFileSync(path, original);

    const second = await card(name);
    const refused = await tapped(name, second.request.id, async (hint) => {
        assert.deepEqual(ran, ["alpine A"]);
        writeFileSync(path, newer);
        await outcome(name, "prepared")(hint);
    });

    assert.equal(refused.status, 409);
    assert.match(await second.end(), /Shared helpers changed/);
    off(name, initial);
    assert.equal(readFileSync(path, "utf8"), newer);
    writeFileSync(path, original);

    // The failed live revision still goes off, but its newer inputs prevent even automatic source restore.
    const third = await card(name);
    const failed = await tapped(name, third.request.id, outcome(name, "prepared"), async (hint) => {
        writeFileSync(path, newer);
        await outcome(name, "failed")(hint);
    });

    assert.equal(failed.status, 409);
    assert.match(await third.end(), /is off.*could not be restored: Shared helpers changed/);
    off(name, next);
    assert.match(await said(name, "undo"), /Shared helpers changed/);
    off(name, next);
    assert.equal(readFileSync(path, "utf8"), newer);
    writeFileSync(path, original);
    assert.match(await said(name, "undo"), /its files from before are back/);
    off(name, initial);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.deepEqual(candidates(other), []);
});

test("an example that is off goes on from its staged files", async () => {
    const name = "workbench";

    cpSync("docs/examples/workbench.ts", join(dropIns, "workbench.ts"));
    cpSync("docs/examples/workbench", join(dropIns, "workbench"), { recursive: true });

    const was = disk(name);

    await said(name, "begin");
    write(stagedIn(name), {
        "workbench/workbench.css": `${was["workbench/workbench.css"]}/* wider */\n`,
    });

    const { request, end } = await card(name);

    assert.equal(
        (await tapped(name, request.id, outcome(name, "prepared"), outcome(name, "started")))
            .status,
        200,
    );
    assert.match(await end(), /one step: workbench\/workbench\.css\./);
    assert.match(await said(name, "undo"), /its files from before are back/);
    off(name, was);
});

test("staged first use and re-enabling both check the retained record contract before any browser trial", async () => {
    const name = "trip";
    const path = `x/${name}/list/${id}`;
    const keep = readFileSync("test/records/checklist-v2.ts", "utf8").replace(
        'earlier: "project"',
        'earlier: "refuse"',
    );
    const prior = readFileSync("test/records/checklist-v1.ts", "utf8");

    const apply = async () => {
        const { request, end } = await card(name);
        const { status } = await tapped(name, request.id);

        return { status, text: await end() };
    };

    const list = async () => {
        const response = await fetch(`${origin}/api/${path}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(response.status, 200);

        return (await response.json()) as { revision: string; rows: unknown[] };
    };

    await said(name, "begin");
    write(stagedIn(name), { "trip.ts": keep });
    assert.equal((await apply()).status, 200);

    const item = { title: "Rope", carrier: "Lee", packed: true };

    assert.equal((await post(path, { revision: (await list()).revision, ...item })).status, 200);

    const saved = (await list()).rows;

    assert.equal(saved.length, 1);
    assert.match(await said(name, "undo"), /its files are gone/);
    off(name, {});

    // File absent, ledger retained. Omitting the declaration is not a reset.
    await said(name, "begin");
    write(stagedIn(name), files(name, "1"));

    const omitted = await apply();

    assert.equal(omitted.status, 409);
    assert.match(omitted.text, /restore the declaration/);
    off(name, {});

    // An off file with a valid declaration cannot be activated with an incompatible replacement either.
    rmSync(stagedIn(name), { recursive: true });
    write(dropIns, { "trip.ts": keep });
    await said(name, "begin");
    write(stagedIn(name), { "trip.ts": prior });

    const old = await apply();

    assert.equal(old.status, 409);
    assert.match(old.text, /version 2 needs newer code/);
    off(name, { "trip.ts": keep });
    write(stagedIn(name), { "trip.ts": keep });
    assert.equal((await apply()).status, 200);
    assert.deepEqual((await list()).rows, saved);

    await said(name, "begin");
    write(stagedIn(name), files(name, "1"));
    assert.match(
        await said(name, "apply"),
        /Not applied: web\.records: restore the declaration with its original record set name\\n/,
    );
    assert.deepEqual((await list()).rows, saved);
    assert.deepEqual(candidates(), []);
    assert.deepEqual(candidates(other), []);
});

test("after a bridge save, Undo and Apply name the required declaration without quoting it", async () => {
    const name = "readings";
    const path = `x/${name}/list/${id}`;
    const legacy = readFileSync("test/record-fields/readings-v1.ts", "utf8");
    const bridge = readFileSync("docs/examples/readings.ts", "utf8");
    const refusal =
        /Not applied: web\.adoptRecords: restore the declaration with its original name and primary document kind\\n/;
    const renamed = bridge
        .replace("x.readings.list", "x.readings.other")
        .replace('"list"', '"other"');

    write(dropIns, { "readings.ts": legacy });
    await app.setExtensionEnabled(owner(app), "readings.ts", true);
    await said(name, "begin");
    write(stagedIn(name), { "readings.ts": bridge });
    assert.match(await said(name, "apply"), /is live/);
    const response = await fetch(`${origin}/api/${path}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    assert.equal(response.status, 200);
    const { revision } = (await response.json()) as { revision: string };
    const changes = [{ add: { name: "Cold", value: 7, note: "bench" } }];

    assert.equal((await post(path, { action: "save", revision, changes })).status, 200);
    assert.match(await said(name, "undo"), refusal);
    await said(name, "begin");

    const switched = bridge.replace('web.adoptRecords("list", Readings,', 'web.records("list",');

    for (const source of [legacy, renamed, switched]) {
        write(stagedIn(name), { "readings.ts": source });
        assert.match(await said(name, "apply"), refusal);
    }

    write(stagedIn(name), { "readings.ts": bridge.replace("x.readings.list", "x.other.list") });
    assert.match(
        await said(name, "apply"),
        /Not applied: web\.adoptRecords: use this module's exact primary kind and omit the v1 row id from fields\\n/,
    );
    assert.deepEqual(disk(name), { "readings.ts": bridge });
});

test("a start after a cut-off first version turns it off before anything of it runs", async () => {
    for (const [at, had] of [{}, files("cut", "old")].entries()) {
        const folder = join(root, `cut-${at}`);

        mkdirSync(join(folder, "built-in"), { recursive: true });
        mkdirSync(join(folder, "drop-ins"));

        const dropIn = realpathSync.native(join(folder, "drop-ins"));
        const said: string[] = [];
        let on = false;
        let fails = true;

        const start = async () => {
            const loader = new ExtensionLoader(
                createRegistry(),
                {} as PocketHost,
                { builtIn: join(folder, "built-in"), dropIn },
                () => on,
                {
                    notify: (_level, message) => said.push(message),
                    turnOff: () => {
                        if (fails) {
                            throw new Error("the disk is full");
                        }

                        on = false;
                    },
                },
            );

            await loader.loadAll();
            assert.equal(loader.enabled("cut.ts"), false);
            await loader.close();
        };

        write(dropIn, had);
        beginStage(dropIn, "cut.ts", at === 0);
        write(join(dropIn, ".staged", "cut", "files"), files("cut", "new"));
        ran.length = 0;

        // All of its files are in place, and it is on: the server stops there.
        putLive(dropIn, readFirst(dropIn, "cut.ts"));
        on = true;
        await start();
        assert.match(said.at(-1)!, /could not be put back: the disk is full/);
        assert.deepEqual(ran, []);
        fails = false;
        await start();
        assert.match(said.at(-1)!, /was cut off, so it is off, and its files from before are back/);
        assert.deepEqual(disk("cut", dropIn), had);
        assert.equal(on, false);

        // A file that was edited since stays, and it is off all the same.
        rmSync(join(dropIn, ".staged"), { recursive: true });
        beginStage(dropIn, "cut.ts", at === 0);
        write(join(dropIn, ".staged", "cut", "files"), files("cut", "new"));
        putLive(dropIn, readFirst(dropIn, "cut.ts"));
        on = true;
        write(dropIn, { "cut/index.js": "// newer\n" });
        await start();
        assert.match(said.at(-1)!, /edited since and stay: cut\/index\.js/);
        assert.deepEqual(disk("cut", dropIn), { ...had, "cut/index.js": "// newer\n" });
        assert.deepEqual([on, ran], [false, []]);
    }
});
