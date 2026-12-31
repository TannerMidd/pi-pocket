// Moonshot and Kimi Coding validate every tool schema with walle; one schema walle refuses rejects the whole request.
import { cleanUp, context, home, oldProfile, owner, root, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    installMoonshotToolSchemas,
    isMoonshotModel,
    normalizeMoonshotToolSchema,
} from "../src/server/moonshot-schema.ts";

const { PocketApp } = await import("../src/server/app.ts");

test("Moonshot and Kimi Coding models and endpoints are recognized", () => {
    assert.equal(isMoonshotModel({ provider: "moonshotai" }), true);
    assert.equal(isMoonshotModel({ provider: "moonshotai-cn" }), true);
    assert.equal(isMoonshotModel({ provider: "kimi-coding" }), true);
    assert.equal(
        isMoonshotModel({ provider: "custom", baseUrl: "https://api.moonshot.ai/v1" }),
        true,
    );
    assert.equal(
        isMoonshotModel({ provider: "custom", baseUrl: "https://api.kimi.com/coding/v1" }),
        true,
    );
    assert.equal(
        isMoonshotModel({ provider: "openai", baseUrl: "https://api.openai.com/v1" }),
        false,
    );
    assert.equal(
        isMoonshotModel({
            provider: "opencode-go",
            baseUrl: "https://opencode.ai/inference/openai/v1",
        }),
        false,
    );
});

test("a bare enum, const, oneOf, nullable, patternProperties and other refused keywords are rewritten", () => {
    const input = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
            action: { enum: ["show", "patch"] },
            fixed: { type: "string", const: "only" },
            both: {
                anyOf: [
                    { type: "string", const: "a" },
                    { type: "string", const: "b" },
                ],
            },
            pick: { oneOf: [{ const: "x" }, { const: "y" }] },
            maybe: { type: "string", nullable: true },
            tweaks: {
                type: "object",
                patternProperties: { "^.*$": { anyOf: [{ type: "string" }, { type: "number" }] } },
                maxProperties: 40,
            },
            pair: { type: "array", items: [{ type: "string" }, { type: "number" }] },
            stamp: { type: "string", format: "date-time" },
            any: true,
            never: false,
            anything: {},
            anythingToo: { type: "string", examples: ["x"] },
        },
        required: ["action", "missing"],
        definitions: { Name: { type: "string" } },
        additionalProperties: false,
    };
    const copy = structuredClone(input);
    const out = normalizeMoonshotToolSchema(input) as Record<string, unknown>;
    const properties = out.properties as Record<string, Record<string, unknown>>;

    assert.deepEqual(input, copy, "the input schema is not changed");
    assert.equal(out.$schema, undefined);
    assert.equal(out.definitions, undefined);
    assert.deepEqual(out.$defs, { Name: { type: "string" } });
    assert.deepEqual(
        out.required,
        ["action"],
        "required names missing from properties are dropped",
    );
    assert.deepEqual(properties.action, { type: "string", enum: ["show", "patch"] });
    assert.deepEqual(properties.fixed, { type: "string", enum: ["only"] });
    assert.deepEqual(properties.both, { type: "string", enum: ["a", "b"] });
    assert.deepEqual(properties.pick, { type: "string", enum: ["x", "y"] });
    assert.deepEqual(properties.maybe, { type: ["string", "null"] });
    assert.deepEqual(properties.tweaks, {
        type: "object",
        additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }] },
    });
    assert.deepEqual(properties.pair!.items, {
        anyOf: [{ type: "string" }, { type: "number" }],
    });
    assert.deepEqual(properties.stamp, { type: "string" });
    assert.deepEqual(properties.any, {});
    assert.deepEqual(properties.never, {});
    assert.deepEqual(properties.anything, {});
    assert.deepEqual(properties.anythingToo, { type: "string" });
    assert.deepEqual(normalizeMoonshotToolSchema(out), out, "normalizing twice changes nothing");
});

