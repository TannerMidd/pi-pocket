/**
 * The review of an npm release's owned store (Tier B), before any of its code runs: it reads the literal
 * `web.store({ optIn: true, purpose, tables, quotaMiB, durableIntents })` declarations from each parsed server file, and
 * the table versions they name (`table("name", { version })` and `evolveTable(base, ...)`, one version up each). The
 * disclosure goes on the approval card and into its digest (`npm-hooks.ts`); at activation, `checkPart` refuses a store
 * the card did not cover (`checkDisclosed`).
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { OwnedStoreDisclosure } from "./api/owned-store.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataTier, type DataTier } from "./api/data.ts";
import { parseCode } from "./dropin-code.ts";
import { findManifest } from "./module-manifest.ts";
import type { WebPart } from "./extension-web.ts";
import type { StageEvent } from "./loader-hooks.ts";
import type { NpmHook, NpmReview } from "./npm-hooks.ts";
import {
    checkDisclosed,
    disclosureLines,
    storeDisclosure,
    storedVersions,
    type StaticStoreDeclaration,
} from "./owned-store-disclosure.ts";
import type { CheckedStoreSpec } from "./owned-store-registry.ts";

/** The key of a module version's store in `WebPart.depth`. */
export const STORE_PART_KEY = "owned-stores";

