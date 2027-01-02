// The extension loader on its own, with a real registry: a version that fails part way through installing, a load that
// never finishes, and who hears about it all.
import {
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner as appOwner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { createRegistry, UsageDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type DropInStatus, STATUS_FILE } from "../src/server/dropin-status.ts";
import { ExtensionWebs } from "../src/server/extension-web.ts";
import type { PocketHost } from "../src/server/host.ts";
import { ExtensionLoader } from "../src/server/reload.ts";

after(cleanUp);

/** What the test modules reach on `globalThis`: gates to hold their import, and counts of their cleanups. */
const shared = globalThis as unknown as {
    gates?: Record<string, Promise<void>>;
    cleaned?: Record<string, number>;
    checkpointIdentity?: unknown;
};

shared.gates = {};
shared.cleaned = {};

let folders = 0;

/** A loader on fresh folders, with every drop-in on unless the test says otherwise. */
function setUp(loadLimitMs?: number, changed?: () => void, base = root) {
    const directory = join(base, `loader-${++folders}`);
    const builtIn = join(directory, "built-in");
    const dropIn = join(directory, "drop-ins");

    mkdirSync(builtIn, { recursive: true });
    mkdirSync(dropIn, { recursive: true });

    const registry = createRegistry();
    const notices: { to: string; level: string; message: string }[] = [];
    const host = {
        notice: (level: string, message: string) =>
            notices.push({ to: "everyone", level, message }),
    } as unknown as PocketHost;
    const webs = new ExtensionWebs(changed === undefined ? {} : { changed });
    const off = new Set<string>();
    const choice = (file: string) => !off.has(file);
    const loader = new ExtensionLoader(registry, host, { builtIn, dropIn }, choice, {
        webs,
        notify: (level, message) => notices.push({ to: "owner", level, message }),
        ...(loadLimitMs === undefined ? {} : { loadLimitMs }),
    });
    const installed = () =>
        registry
            .snapshot()
            .installed()
            .filter((extension) => extension.name.startsWith("t-"))
            .map((extension) => `${extension.name}@${(extension as { v?: number }).v}`);

    return { dropIn, notices, webs, loader, installed, off };
}

/** A module that adds a route answering its version, and one extension. */
const gated = (name: string, version: number) => `/** ${name}, version ${version}. */
export default (_host, web) => {
	web.route("GET", "v", () => ({ v: ${version} }));
	return { name: "t-${name}", v: ${version} };
};
`;

/** A gate the test opens by hand. */
function gate(name: string): () => void {
    let open!: () => void;

    shared.gates![name] = new Promise<void>((resolve) => (open = resolve));

    return open;
}

const owner = { role: "owner" as const };

const answer = (webs: ExtensionWebs, module: string) => {
    const found = webs.match(module, "GET", ["v"], owner);

    return found !== undefined && "route" in found
        ? (found.route.handle({} as never) as { v?: unknown })
        : undefined;
};

test("a helper edit reloads just its drop-in, once; a broken edit keeps the old calls and can be fixed", async (t) => {
    if (noDirectoryWatch) {
        return t.skip(noDirectoryWatch);
    }

    let redraws = 0;
    const { dropIn, loader, notices, webs, off } = setUp(undefined, () => redraws++);
    const folder = join(dropIn, "count");
    const helper = join(folder, "parts", "counter.ts");
    const statusFile = join(dropIn, STATUS_FILE);
    const status = (): DropInStatus | undefined =>
        existsSync(statusFile)
            ? JSON.parse(readFileSync(statusFile, "utf8")).extensions["count.ts"]
            : undefined;
    const source = (start: number) => `let count = ${start}; export const next = () => ++count;`;

    mkdirSync(join(folder, "parts"), { recursive: true });
    writeFileSync(join(folder, "index.js"), "export default () => {};\n");
    writeFileSync(
        join(folder, "read.ts"),
        `
import { next } from "./parts/counter.ts";
import { next as same } from "./parts/../parts/counter.ts";
if (same !== next) throw new Error("2 copies of a helper");
export { next };`,
    );
    writeFileSync(helper, source(0));
    off.add("off.ts");
    writeFileSync(join(dropIn, "off.ts"), source(90));
    writeFileSync(
        join(dropIn, "count.ts"),
        `
import { next } from "./count/read.ts";
export default (_host, web) => {
    web.client("count");
    web.route("GET", "v", () => ({ v: next() }));
    web.onDispose(() => { globalThis.cleaned.count = (globalThis.cleaned.count ?? 0) + 1; });
};`,
    );
    writeFileSync(join(dropIn, "other.ts"), gated("other", 1));
    await loader.loadAll();
    loader.watch();

    try {
        assert.deepEqual(answer(webs, "count"), { v: 1 });
        await new Promise((resolve) => setTimeout(resolve, 500)); // Let FSEvents start.
        writeFileSync(join(folder, "unused.ts"), "throw new Error('never imported');");
        writeFileSync(helper, "export const next = ;");
        await until(
            () => notices.some((n) => n.message.startsWith("Kept the previous count.ts")),
            "syntax error",
        );
        assert.deepEqual(answer(webs, "count"), { v: 2 });
        assert.equal(shared.cleaned!.count, undefined);
        await until(() => status()?.state === "kept", "the status file records the broken helper");
        const failedAt = status()!.triedAt;

        assert.ok(failedAt && status()!.error);
        writeFileSync(`${helper}.new`, source(10));
        renameSync(`${helper}.new`, helper);
        await until(
            () => notices.some((n) => n.message.startsWith("Reloaded count.ts")),
            "fixed helper",
        );
        assert.deepEqual(answer(webs, "count"), { v: 11 });
        assert.equal(loader.list().find((m) => m.file === "count.ts")?.error, undefined);
        await until(() => status()?.state === "loaded", "the status file records the fixed helper");
        assert.ok(Date.parse(status()!.triedAt!) > Date.parse(failedAt));
        assert.equal(status()!.error, undefined);

        unlinkSync(helper);
        await until(
            () => notices.filter((n) => n.level === "error").length === 2,
            "missing helper",
        );
        assert.deepEqual(answer(webs, "count"), { v: 12 });
        writeFileSync(helper, source(20));
        await until(() => shared.cleaned!.count === 2, "restored helper");
        assert.deepEqual(answer(webs, "count"), { v: 21 });

        if (process.platform !== "win32") {
            symlinkSync(join(dropIn, "off.ts"), `${helper}.link`);
            renameSync(`${helper}.link`, helper);
            await new Promise((resolve) => setTimeout(resolve, 600));
            assert.deepEqual(answer(webs, "count"), { v: 22 }, "a link must not activate off.ts");
        }

        assert.equal(redraws, 3, "a redraw per version that loads: a page asks its routes again");
        assert.equal(notices.length, 4, "1 notice per edit and none for other.ts");
    } finally {
        await loader.close();
    }
});

test("a shared helper reloads each enabled importer, not a disabled or former importer", async (t) => {
    if (noDirectoryWatch) {
        return t.skip(noDirectoryWatch);
    }

    const { dropIn, loader, installed, notices, off } = setUp();
    const helper = join(dropIn, "_shared.ts");

    off.add("never.ts");
    writeFileSync(helper, "export const v = 1;");

    for (const name of ["one", "two", "never"]) {
        writeFileSync(
            join(dropIn, `${name}.ts`),
            `import { v } from "./_shared.ts"; export default () => ({ name: "t-${name}", v });`,
        );
    }

    await loader.loadAll();
    loader.watch();

    try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        writeFileSync(helper, "export const v = 22;");
        await until(() => installed().join() === "t-one@22,t-two@22", "both importers");
        off.add("two.ts");
        await loader.apply("two.ts");
        writeFileSync(join(dropIn, "one.ts"), gated("one", 3));
        await until(() => installed().join() === "t-one@3", "removed import");
        writeFileSync(helper, "export const v = 444;");
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(installed(), ["t-one@3"]);
        assert.equal(notices.length, 3);
        off.delete("two.ts");
        await loader.apply("two.ts");
        assert.deepEqual(installed(), ["t-one@3", "t-two@444"]);
    } finally {
        await loader.close();
    }
});