test("definition refs move to $defs, external refs go, and mixed enums split by type", () => {
    const out = normalizeMoonshotToolSchema({
        type: "object",
        properties: {
            name: { $ref: "#/definitions/Name" },
            outside: { $ref: "https://example.test/schema.json" },
            mixed: { enum: ["a", 1] },
            numbers: { enum: [1, 2] },
            withNull: { enum: ["a", null] },
            nested: {
                type: "object",
                properties: { value: { $ref: "#/$defs/Nested" } },
                $defs: { Nested: { type: "integer" } },
            },
            clash: {
                type: "object",
                properties: { value: { $ref: "#/$defs/Name" } },
                $defs: { Name: { enum: ["other"] } },
            },
        },
        definitions: { Name: { type: "string" } },
    }) as { properties: Record<string, unknown>; $defs: unknown };

    assert.deepEqual(out.$defs, {
        Name: { type: "string" },
        Nested: { type: "integer" },
        Name_1: { enum: ["other"], type: "string" },
    });
    assert.deepEqual(out.properties.name, { $ref: "#/$defs/Name" });
    assert.deepEqual(out.properties.outside, {});
    assert.deepEqual(out.properties.mixed, {
        anyOf: [
            { type: "string", enum: ["a"] },
            { type: "number", enum: [1] },
        ],
    });
    assert.deepEqual(out.properties.numbers, { type: "number", enum: [1, 2] });
    assert.deepEqual(out.properties.withNull, { type: ["string", "null"], enum: ["a", null] });
    assert.deepEqual(out.properties.nested, {
        type: "object",
        properties: { value: { $ref: "#/$defs/Nested" } },
    });
    assert.deepEqual(out.properties.clash, {
        type: "object",
        properties: { value: { $ref: "#/$defs/Name_1" } },
    });
});

test("type beside anyOf moves into its branches", () => {
    const out = normalizeMoonshotToolSchema({
        type: "object",
        properties: {
            value: {
                type: "string",
                anyOf: [{ type: "string", maxLength: 3 }, { type: "number" }],
            },
        },
    }) as { properties: { value: Record<string, unknown> } };

    assert.equal(out.properties.value.type, undefined, "no type beside anyOf");
    assert.deepEqual(out.properties.value.anyOf, [
        { type: "string", maxLength: 3 },
        { type: "number" },
    ]);
});

test("the runtime wrapper normalizes Moonshot and Kimi contexts and leaves others alone", () => {
    const captured: unknown[] = [];

    const streamSimple = (_model: unknown, ctx: unknown) => {
        captured.push(ctx);

        return { result: async () => ({}) };
    };

    const models = { streamSimple };

    installMoonshotToolSchemas(models as never);

    const tool = {
        name: "ui",
        description: "ui",
        parameters: { type: "object", properties: { action: { enum: ["show", "close"] } } },
    };
    const system = {
        role: "system",
        content: "",
        timestamp: 0,
        toolsAdded: [tool],
    };

    models.streamSimple({ provider: "kimi-coding" }, { messages: [system] });
    const kimi = captured[0] as { messages: { toolsAdded: { parameters: unknown }[] }[] };

    assert.deepEqual(kimi.messages[0]!.toolsAdded[0]!.parameters, {
        type: "object",
        properties: { action: { type: "string", enum: ["show", "close"] } },
    });
    assert.deepEqual(
        system.toolsAdded[0]!.parameters,
        tool.parameters,
        "the original is untouched",
    );

    models.streamSimple(
        { provider: "openai", baseUrl: "https://api.openai.com/v1" },
        {
            messages: [system],
        },
    );
    const other = captured[1] as { messages: { toolsAdded: { parameters: unknown }[] }[] };

    assert.deepEqual(other.messages[0]!.toolsAdded[0]!.parameters, tool.parameters);
});

// ─── Wire test: what actually goes to a kimi-coding endpoint ────────────────

type Body = {
    model: string;
    tools?: { function: { name: string; parameters: unknown } }[];
};

const bodies: Body[] = [];

