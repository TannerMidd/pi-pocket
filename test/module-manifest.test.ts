// Beta 5 Track B1 (design §2.3): the module manifest. Each beta 4 example and both showcases derive a manifest equal to
// a reviewed golden file, or take the "no manifest" path. Code that asks for more than its manifest does not load. The
// card runs no code.
import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ExtensionWebs } from "../src/server/extension-web.ts";
import { wider } from "../src/server/module-edits.ts";
import { checkNpmArchive } from "../src/server/npm-package.ts";
import {
    buildOfPackage,
    checkManifestPart,
    declaredReads,
    findManifest,
    findPackageManifest,
    ManifestError,
    manifestAgentTools,
    manifestLines,
    manifestPowers,
    parseManifest,
    parseManifestText,
    readManifest,
    widerPowers,
} from "../src/server/module-manifest.ts";
import type { Staged } from "../src/server/staged-dropins.ts";
import { tar } from "./npm-tar.ts";

after(cleanUp);

const examples = fileURLToPath(new URL("../docs/examples/", import.meta.url));
const goldens = fileURLToPath(new URL("./fixtures/manifests/", import.meta.url));
/** The showcases' checkout: `PI_POCKET_SHOWCASES`, else the owner's. */
const showcases = process.env.PI_POCKET_SHOWCASES ?? "/Users/tannermiddleton/Code/pocket-malleable";

const golden = (name: string): unknown =>
    JSON.parse(readFileSync(join(goldens, `${name}.json`), "utf8"));

/** Each derived manifest is a valid manifest: an author can save it as `pocket.json`. */
function assertGolden(name: string, found: ReturnType<typeof findManifest>) {
    assert.deepEqual(JSON.parse(JSON.stringify(found)), golden(name), name);

    if (found.manifest !== undefined) {
        assert.doesNotThrow(() => parseManifest(found.manifest), name);
    }
}

test("each beta 4 example derives the manifest of its golden file", () => {
    const modules = readdirSync(examples, { recursive: true })
        .map(String)
        .filter((file) => file.endsWith(".ts"));

    assert.ok(modules.length >= 36);

    for (const file of modules) {
        const module = basename(file, ".ts");

        assertGolden(module, findManifest(module, dirname(join(examples, file))));
    }
});

test("both showcases derive the manifests of their golden files", (t) => {
    if (!existsSync(join(showcases, "wickshade-studio", "extensions"))) {
        t.skip(`no showcases at ${showcases}: set PI_POCKET_SHOWCASES`);

        return;
    }

    for (const [app, module] of [
        ["wickshade-studio", "wickshade-studio"],
        ["wickshade-studio", "wickshade-studio-shell"],
        ["data-lab", "data-lab"],
    ] as const) {
        assertGolden(module, findManifest(module, join(showcases, app, "extensions")));
    }

    assertGolden("data-lab-engine", findPackageManifest(join(showcases, "data-lab", "engine")));

    // No showcase table changes tier (design §2.1): 11 in Wickshade, 16 in Data Lab.
    const tiers = (module: string) =>
        manifestLines(findManifest(module, join(showcases, module, "extensions")))
            .filter((line) => line.startsWith("Table "))
            .map((line) => line.replace(/, version.*/, "").replace(" tier", ""));

    assert.deepEqual(tiers("wickshade-studio"), [
        ...["jobs", "renders", "sources", "runners", "testruns", "tests", "compares"].map(
            (name) => `Table ${name}: store`,
        ),
        "Table changes: store",
        "Table facts: store",
        "Table queue: records",
        "Table shots: records",
    ]);
    assert.deepEqual(tiers("data-lab"), [
        ...["trips", "commits", "calls", "datasets", "cells", "runs", "results", "comments"].map(
            (name) => `Table ${name}: store`,
        ),
        "Table pending: store",
        "Table facts: store",
        ...["sources", "activity", "spend", "runlog", "models", "usage"].map(
            (name) => `Table ${name}: records`,
        ),
    ]);
});

test("a module with a declaration made at run time takes the no-manifest path", () => {
    const directory = join(root, "no-manifest");

    mkdirSync(directory, { recursive: true });
    writeFileSync(
        join(directory, "late.ts"),
        'export default (_host, web) => web.client("late.js", { access: process.env.ACCESS });\n',
    );

    const found = findManifest("late", directory);

    assert.equal(found.origin, "none");
    assert.match(manifestLines(found)[0]!, /^No manifest: .*drawn as in beta 4/);
});