test("a drop-in under a folder alias gets a fresh helper on each load", async () => {
    // Windows can give us a short name in TEMP. A junction gives the folder 2 names on every platform.
    const profile = join(root, "profile");
    const alias = join(root, "alias");

    mkdirSync(profile);
    symlinkSync(profile, alias, "junction");

    const { dropIn, loader, installed } = setUp(undefined, undefined, alias);

    writeFileSync(
        join(dropIn, "read.ts"),
        `import { v } from "./_value.ts"; export default () => ({ name: "t-read", v });`,
    );

    try {
        for (const v of [1, 2]) {
            writeFileSync(join(dropIn, "_value.ts"), `export const v = ${v};`);
            await loader.reload("read.ts");
            assert.deepEqual(installed(), [`t-read@${v}`]);
        }
    } finally {
        await loader.close();
    }
});

test("a helper gets its entry's version, not a package, another folder, or an external file", async () => {
    const { dropIn, loader, webs } = setUp();
    const source = "export const url = import.meta.url;";

    mkdirSync(join(dropIn, "scope"));
    mkdirSync(join(dropIn, "elsewhere"));
    writeFileSync(join(dropIn, "..", "outside.ts"), source);
    writeFileSync(join(dropIn, "elsewhere", "remote.ts"), source);
    writeFileSync(join(dropIn, "_base.ts"), source);
    writeFileSync(
        join(dropIn, "scope", "value.ts"),
        `
import { entry } from "../scope.ts";
import { url } from "../_base.ts?flavor=blue#item";
import { url as outside } from "../../outside.ts";
import { url as elsewhere } from "../elsewhere/remote.ts";
import { UsageDoc } from "@earendil-works/pi-durable";
import * as preact from "preact";
export const snapshot = { url, outside, elsewhere, UsageDoc, preact, own: import.meta.url, entry: entry() };`,
    );
    writeFileSync(
        join(dropIn, "scope.ts"),
        `
import { snapshot } from "./scope/value.ts";
export function entry() { return import.meta.url; }
export default (_host, web) => { web.route("GET", "v", () => ({ v: snapshot })); };`,
    );

    try {
        let previous: string | null = null;

        for (let n = 0; n < 2; n++) {
            await loader.reload("scope.ts");
            const result = answer(webs, "scope")!.v as {
                entry: string;
                url: string;
                own: string;
                outside: string;
                elsewhere: string;
                preact: unknown;
                UsageDoc: unknown;
            };
            const version = new URL(result.entry).searchParams.get("v");
            const url = new URL(result.url);

            assert.ok(version && version !== previous);
            previous = version;
            assert.equal(new URL(result.own).searchParams.get("v"), version);
            assert.equal(url.searchParams.get("v"), version);
            assert.equal(url.searchParams.get("flavor"), "blue");
            assert.equal(url.hash, "#item");
            assert.equal(new URL(result.outside).search, "");
            assert.equal(new URL(result.elsewhere).search, "");
            assert.equal(result.UsageDoc, UsageDoc);
            assert.equal(result.preact, await import("preact"));
        }
    } finally {
        await loader.close();
    }
});

