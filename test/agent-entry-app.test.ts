// The agent entry of beta 5 in a whole app (design §2.5, Track D): `ctx.data` goes through the data engine's declared
// reads, with the lowest-role audience rule, and a staged trial can describe the listed agent tools with
// `pocket.toolCall` before any agent entry code runs.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { cleanUp, context, lastText, newSession, root, say, scriptedModel } from "./helpers.ts";
import { type DepthWorld, openWorld } from "./fixtures/depth-kit.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import type { StagedClient } from "../src/server/reload.ts";
import { beginStage } from "../src/server/staged-dropins.ts";

after(cleanUp);

const LOG = join(root, "agent-entry.log");
const lines = () =>
    existsSync(LOG)
        ? readFileSync(LOG, "utf8")
              .split("\n")
              .filter((line) => line !== "")
        : [];

/**
 * The server entry: 3 tables, a knot type, a route that writes, and (with `facet`) the agent entry. With `entries` false,
 * it starts no entry: the host starts the manifest's.
 */
const server = (facet: boolean, entries = true) => `
export default (_host: any, web: any) => {
    web.defineKnotType({
        name: "board",
        schemaVersion: 1,
        title: "Board",
        description: "A board of cards.",
        category: "content",
        summaryFields: { cards: "number" },
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: {},
        storage: { mode: "store" },
    });

    const tables: Record<string, any> = {};

    for (const name of ["notes", "shared", "cards"]) {
        tables[name] = web.data.table(name);
    }

    web.route("POST", "put/:table", (request: any) => tables[request.params.table].put(request, request.body));
    ${facet && entries ? 'web.agentFacet("./notes/agent.ts");' : ""}
    ${entries ? 'web.client("notes");' : ""}
};
`;

const manifest = (agent: boolean) =>
    JSON.stringify({
        name: "notes",
        api: 3,
        browser: { entry: "notes/index.js" },
        data: {
            tables: {
                notes: { version: 1, fields: { title: "str", secret: "str" } },
                shared: { version: 1, fields: { title: "str", secret: "str" }, share: "rows" },
                cards: { version: 1, fields: { board: "str", text: "str" } },
            },
        },
        ...(agent && {
            agent: {
                entry: "notes/agent.ts",
                tools: ["read", "other"],
                reads: {
                    notes: { fields: ["title"], tools: ["read"] },
                    shared: ["title"],
                    cards: { fields: ["text"], knot: { field: "board", capability: "read" } },
                },
            },
        }),
    });

/** The agent entry: each tool reads the table it is given. Its load leaves a line in the log. */
const FACET = `
import { appendFileSync } from "node:fs";

appendFileSync(${JSON.stringify(LOG)}, "agent entry imported\\n");

const reader = (ctx, name) => ({
    name,
    description: "Reads a table.",
    parameters: { type: "object", properties: { table: { type: "string" } } },
    async execute(args) {
        try {
            return { output: "rows " + JSON.stringify(await ctx.data.table(args.table).query({})) };
        } catch (error) {
            return { output: "refused " + error.message };
        }
    },
});

export default (ctx) => ({ tools: [reader(ctx, "read"), reader(ctx, "other")] });
`;

/** The browser entry: with `describe`, it describes the agent entry's tool as its own. */
const browser = (describe: boolean) =>
    describe
        ? `export default (pocket) => { pocket.toolCall({ tool: "notes__read", label: () => "Read notes" }); };\n`
        : "export default () => {};\n";

const files = (agent: boolean, entries = true) => ({
    "notes.ts": server(agent, entries),
    "notes/pocket.json": manifest(agent),
    "notes/index.js": browser(agent),
    ...(agent && { "notes/agent.ts": FACET }),
});