/** The design's Data Lab manifest (§2.3), with a pinned companion and a sidecar library. */
const dataLab = {
    name: "data-lab",
    app: "data-lab",
    api: 3,
    server: "data-lab.ts",
    browser: {
        entry: "data-lab/index.js",
        access: "view",
        editor: true,
        screens: ["core:sheet:model"],
        reads: { runlog: ["card", "ms"] },
    },
    agent: {
        entry: "data-lab/agent.ts",
        tools: ["sql", "add_cell"],
        uses: ["cap:sql-engine"],
        reads: {
            cells: { fields: ["kind", "source"], tools: ["add_cell"] },
            datasets: { fields: ["table"], knot: { field: "knot", capability: "read" } },
        },
    },
    data: {
        quotaMiB: 1024,
        tables: {
            cells: {
                version: 1,
                key: ["notebook", "id"],
                fields: { notebook: "str", id: "str", kind: "str", source: "str" },
            },
            datasets: { version: 1, fields: { table: "str", knot: "str" } },
            runlog: { version: 1, fields: { card: "str", ms: "int" }, live: "deltas" },
        },
        retired: ["activity", "spend"],
    },
    knots: {
        notebook: {
            liveHub: true,
            actions: { push: { inspector: true, danger: "Push the branch." } },
        },
    },
    requires: ["cap:sql-engine@1"],
    companions: {
        "data-lab-engine": `git+https://github.com/TannerMidd/data-lab-engine.git#${"a".repeat(40)}`,
    },
    build: {
        native: {
            duckdb: {
                minNapiVersion: 8,
                platforms: {
                    "darwin-arm64": {
                        package: "duckdb-darwin-arm64",
                        binary: "duckdb.node",
                        libraries: ["libduckdb.dylib"],
                    },
                },
            },
        },
    },
    pip: false,
} as const;

test("a manifest declares reads, retired tables and sidecar libraries, and a wrong one names its line", () => {
    const manifest = parseManifest(dataLab);
    const reads = declaredReads(manifest, "agent");

    assert.equal(reads.get("cells")?.rule, "owner-alone");
    assert.deepEqual(reads.get("cells")?.tools, ["add_cell"]);
    assert.equal(reads.get("datasets")?.rule, "per-row");
    assert.equal(declaredReads(manifest, "browser").get("runlog")?.rule, "owner-alone");

    const refused = (change: (copy: Record<string, any>) => void, message: RegExp) => {
        const copy = structuredClone(dataLab) as Record<string, any>;

        change(copy);

        const text = JSON.stringify(copy, null, 4);

        assert.throws(
            () => parseManifestText(text),
            (error: unknown) => error instanceof ManifestError && message.test(error.message),
        );
    };

    refused(
        (copy) => (copy.agent.reads.cells.fields = ["kind", "secret"]),
        /line \d+ \(agent\.reads\.cells\.fields\): secret is not a field of cells/,
    );
    refused(
        (copy) => (copy.agent.reads.activity = ["at"]),
        /agent\.reads\.activity\): activity is retired/,
    );
    refused((copy) => (copy.agent.reads.cells.tools = ["chart"]), /chart is not in agent\.tools/);
    refused(
        (copy) => (copy.browser.reads.runlog = { fields: ["ms"], tools: ["sql"] }),
        /browser\.reads\.runlog\.tools\): unknown key/,
    );
    refused((copy) => {
        copy.data.tables.old = { version: 1, fields: {} };
        copy.data.retired = ["old"];
    }, /\(data\.retired\): old is in data\.tables too/);
    refused(
        (copy) =>
            (copy.build.native.duckdb.platforms["darwin-arm64"].libraries = ["../libduckdb.dylib"]),
        /libraries\.0\): give library file names/,
    );
    refused(
        (copy) => (copy.companions["data-lab-engine"] = "git+https://github.com/x/y.git#main"),
        /give an exact source/,
    );
    refused((copy) => (copy.powers = true), /line \d+ \(powers\): unknown key/);
});

/** A module version's part, as the loader has it after the module's setup ran. */
function partOf(module: string, client: (web: any) => void) {
    const directory = join(root, `part-${module}`);

    mkdirSync(join(directory, module), { recursive: true });
    writeFileSync(join(directory, module, "index.js"), "export default () => {};\n");

    const webs = new ExtensionWebs();
    const { part, web } = webs.stage(`${module}.ts`, directory, module);

    client(web);

    return part;
}

