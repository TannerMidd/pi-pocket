/** Only the explicit author build loads a project's tools. Never imported by check, test or the installer. */
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { literal, parseCode } from "../src/server/dropin-code.ts";
import { WEB_FILE_TYPES } from "../src/server/extension-web.ts";
import { sha256 } from "../src/server/gallery/entry.ts";
import { exists, place, plain } from "../src/server/gallery/files.ts";
import { BROWSER_PACKAGES } from "../src/server/gallery/share.ts";
import { NPM_LIMITS } from "../src/server/npm-package.ts";
import { buildInputs } from "./plugin-inputs.js";

const assets = new Set([
    ...Object.keys(WEB_FILE_TYPES).filter((key) => /^(image|font)\//.test(WEB_FILE_TYPES[key])),
    ".wasm",
]);
const jsx = { jsxFactory: "h", jsxFragment: "Fragment" };
const generated = /^(?:worker(?:-[a-z0-9-]+)?\.js|(?:index|(?:chunk|asset)-[A-Z0-9]+)\.[a-z0-9]+)$/;
const common = {
    bundle: true,
    format: "esm",
    preserveSymlinks: true,
    minify: true,
    legalComments: "inline",
    write: false,
    metafile: true,
    logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
};

function localBuilder(root, manifest) {
    const missing =
        "Use esbuild in this project's devDependencies. Run npm install --save-dev --ignore-scripts esbuild in the author project.";

    if (typeof manifest.devDependencies?.esbuild !== "string") {
        throw new Error(missing);
    }

    // An absolute package path cannot fall back to the CLI's, a parent's or a global installation.
    delete process.env.ESBUILD_BINARY_PATH;

    try {
        return createRequire(import.meta.url)(join(root, "node_modules", "esbuild/"));
    } catch (error) {
        throw new Error(`${missing}\n${error.message}`);
    }
}

/** esbuild follows imports and CSS URLs, but not the asset URLs in e.g. wasm-bindgen's browser glue.
 * Turn only literal module-relative asset URLs into file imports, before the source modules move. */
async function assetURLs(builder, path) {
    const source = await readFile(path, "utf8");

    if (!source.includes("URL") || !source.includes("import.meta")) {
        return;
    }

    const loader = extname(path).slice(1).replace(/^m/, "");
    const { code } = await builder.transform(source, { loader, sourcefile: path, ...jsx });
    const { references } = parseCode("client.js", code, 400);
    let contents = code;
    const imports = [];

    for (const { kind, node, source } of references.sort((a, b) => b.node.start - a.node.start)) {
        if (kind !== "URL") {
            continue;
        }

        const spec = literal(source);
        const base = node.arguments[1];

        if (
            typeof spec !== "string" ||
            /^(?:\/|[a-z]+:)/i.test(spec) ||
            !(assets.has(extname(spec.split(/[?#]/)[0])) || spec.endsWith(".json")) ||
            base?.type !== "MemberExpression" ||
            base.computed ||
            base.property.name !== "url" ||
            base.object.type !== "MetaProperty" ||
            base.object.meta.name !== "import"
        ) {
            continue;
        }

        let id = `__pocketAsset${imports.length}`;

        while (code.includes(id)) {
            id += "_";
        }

        const path = "./" + spec + (spec.endsWith(".json") ? "?url" : "");

        imports.push(`import ${id} from ${JSON.stringify(path)};`);
        contents = contents.slice(0, source.start) + id + contents.slice(source.end);
    }

    if (imports.length) {
        return { contents: contents + "\n" + imports.join("\n"), loader: "js" };
    }
}

function supplied(path, kind) {
    if (kind === "import-rule") {
        return path === "/vendor/katex.css";
    }

    return kind !== "url-token" && BROWSER_PACKAGES.has(path);
}

/** A worker has no document import map. Check even lazy and shared chunks, not the page's own imports. */
function checkWorker(outputs, entry) {
    const reachable = new Set([entry]);

    for (const path of reachable) {
        const output = outputs[path];

        if (output.cssBundle) {
            throw new Error("Import CSS from src/client, not from the worker.");
        }

        for (const spec of output.imports) {
            if (spec.external) {
                throw new Error(
                    `The worker cannot use the page's import map for ${spec.path}. Keep that import in the client.`,
                );
            }

            if (spec.kind !== "file-loader") {
                reachable.add(spec.path);
            }
        }
    }
}

async function bundle(builder, root, entryPoints, outdir, inputs, bundled = {}) {
    const result = await builder.build({
        ...common,
        absWorkingDir: root,
        entryPoints,
        platform: "browser",
        target: "es2022",
        splitting: true,
        ...jsx,
        outdir,
        chunkNames: "chunk-[hash]",
        assetNames: "asset-[hash]",
        loader: Object.fromEntries([...assets].map((ext) => [ext, "file"])),
        plugins: [
            inputs.plugin,
            {
                name: "pocket-browser",
                setup(build) {
                    // `external: ["preact"]` also externalizes unserved subpaths such as preact/compat.
                    build.onResolve({ filter: /^[^.]/ }, ({ path, kind }) => {
                        if (supplied(path, kind) && !Object.hasOwn(bundled, path.split("/")[0])) {
                            if (kind.startsWith("require")) {
                                throw new Error(
                                    `Use a browser ESM import for ${path}, not require().`,
                                );
                            }

                            return { path, external: true };
                        }
                    });
                    build.onLoad({ filter: /\.json$/ }, async ({ path, suffix }) => {
                        if (suffix === "?url") {
                            return { contents: await readFile(path), loader: "file" };
                        }
                    });
                    build.onLoad({ filter: /\.(?:m?[jt]s|[jt]sx)$/ }, ({ path }) =>
                        assetURLs(builder, path),
                    );
                },
            },
        ],
    });

    for (const [path, info] of Object.entries(result.metafile.outputs)) {
        if (basename(path).startsWith("worker") && path.endsWith(".js")) {
            checkWorker(result.metafile.outputs, path);
        }

        if (basename(path) === "index.js" && !info.exports.includes("default")) {
            throw new Error(`${entryPoints.index}: export a default setup function.`);
        }

        for (const { external, path: spec, kind } of info.imports) {
            if (external && !supplied(spec, kind) && !/^(?:data:|#)/.test(spec)) {
                throw new Error(`Bundle ${spec} locally instead of loading it from ${path}.`);
            }
        }
    }

    const files = new Map();

    for (const { path, contents } of result.outputFiles) {
        const name = basename(path);

        if (dirname(path) !== outdir || !generated.test(name)) {
            throw new Error(`Unexpected browser output: ${path}`);
        }

        files.set(name, contents);
    }

    return files;
}

/** Make a literal require of a built-in return the same object as the native default import.
 * No createRequire shim: a dependency cannot use it to find other packages on the host. */
const nodeBuiltins = {
    name: "pocket-node",
    setup(build) {
        build.onResolve({ filter: /^[a-z_]/ }, ({ path, kind }) => {
            if (!isBuiltin(path)) {
                return;
            }

            const spec = path.startsWith("node:") ? path : "node:" + path;

            return kind === "require-call"
                ? { path: spec, namespace: "pocket-node" }
                : { path: spec, external: true };
        });
        build.onLoad({ filter: /.*/, namespace: "pocket-node" }, ({ path }) => ({
            contents: `import builtin from ${JSON.stringify(path)}; module.exports = builtin;`,
        }));
    },
};

/** Bundle a library, not the typed entry that registers the client, routes and data. */
async function serverLibrary(builder, root, source, name, inputs) {
    const file = `${name}.mjs`;
    const outfile = join(root, file);

    await plain(root, name, file);

    if (await exists(outfile)) {
        if ((await lstat(outfile)).size > NPM_LIMITS.file) {
            throw new Error(`Move your files aside before replacing ${file}.`);
        }

        const old = await readFile(outfile);
        const end = old.indexOf(10);

        if (
            end < 0 ||
            old.subarray(0, end + 1).toString() !== stamp(new Map([[file, old.subarray(end + 1)]]))
        ) {
            throw new Error(
                `Move your files aside before replacing ${file}. It is not an unchanged build.`,
            );
        }
    }

    const { outputFiles, metafile } = await builder.build({
        ...common,
        absWorkingDir: root,
        entryPoints: [source],
        platform: "node",
        target: "node22",
        outfile,
        plugins: [inputs.plugin, nodeBuiltins],
    });

    if (
        outputFiles.length !== 1 ||
        Object.values(metafile.outputs).some((output) =>
            output.imports.some(
                ({ path, kind }) =>
                    !path.startsWith("node:") || !isBuiltin(path) || kind.startsWith("require"),
            ),
        )
    ) {
        throw new Error(
            `${file}: use self-contained ESM with only node: imports. Native addons and external require() cannot be bundled.`,
        );
    }

    const body = outputFiles[0].contents;
    const text = stamp(new Map([[file, body]])) + Buffer.from(body).toString();

    if (Buffer.byteLength(text) > NPM_LIMITS.file) {
        throw new Error(
            `${file}: ${Buffer.byteLength(text)} bytes exceeds the server file limit of ${NPM_LIMITS.file}.`,
        );
    }

    return { name: file, bytes: Buffer.from(text) };
}

/** A single stamp in index.js covers the entire generated folder, including that file's body.
 * No extra metadata to publish. Never replace hand-written files or discard edits on a rebuild. */
function stamp(files) {
    const hashes = [...files.keys()].sort().map((name) => [name, sha256(files.get(name))]);

    return `// pi-pocket build ${sha256(Buffer.from(JSON.stringify(hashes)))}\n`;
}

async function previous(outdir) {
    if (!(await exists(outdir))) {
        await mkdir(outdir);

        return [];
    }

    const refuse = () =>
        new Error(`${outdir} is not an unchanged build. Move your files aside before rebuilding.`);

    if (!(await lstat(outdir)).isDirectory()) {
        throw refuse();
    }

    const files = new Map();
    let room = 128 * 1024 ** 2;

    for (const entry of await readdir(outdir, { withFileTypes: true })) {
        if (!entry.isFile() || !generated.test(entry.name) || files.size >= 4096) {
            throw refuse();
        }

        const path = join(outdir, entry.name);

        room -= (await lstat(path)).size;

        if (room < 0) {
            throw refuse();
        }

        files.set(entry.name, await readFile(path));
    }

    if (files.size) {
        const index = files.get("index.js");
        const end = index?.indexOf(10) ?? -1;

        if (end < 0) {
            throw refuse();
        }

        files.set("index.js", index.subarray(end + 1));

        if (index.subarray(0, end + 1).toString() !== stamp(files)) {
            throw refuse();
        }
    }

    return [...files.keys()];
}

export async function buildClient(root, manifest, options) {
    const name = manifest.piPocket.module;
    const server = name + ".ts";
    const outdir = join(root, name);
    const library = manifest.piPocket.server === "bundle";
    const files = Array.isArray(manifest.files) ? manifest.files : [];

    await plain(root, name, server);
    const code = parseCode(server, await readFile(join(root, server), "utf8"), 400);
    const browser = code.references.some(
        ({ kind, web, source }) => kind === "client" && web && literal(source) === name,
    );

    if (
        (!browser && !library) ||
        (browser && !files.some((file) => file === name || file === name + "/"))
    ) {
        throw new Error(
            `Declare "${name}/" in package.json files and web.client("${name}", { access: "owner" }) in ${server}.`,
        );
    }

    const src = join(root, "src");
    const entries =
        (await exists(src)) && (await lstat(src)).isDirectory()
            ? await readdir(src, { withFileTypes: true })
            : [];
    const clients = entries.filter(({ name }) => /^client\.(?:m?[jt]s|[jt]sx)$/.test(name));
    const workers = entries.filter(({ name }) =>
        /^worker(?:-[a-z0-9-]{1,40})?\.(?:m?[jt]s|[jt]sx)$/.test(name),
    );
    const servers = entries.filter(({ name }) => /^server\.m?[jt]s$/.test(name));
    const entryPoints = {};

    if (
        library &&
        (servers.length !== 1 ||
            !servers[0].isFile() ||
            !files.includes(name + ".mjs") ||
            !code.references.some(
                ({ kind, node, source }) =>
                    kind === "import" &&
                    node.type === "ImportDeclaration" &&
                    literal(source) === "./" + name + ".mjs",
            ))
    ) {
        throw new Error(
            `Use one src/server.ts or .js, list ${name}.mjs in files and import from "./${name}.mjs" in ${server}.`,
        );
    }

    if (browser) {
        if (clients.length !== 1 || !clients[0].isFile()) {
            throw new Error("Use one browser entry such as src/client.ts or src/client.js.");
        }

        entryPoints.index = "src/" + clients[0].name;

        for (const worker of workers) {
            const key = basename(worker.name, extname(worker.name));

            if (workers.length > 16 || !worker.isFile() || entryPoints[key]) {
                throw new Error(
                    "Use at most one regular worker entry per name and up to 16 workers, such as src/worker.ts or src/worker-search.js.",
                );
            }

            entryPoints[key] = "src/" + worker.name;
        }
    }

    const inputs = buildInputs(root, manifest, options);
    const builder = localBuilder(root, manifest);
    const helper =
        library && (await serverLibrary(builder, root, "src/" + servers[0].name, name, inputs));
    const built =
        browser &&
        (await bundle(builder, root, entryPoints, outdir, inputs, manifest.piPocket.bundled));

    await inputs.verify(builder);

    if (built) {
        const index = stamp(built) + Buffer.from(built.get("index.js")).toString();
        const old = await previous(outdir);

        built.delete("index.js");
        const output = [...built].map(([file, bytes]) => ({ name: name + "/" + file, bytes }));
        const bytes = output.reduce(
            (size, file) => size + file.bytes.length,
            Buffer.byteLength(index),
        );
        const largest = [...output].sort((a, b) => b.bytes.length - a.bytes.length)[0];

        if (helper) {
            output.push(helper);
        }

        await place(
            root,
            name,
            output,
            { path: join(outdir, "index.js"), text: index },
            old
                .filter((file) => file !== "index.js" && !built.has(file))
                .map((file) => name + "/" + file),
        );
        console.log(
            `Built ${name}/index.js (${built.size + 1} browser file${built.size ? "s" : ""}, ${bytes} bytes).`,
        );

        if (largest) {
            console.log(`Largest companion: ${largest.name}, ${largest.bytes.length} bytes.`);
        }

        const tier = manifest.piPocket.browser;
        const budget = NPM_LIMITS[tier] ?? NPM_LIMITS;

        if (
            bytes >= budget.total ||
            built.size + 2 + Number(library) > (budget.files ?? NPM_LIMITS.files)
        ) {
            const advice =
                tier === "application"
                    ? "Reduce the application before packing."
                    : 'Check the piPocket.browser "application" budget.';

            console.warn(`Browser output already exceeds the selected package budget. ${advice}`);
        }
    } else {
        await place(
            root,
            name,
            [],
            { path: join(root, helper.name), text: helper.bytes.toString() },
            [],
        );
    }

    if (helper) {
        console.log(`Built ${helper.name} (server ESM, ${helper.bytes.length} bytes).`);
    }

    console.log("Next, from the project: pi-pocket plugin check .");
}