test("renamed service providers switch atomically without acquiring identities or grants", async () => {
    let refreshed = 0;
    const { webs, loader, dropIn, off } = setUp(undefined, () => {
        refreshed += 1;
    });
    const subscriber = webs.stage("listener.ts", dropIn, "Listener");
    const events: unknown[] = [];
    const reasons: string[] = [];
    const read = () => subscriber.web.use("cap:goals");

    subscriber.web.onService("cap:goals", () => events.push(read()));
    webs.commit(subscriber.part);

    const service = (name: string, capability: string, fail = false) => {
        mkdirSync(join(dropIn, name), { recursive: true });
        writeFileSync(
            join(dropIn, name + ".ts"),
            `
import { version } from "./${name}/helper.ts";
export default (_host, web) => {
    web.provide({ version }, { capability: "${capability}" });
    ${fail ? 'throw new Error("not ready");' : ""}
};`,
        );
        writeFileSync(
            join(dropIn, name, "helper.ts"),
            `import { quoted } from "pi-pocket/api/fence"; export const version = quoted("${name}", 80);`,
        );
    };

    try {
        const rejected = webs.stage("rejected.ts", dropIn, "Rejected");

        assert.equal(webs.identity(rejected.web), "rejected");
        assert.throws(() => webs.identity({ ...rejected.web }));
        assert.throws(() => new ExtensionWebs().identity(rejected.web));
        assert.throws(() => rejected.web.provide({}, { capability: "../invalid" }));
        rejected.web.onDispose((why) => reasons.push(why));
        webs.discard(rejected.part);
        assert.throws(() => webs.identity(rejected.web));
        rejected.web.onDispose((why) => reasons.push(why));
        service("mine", "goals", true);
        await assert.rejects(loader.reload("mine.ts"), /not ready/);
        assert.deepEqual(webs.clientExtensions([]), []);
        service("mine", "goals");
        await loader.reload("mine.ts");
        const selected = read();

        assert.ok(selected);
        assert.equal(webs.provider("cap:goals"), "mine");
        assert.equal(webs.serviceOf("mine"), selected);
        assert.equal(webs.serviceOf("goals"), undefined);
        assert.deepEqual(loader.extensionNames(), []);
        assert.deepEqual(webs.clientExtensions(["pocket-goals"]), ["pocket-goals"]);
        assert.deepEqual(webs.clientExtensions([]), ["pocket-goals"]);

        for (const protectedRole of ["plan", "guard", "freehand", "core", "schedules"]) {
            const staged = webs.stage(protectedRole + "-copy.ts", dropIn, "Copy");

            staged.web.provide({ copied: true }, { capability: protectedRole });
            webs.commit(staged.part);
            assert.deepEqual(webs.clientExtensions([]), ["pocket-goals"]);
        }

        assert.equal(refreshed, 2, "Plan requests a new hello without adding a generic marker");
        const second = webs.stage("alternate.ts", dropIn, "Alternate");

        second.web.onDispose((why) => reasons.push(why));
        second.web.provide({ version: 3 }, { capability: "goals" });
        webs.commit(second.part);
        assert.deepEqual(events, [selected]);
        writeFileSync(
            join(dropIn, "mine", "helper.ts"),
            'throw new Error("bad edit"); export const version=2;',
        );
        await assert.rejects(loader.reload("mine.ts"), /bad edit/);
        assert.equal(read(), selected);
        writeFileSync(join(dropIn, "mine", "helper.ts"), "export const version=2;");
        await loader.reload("mine.ts");
        assert.deepEqual(read(), { version: 2 });
        off.add("mine.ts");
        await loader.apply("mine.ts");
        assert.equal(webs.provider("cap:goals"), "alternate");
        webs.remove("alternate.ts");
        assert.deepEqual(events, [selected, { version: 2 }, { version: 3 }, undefined]);
        assert.equal(
            refreshed,
            3,
            "clients refresh when the legacy marker appears or goes, not on every edit",
        );
        assert.deepEqual(webs.clientExtensions([]), []);
        assert.throws(() => webs.identity(second.web));
        subscriber.web.onDispose((why) => reasons.push(why));
    } finally {
        await loader.close();
    }

    assert.deepEqual(reasons, ["reload", "reload", "off", "stop"]);
});

