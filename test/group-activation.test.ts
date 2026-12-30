// A shared helper changes with every drop-in that uses it: 1 card of its own names them all, all of them load and are
// tried before the first file changes, and any refusal keeps the old versions running. Real routes and source journal.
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
import * as groupStore from "../src/server/staged-groups.ts";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionCandidateHint } from "../src/server/customizations.ts";
import { createGroupRegistry } from "../src/server/group-registry.ts";
import { createHandler } from "../src/server/http.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /call (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall("apply_customization", JSON.parse(args))], {
              stopReason: "toolUse",
          });
});
const HELPER = "_words.ts";
const helper = (v: number) =>
    `(globalThis as any).ran.push("words ${v}");\nexport const ${v === 1 ? "say" : "tell"} = (name: string) => name + " ${v}";\n`;

/** A drop-in on the helper as version `v` has it: the helper's export has another name in each, so no mix can load. */
const member = (name: string, v: number, more = ""): Record<string, string> => ({
    [`${name}.ts`]: `/** ${name}. */
import { ${v === 1 ? "say" : "tell"} as words } from "./${name}/words.ts";
const mark = (globalThis as any);
mark.ran.push("${name} ${v}");
export default (_host: object, web: any) => {
    web.client("${name}");
    web.route("GET", "v", () => ({ words: words("${name}") }));
    web.provide?.({ v: ${v} });
    web.onDispose(() => mark.seen.push("${name} ${v} went: " + mark.now()));
    ${more}
    return { name: "${name}-ext" };
};
`,
    [`${name}/words.ts`]: `export * from "../${HELPER}";\n`,
    [`${name}/index.js`]: `export default () => {}; // ${v}\n`,
});
/** Uses none of it, and must not run again. */
const solo = {
    "solo.ts": `(globalThis as any).ran.push("solo");
export default (_host: object, web: any) => { web.route("GET", "v", () => ({ words: "solo" })); };\n`,
};
const one: Record<string, string> = {
    [HELPER]: helper(1),
    ...member("clock", 1),
    ...member("desk", 1),
};
const two: Record<string, string> = {
    [HELPER]: helper(2),
    ...member("clock", 2),
    ...member("desk", 2),
};
const world = globalThis as unknown as { ran: string[]; seen: string[]; now: () => string };

world.ran = [];
world.seen = [];

let app: App;
let server: Server;
let origin = "";
let id: ConversationId;
let tab: ReturnType<typeof fakeTab>;
let other: ReturnType<typeof fakeTab>;

const write = (folder: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
    }
};

const draft = join(dropIns, ".staged", ".groups", HELPER, "draft", "files");
const disk = () =>
    Object.fromEntries(
        (readdirSync(dropIns, { recursive: true }) as string[])
            .filter((path) => /^(?:clock|desk|_words)\b.*\.(?:ts|js)$/.test(path))
            .sort()
            .map((path) => [path, readFileSync(join(dropIns, path), "utf8")]),
    );
const sorted = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));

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

    return {
        status: response.status,
        body: (await response.json()) as { error?: string; current?: boolean },
    };
}

const words = async (name: string) => {
    const response = await fetch(`${origin}/api/x/${name}/v`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    return ((await response.json()) as { words: string }).words;
};

const address = (name: string) =>
    app.webs.clients(owner(app)).find((each) => each.module === name)?.url;

async function start() {
    app = await openApp(model, data);
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    /** What a cleanup can see of both at that moment. */
    world.now = () =>
        ["clock", "desk"]
            .map((name) => {
                const found = app.webs.match(name, "GET", ["v"], owner(app));

                return found && "route" in found
                    ? (found.route.handle({} as never) as { words: string }).words
                    : "none";
            })
            .join(", ");

    for (const name of ["clock", "desk", "solo"]) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }
}

beforeEach(async () => {
    rmSync(join(dropIns, ".staged"), { recursive: true, force: true });
    write(dropIns, { ...one, ...solo });
    rmSync(join(dropIns, "third.ts"), { force: true });

    if (!server?.listening) {
        await start();
    } else {
        for (const name of ["clock", "desk", "solo"]) {
            await app.reloadExtension(`${name}.ts`).catch(() => {});
        }
    }

    app.customizations.reportMs = 3000;
    id = await newSession(app);
    tab = fakeTab(id, owner(app));
    other = fakeTab(id, owner(app));
    await app.attach(tab.client);
    await app.attach(other.client);
    world.ran.length = 0;
    world.seen.length = 0;
});

async function stop() {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
}

after(async () => {
    if (server?.listening) {
        await stop();
    }

    cleanUp();
});

const waiting = () => app.approvals.forConversation(id)[0];

async function call(action: string, more: object = {}) {
    const args = {
        kind: "extension_group",
        file: HELPER,
        action,
        ...(action === "apply" ? { summary: "say it in other words" } : {}),
        ...more,
    };
    const sent = await post(`c/${id}/submit`, {
        text: `call ${JSON.stringify(args)}`,
        requestId: crypto.randomUUID(),
        tab: tab.client.id,
        connection: tab.client.connection,
    });

    assert.equal(sent.status, 200);
}

async function said(...args: Parameters<typeof call>) {
    const heard = (await modelTexts(app, id)).length;

    await call(...args);
    await until(() => !app.isBusy(id), "the call");
    assert.equal(waiting(), undefined);

    return (await modelTexts(app, id)).slice(heard).join("\n");
}

async function card(action = "apply", target: object = {}) {
    const heard = (await modelTexts(app, id)).length;

    await call(action, target);
    await until(() => waiting() !== undefined, "the card");

    return {
        request: waiting()!,
        end: async () => {
            await until(() => !app.isBusy(id), "the call");

            // The synthetic model records the tool answer as a JSON string. Read its diagnostic as it was sent.
            return (await modelTexts(app, id)).slice(heard).join("\n").replaceAll('\\"', '"');
        },
    };
}