/** The scripted Pi: "READ <tool> <table>" calls `notes__<tool>` once. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const said = /READ (\w+) (\w+)$/.exec(text);

    if (role === "user" && said !== null) {
        return fauxAssistantMessage([fauxToolCall(`notes__${said[1]!}`, { table: said[2]! })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("done")]);
});

const FLAGS = ["agentFacets", "ownedStores", "recordsV2", "universalKnots"] as const;

/** What the tool `notes__<tool>` answered for `table`. */
async function read(world: DepthWorld, id: ConversationId, tool: string, table: string) {
    await say(world.app, id, `READ ${tool} ${table}`);

    const messages = (
        await (await world.app.harness.conversation(id, context))!.context(context)
    ).messages.filter((message) => message.role === "toolResult");

    return JSON.stringify(messages.at(-1)?.content);
}

async function until(check: () => boolean | Promise<boolean>, what: string) {
    const started = Date.now();

    while (!(await check())) {
        assert.ok(Date.now() - started < 30_000, `waited for ${what}: ${lines().join(" | ")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

test("ctx.data: declared tables for the listed tools, with the lowest role of everyone who sees the session", async () => {
    const world = await openWorld(FLAGS, model);

    try {
        await world.dropIn(files(true), "notes.ts");
        assert.equal(world.error("notes.ts"), undefined);

        const put = async (table: string, body: object) => {
            const answer = await world.call(`x/notes/put/${table}`, { body });

            assert.equal(answer.status, 200, answer.text);
        };

        const board = async (name: string) => {
            const made = await world.call<{ id: string }>("knots", {
                body: { type: "notes.board", name },
            });

            assert.equal(made.status, 201, made.text);

            return made.body.id;
        };

        await put("notes", { id: "n1", title: "One", secret: "hidden" });
        await put("shared", { title: "Private to the owner", secret: "hidden" });

        const open = await board("Open");
        const closed = await board("Closed");

        await put("cards", { board: open, text: "in open" });
        await put("cards", { board: closed, text: "in closed" });

        const id = await newSession(world.app);

        await until(
            async () =>
                (await read(world, id, "read", "notes")).includes('{\\"title\\":\\"One\\"}'),
            "the agent entry's tool",
        );
        assert.doesNotMatch(await read(world, id, "read", "notes"), /hidden/);
        // A tool outside the table's allowlist is refused.
        assert.match(
            await read(world, id, "other", "notes"),
            /refused The tool other may not read notes/,
        );
        assert.match(await read(world, id, "read", "shared"), /Private to the owner/);
        assert.match(await read(world, id, "read", "cards"), /in open.*in closed/);

        // A viewer sees the session now, with a role on the open board only.
        const vic = world.person("Vic", "viewer");
        const grant = await world.call(`knots/${open}/grants`, {
            method: "PUT",
            body: { userId: vic, role: "viewer" },
        });

        assert.equal(grant.status, 200, grant.text);
        // No row grants: refused, also for a declared table.
        assert.match(
            await read(world, id, "read", "notes"),
            /refused .*only when the owner alone sees the session/,
        );
        // `share: "rows"`: each row for the lowest role; the owner's private row does not come back.
        assert.match(await read(world, id, "read", "shared"), /rows \{\\"rows\\":\[\]\}/);
        // A knot rule: only the rows on a knot that everyone who sees the session may read.
        const cards = await read(world, id, "read", "cards");

        assert.match(cards, /in open/);
        assert.doesNotMatch(cards, /in closed/);
    } finally {
        await world.close();
    }
});

test("a staged trial describes a listed agent tool with pocket.toolCall before the agent entry runs", async () => {
    const world = await openWorld(FLAGS, model);
    const chromium = findBrowser();
    let browsers: Browsers | undefined;
    let http: Server | undefined;

    writeFileSync(LOG, "");

    try {
        await world.dropIn(files(false), "notes.ts");
        assert.equal(world.error("notes.ts"), undefined);

        /** The browser's own trial of a staged version (`checkCandidate`), in the owner's real tab. */
        let tryInTab: ((client: StagedClient, tools: string[]) => Promise<string>) | undefined;

        if (chromium !== undefined) {
            http = createServer(
                createHandler({ app: world.app, listen: {}, restart: () => {} } as never),
            );
            await new Promise<void>((done) => http!.listen(0, "127.0.0.1", done));

            const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

            browsers = new Browsers({
                dataDir: mkdtempSync(join(root, "agent-entry-ui-")),
                load: async () => undefined,
                save: () => {},
            });

            const page = await browsers.open(1);

            await page.navigate(
                `${base}/login?token=${encodeURIComponent(world.app.config.ownerToken)}`,
            );
            tryInTab = async (client, tools) =>
                page.evaluate(`
                    const { checkCandidate } = await import("/extension-ui.js");
                    const entry = ${JSON.stringify({ module: "notes", url: client.url, title: client.title, tools, preferences: false })};
                    const said = await checkCandidate(entry, { signal: new AbortController().signal, here: () => true });
                    return JSON.stringify(said);
                `);
        }

        const folder = beginStage(realpathSync.native(world.folder), "notes.ts").folder;

        for (const [path, text] of Object.entries(files(true))) {
            mkdirSync(dirname(join(folder, path)), { recursive: true });
            writeFileSync(join(folder, path), text);
        }

        let tried:
            { tools: string[]; lines: string[]; outcome?: string; without?: string } | undefined;

        // The new agent entry and its tools reach further: this is the version that the owner's card approved.
        await world.app.loader.applyStaged("notes.ts", {
            approved: true,
            still: () => {},
            attempt: async (client) => {
                tried = { tools: [...client.tools], lines: lines() };

                if (tryInTab !== undefined) {
                    // Without the listed name, the same browser part is refused.
                    tried.without = await tryInTab(
                        client,
                        client.tools.filter((name) => name !== "notes__read"),
                    );
                    tried.outcome = await tryInTab(client, client.tools);
                }
            },
        });

        assert.ok(tried, "the trial ran");
        assert.deepEqual(tried.tools.filter((name) => name.startsWith("notes__")).sort(), [
            "notes__other",
            "notes__read",
        ]);
        assert.deepEqual(tried.lines, [], "no agent entry code ran before the trial");

        if (tryInTab !== undefined) {
            assert.match(tried.without ?? "", /"outcome":"registration"/);
            assert.match(tried.outcome ?? "", /"outcome":"prepared"/);
        }

        // Once live, the agent entry loads and serves its tool.
        assert.ok(lines().includes("agent entry imported"));

        const id = await newSession(world.app);

        await until(
            async () => (await read(world, id, "read", "notes")).includes("rows"),
            "the agent entry's tool",
        );
    } finally {
        await browsers?.closeAll({ final: true });
        http?.closeAllConnections();
        http?.close();
        await world.close();
    }
});

test("the host starts the manifest's browser and agent entries, with no web.client or web.agentFacet", async () => {
    const world = await openWorld(FLAGS, model);

    try {
        await world.dropIn(files(true, false), "notes.ts");
        assert.equal(world.error("notes.ts"), undefined);

        const part = world.app.webs.live("notes.ts")!;

        assert.equal(part.client?.name, "notes");
        assert.equal(part.client?.access, "owner");
        assert.equal(
            (
                await world.call(`x/notes/put/notes`, {
                    body: { id: "n1", title: "One", secret: "s" },
                })
            ).status,
            200,
        );

        // The agent entry runs, from the manifest alone.
        const id = await newSession(world.app);

        await until(
            async () =>
                (await read(world, id, "read", "notes")).includes('{\\"title\\":\\"One\\"}'),
            "the agent entry's tool",
        );

        // The code starts them too: the same entries, once, and the module loads.
        await world.dropIn(files(true, true));
        await world.enable("notes.ts", false);
        await world.enable("notes.ts", true);
        assert.equal(world.error("notes.ts"), undefined);
        assert.equal(world.app.webs.live("notes.ts")!.client?.name, "notes");
    } finally {
        await world.close();
    }
});
