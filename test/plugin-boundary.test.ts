// One contract for Pi Pocket's own modules and people's: a shipped module's files work as a drop-in under a name of
// their own, and what each shipped module still takes from core outside that contract is written down, by name.
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import {
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ExtensionWebs } from "../src/server/extension-web.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

const server = fileURLToPath(new URL("../src/server/", import.meta.url));
const directory = join(server, "extensions");

// ─── The same files, as a drop-in ────────────────────────────────────────────

test("a copy of Session tags works as a drop-in: same routes, same people, same stored tags", async (t) => {
    const dataDir = join(root, "copied");
    const dropIns = join(dataDir, "extensions");

    // The module's files as they ship. Only the entry's name differs, as a shipped module's name is taken.
    mkdirSync(dropIns, { recursive: true });
    copyFileSync(join(directory, "session-tags.ts"), join(dropIns, "my-tags.ts"));
    cpSync(join(directory, "session-tags"), join(dropIns, "session-tags"), { recursive: true });
    // Under the shipped name it never loads, whatever the owner chose.
    copyFileSync(join(directory, "session-tags.ts"), join(dropIns, "session-tags.ts"));

    const app = await openApp(scriptedModel(), dataDir);
    const http = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    t.after(async () => {
        http.closeAllConnections();
        await new Promise<void>((done) => http.close(() => done()));
        await app.close();
    });

    const { port } = http.address() as { port: number };
    const session = await newSession(app);
    const tokens = {
        owner: app.config.ownerToken,
        guest: app.config.addUser("Gale", "guest").token,
        viewer: app.config.addUser("Vic", "viewer").token,
        invited: app.config.addUser("Sid", "guest", [String(session)]).token,
    };

    const call = async (who: keyof typeof tokens, module: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/x/${module}/tags`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${tokens[who]}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

        return {
            status: response.status,
            tags: ((await response.json()) as { tags?: unknown }).tags,
        };
    };

    const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
    const loads = (role: "owner" | "guest" | "viewer", sessions?: string[]) =>
        app.webs
            .clients({ role, ...(sessions === undefined ? {} : { sessions }) })
            .map((each) => each.module)
            .filter((module) => module.endsWith("-tags"));

    /** What the owner's tabs hear in `hello` of the two, and whether each is the app's own. */
    const origins = async () => {
        const { ui } = (await app.hello(owner(app))).server as unknown as {
            ui: { module: string; shipped?: unknown }[];
        };

        return ui
            .filter((each) => each.module.endsWith("-tags"))
            .map(({ module, shipped }) => [module, shipped]);
    };

    // The copy is off until the owner turns it on, and the name on disk that is taken stays the shipped module.
    const listed = app.loader.list();

    assert.equal(listed.find((module) => module.file === "my-tags.ts")?.enabled, false);
    assert.deepEqual(
        listed.filter((module) => module.file === "session-tags.ts").map((module) => module.source),
        ["built-in"],
    );
    assert.equal((await call("owner", "my-tags")).status, 404);

    await turn("session-tags.ts", true);
    assert.equal((await call("owner", "session-tags", { ids: [session], add: ["a"] })).status, 200);
    assert.deepEqual(await origins(), [["session-tags", true]]);

    // From the shipped module to the copy: the tags stay.
    await turn("session-tags.ts", false);
    await turn("my-tags.ts", true);
    assert.equal((await call("owner", "session-tags")).status, 404);
    assert.deepEqual((await call("owner", "my-tags")).tags, { [session]: ["a"] });

    // The same people, each with the same rights. Someone invited to one session gets nothing of it.
    assert.equal((await call("guest", "my-tags", { ids: [session], add: ["b"] })).status, 200);
    assert.deepEqual((await call("viewer", "my-tags")).tags, { [session]: ["a", "b"] });
    assert.equal((await call("viewer", "my-tags", { ids: [session], add: ["c"] })).status, 405);
    assert.equal((await call("invited", "my-tags")).status, 404);
    assert.deepEqual(await origins(), [["my-tags", undefined]]);
    assert.deepEqual(loads("owner"), ["my-tags"]);
    assert.deepEqual(loads("viewer"), ["my-tags"]);
    assert.deepEqual(loads("guest", [String(session)]), []);

    // And back.
    await turn("my-tags.ts", false);
    await turn("session-tags.ts", true);
    assert.deepEqual((await call("owner", "session-tags")).tags, { [session]: ["a", "b"] });
    assert.deepEqual(loads("guest", [String(session)]), [], "shipped is not enough by itself");
});

test("a module is the app's own by the folder it runs from, not by its name or what it declares", () => {
    const folder = join(root, "same-name");

    mkdirSync(join(folder, "session-tags"), { recursive: true });

    for (const name of ["index.js", "plugin.json"]) {
        copyFileSync(join(directory, "session-tags", name), join(folder, "session-tags", name));
    }

    const shipped = (from: string) => {
        const webs = new ExtensionWebs();
        const { part, web } = webs.stage("session-tags.ts", from, "Session tags");

        web.client("session-tags", { access: "view" });
        webs.commit(part, []);

        const [client] = webs.clients({ role: "owner" });

        webs.remove("session-tags.ts");

        return client?.shipped;
    };

    assert.equal(shipped(directory), true);
    assert.equal(shipped(folder), undefined);
});

// ─── What shipped modules still take from outside the contract ───────────────

const files = readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
);
const parse = (path: string) =>
    ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);

/** The members of `Host` in the public types: what a drop-in may use. */
function publicHost(): Set<string> {
    const types = parse(fileURLToPath(new URL("../types/pocket.d.ts", import.meta.url)));
    const host = types.statements.find(
        (each): each is ts.InterfaceDeclaration =>
            ts.isInterfaceDeclaration(each) && each.name.text === "Host",
    );

    assert.ok(host, "types/pocket.d.ts has Host");

    return new Set(host.members.map((member) => member.name?.getText() ?? ""));
}

/** `host`, under parentheses, casts, and `!`. */
function isHost(node: ts.Expression): boolean {
    let at = node;

    while (
        ts.isParenthesizedExpression(at) ||
        ts.isAsExpression(at) ||
        ts.isNonNullExpression(at) ||
        ts.isSatisfiesExpression(at)
    ) {
        at = at.expression;
    }

    return ts.isIdentifier(at) && at.text === "host";
}

/** What an import or a re-export loads at run time: nothing, when all of it is types. */
function loaded(node: ts.Node): string | undefined {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const names = ts.isImportDeclaration(node)
            ? node.importClause?.namedBindings
            : node.exportClause;
        const typeOnly = ts.isImportDeclaration(node)
            ? node.importClause?.isTypeOnly === true ||
              (node.importClause !== undefined &&
                  node.importClause.name === undefined &&
                  names !== undefined &&
                  ts.isNamedImports(names) &&
                  names.elements.length > 0 &&
                  names.elements.every((each) => each.isTypeOnly))
            : node.isTypeOnly;

        return !typeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
            ? node.moduleSpecifier.text
            : undefined;
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [address] = node.arguments;

        return address !== undefined && ts.isStringLiteralLike(address) ? address.text : undefined;
    }

    return undefined;
}

/**
 * What a module uses that a drop-in cannot: files of core or of another module (`goals.ts`, from `src/server/`), and
 * members of the host that the public types leave out (`host.goals`). Its own folder's server files count as its own.
 */
function outside(file: string, open: ReadonlySet<string>): string[] {
    const own = join(directory, file.replace(/\.ts$/, "")) + sep;
    const found = new Set<string>();
    const seen = new Set<string>();
    const next = [join(directory, file)];

    const look = (path: string) => {
        const visit = (node: ts.Node) => {
            const address = loaded(node);

            if (address !== undefined && /^\.\.?\//.test(address)) {
                const target = resolve(dirname(path), address);

                if (!target.startsWith(own)) {
                    found.add(relative(server, target).split(sep).join("/"));
                } else if (/\.(ts|js|mjs)$/.test(target) && existsSync(target)) {
                    next.push(target);
                }
            }

            const names =
                ts.isPropertyAccessExpression(node) && isHost(node.expression)
                    ? [node.name.text]
                    : ts.isVariableDeclaration(node) &&
                        ts.isObjectBindingPattern(node.name) &&
                        node.initializer !== undefined &&
                        isHost(node.initializer)
                      ? node.name.elements.map((each) => (each.propertyName ?? each.name).getText())
                      : [];

            for (const name of names) {
                if (!open.has(name)) {
                    found.add(`host.${name}`);
                }
            }

            ts.forEachChild(node, visit);
        };

        visit(parse(path));
    };

    for (let path = next.pop(); path !== undefined; path = next.pop()) {
        if (!seen.has(path) && statSync(path).isFile()) {
            seen.add(path);
            look(path);
        }
    }

    return [...found].sort();
}

test("what each shipped module takes from outside the public contract is as written down, and no more", () => {
    const written = JSON.parse(
        readFileSync(new URL("./plugin-boundary.json", import.meta.url), "utf8"),
    ) as Record<string, string[]>;
    const open = publicHost();
    const now = Object.fromEntries(
        files
            .sort()
            .map((file) => [file, outside(file, open)] as const)
            .filter(([, uses]) => uses.length > 0),
    );

    // Something more here is a new private use: ask for a public member instead. Something less is progress: take it
    // out of `plugin-boundary.json`, so that it does not come back.
    assert.deepEqual(now, written);
});