type Request = Awaited<ReturnType<typeof card>>["request"];

const tap = (request: Request, group = request.customization!.group?.digest, token?: string) =>
    post(
        `approvals/${encodeURIComponent(request.id)}`,
        {
            source: "app",
            allow: true,
            customization: true,
            connection: tab.client.connection,
            group: { schema: "group-2", digest: group },
        },
        token,
    );

const hints = (kind = "extension_candidate", from = tab) =>
    from.events
        .filter(({ event, data }) => event === "customization" && data.kind === kind)
        .map(({ data }) => data as unknown as ExtensionCandidateHint);

const answer = (hint: ExtensionCandidateHint, outcome: string) =>
    post(`extensions/${hint.file}/browser`, { nonce: hint.nonce, outcome });

/** Tap, wait for the question about each member, and answer them. `first` runs when both are asked. */
async function tapped(
    request: Request,
    outcomes: Record<string, string>,
    first: () => unknown = () => {},
) {
    const count = hints().length;
    const result = tap(request);

    const early = await Promise.race([
        result,
        until(() => hints().length === count + 2, "both questions"),
    ]);

    assert.equal(early, undefined, JSON.stringify(early));
    await first();

    for (const hint of hints().slice(count)) {
        await answer(hint, outcomes[hint.module] ?? "prepared");
    }

    return result;
}

/** Everything is version 1, for everyone, and nobody ran anything of it again. */
async function unchanged(addresses: (string | undefined)[], live = sorted(one)) {
    assert.deepEqual(disk(), live);
    assert.deepEqual([await words("clock"), await words("desk")], ["clock 1", "desk 1"]);
    assert.deepEqual([address("clock"), address("desk")], addresses);
    assert.equal(world.seen.filter((each) => / 1 went/.test(each)).length, 0);
}

test("the registry shows a whole list at once, and tells each listener once", () => {
    const registry = createGroupRegistry();
    const make = (name: string, task?: object) =>
        defineExtension({ name, ...(task ? { tasks: [task] } : {}) } as never);
    const task = { definition: { name: "same" } };
    const core = make("core", task);
    const told: string[][] = [];
    const errors: string[] = [];
    const installed = () => registry.snapshot().installed();

    registry.install(core);
    registry.install(make("a"));
    registry.subscribe(() => {
        assert.throws(() => registry.install(make("late")), /changes right now/);

        throw new Error("a listener");
    });
    registry.subscribe(() => told.push(installed().map(({ name }) => name)));

    const before = installed();
    const list = [core, make("a"), make("b")];
    const next = registry.prepare(list);

    assert.deepEqual(installed(), before, "a ready list is not there yet");
    next.swap();
    assert.deepEqual(installed(), list);
    assert.deepEqual(told, []);
    next.tell((error) => errors.push((error as Error).message));
    assert.deepEqual(told, [["core", "a", "b"]]);
    assert.deepEqual(errors, ["a listener"]);
    assert.equal(registry.snapshot().task("same"), task, "a task that stays is the same one");

    // A clash in the last one, and a task that would be another: not even the first is there.
    assert.throws(() => registry.prepare([make("x", task), make("y", task)]), /already installed/);
    assert.deepEqual(installed(), list);
    assert.equal(told.length, 1);
});