const chunk = (delta: object, finish: string | null, usage?: object) =>
    `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "k3",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage === undefined ? {} : { usage }),
    })}\n\n`;

const endpoint = createServer((request, response) => {
    let data = "";

    request.on("data", (part) => (data += part));
    request.on("end", () => {
        bodies.push(JSON.parse(data) as Body);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
            chunk({ role: "assistant", content: "ok" }, null) +
                chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) +
                "data: [DONE]\n\n",
        );
    });
});

await new Promise<void>((done) => endpoint.listen(0, "127.0.0.2", done));
const port = (endpoint.address() as { port: number }).port;

const model = {
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 80000,
    maxTokens: 1000,
};

mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR!, "models.json"),
    JSON.stringify({
        providers: {
            "kimi-coding": {
                baseUrl: `http://127.0.0.2:${port}/coding/v1`,
                api: "openai-completions",
                apiKey: "x",
                models: [{ id: "k3", name: "Kimi K3", ...model }],
            },
            other: {
                baseUrl: `http://127.0.0.2:${port}/other/v1`,
                api: "openai-completions",
                apiKey: "x",
                models: [{ id: "plain", name: "Plain", ...model }],
            },
        },
    }),
);

const dataDir = join(root, "moonshot");

await oldProfile(dataDir);
const app = await PocketApp.open({
    dataDir,
    defaultCwd: work,
    supervised: false,
    log: () => {},
    home,
});

await app.setExtensionEnabled(owner(app), "design.ts", true);

after(async () => {
    await app.close();
    endpoint.close();
    cleanUp();
});

async function ask(provider: string, modelId: string): Promise<Body> {
    const { id } = await app.commands.createSession(owner(app), { cwd: work });

    await app.commands.configure(id, owner(app), {
        model: { provider, modelId },
        thinkingLevel: "off",
    });

    bodies.length = 0;

    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "hi",
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    return bodies.find((body) => body.tools !== undefined) ?? { model: "", tools: [] };
}

test("every tool sent to a kimi-coding model passes Moonshot's schema rules, and another provider is untouched", async () => {
    const kimi = await ask("kimi-coding", "k3");
    const tools = new Map(
        (kimi.tools ?? []).map((tool) => [tool.function.name, tool.function.parameters]),
    );

    assert.ok(tools.has("ui"), "the ui tool is offered");
    assert.ok(tools.has("team"), "the team tool is offered");
    assert.ok(tools.has("design_preview"), "the design_preview tool is offered");
    assert.deepEqual(problems(tools), []);
    assert.deepEqual((tools.get("ui") as { properties: { action: unknown } }).properties.action, {
        enum: ["show", "patch", "wait", "close", "a2ui"],
        type: "string",
    });

    const other = await ask("other", "plain");
    const rawUi = (other.tools ?? []).find((tool) => tool.function.name === "ui")?.function
        .parameters as { properties: { action: unknown } };

    assert.deepEqual(rawUi.properties.action, {
        enum: ["show", "patch", "wait", "close", "a2ui"],
    });
});

// The checker below restates walle's default-level rules independently of `moonshot-schema.ts`, so a mistake in
// the normalizer cannot hide behind the same rule in both places.
const ALLOWED_KEYWORDS = new Set([
    "type",
    "properties",
    "additionalProperties",
    "items",
    "enum",
    "required",
    "anyOf",
    "description",
    "title",
    "$defs",
    "$ref",
    "$id",
    "default",
    "maxLength",
    "minLength",
    "maximum",
    "minimum",
    "maxItems",
    "minItems",
    "pattern",
]);
const VALIDATION_KEYWORDS = new Set([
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
]);
const JSON_TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The problems walle reports at its default level, for every tool in the map. */
function problems(tools: Map<string, unknown>): string[] {
    const found: string[] = [];

    for (const [name, schema] of tools) {
        checkSchema(schema, name, found);
    }

    return found;
}

