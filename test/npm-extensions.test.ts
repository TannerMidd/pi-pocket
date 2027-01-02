// Public npm is never contacted. Pack the two publishers' real sources locally and stand in for registry.npmjs.org.
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { tar } from "./npm-tar.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { writeRunning } from "../src/launcher/desktop.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import { checkNpmArchive, npmPackage, packageSpec } from "../src/server/npm-package.ts";
import type { NpmPreview } from "../src/server/npm-extensions.ts";
import type { RecordSnapshot } from "../types/pocket.d.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const marker = join(root, "ran");
const file = (name: string) => join(dropIns, name);
const registry = new Map<string, Buffer>();
const url = "https://registry.npmjs.org";
const orchard = "@orchard/table";
const terrace = "@terrace/chart";

function publish(name: string, version: string, bytes: Buffer) {
    const tarball = `${url}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const metadata = Buffer.from(JSON.stringify({ name, version, dist: { tarball, integrity } }));
    const path = `${url}/${name.replace("/", "%2f")}`;

    registry.set(`${path}/${version}`, metadata);
    registry.set(`${path}/latest`, metadata);
    registry.set(tarball, bytes);

    return tarball;
}

function example(which: "table" | "chart", version = "1.0.0", extra = "") {
    const folder = join("docs", "extensions", "npm", which);
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    const files: Record<string, string> = {};

    // Keep the original server-only, named service lifecycle separate from the capability examples.
    const contract =
        which === "table"
            ? manifest.piPocket.contract
            : manifest.piPocket.requires[orchard].contract;

    contract.name = "fruit-table";
    delete contract.capability;
    manifest.files = manifest.files.filter((path: string) => !path.endsWith(".js"));

    for (const path of manifest.files) {
        const code = readFileSync(join(folder, path), "utf8")
            .replace(/^ +web\.client\(.*$/m, "")
            .replace('web.provide(table, { capability: "fruit-table" })', "web.provide(table)")
            .replace('"cap:fruit-table"', '"fruit-table"');

        files[path] = code + (path.endsWith(".d.ts") ? "" : extra);
    }

    const script = `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}', 'script')"`;

    files["package.json"] = JSON.stringify({
        ...manifest,
        version,
        scripts: { preinstall: script, prepare: script, postinstall: script },
    });

    return publish(manifest.name, version, tar(files));
}

async function fetchPackage(address: string) {
    const bytes = registry.get(address);

    assert.ok(bytes, address);

    return new Response(new Uint8Array(bytes));
}

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" && /npm (\{.*\})$/.exec(text)?.[1];

    return args
        ? fauxAssistantMessage(
              [fauxToolCall("apply_customization", { kind: "npm", ...JSON.parse(args) })],
              { stopReason: "toolUse" },
          )
        : fauxAssistantMessage([fauxText(text)]);
});
let app: App;
let server: Server;
let base: string;