type Node = { readonly type: string; readonly [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
    typeof value === "object" && value !== null && typeof (value as Node).type === "string";

function walk(node: unknown, visit: (node: Node) => void): void {
    if (Array.isArray(node)) {
        for (const item of node) {
            walk(item, visit);
        }

        return;
    }

    if (!isNode(node)) {
        return;
    }

    visit(node);

    for (const [key, value] of Object.entries(node)) {
        if (key !== "type" && typeof value === "object" && value !== null) {
            walk(value, visit);
        }
    }
}

const nameOf = (node: unknown): string | undefined =>
    isNode(node) && node.type === "Identifier" ? (node.name as string) : undefined;

const keyOf = (property: Node): string | undefined =>
    nameOf(property.key) ??
    (isNode(property.key) &&
    property.key.type === "Literal" &&
    typeof property.key.value === "string"
        ? property.key.value
        : undefined);

const literal = (node: unknown): unknown => {
    if (!isNode(node)) {
        return undefined;
    }

    if (node.type === "Literal") {
        return node.value;
    }

    if (node.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0) {
        return ((node.quasis as Node[])[0]?.value as { cooked?: string } | undefined)?.cooked;
    }

    return undefined;
};

function property(object: Node, key: string): Node | undefined {
    for (const each of object.properties as Node[]) {
        if (each.type === "Property" && keyOf(each) === key) {
            return each.value as Node;
        }
    }

    return undefined;
}

/** What the store review reads of one file: its table helpers, top-level names, imports and exports. */
export interface DeclarationScope {
    readonly program: unknown;
    /** Local names of `table`/`defineTable` and `evolveTable`, also when imported under another name. */
    readonly tableFns: ReadonlySet<string>;
    readonly evolveFns: ReadonlySet<string>;
    /** What each `const`/`let` name was set to. */
    readonly bindings: ReadonlyMap<string, unknown>;
    /** Imported names: the module specifier and the name it exports. */
    readonly imports: ReadonlyMap<string, { readonly source: string; readonly name: string }>;
    /** Exported names: the local name of each. */
    readonly exports: ReadonlyMap<string, string>;
}

/** How a drop-in's review reads a file (`dropin-store-review.ts`); an npm release's review gives none. */
export interface DeclarationOptions {
    /**
     * Only `store` calls on the module's `web` count: the second parameter of the file's default export, a name `web`,
     * and names set to either (`const w = web`), or to `web.store` (`const { store } = web`, `const s = web.store`).
     */
    readonly webOnly?: boolean;
    /** The scope of another file of the module, by the specifier that imports it: tables it exports are read too. */
    readonly resolve?: (source: string) => DeclarationScope | undefined;
}

/** Reads the names of one file that the store review needs. */
export function declarationScope(program: unknown): DeclarationScope {
    const tableFns = new Set(["table", "defineTable"]);
    const evolveFns = new Set(["evolveTable"]);
    const bindings = new Map<string, unknown>();
    const imports = new Map<string, { source: string; name: string }>();
    const exports = new Map<string, string>();

    walk(program, (node) => {
        if (node.type === "ImportDeclaration") {
            const source = literal(node.source);

            for (const specifier of node.specifiers as Node[]) {
                const imported = nameOf(specifier.imported) ?? literal(specifier.imported);
                const local = nameOf(specifier.local);

                if (local === undefined || typeof imported !== "string") {
                    continue;
                }

                if (imported === "table" || imported === "defineTable") {
                    tableFns.add(local);
                } else if (imported === "evolveTable") {
                    evolveFns.add(local);
                } else if (typeof source === "string") {
                    imports.set(local, { source, name: imported });
                }
            }
        } else if (node.type === "VariableDeclarator" && nameOf(node.id) !== undefined) {
            bindings.set(nameOf(node.id)!, node.init);
        } else if (node.type === "ExportNamedDeclaration" && isNode(node.declaration)) {
            for (const each of (node.declaration.declarations as Node[] | undefined) ?? []) {
                const name = nameOf(each.id);

                if (name !== undefined) {
                    exports.set(name, name);
                }
            }
        } else if (node.type === "ExportSpecifier") {
            const local = nameOf(node.local);
            const exported = nameOf(node.exported) ?? literal(node.exported);

            if (local !== undefined && typeof exported === "string") {
                exports.set(exported, local);
            }
        }
    });

    return { program, tableFns, evolveFns, bindings, imports, exports };
}

/** The names of `web` in a file, and of its `store` method (`DeclarationOptions.webOnly`). */
function webNames(scope: DeclarationScope): { web: Set<string>; store: Set<string> } {
    const web = new Set(["web"]);
    const store = new Set<string>();
    const functions = new Map<string, Node>();

    walk(scope.program, (node) => {
        if (node.type === "FunctionDeclaration" && nameOf(node.id) !== undefined) {
            functions.set(nameOf(node.id)!, node);
        }
    });

    const parameter = (pattern: unknown) => {
        const target =
            isNode(pattern) && pattern.type === "AssignmentPattern" ? pattern.left : pattern;

        if (nameOf(target) !== undefined) {
            web.add(nameOf(target)!);
        } else if (isNode(target) && target.type === "ObjectPattern") {
            destructured(target);
        }
    };

    // `{ store }` or `{ store: s }` taken from `web`.
    const destructured = (pattern: Node) => {
        for (const each of pattern.properties as Node[]) {
            const value =
                isNode(each.value) && each.value.type === "AssignmentPattern"
                    ? each.value.left
                    : each.value;

            if (
                each.type === "Property" &&
                keyOf(each) === "store" &&
                nameOf(value) !== undefined
            ) {
                store.add(nameOf(value)!);
            }
        }
    };

    walk(scope.program, (node) => {
        if (node.type !== "ExportDefaultDeclaration") {
            return;
        }

        let setup: unknown = node.declaration;
        const name = nameOf(setup);

        if (name !== undefined) {
            setup = functions.get(name) ?? scope.bindings.get(name);
        }

        if (isNode(setup) && Array.isArray(setup.params)) {
            parameter(setup.params[1]);
        }
    });

    // Names set to `web` or to its `store`, until no new one comes.
    for (let size = -1; size !== web.size + store.size;) {
        size = web.size + store.size;

        walk(scope.program, (node) => {
            if (node.type !== "VariableDeclarator" || !web.has(nameOf(node.init) ?? "")) {
                if (
                    node.type === "VariableDeclarator" &&
                    nameOf(node.id) !== undefined &&
                    isStoreMember(node.init, web)
                ) {
                    store.add(nameOf(node.id)!);
                }

                return;
            }

            if (nameOf(node.id) !== undefined) {
                web.add(nameOf(node.id)!);
            } else if (isNode(node.id) && node.id.type === "ObjectPattern") {
                destructured(node.id);
            }
        });
    }

    return { web, store };
}

/** `web.store`, with `web` one of `names`. */
function isStoreMember(node: unknown, names: ReadonlySet<string> | undefined): boolean {
    return (
        isNode(node) &&
        node.type === "MemberExpression" &&
        (nameOf(node.property) ?? literal(node.property)) === "store" &&
        (names === undefined || names.has(nameOf(node.object) ?? ""))
    );
}

/** Reads every literal store declaration of one file. */
export function storeDeclarations(
    file: { readonly program: unknown } | DeclarationScope,
    options: DeclarationOptions = {},
): StaticStoreDeclaration[] {
    const own = "bindings" in file ? file : declarationScope(file.program);

    const versionOf = (
        node: unknown,
        scope: DeclarationScope,
        depth = 0,
    ): { name: string; version: number } | undefined => {
        if (depth > 64 || !isNode(node)) {
            return undefined;
        }

        const bound = nameOf(node);

        if (bound !== undefined) {
            if (scope.bindings.has(bound)) {
                return versionOf(scope.bindings.get(bound), scope, depth + 1);
            }

            // A table that another file of the module exports.
            const imported = scope.imports.get(bound);
            const other = imported === undefined ? undefined : options.resolve?.(imported.source);
            const local = imported === undefined ? undefined : other?.exports.get(imported.name);

            return other === undefined || local === undefined
                ? undefined
                : versionOf(other.bindings.get(local), other, depth + 1);
        }

        if (node.type !== "CallExpression") {
            return undefined;
        }

        const callee = nameOf(node.callee);
        const args = node.arguments as Node[];

        if (callee !== undefined && scope.tableFns.has(callee)) {
            const name = literal(args[0]);
            const options = args[1];
            const version =
                isNode(options) && options.type === "ObjectExpression"
                    ? literal(property(options, "version"))
                    : undefined;

            return typeof name === "string" && typeof version === "number"
                ? { name, version }
                : undefined;
        }

        if (callee !== undefined && scope.evolveFns.has(callee)) {
            const base = versionOf(args[0], scope, depth + 1);

            return base === undefined ? undefined : { name: base.name, version: base.version + 1 };
        }

        return undefined;
    };

    const names = options.webOnly === true ? webNames(own) : undefined;
    const found: StaticStoreDeclaration[] = [];

    walk(file.program, (node) => {
        if (
            node.type !== "CallExpression" ||
            !(isStoreMember(node.callee, names?.web) || names?.store.has(nameOf(node.callee) ?? ""))
        ) {
            return;
        }

        const spec = (node.arguments as Node[])[0];

        if (!isNode(spec) || spec.type !== "ObjectExpression") {
            // `web.store(spec)` with a spec made elsewhere: nothing to read, but a store all the same.
            found.push({
                purpose: undefined,
                quotaMiB: undefined,
                durableIntents: false,
                tables: undefined,
            });

            return;
        }

        if (literal(property(spec, "optIn")) !== true) {
            return;
        }

        const purpose = literal(property(spec, "purpose"));
        const quotaMiB = literal(property(spec, "quotaMiB"));
        const list = property(spec, "tables");
        const tables =
            isNode(list) && list.type === "ArrayExpression"
                ? (list.elements as unknown[]).map((element) => versionOf(element, own))
                : undefined;

        found.push({
            purpose: typeof purpose === "string" ? purpose : undefined,
            quotaMiB: typeof quotaMiB === "number" ? quotaMiB : undefined,
            durableIntents: literal(property(spec, "durableIntents")) === true,
            tables:
                tables === undefined || tables.some((table) => table === undefined)
                    ? undefined
                    : (tables as { name: string; version: number }[]),
        });
    });

    return found;
}

/** The npm hook of owned stores (`npm-hooks.ts`), for the data folder `dataDir`. */
export function storeReviewHook(dataDir: string): NpmHook {
    // What `reviewCode` read, by module and path, with the digest of the text it read, until `review` takes it. A read
    // with no review after it (a listing, a gallery bundle check) leaves an entry, which counts only for the same bytes
    // in the files of the review (Neon R3).
    const seen = new Map<
        string,
        Map<string, { digest: string; found: StaticStoreDeclaration[] }>
    >();
    const digestOf = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");

    return {
        reviewCode(file) {
            if (file.browser) {
                return;
            }

            const own = seen.get(file.module) ?? new Map();

            own.set(file.path, { digest: digestOf(file.text), found: storeDeclarations(file) });
            seen.set(file.module, own);
        },
        review({ module, files }): NpmReview | undefined {
            const own = seen.get(module);

            seen.delete(module);

            const read = [...files].flatMap(([path, bytes]) => {
                const entry = own?.get(path);

                return entry !== undefined && entry.digest === digestOf(bytes) ? entry.found : [];
            });
            const found = read.length > 0 ? read : undefined;

            // The store-tier tables that the manifest declares for `web.data` (`data-web.ts` `#declareStore`) are in the
            // same store: the card shows them, and the release may open only what it shows.
            const data = dataStoreDeclaration(dataDir, module, files);

            if (found === undefined && data === undefined) {
                return undefined;
            }

            const first = found?.[0];
            const same =
                found?.every((each) => JSON.stringify(each) === JSON.stringify(first)) ?? true;
            const literal = first === undefined || same ? first : { ...first, tables: undefined };
            const declared: StaticStoreDeclaration =
                literal === undefined
                    ? data!
                    : data === undefined
                      ? literal
                      : {
                            purpose: literal.purpose,
                            quotaMiB: literal.quotaMiB ?? data.quotaMiB,
                            durableIntents: true,
                            tables:
                                literal.tables === undefined
                                    ? undefined
                                    : [...literal.tables, ...data.tables!],
                        };
            const disclosure = storeDisclosure(module, declared, storedVersions(dataDir, module));

            return {
                lines: disclosureLines(disclosure),
                facts: disclosure as unknown as JsonValue,
            };
        },
        checkPart({ part, facts }: { part: WebPart; facts: JsonValue | undefined }) {
            const binding = part.depth.get(STORE_PART_KEY) as
                { spec: CheckedStoreSpec } | undefined;

            if (binding !== undefined) {
                checkDisclosed(binding.spec, facts as unknown as OwnedStoreDisclosure | undefined);
            }
        },
    };
}

/**
 * The approval card's lines for a staged drop-in change (the `reviewLines` loader hook, once the loader has it): the
 * store its server code declares, against the store's versions now. None when it declares no store.
 */
export function stagedStoreLines(dataDir: string, stage: StageEvent): string[] {
    const found: StaticStoreDeclaration[] = [];

    for (const [path, bytes] of stage.change.files) {
        if (!/\.[cm]?ts$/i.test(path)) {
            continue;
        }

        try {
            found.push(...storeDeclarations(parseCode(path, bytes.toString("utf8"), 400)));
        } catch {
            // Code that does not parse fails its own checks: the card shows no store for it.
        }
    }

    if (found.length === 0) {
        return [];
    }

    const first = found[0]!;
    const same = found.every((each) => JSON.stringify(each) === JSON.stringify(first));

    return disclosureLines(
        storeDisclosure(
            stage.module,
            same ? first : { ...first, tables: undefined },
            storedVersions(dataDir, stage.module),
        ),
    );
}

/**
 * The store that a release's manifest declares for `web.data`: its tables that go to the store tier, at their versions,
 * with the manifest's quota, as `DataEngine` declares it (`data-web.ts` `#declareStore`). A table that has stored data
 * keeps its pinned tier (`data-tiers.json`). None when no table goes to the store tier. Runs no code.
 */
function dataStoreDeclaration(
    dataDir: string,
    module: string,
    files: ReadonlyMap<string, Buffer>,
): StaticStoreDeclaration | undefined {
    let manifest;

    try {
        const found = findManifest(module, files);

        // Only a declared manifest: one derived from beta 4 code shows its literal `web.store`, which is read already.
        manifest = found.origin === "derived" ? undefined : found.manifest;
    } catch {
        // A manifest that is refused: the release does not install.
        return undefined;
    }

    const tables = Object.entries(manifest?.data?.tables ?? {});
    let pins: Record<string, DataTier> = {};

    try {
        const stored = JSON.parse(readFileSync(join(dataDir, "data-tiers.json"), "utf8")) as {
            modules?: Record<string, Record<string, DataTier>>;
        };

        pins = stored.modules?.[module] ?? {};
    } catch {
        // No table has a pinned tier yet.
    }

    const targeted = (name: string) =>
        tables.some(([, schema]) =>
            Object.values(schema.fields).some(
                (field) => typeof field === "object" && "ref" in field && field.ref === name,
            ),
        );
    const store = tables
        .filter(
            ([name, schema]) =>
                dataTier(schema, { stored: pins[name], targeted: targeted(name) }) === "store",
        )
        .map(([name, schema]) => ({ name, version: schema.version }));

    if (store.length === 0) {
        return undefined;
    }

    return {
        purpose: `The tables of ${module}.`,
        quotaMiB: manifest?.data?.quotaMiB,
        durableIntents: true,
        tables: store,
    };
}
