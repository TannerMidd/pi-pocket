/**
 * The review of an npm release's owned store (Tier B), before any of its code runs: it reads the literal
 * `web.store({ optIn: true, purpose, tables, quotaMiB, durableIntents })` declarations from each parsed server file, and
 * the table versions they name (`table("name", { version })` and `evolveTable(base, ...)`, one version up each). The
 * disclosure goes on the approval card and into its digest (`npm-hooks.ts`); at activation, `checkPart` refuses a store
 * the card did not cover (`checkDisclosed`).
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { OwnedStoreDisclosure } from "./api/owned-store.ts";
import { parseCode } from "./dropin-code.ts";
import type { WebPart } from "./extension-web.ts";
import type { StageEvent } from "./loader-hooks.ts";
import type { NpmCodeFile, NpmHook, NpmReview } from "./npm-hooks.ts";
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

/** Reads every literal store declaration of one file. */
export function storeDeclarations(file: Pick<NpmCodeFile, "program">): StaticStoreDeclaration[] {
    // Local names of `table`/`defineTable` and `evolveTable`, also when imported under another name.
    const tableFns = new Set(["table", "defineTable"]);
    const evolveFns = new Set(["evolveTable"]);

    walk(file.program, (node) => {
        if (node.type === "ImportSpecifier") {
            const imported = nameOf(node.imported) ?? literal(node.imported);
            const local = nameOf(node.local);

            if (local !== undefined && (imported === "table" || imported === "defineTable")) {
                tableFns.add(local);
            } else if (local !== undefined && imported === "evolveTable") {
                evolveFns.add(local);
            }
        }
    });

    const versionOf = (
        node: unknown,
        bindings: Map<string, unknown>,
        depth = 0,
    ): { name: string; version: number } | undefined => {
        if (depth > 64 || !isNode(node)) {
            return undefined;
        }

        const bound = nameOf(node);

        if (bound !== undefined) {
            return versionOf(bindings.get(bound), bindings, depth + 1);
        }

        if (node.type !== "CallExpression") {
            return undefined;
        }

        const callee = nameOf(node.callee);
        const args = node.arguments as Node[];

        if (callee !== undefined && tableFns.has(callee)) {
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

        if (callee !== undefined && evolveFns.has(callee)) {
            const base = versionOf(args[0], bindings, depth + 1);

            return base === undefined ? undefined : { name: base.name, version: base.version + 1 };
        }

        return undefined;
    };

    const bindings = new Map<string, unknown>();

    walk(file.program, (node) => {
        if (node.type === "VariableDeclarator" && nameOf(node.id) !== undefined) {
            bindings.set(nameOf(node.id)!, node.init);
        }
    });

    const found: StaticStoreDeclaration[] = [];

    walk(file.program, (node) => {
        if (
            node.type !== "CallExpression" ||
            !isNode(node.callee) ||
            node.callee.type !== "MemberExpression" ||
            (nameOf(node.callee.property) ?? literal(node.callee.property)) !== "store"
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
                ? (list.elements as unknown[]).map((element) => versionOf(element, bindings))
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
    // What `reviewCode` read, by module, until `review` takes it.
    const seen = new Map<string, StaticStoreDeclaration[]>();

    return {
        reviewCode(file) {
            if (file.browser) {
                return;
            }

            const found = storeDeclarations(file);

            if (found.length > 0) {
                seen.set(file.module, [...(seen.get(file.module) ?? []), ...found]);
            }
        },
        review({ module }): NpmReview | undefined {
            const found = seen.get(module);

            seen.delete(module);

            if (found === undefined) {
                return undefined;
            }

            const first = found[0]!;
            const same = found.every((each) => JSON.stringify(each) === JSON.stringify(first));
            const declared = same ? first : { ...first, tables: undefined };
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
