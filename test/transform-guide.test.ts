// The playbook for changing the app itself: it ships, its links lead somewhere, its examples parse, and each agent that
// a person talks to is told where it is, in few words.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import htm from "htm";
import ts from "typescript";
import { dropInDigest } from "../src/server/dropin-digest.ts";
import { TRANSFORM_GUIDE } from "../src/server/api/transform-guide.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const guide = readFileSync(TRANSFORM_GUIDE, "utf8");

after(cleanUp);

test("the playbook is in the package, and its links lead to files that are there too", () => {
    const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        files: string[];
    };
    const packed = (path: string) =>
        files.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
    const targets = [...guide.matchAll(/\]\(([^)#]+)(#[^)]*)?\)/g)].map(([, path]) =>
        resolve(dirname(TRANSFORM_GUIDE), path!),
    );

    targets.push(
        TRANSFORM_GUIDE,
        join(ROOT, "bin/try-extension.js"),
        join(ROOT, "bin/try-extension-browser.js"),
    );
    assert.ok(targets.length > 5);

    for (const target of targets) {
        assert.ok(existsSync(target), `${target} is not there`);
        assert.ok(packed(target.slice(ROOT.length)), `${target} is not in the package`);
    }

    // An agent that starts at the index meets the playbook first.
    const [, first] = readFileSync(join(ROOT, "docs/index.md"), "utf8").split("\n## ");

    assert.match(first!, /^The playbook[\s\S]*\]\(\.\.\/src\/server\/guides\/transform\.md\)/);
});

