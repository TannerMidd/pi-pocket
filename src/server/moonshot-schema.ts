/**
 * Moonshot Flavored JSON Schema (MFJS) for tool parameters: the Moonshot and Kimi Coding APIs validate every tool
 * schema with Moonshot's `walle` validator and reject the whole request when one tool does not conform (400
 * `tools.function.parameters is not a valid moonshot flavored json schema`). Those endpoints reject `const`,
 * `oneOf`, `format`, `$schema`, `patternProperties`, a `type` beside `anyOf`, tuple `items`, `required` names
 * missing from `properties`, and other keywords; a bare `enum` also needs its `type`.
 *
 * `normalizeMoonshotToolSchema` rewrites a schema to the accepted form, and `installMoonshotToolSchemas` wraps the
 * model runtime so every tool a Moonshot or Kimi Coding model receives — built-in, extension, drop-in, or MCP —
 * goes out normalized.
 */
import type { Context, Tool } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

type Schema = Record<string, unknown>;

/** Providers whose tool schemas pass Moonshot's validation. */
const MOONSHOT_PROVIDERS = new Set(["moonshotai", "moonshotai-cn", "kimi-coding"]);

/** Endpoint parts of Moonshot's API and of the Kimi Coding API. */
const MOONSHOT_ENDPOINT_PARTS = ["api.moonshot.", "api.kimi.com"];

const TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);

const SCALAR_TYPES = new Set(["null", "boolean", "number", "integer", "string"]);

/** Keywords that validate values and must move into `anyOf` branches when they sit beside it. */
const VALIDATION_KEYWORDS = [
    "type",
    "properties",
    "additionalProperties",
    "items",
    "enum",
    "required",
    "maxLength",
    "minLength",
    "maximum",
    "minimum",
    "maxItems",
    "minItems",
    "pattern",
];

const VALIDATION_KEYWORD_SET = new Set(VALIDATION_KEYWORDS);

/** Keywords that carry no validation and can stay beside `anyOf`. */
const ANNOTATION_KEYWORDS = ["description", "title", "$id", "default", "$defs", "$ref"];

/** Keywords walle accepts at its default validation level. Everything else goes. */
const ALLOWED_KEYWORDS = new Set([...VALIDATION_KEYWORDS, ...ANNOTATION_KEYWORDS, "anyOf"]);

/** Keywords allowed on a plain enum branch, which an `anyOf` of them can collapse. */
const PLAIN_ENUM_KEYWORDS = new Set(["type", "enum", "description", "title", "default", "$id"]);

/** Whether `model` talks to an endpoint that validates tool schemas as MFJS. */
export function isMoonshotModel(model: { provider?: string; baseUrl?: string }): boolean {
    if (model.provider !== undefined && MOONSHOT_PROVIDERS.has(model.provider)) {
        return true;
    }

    const baseUrl = model.baseUrl?.toLowerCase() ?? "";

    return MOONSHOT_ENDPOINT_PARTS.some((part) => baseUrl.includes(part));
}

/** Rewrite a tool's JSON Schema so that walle, and so the Moonshot and Kimi Coding APIs, accept it. */
export function normalizeMoonshotToolSchema(parameters: unknown): unknown {
    const schema = normalizeSchema(parameters);

    hoistDefs(schema);

    return schema;
}

/** Wrap the runtime's `streamSimple` so Moonshot and Kimi Coding models get normalized tool schemas. */
export function installMoonshotToolSchemas(models: {
    streamSimple: ModelRuntime["streamSimple"];
}): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (!isMoonshotModel(model)) {
            return underlying(model, context, options);
        }

        return underlying(model, normalizedContext(context), options);
    };
}

function normalizedContext(context: Context): Context {
    const tools = context.tools === undefined ? undefined : normalizedTools(context.tools);
    const messages = context.messages.map((message) =>
        message.role === "system" &&
        message.toolsAdded !== undefined &&
        message.toolsAdded.length > 0
            ? { ...message, toolsAdded: normalizedTools(message.toolsAdded) }
            : message,
    );

    return {
        ...context,
        ...(tools === undefined ? {} : { tools }),
        messages,
    };
}