function checkSchema(value: unknown, path: string, found: string[]): void {
    if (!isRecord(value)) {
        found.push(`${path}: not an object schema`);

        return;
    }

    checkKeywords(value, path, found);
    checkRef(value, path, found);
    checkAnyOf(value, path, found);
    checkType(value, path, found);
    checkEnum(value, path, found);
    checkProperties(value, path, found);
    checkRequired(value, path, found);
    checkItems(value, path, found);
    checkAdditionalProperties(value, path, found);
    checkDefs(value, path, found);
}

function checkKeywords(schema: Record<string, unknown>, path: string, found: string[]): void {
    for (const key of Object.keys(schema)) {
        if (!ALLOWED_KEYWORDS.has(key)) {
            found.push(`${path}: unsupported keyword ${key}`);
        }
    }
}

function checkRef(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.$ref === undefined) {
        return;
    }

    if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#")) {
        found.push(`${path}: $ref is not local`);
    }
}

function checkAnyOf(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.anyOf === undefined) {
        return;
    }

    if (!Array.isArray(schema.anyOf) || schema.anyOf.length < 2) {
        found.push(`${path}: anyOf needs branches`);

        return;
    }

    if (Object.keys(schema).some((key) => VALIDATION_KEYWORDS.has(key))) {
        found.push(`${path}: validation keyword beside anyOf`);
    }

    schema.anyOf.forEach((branch, index) => {
        checkSchema(branch, `${path}.anyOf[${index}]`, found);
    });
}

function checkType(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.type === undefined) {
        return;
    }

    const types = typeof schema.type === "string" ? [schema.type] : schema.type;
    const valid =
        Array.isArray(types) &&
        types.length > 0 &&
        types.every((type) => typeof type === "string" && JSON_TYPES.has(type));

    if (!valid) {
        found.push(`${path}: bad type`);
    }
}

function checkEnum(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.enum === undefined) {
        return;
    }

    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
        found.push(`${path}: enum is empty`);

        return;
    }

    if (schema.type === undefined) {
        found.push(`${path}: type is not defined`);

        return;
    }

    if (Array.isArray(schema.type) && !isNullablePairWithEnum(schema.type)) {
        found.push(`${path}: type array with enum is not a null pair`);
    }
}

function isNullablePairWithEnum(types: unknown[]): boolean {
    if (types.length === 1) {
        return true;
    }

    return (
        types.length === 2 &&
        types.includes("null") &&
        types.some((type) => ["string", "number", "integer", "boolean"].includes(type as string))
    );
}

function checkProperties(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.properties === undefined) {
        return;
    }

    if (!isRecord(schema.properties)) {
        found.push(`${path}: properties is not an object`);

        return;
    }

    for (const [name, property] of Object.entries(schema.properties)) {
        checkSchema(property, `${path}.properties.${name}`, found);
    }
}

function checkRequired(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.required === undefined) {
        return;
    }

    const properties = isRecord(schema.properties) ? schema.properties : {};
    const valid =
        Array.isArray(schema.required) &&
        schema.required.every((name) => typeof name === "string" && name in properties);

    if (!valid) {
        found.push(`${path}: required name missing from properties`);
    }
}

function checkItems(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (schema.items === undefined) {
        return;
    }

    if (!isRecord(schema.items)) {
        found.push(`${path}: items must be an object`);

        return;
    }

    checkSchema(schema.items, `${path}.items`, found);
}

function checkAdditionalProperties(
    schema: Record<string, unknown>,
    path: string,
    found: string[],
): void {
    if (
        schema.additionalProperties === undefined ||
        typeof schema.additionalProperties === "boolean"
    ) {
        return;
    }

    checkSchema(schema.additionalProperties, `${path}.additionalProperties`, found);
}

function checkDefs(schema: Record<string, unknown>, path: string, found: string[]): void {
    if (!isRecord(schema.$defs)) {
        return;
    }

    for (const [name, definition] of Object.entries(schema.$defs)) {
        checkSchema(definition, `${path}.$defs.${name}`, found);
    }
}