test("2 consumers and their helper change in 1 step, after 1 card that names them all", async () => {
    const before = [address("clock"), address("desk")];
    const begun = await said("begin");

    assert.match(begun, /Copied _words\.ts and all of clock\.ts, desk\.ts, which use it, to /);
    assert.equal(existsSync(join(draft, "solo.ts")), false);
    write(draft, two);

    // Not as a single extension, and not under another kind's name.
    assert.match(await said("begin", { kind: "extension_staged" }), /Only a drop-in extension/);
    assert.match(await said("apply", { file: "desk.ts" }), /this file is not one/);

    const { request, end } = await card();
    const { group, ...rest } = request.customization!;

    assert.deepEqual(rest, { file: HELPER, title: HELPER, summary: "say it in other words" });
    assert.deepEqual(group!.members, [
        { file: "clock.ts", files: ["clock.ts", "clock/index.js"] },
        { file: "desk.ts", files: ["desk.ts", "desk/index.js"] },
    ]);
    assert.equal(request.ownerOnly, true);

    // A tap that does not name this very change is none, and the card stays.
    for (const wrong of [
        undefined,
        group!.digest,
        { schema: "group-1", digest: group!.digest },
        { schema: "group-2", digest: "0".repeat(64) },
    ]) {
        const refused = await post(`approvals/${encodeURIComponent(request.id)}`, {
            source: "app",
            allow: true,
            customization: true,
            ...(wrong === undefined ? {} : { group: wrong }),
        });

        assert.equal(refused.status, 409);
        assert.match(refused.body.error!, /Reload Pi Pocket to see what this changes/);
    }

    // Nor is one from another tab of the owner's, which does not try it.
    const elsewhere = await post(`approvals/${encodeURIComponent(request.id)}`, {
        source: "app",
        allow: true,
        customization: true,
        connection: other.client.connection,
        group: { schema: "group-2", digest: group!.digest },
    });

    assert.equal(elsewhere.status, 409);
    assert.match(elsewhere.body.error!, /Only the tab that asked for this can allow it/);

    const guest = app.config.addUser("Gia", "guest");

    assert.equal((await tap(request, undefined, guest.token)).status, 403);
    assert.equal(waiting()?.id, request.id);
    assert.deepEqual(world.ran, [], "nothing of it ran before the tap");

    const hello = tab.events.filter(({ event }) => event === "hello").length;
    const result = await tapped(request, {}, async () => {
        assert.deepEqual(
            hints().map(({ file, live }) => [file, live]),
            [
                ["clock.ts", undefined],
                ["desk.ts", undefined],
            ],
        );
        assert.deepEqual(world.ran, ["words 2", "clock 2", "words 2", "desk 2"]);
        await unchanged(before);

        // Both are live before either is asked whether it started.
        void until(() => hints().length === 4, "both live").then(async () => {
            assert.deepEqual([await words("clock"), await words("desk")], ["clock 2", "desk 2"]);

            for (const hint of hints().slice(2)) {
                assert.equal(hint.live, true);
                assert.equal(hint.entry.url, address(hint.module));
                await answer(hint, "started");
            }
        });
    });

    assert.equal(result.status, 200);
    assert.match(
        await end(),
        /_words\.ts is live with clock\.ts, desk\.ts, in one step\.[\s\S]*Each browser part started/,
    );
    assert.deepEqual(disk(), sorted(two));
    assert.deepEqual([await words("clock"), await words("desk")], ["clock 2", "desk 2"]);
    assert.deepEqual(world.seen, ["clock 1 went: clock 2, desk 2", "desk 1 went: clock 2, desk 2"]);
    assert.deepEqual(hints("extension_candidate", other), [], "only the tab that asked tries it");
    assert.equal(world.ran.join(" ").includes("solo"), false);

    // No list that a tab got has the new version of only one of them.
    const lists = tab.events
        .filter(({ event }) => event === "hello")
        .slice(hello)
        .map(({ data }) =>
            (data as { server: { ui: { module: string; url: string }[] } }).server.ui
                .filter(({ module }) => module === "clock" || module === "desk")
                .map(({ url }) => before.includes(url)),
        );

    assert.ok(lists.length > 0);
    assert.ok(lists.every((each) => each[0] === each[1]));

    // The files that were put in place are the ones that run: a watch finds nothing to load.
    world.ran.length = 0;
    app.loader.watch();
    write(dropIns, { "solo.ts": `${solo["solo.ts"]}// saved\n` });
    await until(() => world.ran.includes("solo"), "the other one to load again");
    await new Promise((done) => setTimeout(done, 500));
    app.loader.stopWatching();
    assert.deepEqual(world.ran, ["solo"]);

    // Taking it back is a change like it: a card and a tap of its own, and its first part runs only then.
    world.ran.length = 0;

    const back = await card("undo");
    const { group: undone } = back.request.customization!;

    assert.equal(undone!.undo, true);
    assert.notEqual(undone!.digest, group!.digest);
    assert.equal(
        (await tap(back.request, group!.digest)).status,
        409,
        "the first yes is none for it",
    );
    assert.deepEqual(world.ran, []);
    assert.deepEqual(disk(), sorted(two));

    const count = hints().length;
    const undoing = tapped(back.request, {});

    await until(() => hints().length === count + 4, "the versions before to be live");

    for (const hint of hints().slice(count + 2)) {
        await answer(hint, hint.module === "desk" ? "failed" : "started");
    }

    // One that fails after an undo stays: 2 versions do not take turns.
    assert.equal((await undoing).status, 409);
    assert.match(
        await back.end(),
        /desk\.ts threw as it started[\s\S]*The earlier version stays live/,
    );
    assert.deepEqual(disk(), sorted(one));
    assert.deepEqual([await words("clock"), await words("desk")], ["clock 1", "desk 1"]);
    write(dropIns, two);

    for (const name of ["clock", "desk"]) {
        await app.reloadExtension(`${name}.ts`);
    }

    // An ordinary save still goes live for the others that use the helper, as before.
    write(dropIns, one);

    for (const name of ["clock", "desk"]) {
        await app.reloadExtension(`${name}.ts`);
    }

    assert.deepEqual([await words("clock"), await words("desk")], ["clock 1", "desk 1"]);
});

/** Use the real customization tool and approval endpoint. Only the model and asking tab are scripted. */
const explicit = (members: string[], helpers: string[] = []) => ({
    file: undefined,
    schema: "group-2",
    members,
    helpers,
});
const draftOf = ({ members, helpers }: ReturnType<typeof explicit>) =>
    join(dropIns, ".staged", ".groups", groupStore.groupKey(members, helpers), "draft", "files");