function normalizedTools(tools: readonly Tool[]): Tool[] {
    return tools.map((tool) => ({
        ...tool,
        parameters: normalizeMoonshotToolSchema(tool.parameters) as object,
    }));
}

function isRecord(value: unknown): value is Schema {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSchema(raw: unknown): Schema {
    // A boolean schema (`true`/`false`) is not an object schema in MFJS: treat it as unconstrained.
    if (!isRecord(raw)) {
        return {};
    }

    const schema: Schema = { ...raw };

    mergeDefinitions(schema);
    convertConstToEnum(schema);
    applyNullable(schema);
    normalizeRef(schema);
    normalizeChildren(schema);
    normalizeAdditionalProperties(schema);
    normalizePatternProperties(schema);
    normalizeItems(schema);
    normalizeAnyOf(schema);
    settleAnyOf(schema);
    normalizeTypeAndEnum(schema);
    settleAnyOf(schema);
    pruneRequired(schema);

    return onlyAllowedKeywords(schema);
}

function mergeDefinitions(schema: Schema): void {
    if (isRecord(schema.definitions)) {
        const defs = isRecord(schema.$defs) ? { ...schema.$defs } : {};

        Object.assign(defs, schema.definitions);
        schema.$defs = defs;
    }

    delete schema.definitions;

    if (schema.$defs !== undefined && !isRecord(schema.$defs)) {
        delete schema.$defs;
    }
}

function convertConstToEnum(schema: Schema): void {
    if (!("const" in schema)) {
        return;
    }

    const value = schema.const;

    delete schema.const;

    if (!Array.isArray(schema.enum) && value !== undefined) {
        schema.enum = [value];
    }
}

function applyNullable(schema: Schema): void {
    if (schema.nullable === true) {
        if (typeof schema.type === "string") {
            schema.type = [schema.type, "null"];
        } else if (Array.isArray(schema.type) && !schema.type.includes("null")) {
            schema.type = [...schema.type, "null"];
        }
    }

    delete schema.nullable;
}

function normalizeRef(schema: Schema): void {
    const ref = schema.$ref;

    if (ref === undefined) {
        return;
    }

    if (typeof ref !== "string") {
        delete schema.$ref;

        return;
    }

    const next = ref.startsWith("#/definitions/")
        ? `#/$defs/${ref.slice("#/definitions/".length)}`
        : ref;

    if (next.startsWith("#")) {
        schema.$ref = next;
    } else {
        delete schema.$ref;
    }
}

function normalizeChildren(schema: Schema): void {
    if (isRecord(schema.$defs)) {
        schema.$defs = mapSchemas(schema.$defs);
    }

    if (isRecord(schema.properties)) {
        schema.properties = mapSchemas(schema.properties);
    } else {
        delete schema.properties;
    }
}

function normalizeAdditionalProperties(schema: Schema): void {
    if (!("additionalProperties" in schema)) {
        return;
    }

    if (isRecord(schema.additionalProperties)) {
        schema.additionalProperties = normalizeSchema(schema.additionalProperties);
    } else if (typeof schema.additionalProperties !== "boolean") {
        delete schema.additionalProperties;
    }
}

function normalizePatternProperties(schema: Schema): void {
    if (!isRecord(schema.patternProperties)) {
        return;
    }

    const patterns = Object.values(schema.patternProperties).map((value) => normalizeSchema(value));

    if (patterns.length > 0) {
        const existing = isRecord(schema.additionalProperties)
            ? schema.additionalProperties
            : undefined;
        const all = existing === undefined ? patterns : [existing, ...patterns];

        schema.additionalProperties = all.length === 1 ? all[0]! : normalizeSchema({ anyOf: all });
    }

    delete schema.patternProperties;
}

function normalizeItems(schema: Schema): void {
    if (!("items" in schema)) {
        return;
    }

    const items = schema.items;

    if (Array.isArray(items)) {
        const branches = items.map((item) => normalizeSchema(item));

        schema.items =
            branches.length === 0
                ? {}
                : branches.length === 1
                  ? branches[0]!
                  : normalizeSchema({ anyOf: branches });
    } else if (isRecord(items)) {
        schema.items = normalizeSchema(items);
    } else if (typeof items === "boolean") {
        schema.items = {};
    } else {
        delete schema.items;
    }
}

function normalizeAnyOf(schema: Schema): void {
    if (Array.isArray(schema.oneOf)) {
        const branches = schema.oneOf.map((branch) => normalizeSchema(branch));

        delete schema.oneOf;
        schema.anyOf = [...(Array.isArray(schema.anyOf) ? schema.anyOf : []), ...branches];
    }

    if (schema.anyOf !== undefined && !Array.isArray(schema.anyOf)) {
        delete schema.anyOf;
    }

    if (Array.isArray(schema.anyOf)) {
        schema.anyOf = schema.anyOf.map((branch) => normalizeSchema(branch));
    }
}

function pruneRequired(schema: Schema): void {
    if (!Array.isArray(schema.required)) {
        delete schema.required;

        return;
    }

    const properties = isRecord(schema.properties) ? schema.properties : undefined;
    const names = schema.required.filter(
        (name): name is string =>
            typeof name === "string" && properties !== undefined && Object.hasOwn(properties, name),
    );

    if (names.length > 0) {
        schema.required = uniqueValues(names);
    } else {
        delete schema.required;
    }
}

function onlyAllowedKeywords(schema: Schema): Schema {
    const clean: Schema = {};

    for (const [key, value] of Object.entries(schema)) {
        if (ALLOWED_KEYWORDS.has(key)) {
            clean[key] = value;
        }
    }

    return clean;
}

function mapSchemas(schemas: Schema): Schema {
    const out: Schema = {};

    for (const [name, schema] of Object.entries(schemas)) {
        out[name] = normalizeSchema(schema);
    }

    return out;
}

/** Collapse plain enum branches into one `type` + `enum`, or move sibling keywords into the branches. */
function settleAnyOf(schema: Schema): void {
    if (!Array.isArray(schema.anyOf)) {
        return;
    }

    let branches = schema.anyOf;

    if (branches.length === 1) {
        mergeSingleBranch(schema, branches[0]);

        return;
    }

    branches = moveSiblingKeywords(schema, branches);

    const collapsed = collapsedEnum(branches);

    if (collapsed !== undefined && schema.type === undefined && schema.enum === undefined) {
        schema.type = collapsed.type;
        schema.enum = collapsed.values;
        delete schema.anyOf;

        return;
    }

    schema.anyOf = branches;
}

function mergeSingleBranch(schema: Schema, branch: unknown): void {
    delete schema.anyOf;

    if (!isRecord(branch)) {
        return;
    }

    for (const [key, value] of Object.entries(branch)) {
        if (schema[key] === undefined) {
            schema[key] = value;
        }
    }
}

function moveSiblingKeywords(schema: Schema, branches: unknown[]): unknown[] {
    const siblings = Object.keys(schema).filter((key) => VALIDATION_KEYWORD_SET.has(key));

    if (siblings.length === 0) {
        return branches;
    }

    const moved = branches.map((branch) => {
        if (!isRecord(branch)) {
            return branch;
        }

        const merged: Schema = { ...branch };

        for (const key of siblings) {
            if (merged[key] === undefined) {
                merged[key] = schema[key];
            }
        }

        return normalizeSchema(merged);
    });

    for (const key of siblings) {
        delete schema[key];
    }

    return moved;
}

type PlainEnum = { type: string; values: unknown[] };

function collapsedEnum(branches: readonly unknown[]): PlainEnum | undefined {
    if (branches.length === 0) {
        return undefined;
    }

    let type: string | undefined;
    const values: unknown[] = [];

    for (const branch of branches) {
        const plain = plainEnum(branch);

        if (plain === undefined) {
            return undefined;
        }

        const branchType = plain.type === "integer" ? "number" : plain.type;

        if (type === undefined) {
            type = branchType;
        } else if (type !== branchType) {
            return undefined;
        }

        values.push(...plain.values);
    }

    if (type === undefined) {
        return undefined;
    }

    return { type, values: uniqueValues(values) };
}

function plainEnum(schema: unknown): PlainEnum | undefined {
    if (!isRecord(schema)) {
        return undefined;
    }

    if (Object.keys(schema).some((key) => !PLAIN_ENUM_KEYWORDS.has(key))) {
        return undefined;
    }

    if (typeof schema.type !== "string" || !SCALAR_TYPES.has(schema.type)) {
        return undefined;
    }

    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
        return undefined;
    }

    return { type: schema.type, values: schema.enum };
}

