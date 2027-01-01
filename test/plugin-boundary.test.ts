// One contract for Pi Pocket's own modules and people's: a shipped module's files work as a drop-in under a name of
// their own. Neither server nor browser modules can import private helpers, even indirectly.
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import {
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { isBuiltin } from "node:module";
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

// ─── All shipped modules, not just the files imported by today's default profile ───────────────

const api = join(server, "api");
const publicTypes = fileURLToPath(new URL("../types/pocket.d.ts", import.meta.url));
const rootHtml = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(rootHtml)![1]!) as {
    imports: Record<string, string>;
};

/** The members of the published Host. No second, internal contract. */
function publicHost(): Set<string> {
    const types = ts.createSourceFile(
        publicTypes,
        readFileSync(publicTypes, "utf8"),
        ts.ScriptTarget.Latest,
    );
    const host = types.statements.find(
        (node): node is ts.InterfaceDeclaration =>
            ts.isInterfaceDeclaration(node) && node.name.text === "Host",
    );

    assert.ok(host);

    return new Set(host.members.map((member) => member.name!.getText(types)));
}

test("a drop-in receives the published Host with no extra own or inherited core members", async () => {
    const data = join(root, "real-host");
    const extensions = join(data, "extensions");

    mkdirSync(extensions, { recursive: true });
    writeFileSync(
        join(extensions, "measure.ts"),
        `
export default (host, web) => {
    web.provide({
        keys: Reflect.ownKeys(host).sort(),
        plain: Object.getPrototypeOf(host) === Object.prototype || Object.getPrototypeOf(host) === null,
        approvals: Reflect.ownKeys(host.approvals).sort(),
    });
};`,
    );
    const app = await openApp(scriptedModel(), data);

    try {
        await app.setExtensionEnabled(owner(app), "measure.ts", true);
        assert.deepEqual(app.webs.serviceOf("measure"), {
            keys: [...publicHost()].sort(),
            plain: true,
            approvals: ["limit", "request", "waits"],
        });
    } finally {
        await app.close();
    }
});

test("a drop-in can check the current audience, not just who sent the last message", async (t) => {
    const data = join(root, "audience");
    const folder = join(data, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "audience.ts"),
        "export default (host, web) => { web.provide({ check: host.ownerOnlySession }); };",
    );

    const app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "audience.ts", true);

    const { check } = app.webs.serviceOf("audience") as { check(id: number): boolean };
    const first = await newSession(app);
    const second = await newSession(app);
    const { user } = app.config.addUser("Reader", "viewer", [String(first)]);

    assert.equal(check(Number.MAX_SAFE_INTEGER), false);
    assert.equal(check(first), false);
    assert.equal(check(second), true);
    app.config.updateUser(user.id, { role: "guest", sessions: [String(second)] });
    assert.equal(check(first), true);
    assert.equal(check(second), false);
    app.config.removeUser(user.id);
    assert.equal(check(second), true);
    await app.commands.updateSession(second, owner(app), { archived: true });
    await app.sessionCleanup.remove(owner(app).id, [second]);
    assert.equal(check(second), false);
});

/** A program with local bindings only. A string parameter named host is not the module's Host. */
function sources(paths: string[]) {
    return ts.createProgram(paths, {
        noLib: true,
        noResolve: true,
        allowJs: true,
        types: [],
        target: ts.ScriptTarget.Latest,
    });
}