test("group-2: independent roots, fresh generation, safe refusal, private trial, Apply and Undo", async () => {
    const target = explicit(["clock.ts", "solo.ts"]);
    const folder = draftOf(target);
    const replacement = solo["solo.ts"].replace('words: "solo"', 'words: "new"');
    const browser = { "clock/index.js": "export default () => {}; // new\n" };

    assert.match(await said("begin", target), /Copied clock\.ts, solo\.ts/);
    assert.ok(!existsSync(join(folder, HELPER)));
    write(folder, {
        ...browser,
        "solo.ts": replacement.replace(
            "web.route",
            'throw new TypeError("private text\\n    at fake (" + import.meta.url + ":1:5)"); web.route',
        ),
    });

    const broken = await card("apply", target);
    const group = broken.request.customization!.group!;

    assert.equal(group.schema, "group-2");
    assert.deepEqual(group.helpers, []);
    assert.deepEqual(group.members, [
        { file: "clock.ts", files: ["clock/index.js"] },
        { file: "solo.ts", files: ["solo.ts"] },
    ]);
    assert.deepEqual(world.ran, []);
    assert.equal((await tap(broken.request)).status, 409);

    const receipt = await broken.end();

    assert.match(
        receipt,
        /"module":"solo\.ts","phase":"server-load","reason":"setup","errorClass":"TypeError","location":\{"file":"solo\.ts","line":2,"column":\d+/,
    );
    assert.doesNotMatch(receipt, /private text|file:\/\/|\?v=/);
    assert.deepEqual(hints(), []);
    assert.equal(await words("solo"), "solo");
    write(folder, { "solo.ts": replacement });

    const stale = await card("apply", target);

    await app.reloadExtension("solo.ts");
    world.ran.length = 0;
    assert.equal((await tap(stale.request)).status, 409, "same bytes, new generation");
    await stale.end();
    assert.deepEqual(world.ran, []);

    for (const action of ["apply", "undo"]) {
        const count = hints().length;
        const live = await card(action, target);

        assert.notEqual(
            live.request.customization!.group!.digest,
            stale.request.customization!.group!.digest,
        );
        assert.equal(
            (await tap(live.request, stale.request.customization!.group!.digest)).status,
            409,
        );

        const result = tap(live.request);

        await until(() => hints().length === count + 1, "private trial");
        assert.equal(await words("solo"), action === "apply" ? "solo" : "new");
        await answer(hints().at(-1)!, "prepared");
        await until(() => hints().length === count + 2, "live");
        await answer(hints().at(-1)!, "started");
        assert.equal((await result).status, 200);
        assert.match(await live.end(), /Each browser part started/);
        assert.equal(await words("solo"), action === "apply" ? "new" : "solo");
    }
});

test("group-2: one consumer, two helpers, exact inverse only", async () => {
    const target = explicit(["solo.ts"], ["_fresh.ts", "_units.js"]);
    const folder = draftOf(target);
    const root = join(dropIns, "_fresh.ts");
    const units = join(dropIns, "_units.js");
    const code = 'export const value = "new";\n';
    const next = {
        "_fresh.ts": 'export { value } from "./_units.js";\n',
        "_units.js": code,
        "solo.ts":
            'import { value } from "./_fresh.ts";\n' +
            solo["solo.ts"].replace('words: "solo"', "words: value"),
    };

    try {
        assert.match(await said("begin", target), /Create _fresh\.ts, _units\.js/);
        write(folder, { ...next, ...solo });
        assert.match(await said("apply", target), /unreachable-new-helper/);
        write(folder, next);

        const changed = await card("apply", target);

        assert.ok(!existsSync(root));
        assert.deepEqual(world.ran, []);
        assert.deepEqual(
            changed.request.customization!.group!.helpers,
            target.helpers.map((file) => ({ file, operation: "create" })),
        );
        write(dropIns, { "_units.js": "// unrelated\n" });
        assert.equal((await tap(changed.request)).status, 409);
        await changed.end();
        assert.deepEqual(world.ran, []);
        assert.equal(readFileSync(units, "utf8"), "// unrelated\n");
        rmSync(units);

        const apply = await card("apply", target);

        assert.equal((await tap(apply.request)).status, 200);
        assert.match(await apply.end(), /is live/);
        assert.equal(await words("solo"), "new");

        const back = await card("undo", target);

        assert.deepEqual(
            back.request.customization!.group!.helpers,
            target.helpers.map((file) => ({ file, operation: "remove-created" })),
        );
        assert.equal((await tap(back.request)).status, 200);
        await back.end();
        assert.equal(await words("solo"), "solo");
        assert.ok(!existsSync(root) && !existsSync(units));
    } finally {
        rmSync(root, { force: true });
        rmSync(units, { force: true });
    }
});

test("group-2: one existing helper, no grant widening or new outside consumer between consent and tap", async () => {
    const target = explicit(["solo.ts"], ["_sole.ts"]);
    const folder = draftOf(target);
    const source =
        'import { value } from "./_sole.ts";\n' +
        solo["solo.ts"].replace('words: "solo"', "words: value");

    try {
        write(dropIns, { "_sole.ts": 'export const value = "before";\n', "solo.ts": source });
        await app.reloadExtension("solo.ts");
        assert.match(await said("begin", target), /Copied solo[.]ts, _sole[.]ts/);
        write(folder, {
            "_sole.ts": 'export const value = "after";\n',
            "solo.ts": source.replace(
                "web.route",
                'web.route("GET", "more", () => ({}), { access: "view" }); web.route',
            ),
        });

        const wider = await card("apply", target);

        assert.equal((await tap(wider.request)).status, 409);
        assert.match(await wider.end(), /"module":"solo.ts","phase":"reach"/);
        assert.equal(await words("solo"), "before");
        write(folder, { "solo.ts": source });

        const stale = await card("apply", target);

        write(dropIns, {
            "third.ts": 'import "./_sole.ts";\nexport default () => ({ name: "third" });\n',
        });
        await app.setExtensionEnabled(owner(app), "third.ts", true);
        world.ran.length = 0;
        assert.equal((await tap(stale.request)).status, 409);

        const refusal = await stale.end();

        assert.match(refusal, /omitted-enabled-consumer/);
        assert.doesNotMatch(refusal, /third[.]ts/);
        assert.deepEqual(world.ran, []);
        await app.setExtensionEnabled(owner(app), "third.ts", false);

        for (const action of ["apply", "undo"]) {
            const next = await card(action, target);

            assert.deepEqual(next.request.customization!.group!.helpers, [
                { file: "_sole.ts", operation: "edit" },
            ]);
            assert.equal((await tap(next.request)).status, 200);
            await next.end();
            assert.equal(await words("solo"), action === "apply" ? "after" : "before");
        }
    } finally {
        await app.setExtensionEnabled(owner(app), "third.ts", false).catch(() => {});
        rmSync(join(dropIns, "_sole.ts"), { force: true });
    }
});

test("group-2: only a failed live start reverses a created helper; a new generation cannot erase it", async () => {
    const target = explicit(["clock.ts"], ["_fresh.ts"]);
    const folder = draftOf(target);
    const path = join(dropIns, "_fresh.ts");
    const helper = 'export const fresh = "new";\n';
    const next = {
        "_fresh.ts": helper,
        "clock.ts": 'import "./_fresh.ts";\n' + one["clock.ts"],
        "clock/index.js": "export default () => {}; // new\n",
    };

    try {
        for (const outcome of ["failed", "started"]) {
            assert.match(await said("begin", target), /Create _fresh[.]ts/);
            write(folder, next);

            if (outcome === "failed") {
                const refused = await card("apply", target);
                const tapIt = tap(refused.request);

                await until(() => hints().length === 1, "private trial");
                await answer(hints()[0]!, "setup");
                assert.equal((await tapIt).status, 409);
                assert.match(
                    await refused.end(),
                    /"module":"clock.ts","phase":"browser-prepare","reason":"setup"/,
                );
                assert.ok(!existsSync(path));
            }

            const count = hints().length;
            const apply = await card("apply", target);
            const tapped = tap(apply.request);

            await until(() => hints().length === count + 1, "trial");
            await answer(hints().at(-1)!, "prepared");
            await until(() => hints().length === count + 2, "live");
            assert.equal(readFileSync(path, "utf8"), helper);
            await answer(hints().at(-1)!, outcome);
            assert.equal((await tapped).status, outcome === "failed" ? 409 : 200);
            await apply.end();

            if (outcome === "failed") {
                assert.ok(!existsSync(path));
                assert.equal(readFileSync(join(dropIns, "clock.ts"), "utf8"), one["clock.ts"]);
            }
        }

        await app.reloadExtension("clock.ts");
        assert.match(await said("undo", target), /created-helper-needs-original-live-generation/);
        assert.equal(readFileSync(path, "utf8"), helper);
    } finally {
        rmSync(path, { force: true });
    }
});

test("group-2: unlisted consumer, off member, malformed group, late and missing imports fail closed", async () => {
    const target = explicit(["solo.ts"], ["_fresh.ts"]);
    const folder = draftOf(target);

    assert.match(await said("begin", explicit(["clock.ts"], [HELPER])), /validate|reach/);
    assert.match(await said("begin", explicit(["missing.ts", "solo.ts"])), /validate|reach/);
    assert.match(await said("begin", { ...target, file: HELPER }), /extension_group takes/);
    assert.match(await said("begin", { ...target, helpers: undefined }), /extension_group takes/);
    assert.match(await said("begin", { ...target, schema: "group-1" }), /group-2/);
    assert.match(await said("begin", target), /Copied/);
    write(folder, {
        "_fresh.ts": "export {};\n",
        "solo.ts": 'import "./_absent.ts";\n' + solo["solo.ts"],
    });
    assert.match(await said("apply", target), /validate|static-walk/);
    assert.deepEqual(world.ran, []);
    write(folder, {
        "_fresh.ts": "export {};\n",
        "solo.ts": "const later = (path:string) => import(path);\n" + solo["solo.ts"],
    });
    assert.match(await said("apply", target), /static-walk/);
    write(folder, { "solo.ts": 'const later = () => import("./_fresh.ts");\n' + solo["solo.ts"] });

    const attempt = await card("apply", target);

    assert.deepEqual(world.ran, []);
    assert.equal((await tap(attempt.request)).status, 409);
    assert.match(await attempt.end(), /unexpected-or-late-import/);
    assert.ok(!existsSync(join(dropIns, "_fresh.ts")));
});

test("a bad second member leaves the first as it was, on the server and in the tab", async () => {
    const before = [address("clock"), address("desk")];

    await said("begin");

    const refused = async (
        files: Record<string, string>,
        why: RegExp,
        outcomes?: Record<string, string>,
        first?: () => unknown,
    ) => {
        world.seen.length = 0;
        write(draft, files);

        const { request, end } = await card();
        const asked = hints().length;
        const ended = hints("extension_candidate_end").length;
        const result = await (outcomes ? tapped(request, outcomes, first) : tap(request));

        assert.equal(result.status, 409);

        const heard = await end();

        assert.match(heard, why);
        assert.doesNotMatch(heard + result.body.error, /private text|file:\/\/|\?v=|\n    at /);
        assert.match(heard, /What ran before still runs, all of it/);
        await unchanged(before);
        assert.deepEqual(
            hints("extension_candidate_end")
                .slice(ended)
                .map((each) => (each as unknown as { url: string }).url),
            hints()
                .slice(asked)
                .map(({ entry }) => entry.url),
            "what the tab set up goes",
        );
    };

    // Its server part throws after the first one loaded. No tab hears of either.
    await refused(
        {
            ...two,
            ...member("desk", 2, 'throw new TypeError("private text: " + import.meta.url);'),
        },
        /"module":"desk\.ts","phase":"server-load","reason":"setup","errorClass":"TypeError","location":\{"file":"desk\.ts","line":10,"column":11\}/,
    );
    assert.deepEqual(hints(), []);
    assert.deepEqual(
        world.seen.map((each) => each.split(" went")[0]).sort(),
        ["clock 2", "desk 2"],
        "both candidates were cleaned up",
    );

    // It still needs the export that the helper had before.
    await refused(
        { ...two, ...member("desk", 1) },
        /"module":"desk\.ts".*"reason":"import","errorClass":"SyntaxError"/,
    );
    await refused(
        { ...two, "desk/words.ts": two["desk/words.ts"] + 'throw new Error("private text");\n' },
        /"module":"desk\.ts".*"reason":"import".*"file":"desk\/words\.ts","line":2,"column":7/,
    );

    // Both claim one name.
    const twice =
        'web.command("say-it", { description: "x", scope: "global", handler: () => {} });';

    await refused(
        { ...member("clock", 2, twice), ...member("desk", 2, twice) },
        /already has a command named \/say-it/,
        {},
    );

    // More people could call something than now. The card does not say that.
    await refused(
        {
            ...two,
            ...member("desk", 2, 'web.route("GET", "more", () => ({}), { access: "view" });'),
        },
        /desk\.ts would reach further than now: everyone who can see all sessions can call GET more/,
    );

    // The tab sets the first one up, and refuses the second.
    await refused(two, /desk\.ts: its browser module did not import/, { desk: "import" });

    // The disk refuses when all files are in place.
    const settle = app.webs.settle.bind(app.webs);
    let count = 0;

    app.webs.settle = (part) => {
        if (++count === 2) {
            throw new Error("the second does not settle");
        }

        settle(part);
    };

    try {
        await refused(two, /the second does not settle/, {});
    } finally {
        app.webs.settle = settle;
    }

    assert.equal(count, 2);
});

test("a stale person, tab, draft or live file stops the whole change at the last moment", async (t) => {
    const before = [address("clock"), address("desk")];

    await said("begin");
    write(draft, two);

    const stopped = async (change: () => unknown, why: RegExp, back: () => unknown = () => {}) => {
        const { request, end } = await card();
        const result = await tapped(request, {}, change);

        assert.equal(result.status, 409);
        assert.match(`${result.body.error}\n${await end()}`, why);
        await back();
        await unchanged(before);
    };

    const live = (path: string) => [
        () => write(dropIns, { [path]: `${one[path as keyof typeof one]!}// newer\n` }),
        async () => {
            assert.match(readFileSync(join(dropIns, path), "utf8"), /newer/, "newer work stays");
            write(dropIns, one);

            // Whoever asked for the status meanwhile has a load of that save on its way.
            for (const name of ["clock", "desk"]) {
                await app.reloadExtension(`${name}.ts`);
            }

            world.seen.length = 0;
            before.splice(0, 2, address("clock"), address("desk"));
        },
    ];

    await stopped(
        live(HELPER)[0]!,
        /_words\.ts|not the ones that run|input changed/,
        live(HELPER)[1],
    );
    await stopped(
        live("desk/index.js")[0]!,
        /desk\/index\.js|not the ones|input changed|newer load/,
        live("desk/index.js")[1],
    );
    await stopped(
        () => write(draft, { "clock/index.js": "// other\n" }),
        /(?:files|input) changed/,
        () => write(draft, two),
    );
    await stopped(() => post(`c/${id}/abort`, {}), /request ended first/);
    await stopped(
        () =>
            post(`approvals/${encodeURIComponent(waiting()!.id)}`, { source: "app", allow: false }),
        /(?:answered or taken away|request ended) first/,
    );
    await stopped(
        () => {
            t.mock.method(app.attribution, "requesterOf", () =>
                String(app.config.addUser("Gil", "guest").user.id),
            );
        },
        /request ended first|left the session/,
        () => t.mock.restoreAll(),
    );
    await stopped(
        () => {
            app.detach(tab.client);
        },
        /left the session|request ended/,
        () => app.attach(tab.client),
    );

    // Someone turns on another one that uses the helper: it would get the new code unseen.
    write(dropIns, {
        "third.ts": `import "./${HELPER}";\nexport default () => ({ name: "third" });\n`,
    });
    await stopped(
        () => app.setExtensionEnabled(owner(app), "third.ts", true),
        /third\.ts uses _words\.ts too, and is not in this change/,
        () => app.setExtensionEnabled(owner(app), "third.ts", false),
    );
    rmSync(join(dropIns, "third.ts"));

    // Nothing ran for a card whose files changed, whatever the tap says.
    const { request, end } = await card();

    world.ran.length = 0;
    write(draft, { [HELPER]: `${helper(2)}// more\n` });
    assert.equal((await tap(request)).status, 409);
    assert.match(await end(), /changed/);
    assert.deepEqual(world.ran, []);
    await unchanged(before);
    write(draft, two);
});

test("a write of records holds the change, and a failed start takes all of it back", async () => {
    await said("begin");
    write(draft, two);

    const { request, end } = await card();
    const fence = app.webs.stores.reserve("desk");
    const result = tapped(request, {});

    await until(() => hints().length === 2, "both questions");
    await new Promise((done) => setTimeout(done, 200));
    assert.deepEqual(disk(), sorted(one), "a write of the second one is under way");
    assert.deepEqual([await words("clock"), await words("desk")], ["clock 1", "desk 1"]);
    fence.release();
    await until(() => hints().length === 4, "both live");
    assert.deepEqual(disk(), sorted(two));

    // The tab lost what it had set up for the second one, and that one throws there.
    for (const hint of hints().slice(2)) {
        await answer(hint, hint.module === "desk" ? "failed" : "started");
    }

    assert.equal((await result).status, 409);
    assert.match(
        await end(),
        /is back as before with all that uses it: the browser part of desk\.ts/,
    );
    assert.deepEqual(disk(), sorted(one));
    assert.deepEqual([await words("clock"), await words("desk")], ["clock 1", "desk 1"]);

    // The queues are free again.
    for (const name of ["clock", "desk"]) {
        const turn = app.webs.stores.reserve(name);

        await turn.ready;
        turn.release();
    }
});

test("what cannot be shown to use the helper, or not to, stops it before a card", async () => {
    const path = join(dropIns, "third.ts");
    const all = 'export default () => ({ name: "third" });\n';

    const tried = async (source: string, why: RegExp) => {
        write(dropIns, { "third.ts": source });
        await app.setExtensionEnabled(owner(app), "third.ts", true).catch(() => {});
        assert.match(await said("begin"), why, source);
        await app.setExtensionEnabled(owner(app), "third.ts", false);
    };

    try {
        await tried(
            `const later = () => import("./${HELPER}");\n${all}`,
            /third\.ts names _words\.ts, and did not import it during setup/,
        );
        await tried(
            `const later = (name: string) => import("./" + name);\n${all}`,
            /What third\.ts imports cannot be checked: third\.ts puts an import's name together/,
        );
        await tried(
            `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\n${all}`,
            /makes a require under another name/,
        );
        await tried(
            "export default () => { throw new Error('no'); };\n",
            /third\.ts is off, did not load/,
        );
        symlinkSync(join(dropIns, HELPER), join(dropIns, "_link.ts"));
        await tried(
            `import "./_link.ts";\n${all}`,
            /_link\.ts is a link|not the ones that run|not links/,
        );
        rmSync(join(dropIns, "_link.ts"));

        // One that is off runs nothing. A package, a type and a file of its own say nothing of the helper.
        write(dropIns, { "third.ts": `import "./${HELPER}";\n${all}` });
        assert.match(await said("begin"), /all of clock\.ts, desk\.ts, which use it/);
        write(dropIns, {
            "third.ts": `import type { tell } from "./${HELPER}";\nimport "node:fs";\nimport "./third/own.ts";\n${all}`,
            "third/own.ts": "export const own = 1;\n",
        });
        rmSync(join(dropIns, ".staged"), { recursive: true });
        await app.setExtensionEnabled(owner(app), "third.ts", true);
        assert.match(await said("begin"), /all of clock\.ts, desk\.ts, which use it/);
        assert.match(await said("begin", { file: "_none.ts" }), /no shared helper _none\.ts/);
        write(dropIns, { "_alone.ts": "export {};\n" });
        assert.match(await said("begin", { file: "_alone.ts" }), /No drop-in that is on uses/);
        await app.setExtensionEnabled(owner(app), "third.ts", false);
        write(dropIns, { "third.ts": `import "./_alone.ts";\n${all}` });
        await app.setExtensionEnabled(owner(app), "third.ts", true);
        assert.match(await said("begin", { file: "_alone.ts" }), /Only third\.ts uses _alone\.ts/);
        assert.deepEqual(app.loader.consumers(HELPER), ["clock.ts", "desk.ts"]);
    } finally {
        await app.setExtensionEnabled(owner(app), "third.ts", false).catch(() => {});

        for (const each of [
            path,
            join(dropIns, "third"),
            join(dropIns, "_link.ts"),
            join(dropIns, "_alone.ts"),
        ]) {
            rmSync(each, { recursive: true, force: true });
        }
    }
});

test("files that could not go back load nothing, and other drop-ins go on", async () => {
    const before = [address("clock"), address("desk")];
    const { settle } = app.webs;

    await said("begin");
    write(draft, two);

    // Newer bytes between the journaled writes and settlement also prevent compensation.
    app.webs.settle = () => {
        write(dropIns, { [HELPER]: two[HELPER]! + "// newer\n" });

        throw new Error("cut off");
    };

    app.loader.watch();
    world.seen.length = 0;

    try {
        const { request, end } = await card();
        const result = await tapped(request, {});

        assert.equal(result.status, 409);
        assert.match(await end(), /were not changed: cut off/);
        world.ran.length = 0;
        write(dropIns, { "desk/index.js": two["desk/index.js"]! });
        write(dropIns, { "solo.ts": `${solo["solo.ts"]}// ${Date.now()}\n` });
        await until(() => world.ran.includes("solo"), "the unrelated one to load");
        await new Promise((done) => setTimeout(done, 600));
        assert.deepEqual(world.ran, ["solo"], "neither of the 2 loads what is on disk");
        await unchanged(before, disk());
        await assert.rejects(app.reloadExtension("clock.ts"), /could not all be put back: restart/);
        assert.match(await said("apply"), /interrupted group change needs recovery/);

        // Nor does one that comes with half of it.
        write(dropIns, {
            "third.ts": `import "./${HELPER}";\nexport default () => ({ name: "third" });\n`,
        });
        await app.setExtensionEnabled(owner(app), "third.ts", true).catch(() => {});
        assert.match(
            app.loader.list().find(({ file }) => file === "third.ts")!.error!,
            /could not be put back whole/,
        );
    } finally {
        app.webs.settle = settle;
        // The loader keeps these files blocked for the rest of this process.
        await stop();
    }
});

test("the default app withholds an interrupted group at startup until its files agree", async () => {
    const folder = join(root, "restart");
    const directory = join(folder, "extensions");
    const spec = { helper: HELPER, members: ["clock.ts", "desk.ts"] };
    const initial = await openApp(model, folder);

    for (const file of [...spec.members, "solo.ts"]) {
        initial.config.setExtensionEnabled(file, true);
    }

    await initial.close();
    write(directory, { ...one, ...solo });
    write(groupStore.beginGroup(directory, spec).folder, two);
    groupStore.putGroup(directory, groupStore.readGroup(directory, spec), () => {});
    // No done or takeBack: the process stopped, and another save prevents a restore.
    const newer = two[HELPER]! + "// keep this edit\n";

    write(directory, { [HELPER]: newer });
    world.ran.length = 0;
    const interrupted = await openApp(model, folder);

    try {
        assert.deepEqual(world.ran, ["solo"]);
        assert.equal(readFileSync(join(directory, HELPER), "utf8"), newer);

        for (const file of spec.members) {
            assert.equal(interrupted.loader.enabled(file), false);
        }
    } finally {
        await interrupted.close();
    }

    write(directory, { [HELPER]: two[HELPER]! });
    world.ran.length = 0;
    const resumed = await openApp(model, folder);

    try {
        assert.equal(readFileSync(join(directory, HELPER), "utf8"), one[HELPER]);
        assert.ok(world.ran.includes("clock 1") && world.ran.includes("desk 1"));
        assert.ok(!world.ran.includes("words 2"));
    } finally {
        await resumed.close();
    }
});

test("a blocked group stays off at startup, and an unreadable store stops all drop-ins", async () => {
    const folder = join(root, "blocked");

    write(join(folder, "extensions"), { ...one, ...solo });

    const start = async (recoverGroups: typeof groupStore.recoverGroups) => {
        const next = await openApp(model, folder, undefined, undefined, {
            groups: { ...groupStore, recoverGroups },
        });
        const on = ["clock", "desk", "solo"].map((name) => next.loader.enabled(`${name}.ts`));

        for (const name of ["clock", "desk", "solo"]) {
            next.config.setExtensionEnabled(`${name}.ts`, true);
        }

        await next.close();

        return on;
    };

    world.ran.length = 0;
    await start(groupStore.recoverGroups);
    assert.deepEqual(
        await start(() => ({ messages: ["cut off"], blocked: ["clock.ts", "desk.ts"] })),
        [false, false, true],
    );
    assert.deepEqual(world.ran, ["solo"]);
    assert.deepEqual(
        await start(() => {
            throw new Error("unreadable");
        }),
        [false, false, false],
    );
    assert.deepEqual(world.ran, ["solo"]);
    assert.deepEqual(await start(groupStore.recoverGroups), [true, true, true]);
});

// Last: the first bridge save binds this file identity across the profile's conversations.
test("group adoption drains every old writer through settlement, reopens on drift and fences Undo", async () => {
    const entries = ["clock", "desk"];
    const route = (name: string) => `x/${name}/list/${id}`;
    const old = readFileSync(new URL("./record-fields/readings-v1.ts", import.meta.url), "utf8");
    const bridge = readFileSync(new URL("../docs/examples/readings.ts", import.meta.url), "utf8");
    let pause = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const stopped = new Set<string>();
    const delays = Object.assign(world, {
        async hold(which: string) {
            stopped.add(which);
            await (which === "late" ? late : pause).promise;
        },
    });
    const pair = (version: number) =>
        Object.fromEntries(
            entries.map((name) => {
                const body =
                    version === 1
                        ? old.replace(
                              "return request.commit(async (tx) => {",
                              `if (request.body.late) await (globalThis as any).hold("late");
                    return request.commit(async (tx) => {
                        if (request.body.wait) await (globalThis as any).hold("inside");`,
                          )
                        : bridge;

                return [
                    `${name}.ts`,
                    `import "./${HELPER}";\n` +
                        body.replace("x.readings.", `x.${name}.`).replace(
                            "web: Web) {",
                            `web: Web) {
                web.route("GET", "v", () => ({ words: "${name} ${version}" }));
                web.onDispose(() => (globalThis as any).seen.push((globalThis as any).now()));`,
                        ),
                ];
            }),
        );

    write(dropIns, pair(1));

    for (const name of entries) {
        await app.reloadExtension(`${name}.ts`);
    }

    const gates = entries.map((name) => app.webs.live(`${name}.ts`)!.writes!);
    const proposed = { ...pair(2), [HELPER]: helper(2) };
    const rows = [{ name: "a", value: 7 }];

    world.seen.length = 0;
    world.ran.length = 0;
    assert.match(await said("begin"), /Copied/);
    write(draft, proposed);

    // A changed draft invalidates the card before either server module runs.
    const stale = await card();

    write(draft, { [HELPER]: helper(2) + "// changed\n" });
    assert.equal((await tap(stale.request)).status, 409);
    assert.match(await stale.end(), /changed while the card waited/);
    assert.deepEqual(world.ran, []);
    write(draft, proposed);

    const refused = await card();
    const first = post(route("clock"), { rows, wait: true });

    await until(() => stopped.has("inside"), "legacy commit admitted");
    const applying = tap(refused.request);

    try {
        await until(() => gates.every((gate) => gate.closed), "both old routes closed together");
        assert.deepEqual(world.seen, []);
        assert.equal(readFileSync(join(dropIns, HELPER), "utf8"), helper(1));
        write(draft, { [HELPER]: helper(2) + "// after trial\n" });
    } finally {
        pause.resolve();
    }

    assert.equal((await first).status, 200);
    assert.equal((await applying).status, 409);
    assert.match(await refused.end(), /changed/);
    assert.ok(gates.every((gate) => !gate.closed));
    assert.equal((await post(route("desk"), { rows })).status, 200);
    assert.deepEqual(
        world.seen,
        ["clock 1, desk 1", "clock 1, desk 1"],
        "discarded candidates see only old routes",
    );
    world.seen.length = 0;

    // A request which is still computing cannot enter a legacy commit after a successful switch.
    write(draft, proposed);
    const approved = await card();

    stopped.clear();
    pause = Promise.withResolvers<void>();
    const waiting = post(route("desk"), { late: true, rows: [] });
    const last = post(route("clock"), { wait: true, rows: [{ name: "a", value: 11 }] });

    try {
        await until(
            () => stopped.has("late") && stopped.has("inside"),
            "handlers before and inside commit",
        );
        const switching = tap(approved.request);

        await until(() => gates.every((gate) => gate.closed), "both routes closed on success");
        assert.deepEqual(world.seen, []);
        assert.equal(readFileSync(join(dropIns, HELPER), "utf8"), helper(1));
        pause.resolve();
        assert.equal((await last).status, 200);
        assert.equal((await switching).status, 200);
        assert.match(await approved.end(), /is live with clock.ts, desk.ts/);
        assert.ok(gates.every((gate) => gate.closed));
        assert.deepEqual(world.seen, ["clock 2, desk 2", "clock 2, desk 2"]);
    } finally {
        pause.resolve();
        late.resolve();
        Reflect.deleteProperty(delays, "hold");
    }

    assert.equal((await waiting).status, 409);

    const read = async (name: string) => {
        const response = await fetch(`${origin}/api/${route(name)}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(response.status, 200);

        return (await response.json()) as { revision: string; rows: { fields: object }[] };
    };

    for (const name of entries) {
        assert.deepEqual((await read(name)).rows[0]!.fields, {
            name: "a",
            value: name === "clock" ? 11 : 7,
            note: "",
        });
    }

    const saved = await post(route("desk"), {
        action: "save",
        revision: (await read("desk")).revision,
        changes: [{ add: { name: "b", value: 8, note: "keep" } }],
    });

    assert.equal(saved.status, 200);
    const undo = await card("undo");

    assert.notEqual(
        undo.request.customization!.group!.digest,
        approved.request.customization!.group!.digest,
    );
    assert.equal((await tap(undo.request)).status, 409);
    assert.match(await undo.end(), /restore the declaration/);
    assert.deepEqual(await Promise.all(entries.map(words)), ["clock 2", "desk 2"]);
    assert.equal(readFileSync(join(dropIns, HELPER), "utf8"), helper(2));
    assert.deepEqual((await read("desk")).rows[1]!.fields, { name: "b", value: 8, note: "keep" });
});
