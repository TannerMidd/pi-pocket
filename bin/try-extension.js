#!/usr/bin/env node
// Try a drop-in extension on a throwaway Pi Pocket: the code of this folder, with a data folder, a home folder, and a
// Pi folder of its own (temporary, deleted at the end), and a scripted model that costs nothing. The real Pi Pocket, its
// sessions, and Pi's sign-ins are not read or changed by it. The module itself still runs as you: this is no sandbox.
//
//   node bin/try-extension.js <module.ts> --check     load it, say what it adds or why it fails, and end (0 or 1)
//   node bin/try-extension.js <module.ts> --check --browser    also try its browser module and views in Chromium
//   node bin/try-extension.js <module.ts>             open it: prints sign-in links; a saved file loads again
//
// Options: --port <n> (default: any free one), --host <address> (default: 127.0.0.1).
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    watch,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const project = process.argv[2] === "plugin";
const USAGE = project
    ? `Usage: pi-pocket plugin install|update|remove <npm-name[@version]> [--preview]
       pi-pocket plugin new <folder> [--npm <package-name> [--bundle]]
       pi-pocket plugin build <folder> [--lock | --locked]  (local esbuild: client, workers, server library)
       pi-pocket plugin check <folder> [peers...] [--archive <release.tgz> | --pack <output.tgz>]  (files only)
       pi-pocket plugin test <folder> [peers...] [--archive <release.tgz>] [--browser] [--pack <output>] [--from <previous pack>]
For npm, put npm and tsc on PATH. Give peers as project folders or .tgz files. Use .tgz for --from and --pack.
--bundle makes an npm source project. Only build runs its esbuild, with your rights; --lock records dependency inputs, --locked checks them.
--archive uses a prebuilt release instead of npm pack. See docs/extensions/npm.md for application budgets and piPocket.server.
For Gallery, use pack folders. Undo restores files, not data.
Test runs the plugin, peers, previous pack and plugin.test.mjs with your rights in a disposable Pi Pocket, not a sandbox.`
    : "Usage: node bin/try-extension.js <module.ts> [--check [--browser]] [--port <n>] [--host <address>]";
let options;

try {
    options = parseArgs({
        allowPositionals: true,
        args: process.argv.slice(project ? 3 : 2),
        options: project
            ? {
                  browser: { type: "boolean" },
                  from: { type: "string" },
                  pack: { type: "string" },
                  npm: { type: "string" },
                  bundle: { type: "boolean" },
                  lock: { type: "boolean" },
                  locked: { type: "boolean" },
                  archive: { type: "string" },
                  help: { type: "boolean" },
              }
            : {
                  check: { type: "boolean", default: false },
                  browser: { type: "boolean", default: false },
                  port: { type: "string", default: "0" },
                  host: { type: "string", default: "127.0.0.1" },
              },
    });
} catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
}

const { values, positionals } = options;
const [command, folder] = positionals;

if (project) {
    if (values.help) {
        console.log(USAGE);
        process.exit(0);
    }

    if (
        !folder ||
        !["new", "build", "check", "test"].includes(command) ||
        (["new", "build"].includes(command) && positionals.length !== 2) ||
        (values.bundle && !values.npm) ||
        positionals.length > 18 ||
        (values.lock && values.locked) ||
        (command === "check" && values.archive && values.pack) ||
        Object.keys(values).some(
            (key) =>
                !{
                    new: ["npm", "bundle"],
                    build: ["lock", "locked"],
                    check: ["pack", "archive"],
                    test: ["pack", "archive", "browser", "from"],
                }[command].includes(key),
        ) ||
        values.archive === "" ||
        values.npm === "" ||
        values.from === "" ||
        values.pack === ""
    ) {
        console.error(USAGE);
        process.exit(2);
    }

    Object.assign(values, {
        check: true,
        host: "127.0.0.1",
        port: "0",
        peers: positionals.slice(2),
    });
}

const module = resolve(positionals[0] ?? "");
const from = project ? resolve(folder) : dirname(module);

if (
    !project &&
    (positionals.length !== 1 ||
        !/^[A-Za-z0-9][\w-]*\.ts$/.test(basename(module)) ||
        !existsSync(module))
) {
    console.error(`${positionals.length === 1 ? `No such module: ${module}\n` : ""}${USAGE}`);
    process.exit(2);
}

if (values.browser && (!values.check || values.host !== "127.0.0.1")) {
    console.error(`--browser needs --check and the default loopback host.\n${USAGE}`);
    process.exit(2);
}

await import("./strip-types.js");

// Find installed browsers before replacing HOME. Keep container flags, never a profile or a debugging port.
let browser;

if (values.browser) {
    const { findBrowser } = await import("../src/server/browser/discovery.ts");

    browser = findBrowser();

    if (!browser) {
        console.error("No Chromium-based browser found. Set PI_POCKET_BROWSER to its path.");
        process.exit(1);
    }
}