/** Follow a rename of the module parameter, but not a different variable that happens to have the name host. */
function hostValue(
    node: ts.Expression,
    checker: ts.TypeChecker,
    seen = new Set<ts.Node>(),
): boolean {
    if (seen.has(node)) {
        return false;
    }

    seen.add(node);

    if (
        ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isSatisfiesExpression(node)
    ) {
        return hostValue(node.expression, checker, seen);
    }

    if (!ts.isIdentifier(node)) {
        return false;
    }

    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;

    if (!declaration) {
        return false;
    }

    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
        return hostValue(declaration.initializer, checker, seen);
    }

    if (!ts.isParameter(declaration)) {
        return false;
    }

    const fn = declaration.parent;
    const first =
        ts.isFunctionDeclaration(fn) &&
        dirname(fn.getSourceFile().fileName) === directory &&
        fn.parameters[0] === declaration &&
        fn.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);

    // A value returned by a Host method (or an options object with a host field) is not a Host.
    const type = declaration.type?.getText() ?? "";

    return Boolean(
        first ||
        /^(?:(?:Pick|Readonly|Partial|Omit)<)?(?:PocketHost|Host)(?:$|[,>]|\s*\|)/.test(type),
    );
}

function imported(node: ts.Node): ts.Expression | undefined {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        return node.moduleSpecifier;
    }

    if (ts.isExternalModuleReference(node)) {
        return node.expression;
    }

    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        return node.argument.literal;
    }

    if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
        return node.arguments[0];
    }
}

/** Server workers can load a separately installed npm engine from its package folder, not a computed core path. */
function installedPackage(expr: ts.Expression, checker: ts.TypeChecker): boolean {
    if (
        !ts.isPropertyAccessExpression(expr) ||
        expr.name.text !== "href" ||
        !ts.isCallExpression(expr.expression) ||
        expr.expression.expression.getText() !== "pathToFileURL"
    ) {
        return false;
    }

    const address = expr.expression.arguments[0];
    const variable = address && checker.getSymbolAtLocation(address)?.valueDeclaration;
    const init = variable && ts.isVariableDeclaration(variable) && variable.initializer;

    if (!init || !ts.isCallExpression(init) || init.expression.getText() !== "join") {
        return false;
    }

    const parts = init.arguments.slice(1);

    return (
        parts.length > 2 &&
        parts[0]?.getText() === '"node_modules"' &&
        parts.every(
            (part) =>
                ts.isStringLiteralLike(part) && /^[@a-zA-Z0-9_][@a-zA-Z0-9._-]*$/.test(part.text),
        )
    );
}