function normalizeTypeAndEnum(schema: Schema): void {
    const types = normalizedTypes(schema);

    if (Array.isArray(schema.enum)) {
        normalizeEnum(schema, types);

        return;
    }

    if (schema.enum !== undefined) {
        delete schema.enum;
    }

    if (types === undefined && schema.$ref === undefined) {
        const inferred = inferType(schema);

        if (inferred !== undefined) {
            schema.type = inferred;
        }
    }
}

function normalizedTypes(schema: Schema): string[] | undefined {
    if (typeof schema.type === "string") {
        if (TYPES.has(schema.type)) {
            return [schema.type];
        }

        delete schema.type;

        return undefined;
    }

    if (!Array.isArray(schema.type)) {
        if (schema.type !== undefined) {
            delete schema.type;
        }

        return undefined;
    }

    const clean = uniqueValues(
        schema.type.filter((type): type is string => typeof type === "string" && TYPES.has(type)),
    );

    if (clean.length === 0) {
        delete schema.type;

        return undefined;
    }

    schema.type = clean.length === 1 ? clean[0]! : clean;

    return clean;
}

function normalizeEnum(schema: Schema, types: string[] | undefined): void {
    const values = (schema.enum as unknown[]).filter((value) => enumType(value) !== undefined);

    if (values.length === 0) {
        delete schema.enum;

        return;
    }

    if (types === undefined) {
        inferEnumFromValues(schema, values);

        return;
    }

    constrainEnumToTypes(schema, values, types);
}

