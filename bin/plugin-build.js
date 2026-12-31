/** Only the explicit author build loads a project's tools. Never imported by check, test or the installer. */
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { literal, parseCode } from "../src/server/dropin-code.ts";
import { WEB_FILE_TYPES } from "../src/server/extension-web.ts";
import { sha256 } from "../src/server/gallery/entry.ts";
import { exists, place, plain } from "../src/server/gallery/files.ts";
import { BROWSER_PACKAGES } from "../src/server/gallery/share.ts";

const assets = new Set([
    ...Object.keys(WEB_FILE_TYPES).filter((key) => /^(image|font)\//.test(WEB_FILE_TYPES[key])),
    ".wasm",
]);
const jsx = { jsxFactory: "h", jsxFragment: "Fragment" };
const generated = /^(?:index|(?:chunk|asset)-[A-Z0-9]+)\.[a-z0-9]+$/;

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
            !assets.has(extname(spec.split(/[?#]/)[0])) ||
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

        imports.push(`import ${id} from ${JSON.stringify("./" + spec)};`);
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

async function bundle(builder, root, entry, outdir) {
    const result = await builder.build({
        absWorkingDir: root,
        entryPoints: { index: entry },
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        splitting: true,
        minify: true,
        legalComments: "inline",
        ...jsx,
        outdir,
        chunkNames: "chunk-[hash]",
        assetNames: "asset-[hash]",
        loader: Object.fromEntries([...assets].map((ext) => [ext, "file"])),
        write: false,
        metafile: true,
        logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
        plugins: [
            {
                name: "pocket-browser",
                setup(build) {
                    // `external: ["preact"]` also externalizes unserved subpaths such as preact/compat.
                    build.onResolve({ filter: /^[^.]/ }, ({ path, kind }) => {
                        if (supplied(path, kind)) {
                            if (kind.startsWith("require")) {
                                throw new Error(
                                    `Use a browser ESM import for ${path}, not require().`,
                                );
                            }

                            return { path, external: true };
                        }
                    });
                    build.onLoad({ filter: /\.(?:m?[jt]s|[jt]sx)$/ }, ({ path }) =>
                        assetURLs(builder, path),
                    );
                },
            },
        ],
    });
    const files = new Map();

    for (const { path, contents } of result.outputFiles) {
        const name = basename(path);

        if (dirname(path) !== outdir || !generated.test(name)) {
            throw new Error(`Unexpected browser output: ${path}`);
        }

        files.set(name, contents);
    }

    for (const [path, info] of Object.entries(result.metafile.outputs)) {
        if (basename(path) === "index.js" && !info.exports.includes("default")) {
            throw new Error(`${entry}: export a default setup function.`);
        }

        for (const { external, path: spec, kind } of info.imports) {
            if (external && !supplied(spec, kind) && !/^(?:data:|#)/.test(spec)) {
                throw new Error(`Bundle ${spec} locally instead of loading it from ${path}.`);
            }
        }
    }

    return files;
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

    for (const entry of await readdir(outdir, { withFileTypes: true })) {
        if (!entry.isFile() || !generated.test(entry.name)) {
            throw refuse();
        }

        files.set(entry.name, await readFile(join(outdir, entry.name)));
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

export async function buildClient(root, manifest) {
    const name = manifest.piPocket.module;
    const server = `${name}.ts`;
    const outdir = join(root, name);

    await plain(root, name, server);
    const code = parseCode(server, await readFile(join(root, server), "utf8"), 400);

    if (
        !Array.isArray(manifest.files) ||
        !manifest.files.some((file) => file === name || file === `${name}/`) ||
        !code.references.some(
            ({ kind, web, source }) => kind === "client" && web && literal(source) === name,
        )
    ) {
        throw new Error(
            `Declare "${name}/" in package.json files and web.client("${name}", { access: "owner" }) in ${server}.`,
        );
    }

    const src = join(root, "src");
    const entries = (
        (await exists(src)) && (await lstat(src)).isDirectory() ? await readdir(src) : []
    ).filter((file) => /^client\.(?:m?[jt]s|[jt]sx)$/.test(file));

    if (entries.length !== 1 || !(await lstat(join(src, entries[0]))).isFile()) {
        throw new Error("Use one browser entry such as src/client.ts or src/client.js.");
    }

    const builder = localBuilder(root, manifest);
    const files = await bundle(builder, root, `src/${entries[0]}`, outdir);
    const index = stamp(files) + Buffer.from(files.get("index.js")).toString();
    const old = await previous(outdir);

    files.delete("index.js");
    const output = [...files].map(([file, bytes]) => ({ name: `${name}/${file}`, bytes }));
    const bytes = output.reduce((size, file) => size + file.bytes.length, Buffer.byteLength(index));

    await place(
        root,
        name,
        output,
        { path: join(outdir, "index.js"), text: index },
        old
            .filter((file) => file !== "index.js" && !files.has(file))
            .map((file) => `${name}/${file}`),
    );
    console.log(
        `Built ${name}/index.js (${files.size + 1} browser file${files.size ? "s" : ""}, ${bytes} bytes).`,
    );
    console.log("Next, from the project: pi-pocket plugin check .");
}
