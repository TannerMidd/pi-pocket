// Public npm is never contacted. Pack the two publishers' real sources locally and stand in for registry.npmjs.org.
import {
    type App,
    cleanUp,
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { writeRunning } from "../src/launcher/desktop.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import { npmPackage, packageSpec } from "../src/server/npm-package.ts";
import type { NpmPreview } from "../src/server/npm-extensions.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const marker = join(root, "ran");
const file = (name: string) => join(dropIns, name);
const registry = new Map<string, Buffer>();
const url = "https://registry.npmjs.org";
const orchard = "@orchard/table";
const terrace = "@terrace/chart";

// Strict ustar, as npm pack writes it. The tests can also put rejected records in a package.
function tar(files: Record<string, string>, type = "0") {
    const chunks = [];

    for (const [path, text] of Object.entries(files)) {
        const bytes = Buffer.from(text);
        const header = Buffer.alloc(512);

        header.write(`package/${path}`);
        header.write(bytes.length.toString(8).padStart(11, "0"), 124);
        header.fill(32, 148, 156);
        header.write(type, 156);
        header.write("ustar\0", 257);
        const sum = header.reduce((a, b) => a + b, 0);

        header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
        chunks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
    }

    return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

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

    for (const path of manifest.files) {
        files[path] =
            readFileSync(join(folder, path), "utf8") + (path.endsWith(".d.ts") ? "" : extra);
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
    const cliPreview = await cli("install", orchard, "--preview");

    assert.equal(cliPreview.code, 0, cliPreview.output);
    assert.match(cliPreview.output, /Install and turn on @orchard\/table@1.0.0/);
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

test(
    "the owner's real npm card tries a browser module before making it live",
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
        const release = (version: string, js: string) =>
            publish(
                spec,
                version,
                tar({
                    "package.json": JSON.stringify({
                        name: spec,
                        version,
                        piPocket: { module: "banner", api: 2 },
                    }),
                    "banner.ts":
                        'export default function setup(_, web) { web.client("banner.js"); }',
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
                assert.ok(!existsSync(file("banner.ts")));
            }

            await page.evaluate(`document.querySelector('.approval .primary').focus()`);
            await page.press("Enter");
            await until(() => !app.isBusy(id), action, 15000);
        };

        const js = "export default function setup() {}";

        release("1.0.0", js);
        await approve("install", "Install and turn on @orchard/banner@1.0.0?");
        assert.ok(app.loader.enabled("banner.ts"), JSON.stringify(await modelTexts(app, id)));
        release("1.1.0", 'export default function setup() { throw new Error("bad setup"); }');
        await approve("update", "Update @orchard/banner@1.1.0?");
        assert.equal(readFileSync(file("banner.js"), "utf8"), js);
        await approve("remove", "Remove @orchard/banner@1.0.0?");
        assert.ok(!existsSync(file("banner.ts")));
    },
);