test("legacy drop-in documents write through frozen helper definitions, reload, and restart", async () => {
    const data = join(root, "legacy-documents");
    const dropIn = join(data, "extensions");
    const file = join(dropIn, "legacy.ts");
    const source = (amount: number) => `/** Legacy documents. */
import { defineExtension, UsageDoc } from "@earendil-works/pi-durable";
import { Legacy, Family, Explicit } from "./legacy/docs.ts";
if (UsageDoc !== globalThis.checkpointIdentity) throw new Error("Durable identity changed");
export default () => defineExtension({ name: "legacy-documents", tools: [{
    name: "legacy_documents", description: "Count", parameters: { type: "object", properties: { read: { type: "boolean" } } },
    execute: async (args, api, context) => {
        if (!args.read) await api.commit(async tx => {
            (await tx.doc(Legacy, api.conversationId)).count += ${amount};
            (await tx.doc(Family, api.conversationId, "one", null)).count += ${amount};
            (await tx.doc(Explicit, api.conversationId)).count += ${amount};
        }, context);
        const a = await api.snapshot(Legacy, api.conversationId, context);
        const b = await api.snapshot(Family, api.conversationId, "one", context);
        const c = await api.snapshot(Explicit, api.conversationId, context);
        return { output: [{ type: "text", text: a.count + "/" + b.count + "/" + c.count }] };
    }
}] });`;

    mkdirSync(join(dropIn, "legacy"), { recursive: true });
    writeFileSync(
        join(dropIn, "legacy", "docs.ts"),
        `
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
const definition = Object.freeze({ kind: "x.legacy.count", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({ count: 0 }) });
export const Legacy = defineDoc(definition);
export const Family = defineDocFamily(Object.freeze({ ...definition, kind: "x.legacy.family", family: true }));
const checkpointWhen = () => true;
export const Explicit = defineDoc({ ...definition, kind: "x.legacy.explicit", checkpointWhen });
if ("checkpointWhen" in definition || Explicit.definition.checkpointWhen !== checkpointWhen) throw new Error("Definition changed");
`,
    );
    writeFileSync(file, source(1));
    shared.checkpointIdentity = UsageDoc;

    const model = () =>
        scriptedModel((input) => {
            const { role, text } = lastText(input as never);

            return role === "toolResult"
                ? fauxAssistantMessage([fauxText(text)])
                : fauxAssistantMessage(
                      [fauxToolCall("legacy_documents", { read: text.includes("read") })],
                      { stopReason: "toolUse" },
                  );
        });
    let app = await openApp(model(), data);

    try {
        const tab = fakeTab(undefined, appOwner(app));

        // The owner's first tab also gets the notices of the start, when its attach ends: wait for it, and count only
        // the notices of the turn-on.
        await app.attach(tab.client);
        const before = tab.events.length;

        await app.setExtensionEnabled(appOwner(app), "legacy.ts", true);
        const warnings = tab.events
            .slice(before)
            .filter(
                (event) =>
                    event.event === "notice" &&
                    String(event.data.message).includes("has no checkpointWhen"),
            );

        assert.equal(warnings.length, 2);
        const id = await newSession(app);

        await say(app, id, "count");
        assert.match((await modelTexts(app, id)).at(-1)!, /1\/1\/1/);
        writeFileSync(file, source(2));
        await app.loader.reload("legacy.ts");
        await say(app, id, "count again");
        assert.match((await modelTexts(app, id)).at(-1)!, /3\/3\/3/);
        await app.close();
        app = await openApp(model(), data);
        await say(app, id, "read");
        assert.match((await modelTexts(app, id)).at(-1)!, /3\/3\/3/);
    } finally {
        await app.close();
    }
});