const browserArgs = process.env.PI_POCKET_BROWSER_ARGS?.split(/\s+/).filter((flag) =>
    ["--no-sandbox", "--disable-dev-shm-usage"].includes(flag),
);
// Chromium adds its own directory and SingletonSocket under TMPDIR. Linux allows 107 path bytes.
const prefix = browser && process.platform === "linux" ? "pp-" : "pi-pocket-try-";
const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const data = join(root, "data");
const dropIns = join(data, "extensions");
const home = join(root, "home");
const work = join(home, "Projects");

const cleanUp = () =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** The module's own files: the module, its browser module or folder, and helpers that start with `_`. */
const own = (entry) =>
    [file, `${name}.js`, `${name}.mjs`, name].includes(entry) ||
    (entry.startsWith("_") && !entry.startsWith("_pocket."));

/** Copy them into the throwaway drop-in folder. Links stay out, as Pi Pocket serves none. */
function copy() {
    for (const entry of new Set([...readdirSync(from), ...readdirSync(dropIns)].filter(own))) {
        const source = join(from, entry);
        const target = join(dropIns, entry);

        if (existsSync(source)) {
            cpSync(source, target, {
                recursive: true,
                // What a file holds is what counts: an unchanged one is not written, so nothing loads again for it.
                filter: (path, to) => {
                    const stat = lstatSync(path);

                    return (
                        stat.isDirectory() ||
                        (stat.isFile() &&
                            !(existsSync(to) && readFileSync(path).equals(readFileSync(to))))
                    );
                },
            });
        } else {
            rmSync(target, { recursive: true, force: true });
        }
    }
}

/** The syntax errors of its browser files: a browser finds them only when it loads them. */
function browserErrors() {
    const files = [`${name}.js`, `${name}.mjs`];

    if (existsSync(join(dropIns, name))) {
        for (const each of readdirSync(join(dropIns, name), { recursive: true })) {
            files.push(join(name, each));
        }
    }

    return files
        .filter((each) => /\.m?js$/.test(each) && existsSync(join(dropIns, each)))
        .flatMap((each) => {
            const { status, stderr } = spawnSync(
                process.execPath,
                ["--check", "--input-type=module", "-"],
                { input: readFileSync(join(dropIns, each)), encoding: "utf8" },
            );

            return status === 0
                ? []
                : [`${each}: ${stderr.trim().split("\n").slice(0, 5).join("\n")}`];
        });
}

// Before anything of Pi Pocket's loads: where its data, Pi's folder, and the home folder are.
for (const each of Object.keys(process.env)) {
    if (/^(PI_|.*(_API_KEY|_TOKEN|_SECRET)$)/.test(each)) {
        delete process.env[each];
    }
}

Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    // Chromium also writes temporary files outside its profile. Remove them with the trial.
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    PI_POCKET_DIR: data,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_POCKET_GUARD: "off",
    PI_POCKET_CLAUDE: join(root, "no-claude"),
});

for (const each of [
    dropIns,
    process.env.PI_CODING_AGENT_DIR,
    join(work, "garden"),
    join(work, "atlas"),
]) {
    mkdirSync(each, { recursive: true });
}

if (browser && browserArgs?.length) {
    process.env.PI_POCKET_BROWSER_ARGS = browserArgs.join(" ");
}

let trial;

if (project) {
    try {
        const { prepare } = await import("./plugin.js");

        trial = await prepare(command, from, values, dropIns);

        if (!trial) {
            cleanUp();
            process.exit(0);
        }
    } catch (error) {
        console.error(error.message);
        cleanUp();
        process.exit(1);
    }
}

const file = trial?.file ?? basename(module);
const name = file.slice(0, -3);
const [
    { PocketApp },
    { Browsers },
    { createHandler },
    { fauxAssistantMessage, fauxProvider, fauxText },
    context,
] = await Promise.all([
    import("../src/server/app.ts"),
    import("../src/server/browser.ts"),
    import("../src/server/http.ts"),
    import("@earendil-works/pi-ai/providers/faux"),
    import("@earendil-works/chord/context").then((loaded) => loaded.BACKGROUND_CONTEXT),
]);
const ANSWER =
    "Here is a plan:\n\n1. **Measure** the beds and note the light.\n2. Pick plants for each one.\n3. Water on a schedule.\n\n```js\nconst beds = 4;\n```\n\nSay which part you want first.";
const model = fauxProvider({ tokensPerSecond: 400, models: [{ id: "scripted" }] });

model.setResponses(
    Array.from({ length: 1000 }, () => () => fauxAssistantMessage([fauxText(ANSWER)])),
);

if (!trial) {
    copy();
}

const app = await PocketApp.open({
    dataDir: data,
    browser,
    waitForBrowserHelpers: true,
    defaultCwd: work,
    home,
    supervised: false,
    log: () => {},
    configureModels: (models) => models.registerNativeProvider(model.provider),
});
// The trial's tabs are not conversations. Keep them out of the shared Browser panel and its saved state.
const pages = browser
    ? new Browsers({ executable: browser, dataDir: root, waitForHelpers: true })
    : undefined;
