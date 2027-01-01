// Author commands. Imported only after try-extension has replaced HOME and the data folder.
import { spawnSync } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { modulesWith } from "../src/server/config.ts";
import { writeDropInConfig } from "../src/server/dropin-config.ts";
import { OLDEST_POCKET_API, POCKET_API } from "../src/server/extension-web.ts";
import { fileProblem, LIMITS, NAME, sha256 } from "../src/server/gallery/entry.ts";
import { exists, place, readInstalled, textOf } from "../src/server/gallery/files.ts";
import { scanFiles, SCAN_FILE, stripComments } from "../src/server/gallery/reach.ts";
import { declarations, shareDraft } from "../src/server/gallery/share.ts";
import { NPM_LIMITS, packageSpec, serviceKey } from "../src/server/npm-package.ts";
import { moduleFiles } from "../src/server/plugin-metadata.ts";
import { MANIFEST_API, MANIFEST_FILE, MANIFEST_KEYS } from "../src/server/api/manifest.ts";
import { readManifest } from "../src/server/module-manifest.ts";
import { BUILT_IN_MODULES } from "../src/server/reload.ts";
import { pocketPackage, pocketVersion } from "../src/server/versions.ts";
import { checkNpmTrial, inspectNpm, installNpmTrial } from "./plugin-npm.js";
import { strip } from "./strip-types.js";
import { checkBrowser } from "./try-extension-browser.js";

const packages = new Set(Object.keys(pocketPackage.dependencies));
const modulesForEditor = () =>
    Object.fromEntries([...packages].map((key) => [key, modulesWith(key)]));

async function create(root, name, { npm, bundle }) {
    if (npm && packageSpec(npm).name !== npm) {
        throw new Error("Give --npm a package name without a version or prefix.");
    }

    const starter = new URL("../docs/examples/plugin-starter/", import.meta.url);
    const client = bundle ? "src/client.js" : `${name}.js`;
    const files = await Promise.all(
        ["last-title.ts", "last-title.js", "plugin.test.mjs"].map(async (file) => ({
            file: file === "last-title.js" ? client : file.replace("last-title", name),
            source: (await readFile(new URL(file, starter), "utf8")).replaceAll(
                "last-title.js",
                bundle ? name : client,
            ),
        })),
    );

    await mkdir(root);

    if (bundle) {
        await mkdir(join(root, "src"));
    }

    for (const { file, source } of files) {
        await writeFile(join(root, file), source, { flag: "wx" });
    }

    if (npm) {
        const manifest = {
            name: npm,
            version: "1.0.0",
            type: "module",
            files: [`${name}.ts`, bundle ? `${name}/` : client],
            piPocket: { module: name, api: POCKET_API },
            ...(bundle && { devDependencies: { esbuild: "^0.28.2" } }),
        };

        await writeFile(join(root, "package.json"), JSON.stringify(manifest, null, 4) + "\n", {
            flag: "wx",
        });
        console.log(`Created package.json for ${npm}.`);

        if (bundle) {
            console.log(
                `Next: cd ${name} && npm install --ignore-scripts && pi-pocket plugin build .`,
            );
        } else {
            console.log(`Next: pi-pocket plugin test ${name} --pack ${name}.tgz`);
        }
    }

    if (!npm) {
        // The module's manifest (design §2.3): what it is and needs, for the card. An npm package keeps it in
        // package.json#piPocket instead.
        const manifest = {
            name,
            app: name,
            api: MANIFEST_API,
            server: `${name}.ts`,
            browser: { entry: client, access: "owner" },
        };

        await mkdir(join(root, name));
        await writeFile(join(root, name, MANIFEST_FILE), JSON.stringify(manifest, null, 4) + "\n", {
            flag: "wx",
        });
    }

    // Do not alias browser libraries to this installation's server packages in esbuild.
    writeDropInConfig(root, bundle ? {} : modulesForEditor());
    const ignored = "/tsconfig.json\n/node_modules/\n" + (bundle ? `/${name}/\n` : "");

    await writeFile(join(root, ".gitignore"), ignored, { flag: "wx" });
    console.log(
        `Created ${name}.ts, ${client}, ${npm ? "" : `${name}/${MANIFEST_FILE}, `}plugin.test.mjs and local editor paths in tsconfig.json.`,
    );
}