test("a version that fails part way through installing leaves the version before whole", async () => {
    const { dropIn, loader, webs, installed } = setUp();
    const module = (version: number, extra: string) => `/** Halves, version ${version}. */
export default (_host, web) => {
	web.route("GET", "v", () => ({ v: ${version} }));
	web.onDispose(() => { globalThis.cleaned.halves = (globalThis.cleaned.halves ?? 0) + 1; });
	return [{ name: "t-halves-a", v: ${version} }, ${extra}];
};
`;

    writeFileSync(join(dropIn, "halves.ts"), module(1, `{ name: "t-halves-b", v: 1 }`));
    await loader.reload("halves.ts");
    assert.deepEqual(installed(), ["t-halves-a@1", "t-halves-b@1"]);

    // The second extension of version 2 is refused by the registry (a bad section key), after the first installed.
    writeFileSync(
        join(dropIn, "halves.ts"),
        module(2, `{ name: "t-halves-c", v: 2, sections: [{ key: "BAD" }] }`),
    );
    await assert.rejects(loader.reload("halves.ts"), /[Ss]ection key "BAD"/);
    assert.deepEqual(installed(), ["t-halves-a@1", "t-halves-b@1"]);
    assert.deepEqual(answer(webs, "halves"), { v: 1 });
    // Version 2's own cleanup ran; version 1's did not.
    assert.equal(shared.cleaned!.halves, 1);
});

