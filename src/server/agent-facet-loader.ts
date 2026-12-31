/**
 * The files of an agent facet (`web.agentFacet`): its entry in the module's own folder (`<module>/agent.ts`) and what it
 * imports from there. Each revision gets a copy of its own, named by its digest, so the agent's process loads exactly
 * those bytes, and a new revision never meets the helpers of an old one.
 *
 * The import check is a guardrail against misuse, not a sandbox: a facet reaches its module's store through the server
 * (`ctx.serverCall`), never by opening SQLite itself, since a second writer corrupts a store. Owner approval and review
 * are the real gate; facet code can still do what its process can do.
 */
import { type AnyNode, parse, type Program } from "acorn";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, posix } from "node:path";
import { HttpError } from "./errors.ts";
import type { NpmHook } from "./npm-hooks.ts";

const CODE = /\.(?:[cm]?ts|[cm]?js)$/i;
const LIMITS = { files: 200, bytes: 8 * 1024 * 1024 };

/** The facet's entry, as a path in the drop-in folder: `<module>/...`. Throws for one outside the module's folder. */
export function facetEntry(module: string, entry: unknown): string {
    if (typeof entry !== "string" || entry.trim() === "") {
        throw new TypeError(
            "web.agentFacet needs the path of the facet file, such as ./notes/agent.ts",
        );
    }

    const path = posix.normalize(entry.replaceAll("\\", "/").replace(/^\.\//, ""));

    if (!path.startsWith(`${module}/`) || path.split("/").includes("..") || !CODE.test(path)) {
        throw new TypeError(
            `The agent facet must be a .ts or .js file in the module's own folder, such as ./${module}/agent.ts: ${entry} is not`,
        );
    }

    return path;
}

/** Imports that open a store's SQLite directly. */
function forbidden(source: string, names: readonly string[]): string | undefined {
    if (source === "node:sqlite" || /^@earendil-works\/chord\/sqlite(?:\/|$)/.test(source)) {
        return `imports ${source}`;
    }

    if (
        source === "@earendil-works/chord" &&
        names.some((name) => name === "openStore" || name === "*")
    ) {
        return `imports ${names.includes("openStore") ? "openStore" : "all"} of @earendil-works/chord`;
    }

    return undefined;
}

const literal = (node: AnyNode | null | undefined): string | undefined =>
    node?.type === "Literal" && typeof node.value === "string"
        ? node.value
        : node?.type === "TemplateLiteral" && node.expressions.length === 0
          ? (node.quasis[0]?.value.cooked ?? undefined)
          : undefined;

function* nodes(node: unknown): Generator<AnyNode> {
    if (typeof node !== "object" || node === null) {
        return;
    }

    if (Array.isArray(node)) {
        for (const each of node) {
            yield* nodes(each);
        }

        return;
    }

    if (typeof (node as { type?: unknown }).type === "string") {
        yield node as AnyNode;
    }

    for (const [key, value] of Object.entries(node)) {
        if (key !== "loc" && typeof value === "object") {
            yield* nodes(value);
        }
    }
}

/** The literal imports of a program, and the first that a facet may not have. */
export function facetImports(program: Program): { sources: string[]; refused?: string } {
    const sources: string[] = [];
    let refused: string | undefined;

    const take = (source: string | undefined, names: readonly string[]) => {
        if (source === undefined) {
            return;
        }

        sources.push(source);
        refused ??= forbidden(source, names);
    };

    for (const node of nodes(program)) {
        if (node.type === "ImportDeclaration") {
            take(
                literal(node.source),
                node.specifiers.map((each) =>
                    each.type === "ImportSpecifier"
                        ? each.imported.type === "Identifier"
                            ? each.imported.name
                            : String(each.imported.value)
                        : "*",
                ),
            );
        } else if (node.type === "ExportNamedDeclaration" && node.source) {
            take(
                literal(node.source),
                node.specifiers.map((each) =>
                    each.local.type === "Identifier" ? each.local.name : String(each.local.value),
                ),
            );
        } else if (node.type === "ExportAllDeclaration") {
            take(literal(node.source), ["*"]);
        } else if (node.type === "ImportExpression") {
            take(literal(node.source), ["*"]);
        } else if (
            node.type === "CallExpression" &&
            node.callee.type === "Identifier" &&
            node.callee.name === "require"
        ) {
            take(literal(node.arguments[0] as AnyNode | undefined), ["*"]);
        }
    }

    return refused === undefined ? { sources } : { sources, refused };
}

function program(path: string, text: string): Program {
    try {
        return parse(/\.[cm]?ts$/i.test(path) ? stripTypeScriptTypes(text) : text, {
            ecmaVersion: "latest",
            sourceType: /\.c[jt]s$/i.test(path) ? "script" : "module",
        });
    } catch (error) {
        throw new Error(
            `${path} cannot be read: ${error instanceof Error ? error.message : String(error)}. Use JavaScript or erasable TypeScript.`,
        );
    }
}

/** A facet's files: its entry and what it imports from its module's folder, each checked. */
export function facetFiles(
    module: string,
    entry: string,
    read: (path: string) => Buffer | undefined,
): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    const todo = [entry];
    let bytes = 0;

    for (let path = todo.pop(); path !== undefined; path = todo.pop()) {
        if (files.has(path)) {
            continue;
        }

        const data = read(path);

        if (data === undefined) {
            throw new Error(`The agent facet imports ${path}, which is not there.`);
        }

        bytes += data.length;

        if (files.size >= LIMITS.files || bytes > LIMITS.bytes) {
            throw new Error(
                `The agent facet of ${module} has more than ${LIMITS.files} files or ${LIMITS.bytes / 1024 / 1024} MB.`,
            );
        }

        files.set(path, data);

        if (!CODE.test(path)) {
            continue;
        }

        const { sources, refused } = facetImports(program(path, data.toString("utf8")));

        if (refused !== undefined) {
            throw new Error(
                `${path} ${refused}: an agent facet reaches its store through ctx.serverCall, never by opening SQLite itself.`,
            );
        }

        for (const source of sources) {
            if (!source.startsWith("./") && !source.startsWith("../")) {
                continue;
            }

            const next = posix.normalize(posix.join(posix.dirname(path), source));

            if (!next.startsWith(`${module}/`)) {
                throw new Error(
                    `${path} imports ${source}, outside the module's folder: an agent facet imports only from ${module}/ and packages.`,
                );
            }

            todo.push(next);
        }
    }

    return files;
}

/** The digest of a facet's files. */
export function facetDigest(files: ReadonlyMap<string, Buffer>): string {
    const hash = createHash("sha256");

    for (const [path, data] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        hash.update(`${path}\0${data.length}\0`);
        hash.update(data);
    }

    return hash.digest("hex").slice(0, 32);
}

/**
 * The copy of a facet's files in `root` (`<root>/<digest>/<module>/...`), made once and never changed: the path of its
 * entry there.
 */
export function facetCopy(
    root: string,
    digest: string,
    entry: string,
    files: ReadonlyMap<string, Buffer>,
): string {
    const folder = join(root, digest);
    const done = join(folder, ".complete");

    if (!existsSync(done)) {
        const aside = join(root, `.${digest}-${randomUUID()}`);

        try {
            for (const [path, data] of files) {
                mkdirSync(dirname(join(aside, path)), { recursive: true });
                writeFileSync(join(aside, path), data);
            }

            writeFileSync(join(aside, ".complete"), digest);
            rmSync(folder, { recursive: true, force: true });
            renameSync(aside, folder);
        } catch (error) {
            rmSync(aside, { recursive: true, force: true });

            // Made meanwhile by another load of the same bytes.
            if (!existsSync(done)) {
                throw error;
            }
        }
    }

    return join(folder, entry);
}

/** Read a drop-in's file from disk, as `facetFiles` wants it. */
export const fromDisk =
    (directory: string) =>
    (path: string): Buffer | undefined => {
        try {
            return readFileSync(join(directory, path));
        } catch {
            return undefined;
        }
    };

/** The import check in an npm package's review, for the files of a facet at its usual place (`<module>/agent.*`). */
export const facetNpmHook: NpmHook = {
    reviewCode(file) {
        const place = `${file.module}/agent`;

        if (
            file.browser ||
            !file.path.startsWith(place) ||
            !/^[./]/.test(file.path.slice(place.length))
        ) {
            return;
        }

        const { refused } = facetImports(file.program);

        if (refused !== undefined) {
            throw new HttpError(
                400,
                `${file.path} ${refused}: an agent facet reaches its store through ctx.serverCall, never by opening SQLite itself.`,
            );
        }
    },
};