test("code that asks for more than its manifest does not load, and the error names the line", () => {
    const manifest = parseManifest({
        name: "notes",
        api: 3,
        browser: { entry: "notes/index.js", access: "owner" },
        data: { tables: { notes: { version: 1, fields: { title: "str" } } }, retired: ["old"] },
    });
    const text = JSON.stringify(manifest, null, 4);
    const refused = (part: Parameters<typeof checkManifestPart>[1], message: RegExp) =>
        assert.throws(
            () => checkManifestPart(manifest, part, { text }),
            (error: unknown) =>
                error instanceof ManifestError &&
                message.test(error.message) &&
                error.message.startsWith("notes/pocket.json "),
        );

    // The same access loads; a wider one, or an access the manifest does not give, does not.
    checkManifestPart(
        manifest,
        partOf("notes", (web) => web.client("notes", { access: "owner" })),
    );
    refused(
        partOf("notes", (web) => web.client("notes", { access: "view" })),
        /^notes\/pocket\.json line \d+ \(browser\.access\): the code asks for more: its browser module loads for "view"/,
    );
    refused(
        partOf("notes", (web) => web.client("notes", { access: "owner", editor: true })),
        /\(browser\.editor\)/,
    );
    refused(
        partOf("notes", (web) => web.client("notes", { access: "owner", screens: true })),
        /\(browser\.screens\)/,
    );
    refused(
        partOf("notes", (web) => web.provide({ ping: () => "pong" })),
        /\(provides\): .*it provides notes/,
    );

    // A table: declared loads; undeclared, retired, or with row grants the manifest does not give, does not.
    const tables = (name: string, grants = false) => ({
        module: "notes",
        client: undefined,
        service: undefined,
        capability: undefined,
        depth: new Map(),
        records: [
            { reader: { name, versions: [], scope: "app" as const, grants: grants || undefined } },
        ],
    });

    checkManifestPart(manifest, tables("notes") as never);
    refused(tables("tasks") as never, /\(data\.tables\): .*the table tasks/);
    refused(tables("old") as never, /\(data\.retired\): .*old is retired/);
    refused(tables("notes", true) as never, /\(data\.tables\.notes\.share\)/);

    // The host keeps a retired name for its stored rows (`data-web.ts`): kept, not declared, so it loads.
    const kept = tables("old");

    checkManifestPart(manifest, {
        ...kept,
        records: [{ ...kept.records[0]!, retired: true as const }],
    } as never);
});

test("the loader reads the declared manifest: agent tools from the staged files, and a wrong manifest does not load", () => {
    const directory = join(root, "declared");
    const files = (manifest: unknown) =>
        new Map([
            ["notes.ts", Buffer.from("export default () => {};\n")],
            ["notes/pocket.json", Buffer.from(JSON.stringify(manifest))],
        ]);
    const staged = (manifest: unknown) => ({ files: files(manifest) }) as unknown as Staged;
    const source = { module: "notes", directory, file: "notes.ts" };
    const manifest = {
        name: "notes",
        api: 3,
        agent: { entry: "notes/agent.ts", tools: ["summarize", "tag"] },
    };

    mkdirSync(join(directory, "notes"), { recursive: true });
    // With no manifest: the beta 4 path, no tools.
    assert.equal(readManifest(source), undefined);
    assert.deepEqual(manifestAgentTools(source), []);
    // The staged change's manifest, not the live folder's.
    assert.deepEqual(manifestAgentTools({ ...source, staged: staged(manifest) }), [
        "notes__summarize",
        "notes__tag",
    ]);
    writeFileSync(join(directory, "notes", "pocket.json"), JSON.stringify(manifest));
    assert.deepEqual(readManifest(source), manifest);
    assert.throws(
        () => readManifest({ ...source, staged: staged({ ...manifest, name: "other" }) }),
        /notes\/pocket\.json .*\(name\): the module is notes/,
    );
});