/** The problems of a manifest's shape: the checks that need no code. The host checks the rest when it loads. */
function manifestProblems(manifest, name) {
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
        return ["Use a JSON object."];
    }

    const problems = Object.keys(manifest)
        .filter((key) => !MANIFEST_KEYS.includes(key))
        .map((key) => `Unknown key "${key}". Use ${MANIFEST_KEYS.join(", ")}.`);

    if (manifest.name !== name) {
        problems.push(`"name" is "${name}", the module's name.`);
    }

    if (!Number.isInteger(manifest.api) || manifest.api < OLDEST_POCKET_API) {
        problems.push(`"api" is a whole number, ${OLDEST_POCKET_API} to ${MANIFEST_API}.`);
    }

    for (const key of ["app", "server"]) {
        if (manifest[key] !== undefined && typeof manifest[key] !== "string") {
            problems.push(`"${key}" is a string.`);
        }
    }

    for (const key of ["browser", "agent", "data", "knots", "companions", "build"]) {
        const value = manifest[key];

        if (
            value !== undefined &&
            (typeof value !== "object" || value === null || Array.isArray(value))
        ) {
            problems.push(`"${key}" is an object.`);
        }
    }

    return problems;
}

/**
 * The manifest of a module with none: what the host reads from its beta 4 literal forms, so an author can save it.
 * It names only what a literal says; the host derives the rest when it loads the module.
 */