function inferEnumFromValues(schema: Schema, values: unknown[]): void {
    const grouped = groupEnumValues(values);
    const entries = [...grouped.entries()];

    if (entries.length === 1) {
        const [type, group] = entries[0]!;

        schema.type = type;
        schema.enum = group;

        return;
    }

    if (entries.length === 2 && grouped.has("null")) {
        const other = entries.find(([type]) => type !== "null");

        if (other !== undefined) {
            const [baseType, baseValues] = other;

            if (["string", "number", "boolean"].includes(baseType)) {
                schema.type = [baseType, "null"];
                schema.enum = uniqueValues([...baseValues, ...grouped.get("null")!]);

                return;
            }
        }
    }

    delete schema.type;
    delete schema.enum;
    schema.anyOf = entries.map(([type, group]) => ({ type, enum: group }));
}

function constrainEnumToTypes(schema: Schema, values: unknown[], types: string[]): void {
    const matching = values.filter((value) => types.some((type) => valueMatchesType(value, type)));

    if (matching.length === 0) {
        delete schema.enum;

        return;
    }

    if (types.length === 1) {
        schema.enum = uniqueValues(matching);

        return;
    }

    const base = types.find((type) => type !== "null");
    const validPair =
        types.length === 2 &&
        types.includes("null") &&
        base !== undefined &&
        ["string", "number", "boolean"].includes(base) &&
        matching.every((value) => value === null || valueMatchesType(value, base));

    if (validPair) {
        schema.enum = uniqueValues(matching);

        return;
    }

    delete schema.type;
    delete schema.enum;

    const branches = types
        .map((type) => ({
            type,
            enum: uniqueValues(matching.filter((value) => valueMatchesType(value, type))),
        }))
        .filter((branch) => branch.enum.length > 0);

    if (branches.length > 0) {
        schema.anyOf = branches;
    }
}

