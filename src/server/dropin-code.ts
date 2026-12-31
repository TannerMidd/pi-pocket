/** Read module references as data. Installation and the later source checks must agree about browser bundles. */
import { type AnyNode, type Expression, parse } from "acorn";
import { stripTypeScriptTypes } from "node:module";
import { HttpError } from "./errors.ts";

export function literal(node?: AnyNode) {
    if (node?.type === "TemplateLiteral" && !node.expressions.length) {
        return node.quasis[0]?.value.cooked;
    }

    return node?.type === "Literal" ? node.value : undefined;
}

/** Only constants a minifier leaves behind. In particular, neither globals nor typeof tests are constants. */
function truth(test: Expression): boolean | undefined {
    let negate = false;

    while (test.type === "UnaryExpression" && test.operator === "!") {
        negate = !negate;
        test = test.argument;
    }

    if (
        test.type === "Literal" &&
        (typeof test.value === "boolean" || typeof test.value === "number")
    ) {
        return Boolean(test.value) !== negate;
    }

    return undefined;
}

/** The one child that cannot run, not the condition, a sibling, or the rest of the enclosing statement. */
function unreachable(node: AnyNode) {
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
        const value = truth(node.test);

        return value === undefined ? undefined : value ? node.alternate : node.consequent;
    }

    if (node.type === "LogicalExpression") {
        const value = truth(node.left);

        if (
            (node.operator === "&&" && value === false) ||
            (node.operator === "||" && value === true)
        ) {
            return node.right;
        }
    }

    return undefined;
}

/** Visit even the children of a dead call: dynamic imports, workers and computed loads still count. */
function* nodes(root: AnyNode, browser: boolean) {
    const pending = [{ node: root, dead: false }];

    while (pending.length) {
        const next = pending.pop()!;
        const { node, dead } = next;
        const skipped = browser && !dead ? unreachable(node) : undefined;

        yield next;

        for (const child of Object.values(node)) {
            if (Array.isArray(child)) {
                for (const item of child) {
                    if (item?.type) {
                        pending.push({ node: item, dead });
                    }
                }
            } else if (child?.type) {
                pending.push({ node: child, dead: dead || child === skipped });
            }
        }
    }
}

/** Keep the original node for diagnostics and the npm-only checks on workers and server registrations. */
function reference(node: AnyNode, dead: boolean) {
    if (
        node.type === "ImportDeclaration" ||
        node.type === "ImportExpression" ||
        node.type === "ExportAllDeclaration" ||
        (node.type === "ExportNamedDeclaration" && node.source)
    ) {
        return { kind: "import", node, source: node.source! } as const;
    }

    if (node.type === "NewExpression" && node.callee.type === "Identifier") {
        const name = node.callee.name;

        if (name === "URL" || name === "Worker" || name === "SharedWorker") {
            return { kind: name, node, source: node.arguments[0] } as const;
        }
    }

    if (node.type === "CallExpression" || node.type === "NewExpression") {
        const { callee, arguments: args } = node;
        const source = args[0];
        let name;

        if (callee.type === "Identifier") {
            name = callee.name;

            if (
                dead &&
                name === "require" &&
                node.type === "CallExpression" &&
                args.length === 1 &&
                typeof literal(source) === "string"
            ) {
                return undefined;
            }
        } else if (callee.type === "MemberExpression") {
            name =
                !callee.computed && callee.property.type === "Identifier"
                    ? callee.property.name
                    : literal(callee.property);

            if (name === "import") {
                return { kind: "import", node, source } as const;
            }

            const web = callee.object.type === "Identifier" && callee.object.name === "web";

            if (
                name === "route" ||
                name === "conversationRoute" ||
                name === "publicPage" ||
                name === "records" ||
                name === "adoptRecords"
            ) {
                return { kind: name, node, source, web } as const;
            }

            if (
                node.type === "NewExpression" &&
                (name === "Worker" || name === "SharedWorker") &&
                callee.object.type === "Identifier" &&
                ["window", "self", "globalThis"].includes(callee.object.name)
            ) {
                return { kind: name, node, source } as const;
            }

            if (
                name === "client" ||
                (web && callee.property.type === "Identifier" && callee.property.name === "client")
            ) {
                return { kind: "client", node, source, web } as const;
            }
        }

        if (name === "require" || name === "importScripts") {
            return { kind: name, node, source } as const;
        }
    }

    return undefined;
}

export function parseCode(path: string, text: string, status: number) {
    let program;

    try {
        program = parse(/\.[cm]?ts$/i.test(path) ? stripTypeScriptTypes(text) : text, {
            ecmaVersion: "latest",
            sourceType: /\.c[jt]s$/i.test(path) ? "commonjs" : "module",
        });
    } catch {
        throw new HttpError(
            status,
            `Cannot parse ${path}. Check the syntax and use JavaScript or erasable TypeScript.`,
        );
    }

    const references = [];
    let workers = false;
    let wasm = false;

    for (const { node, dead } of nodes(program, /\.m?js$/i.test(path))) {
        // Include references that can be passed to another function or used through an alias.
        if (node.type === "Identifier") {
            workers ||= node.name === "Worker" || node.name === "SharedWorker";
            wasm ||= node.name === "WebAssembly";
        }

        const ref = reference(node, dead);

        if (ref) {
            references.push(ref);
        }
    }

    return { program, references, workers, wasm };
}
