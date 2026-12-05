// A module whose extensions also go to PiP (`export const pip = true`): the loader marks it, and each PiP selects its
// extensions while the module is on, after PiP's own, and not when the module is off or no longer says so.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { after, before, test } from "node:test";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { PIP_EXTENSIONS } from "../src/server/pip.ts";

const dataDir = join(root, "data");
const dropIns = join(dataDir, "extensions");

/** A drop-in with one extension `name` and its tool `<name>_now`; `top` goes at the top level, `hooks` in it. */
const dropIn = (name: string, top: string, hooks = "") => `/** ${name}, for PiP. */
import { defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

${top}

export default () =>
	defineExtension({
		name: "${name}",
		tools: [defineTool({ name: "${name.replace(/-/g, "_")}_now", description: "x", parameters: obj({}), execute: async () => ({ output: [{ type: "text", text: "ran" }] }) })],
		hooks: [${hooks}],
	});
`;

let app: App;
const withIt = [...PIP_EXTENSIONS, "pip-helper"];

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "pip-helper.ts"), dropIn("pip-helper", "export const pip = true;"));
    writeFileSync(join(dropIns, "plain-helper.ts"), dropIn("plain-helper", ""));
    app = await openApp(scriptedModel(), dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

const module = (file: string) => app.loader.list().find((each) => each.file === file);

/** What the conversation stores, and the tools its model is offered. */
async function selected(id: ConversationId): Promise<{ stored: unknown; tools: string[] }> {
    const agent = await (await app.harness.conversation(id, context))!.agent(context);

    return {
        stored: (await app.harness.snapshot(AgentDoc, id, context))?.extensions,
        tools: agent.tools.map((tool) => tool.name),
    };
}

test("a module that says pip sends its extensions to PiP while it is on, and only then", async () => {
    const pip = await app.pip.ensure(owner(app));

    // Off: PiP runs with its own.
    assert.deepEqual((await selected(pip)).stored, PIP_EXTENSIONS);

    await app.setExtensionEnabled(owner(app), "pip-helper.ts", true);
    await app.setExtensionEnabled(owner(app), "plain-helper.ts", true);
    assert.equal(module("pip-helper.ts")?.pip, true);
    assert.equal(module("plain-helper.ts")?.pip, undefined);
    assert.deepEqual(app.loader.pipExtensions(), ["pip-helper"]);

    // Each PiP gets it after PiP's own, and its model is offered the tool; the other module's stays out.
    await app.pip.ensure(owner(app));
    let now = await selected(pip);

    assert.deepEqual(now.stored, [...PIP_EXTENSIONS, "pip-helper"]);
    assert.ok(now.tools.includes("pip_helper_now"));
    assert.ok(!now.tools.includes("plain_helper_now"));
    // PiP still goes without the tools that change files.
    assert.ok(!now.tools.includes("bash"));

    // Ordinary sessions get both, as before.
    const session = await newSession(app);
    const tools = (await selected(session)).tools;

    assert.ok(tools.includes("pip_helper_now") && tools.includes("plain_helper_now"));

    // Turned off: its tool is gone at once, and PiP's list is put back by itself.
    await app.setExtensionEnabled(owner(app), "pip-helper.ts", false);
    assert.ok(!(await selected(pip)).tools.includes("pip_helper_now"));
    await until(
        async () => isDeepStrictEqual((await selected(pip)).stored, PIP_EXTENSIONS),
        "PiP's list without it",
    );

    // On again, by itself as well, with no panel opened.
    await app.setExtensionEnabled(owner(app), "pip-helper.ts", true);
    await until(
        async () =>
            isDeepStrictEqual((await selected(pip)).stored, [...PIP_EXTENSIONS, "pip-helper"]),
        "PiP's list with it again",
    );

    // A new version that no longer says pip takes its extension out of PiP.
    writeFileSync(
        join(dropIns, "pip-helper.ts"),
        dropIn("pip-helper", "export const pip = false;"),
    );
    await app.loader.reload("pip-helper.ts");
    assert.equal(module("pip-helper.ts")?.pip, undefined);
    await until(
        async () => isDeepStrictEqual((await selected(pip)).stored, PIP_EXTENSIONS),
        "PiP's list without the new version",
    );
    now = await selected(pip);
    assert.ok(!now.tools.includes("pip_helper_now"));
});

test("a module is refused when its pip is not a boolean, or when it sends PiP an afterRun hook", async () => {
    writeFileSync(join(dropIns, "pip-word.ts"), dropIn("pip-word", 'export const pip = "yes";'));
    await assert.rejects(
        app.setExtensionEnabled(owner(app), "pip-word.ts", true),
        /`pip` export must be true or false/,
    );
    assert.deepEqual(module("pip-word.ts")?.extensions, []);

    writeFileSync(
        join(dropIns, "pip-late.ts"),
        dropIn(
            "pip-late",
            "export const pip = true;",
            "hook(GenerationTask, { afterRun: () => undefined })",
        ),
    );
    await assert.rejects(
        app.setExtensionEnabled(owner(app), "pip-late.ts", true),
        /pip-late has an afterRun hook, which PiP's runs cannot have/,
    );
    assert.deepEqual(module("pip-late.ts")?.extensions, []);
    assert.ok(!app.loader.pipExtensions().includes("pip-late"));
});

/** Wait until PiP stores `extensions`: it is tuned after a module's change, not in the same call. */
const stores = (pip: ConversationId, extensions: string[], what: string) =>
    until(async () => isDeepStrictEqual((await selected(pip)).stored, extensions), what);

const helperSays = (top: string, hooks?: string) =>
    writeFileSync(join(dropIns, "pip-helper.ts"), dropIn("pip-helper", top, hooks));

test("changes close together leave PiP with the last one", async () => {
    const pip = await app.pip.ensure(owner(app));

    helperSays("export const pip = true;");
    await app.loader.reload("pip-helper.ts");
    helperSays("export const pip = false;");
    await app.loader.reload("pip-helper.ts");
    helperSays("export const pip = true;");
    await app.loader.reload("pip-helper.ts");
    await stores(pip, withIt, "PiP's list with the last version");

    await app.setExtensionEnabled(owner(app), "pip-helper.ts", false);
    await app.setExtensionEnabled(owner(app), "pip-helper.ts", true);
    await stores(pip, withIt, "PiP's list after off and on");
    assert.ok((await selected(pip)).tools.includes("pip_helper_now"));
});

test("a version that fails to load, or a file gone for a moment, leaves the one before in PiP", async () => {
    const pip = await app.pip.ensure(owner(app));

    await stores(pip, withIt, "PiP's list with it");
    helperSays("export const pip = true;", "hook(GenerationTask, { afterRun: () => undefined })");
    await assert.rejects(app.loader.reload("pip-helper.ts"), /afterRun hook/);
    assert.equal(module("pip-helper.ts")?.pip, true);
    assert.deepEqual(app.loader.pipExtensions(), ["pip-helper"]);
    assert.deepEqual((await selected(pip)).stored, withIt);
    assert.ok((await selected(pip)).tools.includes("pip_helper_now"));

    // Its file gone for a moment, as some editors save: it is still installed, and a tune keeps it in PiP.
    rmSync(join(dropIns, "pip-helper.ts"));
    assert.deepEqual(app.loader.pipExtensions(), ["pip-helper"]);
    await app.pip.ensure(owner(app));
    assert.deepEqual((await selected(pip)).stored, withIt);
    helperSays("export const pip = true;");
});

test("a restart keeps a module's place in PiP, and drops a module's that is off", async () => {
    const pip = await app.pip.ensure(owner(app));

    helperSays("export const pip = true;");
    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    // Nobody opens PiP: the start tunes it.
    assert.deepEqual((await selected(pip)).stored, withIt);

    // Off, and PiP's list left as if the server stopped before its tune.
    await app.setExtensionEnabled(owner(app), "pip-helper.ts", false);
    await stores(pip, PIP_EXTENSIONS, "PiP's list without it");
    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, pip)).extensions = [...withIt];
    }, context);
    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.deepEqual((await selected(pip)).stored, PIP_EXTENSIONS);
    assert.ok(!(await selected(pip)).tools.includes("pip_helper_now"));
});