const owner = app.config.users.find((user) => user.role === "owner");
let server;
let watchers = [];

async function end(code) {
    for (const watcher of watchers) {
        watcher.close();
    }

    await pages?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app.close().catch(() => {});
    cleanUp();
    process.exit(code);
}

process.on("SIGINT", () => void end(0));
process.on("SIGTERM", () => void end(0));
app.config.onboarding = "done";

if (trial?.install) {
    try {
        await trial.install(app, owner);
    } catch (error) {
        console.error(error.message);
        await end(1);
    }
} else {
    await app.setExtensionEnabled(owner, file, true).catch(() => {});
}

/** What the module is now, in lines a person or an agent reads; false when something is wrong. */
function report() {
    const found = app.loader.list().find((each) => each.file === file);
    const problems = [...(found?.error ? [found.error] : []), ...(trial ? [] : browserErrors())];
    const web = found?.web ?? {};
    const adds = [
        ...found.extensions.flatMap((each) =>
            ["tools", "hooks", "sections", "wraps"].flatMap((kind) =>
                each[kind].length > 0 ? [`${kind}: ${each[kind].join(", ")}`] : [],
            ),
        ),
        ...(web.routes?.length > 0 ? [`routes: ${web.routes.join(", ")}`] : []),
        ...(web.commands?.length > 0 ? [`commands: ${web.commands.join(", ")}`] : []),
        ...(web.client ? [`browser module: for ${web.client}`] : []),
        ...(web.settings ? ["settings: for the owner"] : []),
        ...(web.preferences ? ["preferences: per person"] : []),
    ];

    console.log(
        problems.length === 0
            ? [`${file} loaded.`, ...adds.map((each) => `  ${each}`)].join("\n")
            : [`${file} has a problem:`, ...problems.map((each) => `  ${each}`)].join("\n"),
    );

    return problems.length === 0;
}

const good = report();

if (values.check && (!good || (!browser && !trial))) {
    await end(good ? 0 : 1);
}

if (browser && !trial && !app.loader.list().find((each) => each.file === file)?.web?.client) {
    console.log("No browser module to check.");
    await end(0);
}

// Something to look at: a few sessions in 2 folders, the last one with an answer.
app.config.lastModel = { provider: model.provider.id, modelId: "scripted", thinkingLevel: "off" };

let sample;

for (const [title, folder] of [
    ["Water schedule", "garden"],
    ["Seed order for spring", "garden"],
    ["Map tiles load twice", "atlas"],
    ["Plan the raised beds", "garden"],
]) {
    const { id } = await app.commands.createSession(owner, { cwd: join(work, folder) });

    await app.commands.updateSession(id, owner, { title });
    const { submissionId } = await app.commands.submit(id, owner, {
        text: `${title}: where do I start?`,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))?.wait(context);

    if (browser || trial) {
        sample = id;
        break;
    }
}

server = createServer(
    createHandler({
        app,
        listen: { host: values.host, port: Number(values.port) },
        restart: () => {},
    }),
);
await new Promise((done, failed) => {
    server.once("error", failed);
    server.listen(Number(values.port), values.host, done);
}).catch(async (error) => {
    console.error(error.message);
    await end(1);
});
const { port } = server.address();

if (trial) {
    try {
        await trial.run(app, port, sample, pages);
        await end(0);
    } catch (error) {
        console.error(error.message);
        await end(1);
    }
}

if (browser) {
    const { BrowserCheckError, checkBrowser } = await import("./try-extension-browser.js");
    const passed = await checkBrowser({ app, pages, port, name, sample }).catch((error) => {
        // Page errors and browser logs can contain secrets. Do not print them, or any sign-in link.
        console.error(
            error instanceof BrowserCheckError
                ? error.message
                : "Browser check failed to start or finish. Check Chromium and try the interactive copy.",
        );

        return false;
    });

    await end(passed ? 0 : 1);
}

app.watchLiveFiles();

// A saved file goes into the copy a moment later, which loads it as the real app does.
let later;

const saved = () => {
    clearTimeout(later);
    later = setTimeout(() => {
        copy();
        later = setTimeout(report, 800);
    }, 150);
};

watchers = [
    watch(from, (_event, each) => each !== null && own(each.toString()) && saved()),
    ...(existsSync(join(from, name)) ? [watch(join(from, name), { recursive: true }, saved)] : []),
];

const guest = app.config.addUser("Guest", "guest");
const link = (user) =>
    `http://${values.host}:${port}/login?token=${encodeURIComponent(user === owner ? app.config.ownerToken : user.token)}`;

console.log(`\nOpen it as the owner: ${link(owner)}`);
console.log(`As a guest:           ${link(guest)}`);
console.log(`It is a throwaway copy, with a scripted model. Stop it with: kill ${process.pid}`);
