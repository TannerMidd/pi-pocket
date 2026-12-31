/** Check the module graph in an npm release without loading it. This is not a sandbox. */
import { type AnyNode, parse, type Program } from "acorn";
import { isBuiltin, stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import { HttpError } from "./errors.ts";
import { importProblems } from "./gallery/share.ts";

const bad = (message: string) => new HttpError(400, message);

/** Include calls in nested expressions and template substitutions. Acorn nodes have no parent links. */
function* nodes(root: Program) {
    const pending: AnyNode[] = [root];

    while (pending.length) {
        const node = pending.pop()!;

        yield node;

        for (const child of Object.values(node)) {
            if (Array.isArray(child)) {
                for (const item of child) {
                    if (item?.type) {
                        pending.push(item);
                    }
                }
            } else if (child?.type) {
                pending.push(child);
            }
        }
    }
}

function literal(node?: AnyNode) {
    if (node?.type === "TemplateLiteral" && !node.expressions.length) {
        return node.quasis[0]?.value.cooked;
    }

    return node?.type === "Literal" ? node.value : undefined;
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

/** Return the scripts served by a literal web.client entry that are not also server helpers. */
export function checkNpmCode(
    module: string,
    api: number,
    files: ReadonlyMap<string, Buffer>,
    packages: ReadonlySet<string>,
) {
    const entries = new Set([`${module}.ts`]);
    const defaults = new Set<string>();
    const sources = [...files].map(([name, bytes]) => {
        const imports = new Map<string, boolean>();

        if (!/\.[cm]?[jt]s$/i.test(name)) {
            return { name, text: undefined };
        }

        const text = bytes.toString("utf8");
        const browser = /\.m?js$/i.test(name);
        let program;

        try {
            const code = /\.[cm]?ts$/i.test(name) ? stripTypeScriptTypes(text) : text;

            program = parse(code, {
                ecmaVersion: "latest",
                sourceType: /\.c[jt]s$/i.test(name) ? "commonjs" : "module",
            });
        } catch {
            throw bad(`Cannot parse ${name}. Use JavaScript or erasable TypeScript.`);
        }

        if (exportsOf(program, name, api)) {
            defaults.add(name);
        }

        function add(source?: AnyNode, require = false) {
            const spec = literal(source);

            if (typeof spec !== "string" || !spec || (browser && require)) {
                throw bad(
                    `${name}: use literal module imports, not computed imports or browser require().`,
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

        for (const node of nodes(program)) {
            if (
                node.type === "ImportDeclaration" ||
                node.type === "ImportExpression" ||
                node.type === "ExportAllDeclaration" ||
                (node.type === "ExportNamedDeclaration" && node.source)
            ) {
                add(node.source!);
            } else if (
                browser &&
                node.type === "NewExpression" &&
                node.callee.type === "Identifier" &&
                ["Worker", "SharedWorker"].includes(node.callee.name)
            ) {
                // A plain relative worker name resolves against the app page, not the client module.
                const url = node.arguments[0];

                if (
                    url?.type !== "NewExpression" ||
                    url.callee.type !== "Identifier" ||
                    url.callee.name !== "URL" ||
                    !String(literal(url.arguments[0])).startsWith("./") ||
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
            } else if (node.type === "CallExpression") {
                const { callee, arguments: args } = node;

                if (browser && callee.type === "Identifier" && callee.name === "importScripts") {
                    throw bad(`${name}: bundle worker scripts instead of calling importScripts().`);
                }

                if (callee.type === "Identifier" && callee.name === "require") {
                    add(args[0], true);
                } else if (
                    !browser &&
                    callee.type === "MemberExpression" &&
                    callee.object.type === "Identifier" &&
                    callee.object.name === "web" &&
                    exported(callee.property) === "client"
                ) {
                    const client = literal(args[0]);

                    if (
                        client !== module &&
                        client !== `${module}.js` &&
                        client !== `${module}.mjs`
                    ) {
                        throw bad(
                            `${name}: use web.client with the module's own file or folder name.`,
                        );
                    }

                    entries.add(client === module ? `${module}/index.js` : client);
                }
            }
        }

        return { name, text, imports };
    });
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

    // A client folder can contain shared .js helpers. Follow literal local imports from the server
    // entry, including re-exports and dynamic imports. The set visits each helper at most once.
    const imports = new Map(sources.map((source) => [source.name, source.imports]));
    const server = new Set([`${module}.ts`]);

    for (const name of server) {
        for (const spec of imports.get(name)?.keys() ?? []) {
            if (/^\.\.?\//.test(spec)) {
                server.add(posix.join(posix.dirname(name), spec));
            }
        }
    }

    const folder = entries.has(`${module}/index.js`);

    return new Set(
        [...files.keys()].filter(
            (name) =>
                /\.m?js$/i.test(name) &&
                !server.has(name) &&
                (entries.has(name) || (folder && name.startsWith(`${module}/`))),
        ),
    );
}