test("the playbook names every slot, and only members that the public API has", () => {
    const views = readFileSync(join(ROOT, "web/views.js"), "utf8");
    const types = readFileSync(join(ROOT, "types/pocket.d.ts"), "utf8");
    const slots = /VIEW_SLOTS = Object\.freeze\(\{([\s\S]*?)\}\)/.exec(views)![1]!;
    const listed = /The slots, from large to small: (.*)/.exec(guide)![1]!;
    const names = (text: string, pattern: RegExp) =>
        [...text.matchAll(pattern)].map(([, name]) => name!).sort();

    assert.deepEqual(names(listed, /`([a-z]+)`/g), names(slots, /\b([a-z]+): ["']/g));

    // Read the two public interfaces, including generic methods such as toolCall<A = Record<string, unknown>>.
    const source = ts.createSourceFile("pocket.d.ts", types, ts.ScriptTarget.Latest);
    const members = new Set<string>();

    for (const api of source.statements.filter(ts.isInterfaceDeclaration)) {
        if (api.name.text === "Pocket" || api.name.text === "Web") {
            for (const field of api.members) {
                if (field.name && ts.isIdentifier(field.name)) {
                    members.add(`${api.name.text.toLowerCase()}.${field.name.text}`);
                }
            }
        }
    }

    const text = guide.replaceAll(/pocket\.(?:d\.ts|sqlite)|\/pocket\.md\b/g, "");

    for (const [name] of text.matchAll(/\b(?:pocket|web)\.\w+\b/g)) {
        assert.ok(members.has(name), `no member ${name}`);
    }

    // A notice takes its level first.
    for (const [call] of guide.matchAll(/pocket\.notify\([^)]*\)/g)) {
        assert.match(call, /\("(?:info|warning|error)", "/);
    }
});

/** The code of the playbook's one example, by language. */
const example = (language: string) => {
    const found = [...guide.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, "g"))];

    assert.equal(found.length, 1);

    return found[0]![1]!;
};

/** Whether a module that comes with Pi Pocket defines this point (`pocket-home.welcome`). */
const defined = (name: string) => {
    const [module, id] = name.split(".");
    const folder = join(ROOT, "src/server/extensions", module!);

    return readdirSync(folder)
        .filter((file) => file.endsWith(".js"))
        .some((file) =>
            new RegExp(`definePoint\\(\\s*"${id}"`).test(readFileSync(join(folder, file), "utf8")),
        );
};

test("the playbook's example is a drop-in that the owner's tap takes", () => {
    const folder = mkdtempSync(join(root, "playbook-"));
    const script = example("javascript");
    const { status, stderr } = spawnSync(
        process.execPath,
        ["--input-type=module", "--check", "-"],
        { input: script, encoding: "utf8" },
    );

    assert.equal(status, 0, stderr);
    mkdirSync(join(folder, "desk"));
    writeFileSync(join(folder, "desk.ts"), example("typescript"));
    writeFileSync(join(folder, "desk/index.js"), script);
    assert.match(dropInDigest(folder, "desk.ts"), /^[0-9a-f]{64}$/);
});

test("the example fits the points as they are, and does what the playbook says", async () => {
    type Spec = Record<string, any> & { id: string };
    type Node = { type: unknown; props: Record<string, any> | null; children: unknown[] };

    const load = (path: string) => import(new URL(`../${path}`, import.meta.url).href);
    const { checkContribution, checkPoint } = await load("web/points.js");
    const { checkAction } = await load("src/server/extensions/pocket-files/viewer.js");
    const url = `data:text/javascript,${encodeURIComponent(example("javascript"))}`;
    const { default: setup } = await import(url);
    const points = new Map<string, Spec>();
    const given = new Map<string, Spec[]>();
    const words: string[] = [];
    let service: any;

    setup({
        html: (htm as any).bind((type: unknown, props: Node["props"], ...children: unknown[]) => ({
            type,
            props,
            children,
        })),
        style: () => {},
        insertText: (text: string) => words.push(text),
        provide: (offered: object) => (service = offered),
        definePoint(id: string, spec: object) {
            checkPoint({ ...spec, id });
            points.set(`desk.${id}`, { ...spec, id });

            return { id: `desk.${id}` };
        },
        contribute(name: string, spec: Spec) {
            checkContribution(spec);
            assert.ok(points.has(name) || defined(name), `no point ${name}`);
            given.set(name, [...(given.get(name) ?? []), spec]);
        },
        usePoint: (name: string) =>
            given.get(name)?.map(({ id, component }) => ({ id, Component: component })),
    });

    const drawn = (tree: unknown): Node[] =>
        [tree].flat(9).flatMap((node: any) => {
            if (typeof node?.type === "function") {
                return [node, ...drawn(node.type(node.props ?? {}))];
            }

            return node?.type ? [node, ...drawn(node.children)] : [];
        });
    const BuiltIn = () => null;
    const opened: number[] = [];
    const [welcome] = given.get("pocket-home.welcome")!;
    const home = (sessions: object[]) =>
        drawn(
            welcome!.component({
                model: { sessions },
                actions: { open: (id: number) => opened.push(id) },
                BuiltIn,
            }),
        );
    const count = (nodes: Node[], type: unknown) =>
        nodes.filter((node) => node.type === type).length;

    // The app's own welcome stays, once, whether or not something waits.
    assert.equal(count(home([]), BuiltIn), 1);
    assert.equal(count(home([]), "section"), 0);

    const waiting = home([
        { id: 1, title: "Fix the build", needsYou: "ask", archived: false },
        { id: 2, title: "Done", needsYou: null, archived: false },
        { id: 3, title: "Old", needsYou: "failed", archived: true },
    ]);

    assert.equal(count(waiting, BuiltIn), 1);
    assert.equal(count(waiting, "button"), 1);
    waiting.find(({ type }) => type === "button")!.props!.onClick();
    assert.deepEqual(opened, [1]);

    // Its own point refuses what does not draw. Files takes the button, which only puts words in the message box.
    assert.equal(points.get("desk.card")!.validate({ draws: true }), true);
    assert.equal(typeof points.get("desk.card")!.validate({ draws: false }), "string");

    const [action] = given.get("pocket-files.action")!;
    let left = 0;

    assert.equal(checkAction({ data: action!.data, draws: false, runs: true }), true);
    action!.run({ file: { display: "src/a.ts" }, leave: () => left++ });
    service.review("b.md");
    assert.equal(left, 1);
    assert.deepEqual(
        words.map((each) => /^Review (\S+)\. /.exec(each)?.[1]),
        ["src/a.ts", "b.md"],
    );
});

test("the points and the button that the playbook names are there", () => {
    const names = [...guide.matchAll(/`(pocket-[a-z]+\.[a-z]+)`/g)].map(([, name]) => name!);

    assert.ok(names.length > 3);

    for (const name of names) {
        assert.ok(defined(name), `no point ${name}`);
    }

    // The app's table is where an agent reads the ids: this one is there, and a person can hide it.
    const [, slot, id] = /kind: "layout", slot: "(\w+)", id: "([\w:]+)", action: "hide"/.exec(
        guide,
    )!;
    const reference = readFileSync(join(ROOT, "docs/extensions/reference/pocket.md"), "utf8");
    const [, , ids, fixed] = reference
        .split("\n")
        .find((line) => line.startsWith(`| \`${slot}\` `))!
        .split("|");

    assert.ok(ids!.includes(`\`${id}\``));
    assert.ok(!fixed!.includes(`\`${id}\``));
});

test("a session and PiP are told of the playbook, in few words, and never get its text", async () => {
    const prompts: string[] = [];
    const app = await openApp(
        scriptedModel((request) => {
            prompts.push(
                (request.messages as { sections?: Record<string, string> }[])
                    .flatMap((message) => Object.values(message.sections ?? {}))
                    .join("\n"),
            );

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "transform"),
    );

    try {
        await say(app, await newSession(app), "make the app calmer");
        const id = await app.pip.ensure(owner(app));

        await app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
        await say(app, id, "make the app calmer");
    } finally {
        await app.close();
    }

    assert.equal(prompts.length, 2);

    for (const prompt of prompts) {
        assert.equal(prompt.split(TRANSFORM_GUIDE).length, 2, "its path, once");
        assert.ok(!prompt.includes("Pick the lightest layer"), "and not its text");
    }

    // PiP cannot show or turn on what a session made: it leads its person there, and claims nothing.
    assert.match(prompts[1]!, /Only their own message in that session can show/);
    assert.match(prompts[1]!, /send "Show it"/);
    assert.match(guide, /send “Show it”/);

    // The change goes to the app that the person has open, not to a copy that they must try.
    const [line] = prompts[0]!.split("\n").filter((each) => each.includes(TRANSFORM_GUIDE));

    assert.match(line!, /in this conversation, live in the app/);
    assert.match(line!, /no copy to test, no settings to find/);
});

test("the playbook and the guide show a change in the open app, and leave the trial optional", () => {
    const steps = readFileSync(join(ROOT, "docs/extensions/customize.md"), "utf8");

    for (const text of [guide, steps]) {
        assert.match(text, /`apply_customization`/);
        assert.match(text, /\.before\//);
        // Its two forms, as the tool takes them.
        assert.match(text, /kind: "extension", file: "/);
        assert.match(text, /kind: "theme", id/);
        assert.match(text, /kind: "layout", slot/);
        // The old way: the person turns the drop-in on and chooses its views in 2 other places.
        assert.doesNotMatch(text, /Enable extension|Choose in Layout|hand it over/i);
        // Only the tab knows whether a button moved.
        assert.match(text, /“Layout unchanged”/);
    }

    const [before, after] = guide.split("**An optional check for yourself.**");

    assert.ok(after!.includes("try-extension.js"));
    assert.ok(!before!.includes("try-extension.js"), "no step needs the trial");
    assert.doesNotMatch(steps, /try-extension\.js/);

    // An example that an agent copies loads for the owner alone.
    assert.doesNotMatch(guide, /access: "(?:view|steer)"/);
});