/** walle accepts `$defs` only at the root: nested ones move there, with refs renamed when a name collides. */
function hoistDefs(root: Schema): void {
    const rootDefs: Schema = isRecord(root.$defs) ? { ...root.$defs } : {};
    let suffix = 0;

    const uniqueName = (name: string, definition: unknown): string => {
        let target = name;

        while (
            Object.hasOwn(rootDefs, target) &&
            JSON.stringify(rootDefs[target]) !== JSON.stringify(definition)
        ) {
            target = `${name}_${++suffix}`;
        }

        return target;
    };

    const hoistNodeDefs = (node: Schema): Schema[] => {
        const nested = node.$defs as Schema;
        const renamed: [string, string][] = [];
        const moved: Schema[] = [];

        for (const [name, definition] of Object.entries(nested)) {
            const target = uniqueName(name, definition);

            if (!Object.hasOwn(rootDefs, target)) {
                rootDefs[target] = definition;

                if (isRecord(definition)) {
                    moved.push(definition);
                }
            }

            renamed.push([name, target]);
        }

        for (const [oldName, newName] of renamed) {
            if (oldName !== newName) {
                rewriteRefs(node, `#/$defs/${oldName}`, `#/$defs/${newName}`);
            }
        }

        delete node.$defs;

        return moved;
    };

    const visit = (node: Schema): void => {
        if (node !== root && isRecord(node.$defs)) {
            for (const definition of hoistNodeDefs(node)) {
                visit(definition);
            }
        }

        forEachChildSchema(node, visit);
    };

    visit(root);

    if (Object.keys(rootDefs).length > 0) {
        root.$defs = rootDefs;
    } else {
        delete root.$defs;
    }
}

function forEachChildSchema(schema: Schema, visit: (child: Schema) => void): void {
    for (const key of ["properties", "$defs"] as const) {
        const map = schema[key];

        if (isRecord(map)) {
            for (const child of Object.values(map)) {
                if (isRecord(child)) {
                    visit(child);
                }
            }
        }
    }

    if (isRecord(schema.items)) {
        visit(schema.items);
    }

    if (isRecord(schema.additionalProperties)) {
        visit(schema.additionalProperties);
    }

    if (Array.isArray(schema.anyOf)) {
        for (const child of schema.anyOf) {
            if (isRecord(child)) {
                visit(child);
            }
        }
    }
}

function rewriteRefs(schema: Schema, oldRef: string, newRef: string): void {
    if (schema.$ref === oldRef) {
        schema.$ref = newRef;
    }

    forEachChildSchema(schema, (child) => rewriteRefs(child, oldRef, newRef));
}

function enumType(value: unknown): string | undefined {
    if (value === null) {
        return "null";
    }

    if (typeof value === "string") {
        return "string";
    }

    if (typeof value === "boolean") {
        return "boolean";
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        return "number";
    }

    return undefined;
}

function groupEnumValues(values: readonly unknown[]): Map<string, unknown[]> {
    const grouped = new Map<string, unknown[]>();

    for (const value of values) {
        const type = enumType(value);

        if (type === undefined) {
            continue;
        }

        const group = grouped.get(type) ?? [];

        if (!group.some((each) => Object.is(each, value))) {
            group.push(value);
        }

        grouped.set(type, group);
    }

    return grouped;
}

function valueMatchesType(value: unknown, type: string): boolean {
    switch (type) {
        case "string":
            return typeof value === "string";
        case "boolean":
            return typeof value === "boolean";
        case "number":
            return typeof value === "number" && Number.isFinite(value);
        case "integer":
            return typeof value === "number" && Number.isInteger(value);
        case "null":
            return value === null;
        default:
            return false;
    }
}

function inferType(schema: Schema): string | undefined {
    if (
        isRecord(schema.properties) ||
        Array.isArray(schema.required) ||
        "additionalProperties" in schema
    ) {
        return "object";
    }

    if (
        isRecord(schema.items) ||
        Array.isArray(schema.items) ||
        "minItems" in schema ||
        "maxItems" in schema
    ) {
        return "array";
    }

    if ("minLength" in schema || "maxLength" in schema || "pattern" in schema) {
        return "string";
    }

    if ("minimum" in schema || "maximum" in schema) {
        return "number";
    }

    return undefined;
}

function uniqueValues<T>(values: readonly T[]): T[] {
    const out: T[] = [];

    for (const value of values) {
        if (!out.some((each) => Object.is(each, value))) {
            out.push(value);
        }
    }

    return out;
}