function derivedManifest(name, code) {
    const server = code.find((each) => each.name === `${name}.ts`);
    const source = stripComments(server ? strip(server.text) : "");
    const api = /\bexport\s+const\s+pocketApi\s*=\s*(\d+)/.exec(source)?.[1];
    const [, client, access] =
        /\bweb\.client\s*\(\s*["']([^"'\n]+)["'](?:\s*,\s*\{[^}]*\baccess\s*:\s*["'](\w+)["'])?/.exec(
            source,
        ) ?? [];
    const agent = /\bweb\.agentFacet\s*\(\s*["']([^"'\n]+)["']/.exec(source)?.[1];
    const requires = [
        ...new Set(
            [...source.matchAll(/\bweb\.use\s*(?:<[^>]*>)?\s*\(\s*["']([^"'\n]+)["']/g)].map(
                (match) => match[1],
            ),
        ),
    ];

    return {
        name,
        app: name,
        api: api === undefined ? OLDEST_POCKET_API : Number(api),
        server: `${name}.ts`,
        ...(client && {
            browser: { entry: client, ...(access && { access }) },
        }),
        ...(agent && { agent: { entry: agent } }),
        ...(requires.length > 0 && { requires }),
    };
}

/** Print the module's manifest: its own, checked, or the one derived from its beta 4 forms. Runs no module code. */
async function showManifest(root, name, code) {
    const path = join(root, name, MANIFEST_FILE);

    if (!(await exists(path))) {
        console.log(
            `No ${name}/${MANIFEST_FILE}: the module loads as in beta 4. Its derived manifest, to save there:`,
        );
        console.log(JSON.stringify(derivedManifest(name, code), null, 4));

        return;
    }

    const stat = await lstat(path);

    if (!stat.isFile() || stat.size > LIMITS.index) {
        throw new Error(`Use a regular ${name}/${MANIFEST_FILE} within ${LIMITS.index} bytes.`);
    }

    let manifest;

    try {
        manifest = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
        throw new Error(`${name}/${MANIFEST_FILE}: ${error.message}`);
    }

    const problems = manifestProblems(manifest, name);

    if (problems.length) {
        throw new Error(
            problems.map((problem) => `${name}/${MANIFEST_FILE}: ${problem}`).join("\n"),
        );
    }

    // The host's own reading, when it has one (Track B1); else the file as it is.
    const read = readManifest({ module: name, directory: root, file: `${name}.ts` }) ?? manifest;

    console.log(`${name}/${MANIFEST_FILE}:`);
    console.log(JSON.stringify(read, null, 4));
}

/** An immutable input to both the trial and its output. Run only the files Gallery would share. */
async function inspect(root, name, packed = false) {
    const file = `${name}.ts`;

    if (!(await lstat(root)).isDirectory()) {
        throw new Error(`Use a source folder, not a link: ${root}`);
    }

    const { entry, problems, notes } = await shareDraft({
        root,
        module: { file, enabled: false, extensions: [] },
        owner: "",
        repoUrl: null,
        packages,
        version: pocketVersion(),
    });

    for (const note of notes.filter((each) => each.startsWith("Left out"))) {
        console.warn(note);
    }

    if (problems.length) {
        throw new Error(problems.join("\n"));
    }

    const draft = join(root, "entry.json");
    let pins;

    if (packed || (await exists(draft))) {
        const stat = await lstat(draft);

        if (!stat.isFile() || stat.size > LIMITS.index) {
            throw new Error("Use a regular Gallery draft in entry.json.");
        }

        pins = JSON.parse(await readFile(draft, "utf8"));

        if (pins?.name !== name || !isDeepStrictEqual(pins.files, entry.files)) {
            throw new Error(`Files do not match entry.json for ${name}.`);
        }
    }

    const files = [];
    const code = [];
    const uses = new Set();

    for (const pin of entry.files) {
        const bytes = await readInstalled(root, name, pin.name);

        if (bytes?.length !== pin.size || sha256(bytes) !== pin.sha256) {
            throw new Error(`${pin.name} changed while checking it. Try again.`);
        }

        files.push({ name: pin.name, bytes });
        const text = textOf(bytes);

        if (
            (text === undefined && /\.(?:[cm]?[jt]s|json|css)$/i.test(pin.name)) ||
            /[\u202a-\u202e\u2066-\u2069]/.test(text ?? "")
        ) {
            throw new Error(`${pin.name}: use plain UTF-8 without direction controls.`);
        }

        if (!SCAN_FILE.test(pin.name)) {
            continue;
        }

        code.push({ name: pin.name, text });
        const source = stripComments(text);
        const api = /\bexport\s+const\s+pocketApi\s*=\s*(\d+)/.exec(source)?.[1];

        if (api && (+api < OLDEST_POCKET_API || +api > POCKET_API)) {
            throw new Error(
                `${pin.name}: pocketApi ${api} is outside ${OLDEST_POCKET_API}–${POCKET_API}.`,
            );
        }

        // --check on a .ts path depends on the enclosing package. Check the exact bytes as ESM.
        let input = text;

        if (/\.[cm]?ts$/i.test(pin.name)) {
            try {
                input = strip(text);
            } catch (error) {
                throw new Error(`${pin.name}: ${error.message}`);
            }
        }

        // Read the same lookup with or without a type argument, e.g. web.use<Table>("fruit-table").
        if (/\.ts$/.test(pin.name)) {
            for (const match of stripComments(input).matchAll(
                /\bweb\.(?:use|onService)\s*\(\s*["']([^"'\n]+)["']/g,
            )) {
                uses.add(match[1]);
            }
        }

        const format = /\.c[jt]s$/i.test(pin.name) ? "commonjs" : "module";
        const result = spawnSync(process.execPath, ["--check", `--input-type=${format}`, "-"], {
            encoding: "utf8",
            input,
        });

        if (result.status !== 0) {
            throw new Error(
                `${pin.name}: ${result.stderr?.trim() || result.error?.message || "Syntax check failed"}`,
            );
        }
    }

    console.log(
        `${file}: ${files.length} Gallery files; imports checked. Literal server services: ${[...uses].join(", ") || "none"}.`,
    );
    console.log("Possible reach (Gallery scan, not permissions):", scanFiles(code));

    return { files, entry, pins, uses, code };
}

/** A request to this module only, through the real HTTP handler, as a user of this trial. */
function routes(port, name, tokens) {
    const base = `http://127.0.0.1:${port}/api/x/${name}/`;

    return async (path, { as = "owner", method = "GET", body } = {}) => {
        const url = new URL(path, base);

        if (!url.href.startsWith(base) || !tokens.has(as)) {
            throw new Error(
                "Use a route in your module and the owner, guest, guest2 or viewer of this trial.",
            );
        }

        const response = await fetch(url, {
            method,
            headers: {
                authorization: `Bearer ${tokens.get(as)}`,
                "X-Pocket": "1",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(10000),
        });

        return { status: response.status, data: await response.json() };
    };
}

/** Use Gallery's atomic file replacement only in try-extension's private data folder. */
async function stage(dropIns, next, before) {
    await place(
        dropIns,
        next.entry.name,
        next.files,
        {
            path: join(dropIns, ".trial.json"),
            text: JSON.stringify(next.entry.files),
        },
        before?.files.map(({ name }) => name) ?? [],
    );
}

/** A new source snapshot plus the ordinary Share draft, not an install or a provenance file. */
async function pack(folder, files, entry) {
    await mkdir(folder);

    for (const { name, bytes } of files) {
        const path = join(folder, name);

        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes, { flag: "wx" });
    }

    await writeFile(join(folder, "entry.json"), JSON.stringify(entry, null, 4) + "\n", {
        flag: "wx",
    });
    console.log(`Packed ${entry.name} and its Gallery draft in ${folder}.`);
}

async function npmProject(root, building) {
    if (!(await lstat(root)).isDirectory()) {
        throw new Error(`Use a source folder, not a link: ${root}`);
    }

    const path = join(root, "package.json");

    if (!(await exists(path))) {
        return false;
    }

    const stat = await lstat(path);

    if (!stat.isFile() || stat.size > NPM_LIMITS.file) {
        throw new Error("Use a regular package.json within the package size limit.");
    }

    const manifest = JSON.parse(await readFile(path, "utf8"));

    if (!building && !Object.hasOwn(manifest, "piPocket")) {
        console.warn("No piPocket field in package.json. Checking this as a Gallery project only.");

        return false;
    }

    return manifest;
}

function checkedRegistration(app, dropIns, entry) {
    const file = `${entry.module}.ts`;
    const loaded = app.loader.list().find((each) => each.file === file);

    if (
        !loaded?.enabled ||
        loaded.error ||
        (entry.contract &&
            app.webs.provider(serviceKey(entry.contract), { unique: true }) !== entry.module)
    ) {
        throw new Error(`${entry.name} failed to load or provide its declared service.`);
    }

    checkNpmTrial(dropIns, entry);
    app.loader.checkPeer(file, entry.files);

    return declarations(loaded);
}

export async function prepare(command, root, options, dropIns) {
    const building = command === "build";
    const manifest = command !== "new" && !options.archive && (await npmProject(root, building));

    if (building && typeof manifest?.piPocket?.module !== "string") {
        throw new Error("Build needs an npm project with piPocket.module in package.json.");
    }

    const npm =
        (manifest || options.archive) && !building
            ? await inspectNpm(root, options, modulesForEditor())
            : undefined;

    if (!npm && (options.peers.length || (command === "check" && options.pack))) {
        throw new Error("For npm, include a piPocket object in package.json.");
    }

    const projectName = building ? manifest.piPocket.module : npm?.entry.module;
    const modules =
        command === "new"
            ? [`${basename(root)}.ts`]
            : projectName !== undefined
              ? [`${projectName}.ts`]
              : moduleFiles(root);

    if (modules.length !== 1) {
        throw new Error("Use a folder with one .ts drop-in. Put its helpers in its own subfolder.");
    }

    const [file] = modules;
    const name = file.slice(0, -3);

    if (
        !NAME.test(name) ||
        name.startsWith("pocket-") ||
        ((options.npm || manifest) && name === "node_modules") ||
        ((options.bundle || building) && name === "src") ||
        BUILT_IN_MODULES.has(name) ||
        fileProblem(file, name)
    ) {
        throw new Error(
            "Use a non-reserved drop-in name for the folder (2–64 lowercase letters, digits, - or _, starting with a letter or digit).",
        );
    }

    if (command === "new") {
        return create(root, name, options);
    }

    if (building) {
        const { buildClient } = await import("./plugin-build.js");

        return buildClient(root, manifest, options);
    }

    const current = npm ?? (await inspect(root, name));

    const packNpm = async () => {
        await writeFile(resolve(options.pack), npm.bytes, { flag: "wx" });
        console.log(`Packed ${npm.entry.name} in ${options.pack}.`);
    };

    if (command === "check") {
        if (!npm) {
            await showManifest(root, name, current.code);
        }

        if (options.pack) {
            await packNpm();
        }

        console.log(
            "Files checked. No plugin code ran. Use plugin test for registration and actions.",
        );

        return;
    }

    const previous = npm
        ? npm.previous
        : options.from
          ? await inspect(resolve(options.from), name, true)
          : undefined;
    const test = join(root, "plugin.test.mjs");

    if (!(await exists(test)) || !(await lstat(test)).isFile()) {
        throw new Error("Use a regular plugin.test.mjs file with a default test function.");
    }

    if (!npm) {
        await stage(dropIns, previous ?? current);
    }

    let trialNpm;
    const install =
        npm &&
        (async (app, owner) => {
            trialNpm = await installNpmTrial(app, owner, npm);
        });

    const run = async (app, port, sample, pages) => {
        const checks = await import(pathToFileURL(test).href);

        if (typeof checks.default !== "function") {
            throw new Error("Export a default test function in plugin.test.mjs.");
        }

        const tokens = new Map([
            ["owner", app.config.ownerToken],
            ["guest", app.config.addUser("Guest", "guest").token],
            ["guest2", app.config.addUser("Guest 2", "guest").token],
            ["viewer", app.config.addUser("Viewer", "viewer").token],
        ]);
        const userIds = Object.fromEntries(
            Array.from(tokens, ([as, token]) => [as, app.config.userByToken(token).id]),
        );
        const request = routes(port, name, tokens);
        const provider = (service) => app.webs.provider(service);
        const peers = new Map();

        for (const [id, { entry }] of npm?.peers ?? []) {
            checkedRegistration(app, dropIns, entry);
            peers.set(id, { request: routes(port, entry.module, tokens) });
        }

        const galleryEntry = async (version, phase) => {
            const { entry, problems, declaresKnown } = await app.gallery.share(file);

            if (
                problems.length ||
                !declaresKnown ||
                !isDeepStrictEqual(entry.files, version.entry.files) ||
                (version.pins && !isDeepStrictEqual(entry.declares, version.pins.declares))
            ) {
                throw new Error(
                    problems.join("\n") ||
                        `${phase}: loaded declarations or files do not match the pack.`,
                );
            }

            return entry;
        };

        const verify = async (version, phase) => {
            const entry = npm
                ? { declares: checkedRegistration(app, dropIns, version.entry) }
                : await galleryEntry(version, phase);

            console.log(
                `${phase}: access ${entry.declares.access}, browser ${entry.declares.client ?? "none"}; routes: ${entry.declares.routes.join(", ") || "none"}.`,
            );

            for (const service of version.uses ?? []) {
                console.log(`${service}: ${provider(service) ?? "no provider in this trial"}`);
            }

            const context = () => ({
                phase,
                request,
                provider,
                sessionId: sample,
                userIds: { ...userIds },
                peer: (id) => peers.get(id),
                declares: structuredClone(entry.declares),
            });

            await checks.default(context());
            console.log(`${phase}: plugin.test.mjs passed.`);

            if (phase === "current" && options.browser) {
                const actions = checks.browser && ((ui) => checks.browser({ ...context(), ...ui }));

                if (!entry.declares.client) {
                    throw new Error("Expected a working browser module.");
                }

                await checkBrowser({ app, pages, port, name, sample, tokens, actions });
            }

            return entry;
        };

        if (previous) {
            await verify(previous, "before");

            if (!npm) {
                await stage(dropIns, current, previous);
            }
        }

        let entry;
        let updated = false;

        try {
            if (previous && npm) {
                await trialNpm.update();
                updated = true;
            } else if (previous) {
                await app.reloadExtension(file);
            }

            entry = await verify(current, "current");
        } finally {
            if (previous) {
                // No trial tab should run the restored browser module.
                await pages?.closeAll();

                if (!npm) {
                    await stage(dropIns, previous, current);
                    await app.reloadExtension(file);
                } else if (updated) {
                    await app.loader.applyStaged(file, { undo: true, still: () => {} });
                    await app.moduleChanged();
                    console.log("Staged Undo restores files and the npm receipt, not data.");
                }

                await verify(previous, "restored");
            }
        }

        if (npm && typeof checks.removed === "function") {
            await pages?.closeAll();
            await trialNpm.remove();
            const removed = previous ?? current;

            for (const path of [...Object.keys(removed.entry.files), name + ".npm.json"]) {
                if (await exists(join(dropIns, path))) {
                    throw new Error(`Removal left ${path} in the trial.`);
                }
            }

            if (app.webs.live(file)) {
                throw new Error(`Removal left ${file} running in the trial.`);
            }

            await checks.removed({ request, provider, peer: (id) => peers.get(id) });
            console.log("removed: files, receipt and registrations gone; plugin.test.mjs passed.");
        }

        if (options.pack && npm) {
            await packNpm();
        } else if (options.pack) {
            await pack(resolve(options.pack), current.files, entry);
        }
    };

    return { file, run, install };
}
