// The playbook for changing the app itself: it ships, its links lead somewhere, its examples parse, and each agent that
// a person talks to is told where it is, in few words.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import ts from "typescript";
import { TRANSFORM_GUIDE } from "../src/server/extensions/prompt.ts";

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
    const listed = /The slots, from large to small:\n\n([\s\S]*?)\n\n/.exec(guide)![1]!;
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

test("the playbook's examples are scripts that a browser can read", () => {
    const examples = [...guide.matchAll(/```javascript\n([\s\S]*?)```/g)].map(([, code]) => code!);

    assert.equal(examples.length, 2);

    for (const code of examples) {
        const { status, stderr } = spawnSync(
            process.execPath,
            ["--input-type=module", "--check", "-"],
            { input: code, encoding: "utf8" },
        );

        assert.equal(status, 0, stderr);
    }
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
        // The old way: the person turns the drop-in on and chooses its views in 2 other places.
        assert.doesNotMatch(text, /Enable extension|Choose in Layout|hand it over/i);
    }

    const [before, after] = guide.split("**An optional check for yourself.**");

    assert.ok(after!.includes("try-extension.js"));
    assert.ok(!before!.includes("try-extension.js"), "no step needs the trial");
    assert.doesNotMatch(steps, /try-extension\.js/);

    // An example that an agent copies loads for the owner alone.
    assert.doesNotMatch(guide, /access: "(?:view|steer)"/);
});
