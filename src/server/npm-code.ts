/** Check the module graph in an npm release without loading it. This is not a sandbox. */
import { type AnyNode, getLineInfo, type Program } from "acorn";
import { isBuiltin } from "node:module";
import { extname, posix } from "node:path";
import { audience, type BrowserReview, routeKey, widerAudience } from "./browser-review.ts";
import { literal, parseCode } from "./dropin-code.ts";
import { checkNames } from "./dropin-digest.ts";
import { HttpError } from "./errors.ts";
import { WEB_FILE_TYPES } from "./extension-web.ts";
import { LIMITS } from "./gallery/entry.ts";
import { importProblems } from "./gallery/share.ts";
import { recordCall, type RecordCall } from "./npm-records.ts";
import { npmHooks } from "./npm-hooks.ts";
import { cssReferences, themeFile } from "./themes/css.ts";

const bad = (message: string) => new HttpError(400, message);

/** Only an explicit true in the reviewed client options can request a sensitive view. */
function requests(options: AnyNode | undefined, key: string) {
    return (
        options?.type === "ObjectExpression" &&
        options.properties.some(
            (field) =>
                field.type === "Property" &&
                !field.computed &&
                exported(field.key) === key &&
                literal(field.value) === true,
        )
    );
}

function exported(node: AnyNode) {
    return node.type === "Identifier" ? node.name : literal(node);
}

/** Bundlers often write `var a = 2; export { a as pocketApi, setup as default }`. */
function exportsOf(program: Program, path: string, api: number) {
    const values = new Map<string, unknown>();
    let hasDefault = false;
    let version: string | undefined;

    for (const item of program.body) {
        const declaration = item.type === "ExportNamedDeclaration" ? item.declaration : item;

        if (declaration?.type === "VariableDeclaration") {
            for (const { id, init } of declaration.declarations) {
                if (id.type === "Identifier") {
                    values.set(id.name, literal(init ?? undefined));

                    if (item.type === "ExportNamedDeclaration" && id.name === "pocketApi") {
                        version = id.name;
                    }
                }
            }
        }

        if (item.type === "ExportDefaultDeclaration") {
            hasDefault = true;
        } else if (item.type === "ExportNamedDeclaration") {
            for (const spec of item.specifiers) {
                const name = exported(spec.exported);

                hasDefault ||= name === "default";

                if (name === "pocketApi") {
                    version = String(exported(spec.local));
                }
            }
        }
    }

    if (version !== undefined && values.get(version) !== api) {
        throw bad(`${path} declares another pocketApi. Check piPocket.api.`);
    }

    return hasDefault;
}

/** Resolve the builder's CSS against the same client folder as the stylesheet. */
function checkStyle(module: string, path: string, text: string, files: ReadonlySet<string>) {
    const refs = cssReferences(text);

    for (const ref of [...refs.imports, ...refs.assets]) {
        if (ref.url === "/vendor/katex.css") {
            continue;
        }

        const target = themeFile(ref.url, path.slice(module.length + 1));

        if (target === "fragment" || target === "data") {
            continue;
        }

        if (
            !target ||
            !files.has(`${module}/${target.file}`) ||
            !WEB_FILE_TYPES[extname(target.file).toLowerCase()]
        ) {
            throw bad(`${path}:${ref.line}: name a file in the ${module}/ browser folder.`);
        }
    }
}

const WASM_HEADER = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);