test("what the loader says about modules goes to the owner alone", async (t) => {
    if (noDirectoryWatch) {
        return t.skip(noDirectoryWatch);
    }

    const { dropIn, loader, notices } = setUp();

    writeFileSync(join(dropIn, "tell.ts"), gated("tell", 1));
    await loader.reload("tell.ts");
    loader.watch();

    try {
        // macOS's FSEvents can miss a write made just as the watch starts, more so on a busy runner.
        await new Promise((resolve) => setTimeout(resolve, 500));
        // An edit that fails to load names what failed: words for the owner, as they can quote a secret.
        writeFileSync(
            join(dropIn, "tell.ts"),
            `/** Tell. */\nexport default () => { throw new Error("provider said sk-not-for-guests"); };\n`,
        );
        await until(
            () => notices.some((each) => /sk-not-for-guests/.test(each.message)),
            "the failure is told",
        );
        assert.ok(notices.every((each) => each.to === "owner"));
    } finally {
        await loader.close();
    }
});

test("a load that never finishes fails after the limit, and installs nothing if it finishes later", async () => {
    const { dropIn, loader, webs } = setUp(200);

    writeFileSync(
        join(dropIn, "stuck.ts"),
        `/** Stuck: waits for ever while it sets up. */
export default async (_host, web) => {
	web.route("GET", "v", () => ({ v: "stuck" }));
	await globalThis.gates.stuck;
};
`,
    );
    const open = gate("stuck");

    await assert.rejects(loader.reload("stuck.ts"), /did not finish loading in time/);
    open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(answer(webs, "stuck"), undefined);
});

test("a new version with other tools tells the tabs, though its browser module stayed the same", async () => {
    let told = 0;
    const { dropIn, loader } = setUp(undefined, () => told++);
    const module = (tool: string) => `/** Tooled. */
export default (_host, web) => {
	web.client("tooled.js", { access: "view" });
	return { name: "t-tooled", tools: [{ name: "${tool}", description: "", parameters: { type: "object" }, execute: () => {} }] };
};
`;

    writeFileSync(join(dropIn, "tooled.js"), "export default () => {};\n");
    writeFileSync(join(dropIn, "tooled.ts"), module("tooled_a"));
    await loader.reload("tooled.ts");
    // Its browser module may now describe the new tool's calls, and no longer the old one's.
    writeFileSync(join(dropIn, "tooled.ts"), module("tooled_b"));
    await loader.reload("tooled.ts");
    assert.equal(told, 2);
});