before(async () => {
    app = await openApp(model, data);
    app.gallery.fetch = fetchPackage;
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    writeRunning(data, { pid: process.pid, url: base, desktop: false, version: 1 });
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

async function request(path: string, body?: unknown, token = app.config.ownerToken) {
    const response = await fetch(`${base}/api/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

    return {
        status: response.status,
        body: (await response.json()) as NpmPreview & { result?: string; error?: string },
    };
}

const npm = (action: string, spec: string, digest?: string) =>
    request("extensions/npm", { action, spec, digest });

function publishPeer(
    name: string,
    module: string,
    options: { version?: string; contract?: string; requires?: Record<string, unknown> } = {},
) {
    const { version = "1.0.0", requires, contract } = options;

    publish(
        name,
        version,
        tar({
            "package.json": JSON.stringify({
                name,
                version,
                ...(contract && { exports: { "./contract": { types: "./contract.d.ts" } } }),
                piPocket: {
                    module,
                    api: 2,
                    requires,
                    ...(contract && { contract: { name: module, version: contract } }),
                },
            }),
            ...(contract && { "contract.d.ts": "export interface Service { count(): number }" }),
            [`${module}.ts`]: "export default (_, web) => { web.provide({ count: () => 1 }); };",
        }),
    );
}

const good = async (reply: ReturnType<typeof request>) => {
    const { status, body } = await reply;

    assert.equal(status, 200, JSON.stringify(body));

    return body;
};

async function cli(...argv: string[]) {
    const child = spawn(process.execPath, ["bin/pi-pocket.js", "plugin", ...argv], {
        env: { ...process.env, PI_POCKET_DIR: data },
    });
    let output = "";

    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdin.end("yes\n");
    const code = await new Promise((done) => child.on("close", done));

    assert.ok(!output.includes(app.config.ownerToken));

    return { output, code };
}

test("only registry packages; integrity, archive and API checks precede execution", async () => {
    for (const invalid of [
        "file:a",
        "git+ssh://example",
        "--registry",
        "../folder",
        "@scope/name@^2",
        "https://example.com",
        "@scope/pkg/else",
    ]) {
        assert.throws(() => packageSpec(invalid));
    }

    const spec = packageSpec("npm:probe");
    const check = () => npmPackage(fetchPackage, spec);
    const files = {
        "package.json": JSON.stringify({
            name: "probe",
            version: "1.0.0",
            piPocket: { module: "probe", api: 2 },
        }),
        "probe.ts": "export default () => {};",
    };

    publish("probe", "1.0.0", tar(files, "2"));
    await assert.rejects(check(), /regular files/);
    publish("probe", "1.0.0", tar({ ...files, "../other.ts": "" }));
    await assert.rejects(check(), /regular files/);
    publish("probe", "1.0.0", tar({ ...files, "other.ts": "" }));
    await assert.rejects(check(), /Cannot install/);
    publish("probe", "1.0.0", tar({ ...files, "probe.ts": "export const pocketApi = 88;" }));
    await assert.rejects(check(), /another pocketApi/);
    const manifest = JSON.parse(files["package.json"]);

    for (const library of ["pi-pocket", "missing-library"]) {
        const metadata = { ...manifest, peerDependencies: { [library]: "*" } };

        publish("probe", "1.0.0", tar({ ...files, "package.json": JSON.stringify(metadata) }));

        if (library === "pi-pocket") {
            assert.match((await check()).provided[0]!, /Library: pi-pocket/);
        } else {
            await assert.rejects(check(), /does not supply the library missing-library/);
        }
    }

    publish("probe", "1.0.0", tar({ ...files, "probe.ts": 'import "@orchard/table/private";' }));
    await assert.rejects(check(), /outside its drop-in/);
    const address = publish("probe", "1.0.0", tar(files));

    registry.set(address, tar({ ...files, "probe.ts": "throw Error()" }));
    await assert.rejects(check(), /integrity/);
});

test("only npm browser scripts can use the rest of the 2 MiB installed-file budget", async () => {
    const server = `export default (_, web) => { web.client('probe'); };`;
    const files = {
        "package.json": JSON.stringify({
            name: "probe",
            version: "1.0.0",
            piPocket: { module: "probe", api: 2 },
        }),
        "probe.ts": server,
        "probe/index.js": `import './math.mjs'; export default () => {};`,
    };
    const pack = (script: string, extra = {}) =>
        checkNpmArchive(tar({ "probe/math.mjs": script, ...files, ...extra }));
    const remaining = 2 * 1024 * 1024 - Buffer.byteLength(server + files["probe/index.js"]);
    const script = `export default 1;`.padEnd(remaining);

    // Boundary arithmetic is independent of tar order and uses bytes, not character counts.
    await pack(script);
    await assert.rejects(pack(script + " "), /2097153 bytes.*2097152 bytes/);
    const available = 2 * 1024 * 1024 - Buffer.byteLength(server);

    await assert.rejects(
        pack(script.padEnd(2 * 1024 * 1024 + 1)),
        new RegExp(`${available} bytes remain`),
    );
    await assert.rejects(pack(script, { "probe/style.css": "é" }), /2097154 bytes/);
    await assert.rejects(pack(script, { "probe.ts": " ".repeat(512 * 1024 + 1) }), /524288 bytes/);
    const large = " ".repeat(512 * 1024);

    await assert.rejects(pack(large + `import 'not-in-the-import-map';`), /outside its drop-in/);
    await assert.rejects(pack(large + "//\u202e"), /direction controls/);
    await pack(large + `/* from './absent.js' */ if (!1) require('./node.js');`);
    await assert.rejects(
        pack(large + `if (typeof require === 'function') require('./node.js');`),
        /browser require\(\).*ESM/,
    );
    await assert.rejects(pack(large + `if (false) require(name);`), /browser require/);
    await assert.rejects(
        pack(large + `export * from /* local */ './absent.js';`),
        /not one of its own files/,
    );
    await assert.rejects(
        pack(large + `export default 1;`, {
            "probe.ts": `import type { Web } from 'pi-pocket'; import './probe/bridge.ts'; ${server}`,
            "probe/bridge.ts": `export * from './relay.js';`,
            "probe/relay.js": `export const load = () => import(/* lazy */ './math.mjs');`,
        }),
        /imported by the server/,
    );

    for (const setup of ["", "new web.client('probe')", "web[client]('probe')"]) {
        await assert.rejects(
            pack(large + "//", { "probe.ts": `export default (_, web) => { ${setup} };` }),
            /web.client/,
        );
    }

    await assert.rejects(
        pack(large + "//", { "probe.ts": `import './probe/index.js'; ${server}` }),
        /imported by the server/,
    );
    const assets = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`probe/${i}.css`, ""]));

    await assert.rejects(pack("", assets), /at most 50 files/);
    await assert.rejects(checkNpmArchive(Buffer.alloc(4 * 1024 * 1024 + 1)), /archive exceeds/);
    await assert.rejects(
        checkNpmArchive(gzipSync(Buffer.alloc(4 * 1024 * 1024 + 1))),
        /expanded npm archive exceeds/,
    );
});

test("CLI and conversation share verified releases, consent and the live table/chart lifecycle", async () => {
    const id = await newSession(app);
    const guest = app.config.addUser("Guest", "guest").token;

    example("table");
    example("chart");
    const missing = await npm("install", terrace);

    assert.equal(missing.status, 409);
    assert.match(missing.body.error!, /@orchard\/table \^1.0.0: not installed/);
    assert.equal(
        (await request("extensions/npm", { action: "install", spec: orchard }, guest)).status,
        403,
    );
    const pipe = await cli("install", orchard);

    assert.notEqual(pipe.code, 0);
    assert.match(pipe.output, /interactive terminal/);
    assert.ok(!existsSync(file("fruit-table.ts")) && !existsSync(marker));
    const table = await good(npm("install", orchard));

    example(
        "table",
        "1.0.0",
        `\nimport { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "unapproved");`,
    );
    assert.equal((await npm("install", orchard, table.digest)).status, 409);
    assert.ok(!existsSync(marker));
    example("table");
    await good(npm("install", orchard, table.digest));
    assert.equal(app.webs.provider("fruit-table"), "fruit-table");
    assert.equal(app.webs.provider("cap:fruit-table"), undefined);
    const rows = `x/fruit-table/rows/${id}`;
    const chart = `x/fruit-chart/chart/${id}`;

    await good(request(rows, { fruit: "plum" }));
    await good(request(rows, { fruit: "plum" }));

    const card = async (action: string) => {
        await good(
            request(`c/${id}/submit`, {
                text: `npm ${JSON.stringify({ action, package: terrace })}`,
                requestId: crypto.randomUUID(),
            }),
        );
        await until(
            () => !!app.approvals.forConversation(id)[0] || !app.isBusy(id),
            "the npm card",
        );
        const approval = app.approvals.forConversation(id)[0];

        assert.ok(approval?.customization?.npm, JSON.stringify(await modelTexts(app, id)));
        const path = `approvals/${encodeURIComponent(approval.id)}`;
        const answer = {
            source: "app",
            customization: true,
            allow: true,
            group: { schema: "npm", digest: approval.customization.npm.digest },
        };

        return { path, answer, approval };
    };

    const declined = await card("install");

    assert.ok(declined.approval.ownerOnly);
    assert.match(declined.approval.customization!.summary, /@orchard\/table \^1.0.0: 1.0.0/);
    await good(request(declined.path, { source: "app", allow: false }));
    await until(() => !app.isBusy(id), "decline");
    assert.ok(!existsSync(file("fruit-chart.ts")));
    const stale = await card("install");

    await app.setExtensionEnabled(owner(app), "fruit-table.ts", false);
    await good(request(stale.path, stale.answer));
    await until(() => !app.isBusy(id), "stale chart approval");
    assert.ok(!existsSync(file("fruit-chart.ts")));
    await app.setExtensionEnabled(owner(app), "fruit-table.ts", true);
    const install = await card("install");

    assert.equal((await request(install.path, install.answer, guest)).status, 403);
    assert.equal(
        (await request(install.path, { ...install.answer, group: undefined })).status,
        409,
    );
    assert.match(install.approval.customization!.title, /@terrace\/chart@1.0.0/);
    await good(request(install.path, install.answer));
    await until(() => !app.isBusy(id), "chart install");
    assert.ok(app.loader.enabled("fruit-chart.ts"), JSON.stringify(await modelTexts(app, id)));
    assert.deepEqual(await good(request(chart)), { bars: ["plum ▇▇"] });
    const detail = (await app.extensions(owner(app))).modules.find(
        (module) => module.file === "fruit-chart.ts",
    );

    assert.ok(detail && "npm" in detail && typeof detail.npm === "string");
    assert.match(detail.npm, /@terrace\/chart@1.0.0. Requires @orchard\/table/);
    const removal = await good(npm("remove", orchard));

    assert.match(removal.summary, /@terrace\/chart@1.0.0 needs @orchard\/table/);
    await app.setExtensionEnabled(owner(app), "fruit-table.ts", false);
    assert.match((await request(chart)).body.error!, /Turn on the fruit table/);
    await app.setExtensionEnabled(owner(app), "fruit-table.ts", true);
    example("chart", "1.1.0", "\nthrow new Error('broken release');");
    const failed = await good(npm("update", terrace));

    assert.notEqual((await npm("update", terrace, failed.digest)).status, 200);
    assert.deepEqual(await good(request(chart)), { bars: ["plum ▇▇"] });
    example("chart", "1.2.0", "\n// new release");
    const update = await card("update");

    assert.match(update.approval.customization!.summary, /replaces 1.0.0/);
    await good(request(update.path, update.answer));
    await until(() => !app.isBusy(id), "chart update");
    assert.match(readFileSync(file("fruit-chart.ts"), "utf8"), /new release/);
    // Staged Undo restores both sources and provenance. A subsequent npm update still works.
    await app.loader.applyStaged("fruit-chart.ts", { undo: true, still: () => {} });
    assert.equal(JSON.parse(readFileSync(file("fruit-chart.npm.json"), "utf8")).version, "1.0.0");
    assert.doesNotMatch(readFileSync(file("fruit-chart.ts"), "utf8"), /new release/);
    const again = await good(npm("update", terrace));

    await good(npm("update", terrace, again.digest));
    const remove = await card("remove");

    assert.match(remove.approval.customization!.title, /Remove @terrace\/chart@1.2.0/);
    await good(request(remove.path, remove.answer));
    await until(() => !app.isBusy(id), "chart removal");
    assert.ok(!existsSync(file("fruit-chart.ts")) && !existsSync(file("fruit-chart.npm.json")));
    assert.equal((await request(chart)).status, 404);
    assert.deepEqual(await good(request(rows)), { rows: ["plum", "plum"] });
    assert.ok(!existsSync(marker), "no lifecycle script ran");
    writeFileSync(file("fruit-chart.ts"), "// owner's own drop-in");
    assert.equal((await npm("install", terrace)).status, 409);
    assert.equal(readFileSync(file("fruit-chart.ts"), "utf8"), "// owner's own drop-in");
});

test("a screen controller upgrade requires its own disclosed client scope before loading", async () => {
    const name = "screen-reader";
    const file = `${name}.ts`;
    const release = (version: string, options: string) =>
        publish(
            name,
            version,
            tar({
                "package.json": JSON.stringify({
                    name,
                    version,
                    piPocket: { module: name, api: 2 },
                }),
                [file]: `export default (_, web) => { web.client("screen-reader.js", { access: "owner", ${options} }); };`,
                "screen-reader.js": "export default function start() {}",
            }),
        );
    const preview = () => good(npm("update", name));

    release("1.0.0", "editor: true");
    const old = await good(npm("install", name));

    assert.doesNotMatch(old.summary, /Chosen screen replacements/);
    await good(npm("install", name, old.digest));
    assert.equal(app.webs.describe(file)?.editor, true);
    assert.equal(app.webs.describe(file)?.screens, undefined);

    release("2.0.0", "editor: true, screens: Boolean(1)");
    const hidden = await preview();

    assert.doesNotMatch(hidden.summary, /Chosen screen replacements/);
    const rejected = await npm("update", name, hidden.digest);

    assert.match(rejected.body.error ?? "", /access outside its preview/);
    assert.equal(app.webs.describe(file)?.screens, undefined);
    release("2.0.1", "screens: true");
    const next = await preview();

    assert.match(next.summary, /Chosen screen replacements.*filenames/);
    assert.doesNotMatch(next.summary, /read unsent drafts|read transcript history/);
    await good(npm("update", name, next.digest));
    assert.equal(app.webs.describe(file)?.screens, true);
    assert.equal(app.webs.describe(file)?.editor, undefined);
    assert.equal(app.webs.describe(file)?.transcript, undefined);
});

test("npm checks bundled record registrations on first install and update before publication", async () => {
    const name = "stockroom";
    const ran = join(root, "stockroom-ran");
    const v1 = { version: 1, fields: { title: "string", legacy: "number" } };
    const v2 = {
        version: 2,
        fields: { title: "string" },
        ops: [{ drop: "legacy" }],
        earlier: "refuse",
    };
    const register = (versions: object[]) => `web.records("stock", ${JSON.stringify(versions)});`;
    const release = (version: string, entry: string, helper = "") =>
        publish(
            name,
            version,
            tar({
                "package.json": JSON.stringify({
                    name,
                    version,
                    piPocket: { module: name, api: 2, server: "bundle" },
                }),
                "stockroom.ts": `import {setup} from './stockroom.mjs';
                    export default (_,web)=>{
                        ${entry}
                        setup(web);
                        web.route('GET', 'status', () => ({ version: '${version}' }));
                    }`,
                "stockroom.mjs": `import {writeFileSync} from 'fs';
                    export function setup(web) {
                        writeFileSync(${JSON.stringify(ran)}, 'ran');
                        ${helper}
                    }`,
            }),
        );

    release("1.0.0", "", register([v1, v2]));
    const hidden = await good(npm("install", name));

    assert.ok(!existsSync(ran), "preview must not run the helper");
    assert.match(
        (await npm("install", name, hidden.digest)).body.error!,
        /record change outside its preview/,
    );
    assert.ok(existsSync(ran), "check the real registration after approval");
    assert.ok(!existsSync(file("stockroom.npm.json")));
    assert.equal((await request("x/stockroom/status")).status, 404);

    release("1.0.0", register([v1, v2]));
    const declared = await good(npm("install", name));

    assert.match(declared.summary, /stock v2 .*first save.*block Undo/);
    assert.equal((await npm("install", name, hidden.digest)).status, 409);
    await good(npm("install", name, declared.digest));
    const receipt = readFileSync(file("stockroom.npm.json"));

    // No new migration risk, but even a compatible history must come from the typed entry.
    release("1.0.1", "", register([v1, v2]));
    const update = await good(npm("update", name));

    assert.match(
        (await npm("update", name, update.digest)).body.error!,
        /record change outside its preview/,
    );
    assert.deepEqual(readFileSync(file("stockroom.npm.json")), receipt);
    assert.deepEqual(await good(request("x/stockroom/status")), { version: "1.0.0" });
    await good(npm("remove", name, (await good(npm("remove", name))).digest));
});

test("npm warns before the first incompatible save, binds the exact release and checks hidden registrations", async () => {
    const name = "crates";
    const marker = join(root, "crates-ran");
    const v1 = { version: 1, fields: { title: "string", legacy: "number" } };
    const v2 = {
        version: 2,
        fields: { title: "string" },
        ops: [{ drop: "legacy" }],
        earlier: "refuse",
    };
    const previous = JSON.stringify({ scope: "app", versions: [v1] });
    const changed = JSON.stringify({ scope: "app", versions: [v1, v2] });
    const registration = `web.records("parcels", ${changed})`;
    const release = (call: string, version = "2.0.0", extra = "") =>
        publish(
            name,
            version,
            tar({
                "package.json": JSON.stringify({
                    name,
                    version,
                    piPocket: { module: name, api: 2 },
                }),
                "crates.ts": `
                export default (_, web) => {
                    const list = ${call};
                    web.route("GET", "all", list.read);
                    web.route("POST", "all", r => list.save(r, r.body.revision, [{ add: r.body.fields }]));
                }
                ${extra}`,
            }),
        );
    const preview = () => good(npm("update", name));
    // The owner's Undo, as its card approves it: an Undo goes back past versions whose powers differ here.
    const undo = () =>
        app.loader.applyStaged("crates.ts", { undo: true, approved: true, still: () => {} });
    const list = async () => (await good(request("x/crates/all"))) as unknown as RecordSnapshot;
    const save = async (fields: object) =>
        good(request("x/crates/all", { revision: (await list()).revision, fields }));

    release(`web.records("parcels", ${previous})`, "1.0.0");
    await good(npm("install", name, (await good(npm("install", name))).digest));
    await save({ title: "Box", legacy: 5 });
    const before = await list();
    const receipt = readFileSync(file("crates.npm.json"));
    const v2Compatible = {
        version: 2,
        fields: { title: "string", weight: "number" },
        ops: [{ rename: "legacy", to: "weight" }],
        earlier: "project",
    };
    const rename = JSON.stringify({ scope: "app", versions: [v1, v2Compatible] });

    release(`web.records("parcels", ${rename})`);
    const compatible = await preview();

    assert.doesNotMatch(compatible.summary, /Undo|Recover records/);
    await good(npm("update", name, compatible.digest));
    await undo();

    const mark = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`;

    release(registration, "2.0.0", mark);
    const warning = await preview();
    const terminal = await cli("update", name, "--preview");

    assert.equal(terminal.code, 0, terminal.output);
    assert.ok(terminal.output.includes(warning.summary));
    assert.match(
        warning.summary,
        /parcels v2 \(drops fields\).*first save.*block Undo.*Recover records.*discards later edits/,
    );
    assert.doesNotMatch(warning.summary, /legacy|Box/);
    assert.ok(!existsSync(marker));
    release(registration, "2.0.0", mark + " // different bytes");
    assert.equal((await preview()).summary, warning.summary);
    assert.equal((await npm("update", name, warning.digest)).status, 409);
    assert.ok(!existsSync(marker));
    assert.deepEqual(readFileSync(file("crates.npm.json")), receipt);

    // The literal declaration is harmless. The real registration through an alias is not.
    release(`(() => {
        if (false) web.records("parcels", ${rename});
        const register = web.records;
        return register("parcels", ${changed});
    })()`);
    const hidden = await preview();

    assert.doesNotMatch(hidden.summary, /Undo/);
    assert.match((await npm("update", name, hidden.digest)).body.error!, /outside its preview/);
    assert.deepEqual(readFileSync(file("crates.npm.json")), receipt);
    assert.deepEqual((await list()).rows, before.rows);

    // A computed name cannot turn an uncertain warning into permission for an arbitrary list.
    release(`web.records("par" + "cels", ${changed})`);
    const unknown = await preview();

    assert.match(unknown.summary, /cannot be verified.*first save.*block Undo/);
    assert.match((await npm("update", name, unknown.digest)).body.error!, /outside its preview/);
    release(
        `web.records("parcels", options())`,
        "2.0.0",
        `function options() { return ${changed}; }`,
    );
    const dynamic = await preview();

    assert.match(dynamic.summary, /cannot be verified.*first save.*block Undo/);
    await good(npm("update", name, dynamic.digest));
    await list();
    await undo(); // Neither activation nor reading crosses the step.
    release(registration);
    await good(npm("update", name, (await preview()).digest));
    await save({ title: "Parcel" });
    await assert.rejects(undo(), /version 2 needs newer code/);
    release(registration, "2.1.0");
    assert.doesNotMatch((await preview()).summary, /Undo/, "the running reader already knows v2");
    await app.setExtensionEnabled(owner(app), "crates.ts", false);
    assert.match((await preview()).summary, /earlier save may already block/);
});

test("a named switch keeps a shared npm provider; an explicit switch warns and rechecks its dependents", async () => {
    const id = await newSession(app);
    const { client } = fakeTab(id, owner(app));
    const provider = "@peers/shared";
    const requires = { [provider]: "^1" };
    const done = () => until(() => !app.isBusy(id), "the switch reply");

    const review = async (args: object) => {
        await good(
            request(`c/${id}/submit`, {
                text: `npm ${JSON.stringify(args)}`,
                requestId: crypto.randomUUID(),
                tab: client.id,
                connection: client.connection,
            }),
        );
        await until(
            () => !!app.approvals.forConversation(id)[0] || !app.isBusy(id),
            "the owner card",
        );
        const card = app.approvals.forConversation(id)[0];
        const change = card?.customization;

        assert.ok(card && change, JSON.stringify(await modelTexts(app, id)));

        return {
            summary: change.summary,
            tap: () =>
                request(`approvals/${encodeURIComponent(card.id)}`, {
                    source: "app",
                    customization: true,
                    allow: true,
                    connection: client.connection,
                    group: change.disable
                        ? { schema: "disable", digest: change.disable.digest }
                        : { schema: "npm", digest: change.npm!.digest },
                }),
        };
    };

    await app.attach(client);
    publishPeer(provider, "shared");
    publishPeer("@peers/desk", "deskpeer", { requires });
    publishPeer("@peers/other", "otherpeer", { requires });
    await good(
        (await review({ action: "install", package: provider, transformation: "desk" })).tap(),
    );
    await done();
    const transformation = app.config.extensionActivations["shared.ts"]!.transformation;

    await good((await review({ action: "install", package: "@peers/desk", transformation })).tap());
    await done();
    const disable = { kind: "extensions", action: "disable" };
    const stale = await review({ ...disable, transformation });

    assert.match(stale.summary, /shared.ts · npm/);
    const install = await good(npm("install", "@peers/other"));

    await good(npm("install", "@peers/other", install.digest));
    assert.equal((await stale.tap()).status, 409);
    await done();
    assert.ok(app.loader.enabled("shared.ts") && app.loader.enabled("deskpeer.ts"));
    const named = await review({ ...disable, transformation });

    assert.match(named.summary, /shared.ts stays on for @peers\/other/);
    await good(named.tap());
    await done();
    assert.ok(!app.loader.enabled("deskpeer.ts") && app.loader.enabled("shared.ts"));
    const explicit = await review({ ...disable, file: "shared.ts" });

    assert.match(explicit.summary, /may stop working: @peers\/other/);
    await good(explicit.tap());
    await done();
    assert.ok(!app.loader.enabled("shared.ts") && app.loader.enabled("otherpeer.ts"));
    assert.ok(existsSync(file("shared.npm.json")));
    app.detach(client);
});

test("a local contract needs explicit consent, exact live identity and a compatible version, never npm provenance", async () => {
    const spec = "@fruit/pie";
    const provider = "@fruit/garden";
    const service = "garden";
    const source = "garden.ts";
    const declaration = file("garden.contract.json");
    const need = { version: "^1", contract: { name: service, version: "^2" } };
    const declare = (name: string, version: string) =>
        writeFileSync(declaration, JSON.stringify({ name, version }));
    const preview = () => npm("install", spec);

    publishPeer(spec, "pie", { requires: { [provider]: need } });
    declare(service, "2.1.0");
    writeFileSync(
        file(source),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    );
    assert.equal((await preview()).status, 409);
    assert.ok(!existsSync(marker), "a preview never loads an off provider");
    writeFileSync(file(source), "export default () => ({name: 'no-service'});");
    await app.setExtensionEnabled(owner(app), source, true);
    assert.match((await preview()).body.error!, /provides the garden service/);
    writeFileSync(file("_garden.ts"), "export const count = () => 1;");
    writeFileSync(
        file(source),
        `import { count } from "./_garden.ts"; export default (_, web) => { web.provide({ count }); };`,
    );
    declare("not-garden", "2.1.0");
    // It now provides a service, which the version that the owner turned on did not: a reload does not load that
    // wider power. The owner turns it on again with these files.
    assert.equal(
        await app.reloadExtension(source).then(
            () => "loaded",
            (error: { status?: number }) => error.status,
        ),
        409,
    );
    await app.setExtensionEnabled(owner(app), source, false);
    await app.setExtensionEnabled(owner(app), source, true);
    assert.equal((await preview()).status, 409);
    declare(service, "1.9.0");
    await app.reloadExtension(source);
    assert.match((await preview()).body.error!, /1.9.0 does not satisfy/);
    declare(service, "2.1.0");
    assert.equal(
        (await preview()).status,
        409,
        "a new declaration is not part of the live revision",
    );
    await app.reloadExtension(source);
    publishPeer(spec, "pie", { requires: { [provider]: "^1" } });
    assert.equal((await preview()).status, 409, "package-only means package-only");
    publishPeer(spec, "pie", { requires: { [provider]: need } });
    const first = await good(preview());

    assert.match(first.summary, /local garden contract 2.1.0, not npm/);
    await app.setExtensionEnabled(owner(app), source, false);
    await app.setExtensionEnabled(owner(app), source, true);
    assert.equal(
        (await npm("install", spec, first.digest)).status,
        409,
        "off and on retires the preview",
    );
    const changed = await good(preview());

    declare(service, "2.2.0");
    assert.equal((await npm("install", spec, changed.digest)).status, 409);
    await app.reloadExtension(source);
    const withHelper = await good(preview());

    writeFileSync(file("_garden.ts"), "export const count = () => 2;");
    assert.equal((await npm("install", spec, withHelper.digest)).status, 409);
    await app.reloadExtension(source);
    const fresh = await good(preview());

    await good(npm("install", spec, fresh.digest));
    assert.equal((await npm("remove", provider)).status, 409);
    assert.equal((await request(`extensions/${source}`, { enabled: false })).status, 409);
    assert.ok(app.loader.enabled(source));
    await good(request(`extensions/${source}`, { enabled: false, dependents: [spec] }));
    assert.ok(app.loader.enabled("pie.ts") && !app.loader.enabled(source));
});

test("alternate npm providers match the service, not the package range; reject ambiguity and forged receipts", async () => {
    const name = "@publisher/tree";
    const other = "@alternate/tree";
    const spec = "@publisher/basket";
    const need = { version: "^1", contract: { name: "tree", version: "^2" } };
    const preview = () => npm("install", spec);
    const install = async (pkg: string) =>
        good(npm("install", pkg, (await good(npm("install", pkg))).digest));

    publishPeer(spec, "basket", { requires: { [name]: need } });
    publishPeer(other, "tree", { version: "3.0.0", contract: "2.1.0" });
    await install(other);
    assert.match((await good(preview())).summary, /@alternate\/tree@3.0.0/);
    const path = file("tree.npm.json");
    const before = readFileSync(path, "utf8");

    writeFileSync(path, JSON.stringify({ ...JSON.parse(before), name, version: "1.1.0" }));
    assert.equal((await preview()).status, 409);
    assert.equal(
        (await npm("remove", name)).status,
        409,
        "a claimed name cannot transfer ownership",
    );
    writeFileSync(path, before);
    publishPeer(name, "wrong-tree", { contract: "2.1.0" });
    await install(name);
    assert.match((await preview()).body.error!, /ambiguous provider/);
    publishPeer(spec, "basket", { requires: { [other]: { ...need, version: "^1" } } });
    assert.match((await preview()).body.error!, /found @alternate\/tree@3.0.0/);
    publishPeer(spec, "basket", { requires: { [other]: "^3" } });
    assert.match((await good(preview())).summary, /3.0.0 \(tree.ts\) is on/);
});

// Bundle the installed MIT-licensed KaTeX distribution in a module-local CommonJS wrapper. No
// import of the host's KaTeX, build step, registry access or checked-in copy of the library.
function bundledSquares() {
    const resolve = createRequire(import.meta.url).resolve;
    const license = readFileSync(resolve("katex/LICENSE"), "utf8");
    const library = readFileSync(resolve("katex"), "utf8");

    return `/* ${license} */
import { useState } from 'preact/hooks';
// Source example: import renderer from './renderer.js';
const hint = 'require("./node-renderer.js")';
const module = { exports: {} }, exports = module.exports;
if (!1) module.exports = require('./node-renderer.js');
${library}
export default function setup(pocket) {
    function Squares() {
        const [n, set] = useState(2);
        return pocket.h('button', {
            id: 'next-square',
            onClick: () => set(n + 1),
            ref: node => {
                if (node) module.exports.render(n + '^2=' + n * n, node, { output: 'mathml' });
            },
        });
    }
    pocket.page({ id: 'squares', title: 'Squares', component: Squares });
    pocket.status({ id: 'math', text: 'Squares', page: 'squares' });
}`;
}

test("with owned stores off, the npm answer says what beta 3 said of Undo", async () => {
    const files = (version: string) =>
        tar({
            "package.json": JSON.stringify({
                name: "undo-note",
                version,
                piPocket: { module: "undo-note", api: 2 },
            }),
            "undo-note.ts": "export default (_, web) => { web.provide({ note: () => 1 }); };",
        });

    const apply = async (version: string) => {
        publish("undo-note", version, files(version));

        const preview = await good(npm(version === "1.0.0" ? "install" : "update", "undo-note"));

        return (
            await good(npm(version === "1.0.0" ? "install" : "update", "undo-note", preview.digest))
        ).result;
    };

    const depth = app.depth;

    assert.equal(depth.flags.ownedStores, true);
    app.depth = { ...depth, flags: Object.freeze({ ...depth.flags, ownedStores: false }) };

    try {
        assert.match((await apply("1.0.0"))!, /Staged Undo restores files, not data\./);
    } finally {
        app.depth = depth;
    }

    assert.match(
        (await apply("1.1.0"))!,
        /Staged Undo restores files, and data only in a store that this change migrated\./,
    );
    await good(npm("remove", "undo-note", (await good(npm("remove", "undo-note"))).digest));
});

test(
    "the owner's real npm card tries a bundled browser widget before making it live",
    { skip: !findBrowser() },
    async (t) => {
        const browsers = new Browsers({
            dataDir: join(root, "npm-ui"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(() => browsers.closeAll({ final: true }));
        const id = await newSession(app);
        const page = await browsers.open(1, {
            viewport: { width: 390, height: 844, mobile: true, scale: 1 },
        });

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        const see = (condition: string) =>
            until(
                async () => (await page.evaluate(`Boolean(${condition})`)) === "true",
                condition,
                15000,
            );

        await see(
            `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`,
        );
        const spec = "@orchard/banner";
        const first = { version: 1, fields: { title: "string" } };
        const next = {
            version: 2,
            fields: { title: "string", signed: "boolean" },
            migrate: { signed: false },
            earlier: "refuse",
        };
        const release = (version: string, js: string) =>
            publish(
                spec,
                version,
                tar({
                    "package.json": JSON.stringify({
                        name: spec,
                        version,
                        piPocket: { module: "banner", api: 2 },
                        devDependencies: { "build-only-tool": "1.0.0" },
                        scripts: {
                            install: `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}', 'ran')"`,
                        },
                    }),
                    "banner.ts": `export default function setup(_, web) {
                        web.client("banner.js");
                        web.records("banners", ${JSON.stringify(version === "1.0.0" ? [first] : [first, next])});
                    }`,
                    "banner.js": js,
                }),
            );

        const approve = async (action: string, title: string) => {
            const text = "npm " + JSON.stringify({ action, package: spec });

            await page.evaluate(
                `await (await import('/actions.js')).actions.submit(${JSON.stringify(text)}, [], undefined)`,
            );
            await see(`document.querySelector('.approval')?.innerText.includes('${title}')`);
            await see(
                `document.querySelector('.approval .primary')?.textContent.trim().toLowerCase() === '${action}'`,
            );

            if (action === "install") {
                await see(
                    `document.querySelector('.approval .cmd')?.innerText.includes('Browser: ${Buffer.byteLength(js)} bytes')`,
                );
                await see(
                    `document.querySelector('.approval .cmd')?.innerText.includes('Browser access: owner only')`,
                );
                assert.ok(!existsSync(file("banner.ts")));
            }

            if (action === "update" && title.includes("1.2.0")) {
                await see(
                    `/banners v2.*first save.*block Undo.*Recover records/.test(document.querySelector('.approval .cmd')?.innerText)`,
                );
            }

            await page.evaluate(`document.querySelector('.approval .primary').focus()`);
            await page.press("Enter");
            await until(() => !app.isBusy(id), action, 15000);
        };

        const js = bundledSquares();
        const tarball = release("1.0.0", js);

        assert.ok(Buffer.byteLength(js) > 512 * 1024);
        t.diagnostic(
            `Widget: ${Buffer.byteLength(js)} bytes, archive: ${registry.get(tarball)!.length} bytes`,
        );
        await approve("install", "Install and turn on @orchard/banner@1.0.0?");
        assert.ok(app.loader.enabled("banner.ts"), JSON.stringify(await modelTexts(app, id)));
        assert.ok(!existsSync(marker), "the install script did not run");
        assert.ok(!existsSync(file("node_modules/build-only-tool")), "no dependency installed");
        const squares = `document.querySelector('button[data-module="banner"]')`;
        const equation = `document.querySelector('#next-square math annotation')?.textContent`;

        await see(squares);
        await page.evaluate(`${squares}.click()`);
        await see(`${equation} === '2^2=4'`);
        await page.evaluate(`document.querySelector('#next-square').click()`);
        await see(`${equation} === '3^2=9'`);
        await page.press("Escape");
        await see(`!document.querySelector('#next-square')`);
        release("1.1.0", 'export default function setup() { throw new Error("bad setup"); }');
        await approve("update", "Update @orchard/banner@1.1.0?");
        assert.equal(readFileSync(file("banner.js"), "utf8"), js);
        const newer = "export default function setup() {}";
        const undo = `[...document.querySelectorAll('.notice:not(.leaving)')].find(n => n.innerText.includes('banner updated. Undo restores files, not data.'))`;

        const restore = async () => {
            await see(`${undo}?.querySelector('.notice-action')?.innerText === 'Undo'`);
            await page.evaluate(`${undo}.click()`);
            await until(
                () => readFileSync(file("banner.js"), "utf8") === js,
                "restored prior browser files",
            );
            assert.equal(
                JSON.parse(readFileSync(file("banner.npm.json"), "utf8")).version,
                "1.0.0",
            );
        };

        release("1.2.0", newer);
        await approve("update", "Update @orchard/banner@1.2.0?");
        assert.equal(readFileSync(file("banner.js"), "utf8"), newer);
        await restore();
        assert.ok(app.loader.enabled("banner.ts"));
        await see(
            `(await import('/extension-ui.js')).browserModuleState('banner')?.status === 'ready'`,
        );
        await app.setExtensionEnabled(owner(app), "banner.ts", false);
        await approve("update", "Update and turn on @orchard/banner@1.2.0?");
        await see(`${undo}?.innerText.includes('Undo also turns it off')`);
        await restore();
        assert.ok(!app.loader.enabled("banner.ts"));
        await app.setExtensionEnabled(owner(app), "banner.ts", true);
        await approve("update", "Update @orchard/banner@1.2.0?");
        await see(`${undo}?.querySelector('.notice-action')`);
        writeFileSync(file("banner.css"), "/* local edit */");
        await page.evaluate(`${undo}.click()`);
        await see(`document.body.innerText.includes('Keep newer work')`);
        assert.equal(readFileSync(file("banner.css"), "utf8"), "/* local edit */");
        assert.equal(readFileSync(file("banner.js"), "utf8"), newer);
        unlinkSync(file("banner.css"));
        release("1.3.0", newer + " // latest");
        await approve("update", "Update @orchard/banner@1.3.0?");
        await see(`${undo}?.querySelector('.notice-action')`);
        await app.reloadExtension("banner.ts");
        await page.evaluate(`${undo}.click()`);
        await see(`document.body.innerText.includes('original tab left')`);
        assert.match(readFileSync(file("banner.js"), "utf8"), /latest/);

        // This installed dependent requires a package, not a contract. Keep it on even when the owner turns its peer off.
        const consumer = "@orchard/flag";

        publishPeer(consumer, "flag", { requires: { [spec]: "^1" } });
        await good(npm("install", consumer, (await good(npm("install", consumer))).digest));
        await page.evaluate(
            `(await import('/store.js')).openSheet({type:'extensions', tab:'installed'})`,
        );
        const row = `document.querySelector('.library-row[data-file="banner.ts"]')`;
        const toggle = `document.querySelector('.switch[aria-label="banner: on"]')`;
        const question = `document.querySelector('.guard-confirm')`;

        await see(row);
        await page.evaluate(`${row}.click()`);
        await see(toggle);
        await page.evaluate(`${toggle}.click()`);
        await see(`${question}?.innerText.includes('@orchard/flag')`);
        await page.evaluate(`${question}.querySelector('.button:not(.primary)').click()`);
        await see(`!${question}`);
        assert.ok(app.loader.enabled("banner.ts"));
        await page.evaluate(`${toggle}.click()`);
        await see(`${question}?.innerText.includes('may stop working')`);
        await page.evaluate(`${question}.querySelector('.primary').click()`);
        await until(() => !app.loader.enabled("banner.ts"), "turn off despite the warning");
        assert.ok(app.loader.enabled("flag.ts"));
        assert.deepEqual(
            page
                .logs()
                .filter((entry) => entry.level === "error" && entry.text.startsWith("Uncaught")),
            [],
        );
        await page.navigate(`${base}/s/${id}`);
        await see(
            `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`,
        );
        await approve("remove", "Remove @orchard/banner@1.3.0?");
        assert.ok(!existsSync(file("banner.ts")));
    },
);