/** Shared by npm and the gallery for browser bundles. Never load a module to classify it. */
export function checkNpmCode(
    module: string,
    api: number,
    files: ReadonlyMap<string, Buffer>,
    packages: ReadonlySet<string>,
    records?: RecordCall[],
    options: { application?: boolean; server?: boolean; bundled?: Record<string, string> } = {},
) {
    const application = options.application === true;
    const helper = options.server ? `${module}.mjs` : undefined;
    let imported = false;

    if (helper && (!files.has(helper) || files.has(`${module}.js`))) {
        throw bad(
            `Include ${helper} as the only server bundle sibling. Use ${module}/ for browser files.`,
        );
    }

    const registrations: { name: string; call: RecordCall }[] = [];
    const entries = new Set([`${module}.ts`]);
    const clients: {
        name: string;
        client: string;
        access: BrowserReview["client"];
        transcript: boolean;
        editor: boolean;
        screens: boolean;
    }[] = [];
    const routes: { name: string; route: string; access: BrowserReview["client"] }[] = [];
    const pages = new Set<string>();
    const workerFiles = new Set<string>();
    let workers = false;
    let wasm = false;
    const defaults = new Set<string>();
    const covered = new Set(files.keys());
    const sources = [...files].map(([name, bytes]) => {
        const imports = new Map<string, boolean>();

        if (!/\.[cm]?[jt]s$/i.test(name)) {
            return { name, text: undefined };
        }

        const text = bytes.toString("utf8");
        const browser = name !== helper && /\.m?js$/i.test(name);
        const code = parseCode(name, text, 400);

        npmHooks.reviewCode({
            module,
            path: name,
            text,
            program: code.program,
            helper: name === helper,
            browser,
        });

        if (browser) {
            workers ||= code.workers;
            wasm ||= code.wasm;
        }

        if (exportsOf(code.program, name, api)) {
            defaults.add(name);
        }

        function add(source?: AnyNode, require = false) {
            const spec = literal(source);

            if (typeof spec !== "string" || !spec) {
                throw bad(`${name}: use literal module imports, not computed imports.`);
            }

            if (
                options.bundled &&
                Object.keys(options.bundled).some(
                    (name) => spec === name || spec.startsWith(`${name}/`),
                )
            ) {
                throw bad(
                    `${name}: a library declared in piPocket.bundled must not remain an external import outside its drop-in.`,
                );
            }

            if (spec.startsWith("node:") && !isBuiltin(spec)) {
                throw bad(`${name}: unknown Node.js built-in module.`);
            }

            if (browser && /^\.\.?\//.test(spec)) {
                // A single-file client serves only that file. A folder serves its own browser files.
                const local = name.slice(module.length + 1);
                const target = posix.join(posix.dirname(local), spec);

                if (
                    !name.includes("/") ||
                    target.startsWith("../") ||
                    !/\.(?:m?js|json)$/i.test(target)
                ) {
                    throw bad(`${name}: keep browser imports inside the ${module}/ client folder.`);
                }
            }

            imports.set(spec, require && (imports.get(spec) ?? true));
        }

        for (const { kind, node, source } of code.references) {
            if (kind === "import") {
                const spec = literal(source);

                if (name === helper) {
                    // Prebuilt ESM can use either native spelling, but never a host package.
                    if (typeof spec !== "string" || !isBuiltin(spec)) {
                        throw bad(
                            `${name}: bundle all dependencies. Only Node.js built-ins may remain external.`,
                        );
                    }

                    continue;
                }

                if (
                    helper &&
                    name === `${module}.ts` &&
                    spec === `./${helper}` &&
                    node.type === "ImportDeclaration"
                ) {
                    imported = true;
                }

                add(source);
            } else if (kind === "URL") {
                // A Worker or WebAssembly read from a server-reachable .js helper also counts.
                const spec = literal(source);

                if (
                    typeof spec === "string" &&
                    (application ? /^\.\.?\// : /^\.\.?\/.*\.(?:m?js|wasm)(?:[?#]|$)/i).test(spec)
                ) {
                    imports.set(spec.replace(/[?#].*$/, ""), false);
                }
            } else if (kind === "require") {
                if (name === helper) {
                    throw bad(`${name}: bundle server dependencies as ESM without require().`);
                }

                if (browser) {
                    const { line, column } = getLineInfo(text, node.start);

                    throw bad(
                        `${name}:${line}:${column + 1}: browser require() may run. Bundle the browser ESM entry and remove Node fallback code at build time.`,
                    );
                }

                add(source, true);
            } else if (browser && (kind === "Worker" || kind === "SharedWorker")) {
                workers = true;
                // A plain relative worker name resolves against the app page, not the client module.
                const url = source;

                if (
                    url?.type !== "NewExpression" ||
                    url.callee.type !== "Identifier" ||
                    url.callee.name !== "URL" ||
                    !(application ? /^\.\.?\/.*\.m?js$/ : /^\.\//).test(
                        String(literal(url.arguments[0])),
                    ) ||
                    url.arguments[1]?.type !== "MemberExpression" ||
                    url.arguments[1].object.type !== "MetaProperty" ||
                    url.arguments[1].object.meta.name !== "import" ||
                    url.arguments[1].computed ||
                    exported(url.arguments[1].property) !== "url"
                ) {
                    throw bad(
                        `${name}: use a local worker with new URL("./worker.js", import.meta.url).`,
                    );
                }

                add(url.arguments[0]);
                workerFiles.add(posix.join(posix.dirname(name), String(literal(url.arguments[0]))));
            } else if (browser && kind === "importScripts") {
                throw bad(`${name}: bundle worker scripts instead of calling importScripts().`);
            } else if (helper && name !== `${module}.ts`) {
                // For a server bundle, only the typed entry declares access and migrations.
                continue;
            } else if (records && (kind === "records" || kind === "adoptRecords")) {
                registrations.push({ name, call: recordCall(module, kind, node.arguments) });
            } else if (kind === "route" || kind === "conversationRoute") {
                const [method, path, , options] = node.arguments;

                routes.push({
                    name,
                    route: routeKey(literal(method), literal(path)),
                    access: audience(options),
                });
            } else if (kind === "publicPage") {
                pages.add(name);
            } else if (
                !browser &&
                kind === "client" &&
                node.callee.type === "MemberExpression" &&
                node.callee.object.type === "Identifier" &&
                node.callee.object.name === "web"
            ) {
                const client = literal(source);

                if (
                    (helper && client !== module) ||
                    node.type !== "CallExpression" ||
                    (node.callee.computed && literal(node.callee.property) !== "client") ||
                    (client !== module && client !== `${module}.js` && client !== `${module}.mjs`)
                ) {
                    throw bad(`${name}: use web.client with the module's own file or folder name.`);
                }

                const entry = client === module ? `${module}/index.js` : client;

                entries.add(entry);
                const options = node.arguments[1];

                clients.push({
                    name,
                    client,
                    access: audience(options),
                    transcript: requests(options, "transcript"),
                    editor: requests(options, "editor"),
                    screens: requests(options, "screens"),
                });
            }
        }

        // Also enforce the drop-in's own-file rules (including new URL) on the same bytes.
        checkNames(name, bytes, covered, module, code);

        return { name, text, imports };
    });

    if (helper && !imported) {
        throw bad(`Use a static import from "./${helper}" in ${module}.ts.`);
    }

    const problems = importProblems(module, sources, packages);

    if (problems.length) {
        throw bad(
            "This package imports code outside its drop-in or the public Pi Pocket libraries. Bundle browser dependencies before publishing. Run pi-pocket plugin check.",
        );
    }

    for (const path of entries) {
        if (!defaults.has(path)) {
            throw bad(`Include ${path} with a default export in the package.`);
        }
    }

    const imports = new Map(sources.map((source) => [source.name, source.imports]));

    // Workers have no page import map, regardless of package tier. Follow lazy chunks too.
    for (const file of workerFiles) {
        for (const spec of imports.get(file)?.keys() ?? []) {
            if (!/^\.\.?\//.test(spec)) {
                throw bad(
                    `${file}: workers cannot use the page import map. Bundle ${spec} locally.`,
                );
            }

            workerFiles.add(posix.join(posix.dirname(file), spec));
        }
    }

    // A client folder can contain shared .js helpers. Follow literal local imports from the server
    // entry, including re-exports and dynamic imports. The set visits each helper at most once.
    const server = new Set([`${module}.ts`]);

    for (const name of server) {
        for (const [spec, required] of imports.get(name) ?? []) {
            if (/^\.\.?\//.test(spec)) {
                const target = posix.join(posix.dirname(name), spec);

                server.add(target);

                if (required && !covered.has(target)) {
                    // importProblems also accepts extensionless CommonJS and a folder's index.
                    server.add(`${target}.js`);
                    server.add(posix.join(target, "index.js"));
                    server.add(`${target}.json`);
                    server.add(posix.join(target, "index.json"));
                }
            }
        }
    }

    const served = new Set<string>();
    const access = new Map<string, BrowserReview["client"]>();
    let audienceLimit: BrowserReview["client"] = null;
    let transcript = false;
    let editor = false;
    let screens = false;

    for (const registration of clients) {
        if (server.has(registration.name)) {
            served.add(registration.client);
            transcript ||= registration.transcript;
            editor ||= registration.editor;
            screens ||= registration.screens;
            audienceLimit = widerAudience(audienceLimit, registration.access);
        }
    }

    for (const registration of routes) {
        if (server.has(registration.name)) {
            const previous = access.get(registration.route) ?? null;

            access.set(registration.route, widerAudience(previous, registration.access));
        }
    }

    for (const { name, call } of registrations) {
        if (server.has(name)) {
            records?.push(call);
        }
    }

    const folder = served.has(module);
    let possible = 0;
    let bytes = 0;
    let bundle = 0;
    let applicationBytes = 0;
    let applicationFiles = 0;

    for (const [path, data] of files) {
        const type = extname(path).toLowerCase();
        const client =
            served.has(path) || (folder && path.startsWith(`${module}/`) && WEB_FILE_TYPES[type]);
        const browserOnly = client && !server.has(path);
        const script = browserOnly && /\.(?:m?js|wasm)$/i.test(path);

        if (browserOnly) {
            applicationBytes += data.length;
            applicationFiles++;
        }

        if (WEB_FILE_TYPES[type] && !server.has(path)) {
            possible += data.length;
        }

        if (type === ".wasm") {
            if (!script) {
                throw bad(
                    `${path}: WebAssembly must be in a web.client folder and not imported by the server.`,
                );
            }

            if (
                !data.subarray(0, 8).equals(WASM_HEADER) ||
                !WebAssembly.validate(new Uint8Array(data))
            ) {
                throw bad(
                    `${path}: invalid WebAssembly module. Use a complete version 1 .wasm file.`,
                );
            }

            wasm = true;
        }

        if (data.length > LIMITS.file && !(application ? browserOnly : script)) {
            throw bad(
                `${path}: only browser ${application ? "files" : "JavaScript or WebAssembly"} declared with web.client and not imported by the server can exceed ${LIMITS.file} bytes.`,
            );
        }

        if (client) {
            bytes += data.length;

            if (script) {
                bundle += data.length;
            } else if (type === ".css") {
                checkStyle(module, path, data.toString("utf8"), covered);
            }
        }
    }

    // Small legacy packages can use aliases. Warn for all potentially served bytes in that
    // case, but never infer eligibility for the larger budget or WebAssembly from filenames.
    return {
        bytes: bytes || possible,
        application,
        ...(helper && { serverBytes: files.get(helper)!.length }),
        applicationBytes,
        applicationFiles,
        bundle,
        wasm,
        workers,
        client: audienceLimit ?? (possible && !helper ? "unknown" : null),
        ...(transcript && { transcript }),
        ...(editor && { editor }),
        ...(screens && { screens }),
        entries: served,
        routes: access,
        page: [...pages].some((path) => server.has(path)),
    } satisfies BrowserReview & {
        bundle: number;
        applicationBytes: number;
        applicationFiles: number;
    };
}