test("the card is drawn from the manifest alone, and runs no code", () => {
    const directory = join(root, "card");
    const probe = join(directory, "ran.txt");

    mkdirSync(join(directory, "data-lab"), { recursive: true });
    // A module that writes a file when it is imported.
    writeFileSync(
        join(directory, "data-lab.ts"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(probe)}, "ran");\nexport default () => {};\n`,
    );
    writeFileSync(join(directory, "data-lab", "pocket.json"), JSON.stringify(dataLab, null, 4));

    const lines = manifestLines(findManifest("data-lab", directory));

    // The derived path reads the same code: it runs none of it either.
    manifestLines(findManifest("other", directory));
    writeFileSync(join(directory, "other.ts"), readFileSync(join(directory, "data-lab.ts")));
    manifestLines(findManifest("other", directory));

    assert.equal(existsSync(probe), false);
    assert.ok(lines.includes("Manifest: pocket.json."));
    assert.ok(
        lines.includes(
            "Browser: data-lab/index.js loads in the tabs of everyone who can view, with the rights of each person.",
        ),
    );
    // Editor access and screen access: 2 lines.
    assert.ok(lines.includes("Editor access: yes."));
    // A list of screens names them, and the access is to every screen (Neon N4).
    assert.ok(lines.includes("Screen access: every screen (it replaces core:sheet:model)."));
    assert.ok(
        lines.includes(
            "Agent reads cells (kind, source): only when the owner alone sees the session; tools add_cell.",
        ),
    );
    assert.ok(
        lines.includes("Agent reads datasets (table): each row by read on the knot in knot."),
    );
    assert.ok(lines.includes("Browser reads runlog (card, ms): only in the owner's tabs."));
    assert.ok(lines.includes("Table cells: store tier, version 1."));
    assert.ok(lines.includes("Table runlog: records tier, version 1."));
    assert.ok(lines.includes("Retired tables, rows kept: activity, spend."));
    assert.ok(lines.includes("Knot action notebook.push asks first: Push the branch."));
    assert.ok(
        lines.includes(
            "Native addon duckdb (darwin-arm64): duckdb.node from duckdb-darwin-arm64, with libduckdb.dylib.",
        ),
    );
});

test("an npm release's package.json#piPocket manifest is kept as <module>/pocket.json", async () => {
    const piPocket = {
        name: "scope",
        api: 2,
        browser: { entry: "scope/index.js", access: "owner" },
    };
    const pack = (files: Record<string, string> = {}) =>
        tar({
            "scope.ts": `export default (_, web) => { web.client("scope", { access: "owner" }); };`,
            "scope/index.js": "export default () => {};",
            ...files,
            "package.json": JSON.stringify({ name: "scope", version: "1.0.0", piPocket }),
        });
    const { entry, files } = await checkNpmArchive(pack());

    assert.equal(entry.module, "scope");
    assert.deepEqual(JSON.parse(files.get("scope/pocket.json")!.toString("utf8")), piPocket);
    assert.ok(Object.hasOwn(entry.files, "scope/pocket.json"));
    assert.deepEqual(findManifest("scope", files), { manifest: piPocket, origin: "pocket.json" });
    await assert.rejects(
        checkNpmArchive(pack({ "scope/pocket.json": JSON.stringify(piPocket) })),
        /Give the manifest once/,
    );
    await assert.rejects(
        checkNpmArchive(
            tar({
                "scope.ts": "export default () => {};",
                "package.json": JSON.stringify({
                    name: "scope",
                    version: "1.0.0",
                    piPocket: { ...piPocket, browser: { access: "everyone" } },
                }),
            }),
        ),
        /package\.json#piPocket \(browser\.access\)/,
    );
});

test("a native addon keeps its sidecar libraries in both manifest forms", () => {
    const duckdb = {
        package: "duckdb-darwin-arm64",
        binaryPath: "duckdb.node",
        libraries: ["libduckdb.dylib"],
    };

    // The beta 5 manifest, as the build reads it.
    assert.deepEqual(
        buildOfPackage(dataLab).nativeAddons?.duckdb?.platforms["darwin-arm64"],
        duckdb,
    );
    // The beta 4 piPocket.build, with libraries.
    const beta4 = {
        module: "probe",
        api: 2,
        build: {
            serverEntry: "src/server.ts",
            nativeAddons: { duckdb: { minNapiVersion: 8, platforms: { "darwin-arm64": duckdb } } },
        },
    };

    assert.deepEqual(buildOfPackage(beta4).nativeAddons?.duckdb?.platforms["darwin-arm64"], duckdb);
    assert.throws(
        () =>
            buildOfPackage({
                ...beta4,
                build: {
                    ...beta4.build,
                    nativeAddons: {
                        duckdb: {
                            minNapiVersion: 8,
                            platforms: {
                                "darwin-arm64": { ...duckdb, libraries: ["lib/x.dylib"] },
                            },
                        },
                    },
                },
            }),
        /libraries: give up to 8 library file names right beside the \.node/,
    );
});

test("the options of web.agentFacet ask for no more than the manifest declares (Astra 8)", () => {
    const manifest = parseManifest({
        name: "notes",
        api: 3,
        agent: { entry: "notes/agent.ts", uses: ["vault"] },
    });
    const part = (options: { services?: string[]; subagents?: boolean }) =>
        ({
            module: "notes",
            client: undefined,
            service: undefined,
            capability: undefined,
            records: [],
            depth: new Map([
                [
                    "agentFacets",
                    { facet: { entry: "notes/agent.ts", options: { services: [], ...options } } },
                ],
            ]),
        }) as never;

    checkManifestPart(manifest, part({ services: ["vault"] }));
    assert.throws(
        () => checkManifestPart(manifest, part({ services: ["vault", "secret-vault"] })),
        /\(agent\.uses\): .*secret-vault/,
    );
    assert.throws(
        () => checkManifestPart(manifest, part({ subagents: true })),
        /\(agent\.subagents\)/,
    );

    // A store quota above the default, with none in the manifest, asks for more too (Neon N4).
    const store = (quotaMiB: number) =>
        ({
            module: "notes",
            client: undefined,
            service: undefined,
            capability: undefined,
            records: [],
            depth: new Map([["owned-stores", { spec: { tables: [], quotaMiB } }]]),
        }) as never;

    checkManifestPart(manifest, store(256));
    assert.throws(() => checkManifestPart(manifest, store(300)), /\(data\.quotaMiB\)/);
});

test("wider() names a new service, subagents, a bigger quota and screen access (the 1 reach rule)", () => {
    const base = {
        routes: { "GET data": "owner" as const },
        page: false,
        pip: false,
        commands: [],
        extensions: [],
        tools: [],
        server: true,
        facet: { services: ["vault"] },
        quotaMiB: 10,
    };

    assert.deepEqual(wider(base, base), []);
    assert.deepEqual(
        wider(base, {
            ...base,
            routes: { "GET data": "view" },
            page: true,
            facet: { services: ["vault", "mail"], subagents: true },
            quotaMiB: 20,
            screens: true,
        }),
        [
            "full-account guests and viewers can call GET data",
            "chosen screen replacements can read search results, filenames, settings and form text, and navigate reviews",
            "it has pages for anyone with a link",
            "its agent entry uses the service mail",
            "its agent entry runs in subagents too",
            "its store may hold 20 MiB",
        ],
    );
    assert.deepEqual(wider(base, { ...base, quotaMiB: 5 }), []);
});

test("a manifest that asks for more powers is wider; the same or fewer is not (the check before an import)", () => {
    const powers = (manifest: object) =>
        manifestPowers({ manifest: parseManifest(manifest), origin: "pocket.json" });
    const base = {
        name: "notes",
        api: 3,
        browser: { entry: "notes/index.js", access: "steer" },
        data: { tables: { notes: { version: 1, fields: { title: "str" } } }, quotaMiB: 10 },
        knots: { board: { actions: { wipe: { danger: "Deletes it." } } } },
    };
    const approved = powers(base);

    assert.deepEqual(widerPowers(approved, approved), []);
    // Narrower: an owner-only browser part, a smaller quota.
    assert.deepEqual(
        widerPowers(
            approved,
            powers({
                ...base,
                browser: { entry: "notes/index.js" },
                data: { ...base.data, quotaMiB: 5 },
            }),
        ),
        [],
    );
    assert.deepEqual(
        widerPowers(
            approved,
            powers({
                ...base,
                browser: { entry: "notes/index.js", access: "view", editor: true },
                data: { ...base.data, quotaMiB: 20 },
                knots: { board: { actions: { wipe: {} } } },
                provides: ["notes"],
                pip: true,
            }),
        ),
        [
            "browser:view",
            "editor",
            "knot-action:board.wipe:unasked",
            "pip",
            "provides:notes",
            "quota:20",
        ],
    );
    // A manifest where there was none asks too.
    assert.notDeepEqual(widerPowers(["no manifest"], approved), []);
});