test("while paused for an update, an edited module loads nothing; after the pause, edits load again", async (t) => {
    if (noDirectoryWatch) {
        return t.skip(noDirectoryWatch);
    }

    const { dropIn, loader, installed } = setUp();

    writeFileSync(join(dropIn, "paused.ts"), gated("paused", 1));
    await loader.reload("paused.ts");
    loader.watch();

    try {
        loader.pause(true);
        writeFileSync(join(dropIn, "paused.ts"), gated("paused", 2));
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.deepEqual(installed(), ["t-paused@1"], "the new version does not load");

        loader.pause(false);
        writeFileSync(join(dropIn, "paused.ts"), gated("paused", 3));
        await until(() => installed().includes("t-paused@3"), "the edit after the pause loads");
    } finally {
        await loader.close();
    }
});

test("an event that leaves a module's file as it was loads nothing: Windows reports a read too", async (t) => {
    if (noDirectoryWatch) {
        return t.skip(noDirectoryWatch);
    }

    const { dropIn, loader, notices, installed } = setUp();
    const file = join(dropIn, "still.ts");

    writeFileSync(file, gated("still", 1));
    await loader.reload("still.ts");
    loader.watch();

    try {
        // New permissions: Linux reports them, as Windows reports a read.
        chmodSync(file, 0o600);
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.ok(!notices.some((each) => /Reloaded still\.ts/.test(each.message)));

        writeFileSync(file, gated("still", 2));
        await until(() => installed().includes("t-still@2"), "the edit loads");
    } finally {
        await loader.close();
    }
});

test("a drop-in with no node_modules link imports Pi Pocket's packages: the very modules the server runs", async () => {
    const { dropIn, loader, installed } = setUp();
    const probe = globalThis as unknown as { linkless?: Record<string, unknown> };

    // Where a system refuses links, the folder has none: Node alone finds no package from here.
    writeFileSync(
        join(dropIn, "linkless.ts"),
        `/** Linkless. */
import * as preact from "preact";
import * as mcp from "@earendil-works/pi-mcp";
import * as oauth from "@earendil-works/pi-mcp/oauth";
import { createRequire } from "node:module";
globalThis.linkless = { preact, mcp, oauth, required: createRequire(import.meta.url)("preact") };
export default () => ({ name: "t-linkless", v: 1 });
`,
    );
    await loader.reload("linkless.ts");
    assert.deepEqual(installed(), ["t-linkless@1"]);
    // One copy of each: a second one would have its own state, as an MCP client's or a component's.
    assert.equal(probe.linkless?.preact, await import("preact"));
    assert.equal(probe.linkless?.mcp, await import("@earendil-works/pi-mcp"));
    assert.equal(probe.linkless?.oauth, await import("@earendil-works/pi-mcp/oauth"));
    assert.equal(probe.linkless?.required, createRequire(import.meta.url)("preact"));
});

test("a drop-in's own copy of a package wins over Pi Pocket's", async () => {
    const { dropIn, loader, installed } = setUp();
    const own = join(dropIn, "node_modules", "preact");
    const probe = globalThis as unknown as { owned?: Record<string, unknown> };

    mkdirSync(own, { recursive: true });
    writeFileSync(
        join(own, "package.json"),
        JSON.stringify({ name: "preact", type: "module", exports: "./index.js" }),
    );
    writeFileSync(join(own, "index.js"), 'export const copy = "own";\n');
    writeFileSync(
        join(dropIn, "owned.ts"),
        `/** Owned. */
import { copy } from "preact";
import { McpClient } from "@earendil-works/pi-mcp";
globalThis.owned = { copy, McpClient };
export default () => ({ name: "t-owned", v: 1 });
`,
    );
    await loader.reload("owned.ts");
    assert.deepEqual(installed(), ["t-owned@1"]);
    assert.equal(probe.owned?.copy, "own");
    assert.equal(probe.owned?.McpClient, (await import("@earendil-works/pi-mcp")).McpClient);
});