/** Report imports, including type-only, lazy and CommonJS imports, in every file, even an unused helper. */
function outside(
    source: ts.SourceFile,
    program: ts.Program,
    own: string,
    open: ReadonlySet<string>,
): string[] {
    const checker = program.getTypeChecker();
    const found = new Set<string>();
    const browser = /\.m?js$/.test(source.fileName);

    const inspect = (expr: ts.Expression) => {
        if (!ts.isStringLiteralLike(expr)) {
            if (browser || !installedPackage(expr, checker)) {
                found.add(`computed import: ${expr.getText()}`);
            }

            return;
        }

        const spec = expr.text;

        if (/^\.{1,2}\//.test(spec)) {
            const target = resolve(dirname(source.fileName), spec.split(/[?#]/)[0]!);

            if (
                spec.includes("%") ||
                !target.startsWith(own + sep) ||
                !existsSync(target) ||
                !realpathSync(target).startsWith(realpathSync(own) + sep)
            ) {
                found.add(spec);
            }

            return;
        }

        // A file ending in mjs can also be a Node worker, not a browser entry.
        if (spec.startsWith("node:") && isBuiltin(spec)) {
            return;
        }

        if (browser) {
            if (
                !Object.hasOwn(map.imports, spec) ||
                !map.imports[spec]!.startsWith("/vendor/") ||
                !/^[a-z][a-z0-9/-]*$/.test(spec)
            ) {
                found.add(spec);
            }

            return;
        }

        if (spec === "pi-pocket") {
            return;
        }

        if (spec.startsWith("pi-pocket/")) {
            const name = /^pi-pocket\/api\/([a-z][a-z0-9-]*)$/.exec(spec)?.[1];

            if (!name || !existsSync(join(api, name + ".ts"))) {
                found.add(spec);
            }

            return;
        }

        if (!/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9_][a-z0-9._-]*)*$/i.test(spec)) {
            found.add(spec);
        }
    };

    const visit = (node: ts.Node) => {
        const expr = imported(node);

        if (expr) {
            inspect(expr);
        }

        if (!browser) {
            const member = (key: string) => {
                if (!open.has(key)) {
                    found.add(`host.${key}`);
                }
            };

            if (ts.isPropertyAccessExpression(node) && hostValue(node.expression, checker)) {
                member(node.name.text);
            }

            if (ts.isElementAccessExpression(node) && hostValue(node.expression, checker)) {
                const arg = node.argumentExpression;

                member(ts.isStringLiteralLike(arg) ? arg.text : `[${arg.getText()}]`);
            }

            if (
                ts.isVariableDeclaration(node) &&
                ts.isObjectBindingPattern(node.name) &&
                node.initializer &&
                hostValue(node.initializer, checker)
            ) {
                for (const part of node.name.elements) {
                    const key = part.propertyName ?? part.name;

                    if (!part.dotDotDotToken) {
                        member(ts.isStringLiteralLike(key) ? key.text : key.getText());
                    }
                }
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(source);

    return [...found].sort();
}

function code(folder: string): string[] {
    return readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.[cm]?[jt]s$/.test(file) && !file.endsWith(".test.ts"))
        .map((file) => join(folder, file));
}

test("the public boundary catches escaped paths, aliases, types, helpers and browser imports, not strings named host", () => {
    const folder = join(root, "boundary");
    const own = join(folder, "copy");

    mkdirSync(own, { recursive: true });
    const fixture = {
        "helper.ts": `import type { Host } from "pi-pocket";
        export type { Private } from "../../private.ts";
        export default function setup(agent: Host) {
            const h = agent; const { hidden: local } = h;
            h["other"]; h.notice(); (h as Host).private;
            ((host: string) => host.replace("", ""))("example");
            let host = "domain"; host.endsWith(".local");
            ((row: ReturnType<Host["modelInfo"]>) => row.name)({});
            ((settings: { provider: Host, timeout: number }) => settings.timeout)({});
            return import("pi-pocket/api/../config");
        }`,
        "client.js": 'import "/store.js"; export * from "./lazy.mjs";',
        "lazy.mjs": 'import("../other.js"); import(userInput);',
        "worker.cjs": 'require("../other.cjs");',
    };
    const paths = Object.entries(fixture).map(([file, text]) => {
        const path = join(own, file);

        writeFileSync(path, text);

        return path;
    });
    const program = sources(paths);
    const open = publicHost();
    const problems = paths.map((path) => outside(program.getSourceFile(path)!, program, own, open));

    assert.deepEqual(problems, [
        [
            "../../private.ts",
            "host.hidden",
            "host.other",
            "host.private",
            "pi-pocket/api/../config",
        ],
        ["/store.js"],
        ["../other.js", "computed import: userInput"],
        ["../other.cjs"],
    ]);
});

test("all bundled modules, helpers, public utilities and browser files stay inside the supported contract", () => {
    const paths = [...code(directory), ...code(api)];
    const program = sources(paths);
    const open = publicHost();
    const violations: Record<string, string[]> = {};

    for (const path of paths) {
        const relativePath = relative(directory, path);
        const own = path.startsWith(api + sep)
            ? api
            : join(directory, relativePath.split(sep)[0]!.replace(/\.[cm]?[jt]s$/, ""));
        const name = relative(server, path).split(sep).join("/");
        // The test kit, `pi-pocket/testing`, runs the whole app for a module's tests (`src/server/testing/`). It is not
        // a module-facing API: a shared module cannot import it (the gallery and npm checks allow only
        // `pi-pocket/api/*` and `pi-pocket/store`).
        const problems = outside(program.getSourceFile(path)!, program, own, open).filter(
            (problem) => !(name === "api/testing-entry.ts" && problem.startsWith("../testing/")),
        );

        if (problems.length) {
            violations[name] = problems;
        }
    }

    assert.deepEqual(violations, {});
});
