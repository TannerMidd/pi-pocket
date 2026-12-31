// Machine builds (design §3, acceptance tests 1 and 2): a locked npm build with a prebuilt N-API addon through two cards
// and one, the addon's check, an update and its offline Undo, and a git source pinned to its commit. Public npm and
// remote git hosts are never contacted: a stand-in registry and a local repository take their place.
process.env.PI_POCKET_DEPTH_DEP_BUILDER = "1";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import type { BuildArtifactPreview, BuildPreview } from "../src/server/api/dep-builder.ts";
import { readArchive } from "../src/server/dep-archive.ts";
import { fetchGitSource, gitSpec, publicAddress } from "../src/server/dep-git-source.ts";
import { hostPlatform } from "../src/server/dep-lockfile.ts";
import { createDepBuilder, type DepBuilder } from "../src/server/dep-npm-bridge.ts";
import { runSandboxed, sandboxMode } from "../src/server/dep-sandbox.ts";
import { pinnedBundler } from "../src/server/dep-builder.ts";
import { removeFolder } from "../src/server/dep-receipt.ts";
import { type App, cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import { tar } from "./npm-tar.ts";

const platform = hostPlatform();
const data = join(root, "data");
const dropIns = join(data, "extensions");
const marker = join(root, "script-ran");
const REGISTRY = "https://registry.npmjs.org";
const registry = new Map<string, Buffer>();
const packuments = new Map<string, { versions: Record<string, unknown>; latest: string }>();
let fetches = 0;

/** A tiny N-API addon whose `answer` is `value`, built with the machine's C compiler. */
function addon(value: number): Buffer | undefined {
    const folder = join(root, `addon-${value}`);
    const source = join(folder, "addon.c");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        source,
        `#include <stdint.h>
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
extern int napi_create_int32(napi_env, int32_t, napi_value*);
extern int napi_set_named_property(napi_env, napi_value, const char*, napi_value);
__attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) { return 8; }
__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value v; napi_create_int32(env, ${value}, &v); napi_set_named_property(env, exports, "answer", v); return exports;
}
`,
    );

    const out = join(folder, "answer.node");
    const flags = process.platform === "darwin" ? ["-undefined", "dynamic_lookup"] : [];
    const result = spawnSync("cc", ["-shared", "-fPIC", "-O1", ...flags, "-o", out, source]);

    return result.status === 0 ? readFileSync(out) : undefined;
}

function publish(
    name: string,
    version: string,
    files: Record<string, string | Buffer>,
    meta: Record<string, unknown> = {},
) {
    const bytes = tar(files);
    const tarball = `${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const document = packuments.get(name) ?? { versions: {}, latest: version };

    document.versions[version] = { name, version, ...meta, dist: { tarball, integrity } };
    document.latest = version;
    packuments.set(name, document);
    registry.set(tarball, bytes);
}

async function fetchStandIn(url: string) {
    fetches++;

    const path = decodeURIComponent(url.slice(REGISTRY.length + 1));
    const document = packuments.get(path);

    if (document !== undefined) {
        return Response.json({
            name: path,
            "dist-tags": { latest: document.latest },
            versions: document.versions,
        });
    }

    // One release's metadata, as the plain npm install reads it.
    const release = /^(.+)\/([^/]+)$/.exec(path);
    const one = release && packuments.get(release[1]!)?.versions[release[2]!];

    if (one) {
        return Response.json(one);
    }

    const bytes = registry.get(url);

    return bytes === undefined
        ? new Response("missing", { status: 404 })
        : new Response(new Uint8Array(bytes));
}

const nativePackage = platform && `@test/answer-${platform}`;
const script = `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}', 'ran')"`;

function glyph(version: string, pad: string) {
    return {
        "package.json": JSON.stringify({
            name: "@test/glyph",
            version,
            piPocket: {
                module: "glyph",
                api: 2,
                build: {
                    serverEntry: "src/server.ts",
                    clientEntry: "src/client.js",
                    agentEntry: "src/agent.ts",
                    nativeAddons: {
                        answer: {
                            minNapiVersion: 8,
                            platforms: {
                                [platform!]: { package: nativePackage, binaryPath: "answer.node" },
                            },
                        },
                    },
                },
            },
            dependencies: { "pad-dep": pad },
            optionalDependencies: {
                [nativePackage!]: version,
                // Another platform's prebuild is not fetched.
                "@test/answer-other": version,
            },
            scripts: { preinstall: script, postinstall: script, prepare: script },
        }),
        "glyph.ts": `import setup from "./glyph.mjs";

export default function start(host: any, web: any) {
    web.client("glyph", { access: "owner" });
    setup(host, web);
}
`,
        "src/server.ts": `import pad from "pad-dep";

export default function setup(host: any, web: any) {
    // A native addon loads lazily as well; this one loads as the version starts.
    (globalThis as any).__glyph = pad(String(host.loadNativeAddon(web, "answer").answer));
    web.onDispose(() => {});
}
`,
        "src/client.js": "export default function start() {}\n",
        "src/agent.ts": 'import pad from "pad-dep";\n\nexport default () => pad("agent");\n',
    };
}

let app: App;
let builder: DepBuilder;
let skip: string | false = false;

before(async () => {
    const one = platform && addon(42);
    const two = platform && addon(43);

    if (!platform || !one || !two) {
        skip = "needs a supported platform and a C compiler for the test addon";

        return;
    }

    if (!pinnedBundler()) {
        skip = "needs the pinned esbuild (npm install with optional dependencies)";

        return;
    }

    const [os, cpu] = platform.split("-");

    for (const [version, binary] of [
        ["1.0.0", one],
        ["2.0.0", two],
    ] as const) {
        publish(
            nativePackage!,
            version,
            {
                "package.json": JSON.stringify({
                    name: nativePackage,
                    version,
                    os: [os],
                    cpu: [cpu],
                }),
                "answer.node": binary,
            },
            { os: [os], cpu: [cpu], hasInstallScript: true },
        );
        publish(
            "@test/answer-other",
            version,
            { "package.json": "{}" },
            { os: [os === "win32" ? "linux" : "win32"] },
        );
    }

    publish("pad-dep", "1.0.0", {
        "package.json": JSON.stringify({ name: "pad-dep", version: "1.0.0", main: "index.js" }),
        "index.js": 'module.exports = function (text) { return "v1:" + text; };\n',
    });
    publish("pad-dep", "2.0.0", {
        "package.json": JSON.stringify({ name: "pad-dep", version: "2.0.0", main: "index.js" }),
        "index.js": 'module.exports = function (text) { return "v2:" + text; };\n',
    });
    publish("@test/glyph", "1.0.0", glyph("1.0.0", "^1.0.0"), { hasInstallScript: true });
    publish("@test/glyph", "2.0.0", glyph("2.0.0", "^2.0.0"), { hasInstallScript: true });

    app = await openApp(scriptedModel(), data);
    app.gallery.fetch = fetchStandIn;
    builder = app.depth.depBuilder!;
});

after(async () => {
    await app?.close();
    // Kept builds are read-only.
    removeFolder(join(dropIns, ".artifacts"));
    cleanUp();
});

const artifacts = () => join(dropIns, ".artifacts", "glyph");
const kept = () =>
    readdirSync(artifacts())
        .filter((name) => /^[a-f0-9]{64}$/.test(name))
        .sort();

async function twoCards(action: "install" | "update", source: string) {
    const lockfile = await builder.preview({ action, source });

    assert.equal(lockfile.phase, "lockfile");

    const seen = fetches;
    const built = await builder.run(lockfile.digest);

    assert.equal(fetches, seen, "Stage B reads nothing from the network");
    assert.equal(existsSync(marker), false, "no package script ran");

    return { lockfile, built, result: await builder.activate(owner(app), built.digest) };
}

test("an npm build with a native addon: two cards, the addon's check, update, offline Undo, one card", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    assert.equal(app.depth.depBuilder !== undefined, true);
    assert.equal(builder.status().sandboxMode, sandboxMode());

    // A plain npm install of a package that needs a build is refused: it must go through the build.
    await assert.rejects(
        import("../src/server/npm-package.ts").then(({ npmPackage }) =>
            npmPackage(fetchStandIn as never, { name: "@test/glyph", version: "1.0.0" }),
        ),
        /must build it on this machine/,
    );

    const { lockfile, built } = await twoCards("install", "npm:@test/glyph@1.0.0");

    if (lockfile.phase !== "lockfile") {
        throw new Error("expected the lockfile card");
    }

    // Card 1: the exact lockfile, only this platform's prebuild, every package pinned by SHA-512.
    assert.deepEqual(Object.keys(lockfile.lockfile.packages).sort(), [
        `node_modules/${nativePackage}`,
        "node_modules/pad-dep",
    ]);
    assert.deepEqual(
        lockfile.lockfile.nativeBinaries.map((each) => [each.addon, each.platform]),
        [["answer", platform]],
    );
    assert.equal(lockfile.lockfile.packages[`node_modules/${nativePackage}`]!.scripts, true);
    assert.match(lockfile.summary, /None runs/);
    assert.equal(lockfile.sandboxMode, sandboxMode());

    // Card 2: the exact built bytes, kept read-only by their digest.
    const receipt = (built as BuildArtifactPreview).receipt;

    assert.deepEqual(Object.keys(receipt.artifacts).sort(), [
        "glyph.mjs",
        "glyph/agent.ts",
        "glyph/index.js",
    ]);
    assert.equal(receipt.nativeAddons.answer!.platform, platform);
    assert.equal(built.restartRequiredOnUpdateOrUndo, true);
    assert.deepEqual(kept(), [receipt.buildDigest]);

    // It went live, and its server part loaded the checked addon.
    assert.equal((globalThis as { __glyph?: string }).__glyph, "v1:42");
    assert.equal(existsSync(join(dropIns, "glyph", "build.json")), true);
    assert.equal(existsSync(marker), false);

    // The built agent entry is plain JavaScript where an agent facet lives, and Node loads it.
    const agent = await import(pathToFileURL(join(dropIns, "glyph", "agent.ts")).href);

    assert.equal(agent.default(), "v1:agent");

    // One changed byte of the kept addon: it does not load.
    const binary = join(artifacts(), receipt.buildDigest, "native", "answer.node");
    const good = readFileSync(binary);

    chmodSync(join(artifacts(), receipt.buildDigest, "native"), 0o755);
    chmodSync(binary, 0o644);
    writeFileSync(binary, Buffer.concat([good.subarray(0, -1), Buffer.from([good.at(-1)! ^ 1])]));
    assert.throws(() => builder.native.load("glyph", "answer"), /changed on disk/);
    writeFileSync(binary, good);
    assert.equal(builder.native.load<{ answer: number }>("glyph", "answer").answer, 42);

    // Update: a new lockfile, so two cards again. The server loaded a new addon: restart required.
    const update = await twoCards("update", "npm:@test/glyph@2.0.0");
    const v2 = (update.built as BuildArtifactPreview).receipt;

    assert.equal((globalThis as { __glyph?: string }).__glyph, "v2:43");
    assert.match(update.result, /Restart required/);
    assert.deepEqual(builder.status().restartRequired, ["glyph"]);
    assert.deepEqual(kept(), [receipt.buildDigest, v2.buildDigest].sort());

    // Undo: v1 comes back from its kept artifacts, offline, with no rebuild.
    const seen = fetches;

    await app.loader.applyStaged("glyph.ts", { undo: true, still: () => {} });
    assert.equal(fetches, seen);
    assert.match((globalThis as { __glyph?: string }).__glyph!, /^v1:/);
    assert.equal(builder.native.load<{ answer: number }>("glyph", "answer").answer, 42);
    assert.deepEqual(builder.status().restartRequired, ["glyph"]);
    assert.equal(
        JSON.parse(readFileSync(join(dropIns, "glyph", "build.json"), "utf8")).buildDigest,
        receipt.buildDigest,
    );

    // The approved v2 lockfile builds the same bytes again: one combined card.
    const again = await builder.preview({ action: "update", source: "npm:@test/glyph@2.0.0" });

    assert.equal(again.phase, "combined");
    assert.match(
        (await builder.activate(owner(app), again.digest)) as string,
        /is on, built on this machine/,
    );
    assert.equal((globalThis as { __glyph?: string }).__glyph, "v2:43");

    // An Undo whose kept artifacts changed is refused: nothing unapproved goes live.
    const running = app.loader.runningVersion("glyph.ts");
    const v1Folder = join(artifacts(), receipt.buildDigest, "files");

    chmodSync(v1Folder, 0o755);
    chmodSync(join(v1Folder, "glyph.mjs"), 0o644);
    writeFileSync(join(v1Folder, "glyph.mjs"), "export default () => {};\n");
    await assert.rejects(
        app.loader.applyStaged("glyph.ts", { undo: true, still: () => {} }),
        /has a changed files\/glyph\.mjs/,
    );
    assert.equal(app.loader.runningVersion("glyph.ts"), running);
    assert.match(readFileSync(join(dropIns, "glyph.mjs"), "utf8"), /"v2:"/);
});

test("a git source is pinned to its commit, and a link in it is refused", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    const repo = join(root, "repo");
    const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], {
            env: {
                ...process.env,
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_AUTHOR_NAME: "t",
                GIT_AUTHOR_EMAIL: "t@t",
                GIT_COMMITTER_NAME: "t",
                GIT_COMMITTER_EMAIL: "t@t",
            },
        })
            .toString()
            .trim();
    const url = "https://git.example.test/owner/sample.git";
    const transport = {
        config: [`url.file://${repo}.insteadOf=${url}`, "protocol.file.allow=always"],
        protocols: "file",
        lookup: async () => ["93.184.215.14"],
    };
    const trap = join(root, "hook-ran");

    mkdirSync(repo, { recursive: true });
    git("init", "--quiet", "--initial-branch=main");
    // A hook in the source repository never runs: git here has no hooks at all.
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${trap}\n`, {
        mode: 0o755,
    });

    const files = glyph("1.0.0", "^1.0.0");

    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), text);
    }

    symlinkSync("../../../../etc/passwd", join(repo, "escape"));
    git("add", "-A");
    git("commit", "--quiet", "-m", "with a link");

    const linked = git("rev-parse", "HEAD");

    await assert.rejects(
        fetchGitSource(gitSpec(`git+${url}#main`), { transport }),
        /escape is a symbolic link/,
    );

    git("rm", "--quiet", "escape");
    git("commit", "--quiet", "-m", "clean");

    const clean = git("rev-parse", "HEAD");
    const source = await fetchGitSource(gitSpec(`git+${url}#main`), { transport });

    assert.notEqual(clean, linked);
    assert.equal(source.commitSha, clean);
    assert.match(source.commitSha, /^[a-f0-9]{40}$/);
    assert.equal(source.files.get("glyph.ts")?.toString(), files["glyph.ts"]);
    assert.equal(existsSync(trap), false);

    // A moved branch is refused where a commit is expected.
    await assert.rejects(
        fetchGitSource(gitSpec(`git+${url}#main`), { transport, expected: linked }),
        /not the approved/,
    );

    // The whole build from the commit, through both cards: a builder that reaches the local repository.
    const local = createDepBuilder(app, { git: transport });
    const depth = app.depth;

    app.depth = { ...depth, depBuilder: local };

    try {
        const preview: BuildPreview = await local.preview({
            action: "update",
            source: `git+${url}#main`,
        });

        assert.equal(preview.phase, "lockfile");
        assert.equal(
            preview.phase === "lockfile" && preview.lockfile.source.kind === "git"
                ? preview.lockfile.source.commitSha
                : undefined,
            clean,
        );

        const built = await local.run(preview.digest);

        assert.match(await local.activate(owner(app), built.digest), /is on/);
        assert.equal((globalThis as { __glyph?: string }).__glyph, "v1:42");
        assert.equal(existsSync(trap), false);
    } finally {
        await local.close();
        app.depth = depth;
    }
});

test("strict archives, private git hosts, and the offline sandbox", async (t) => {
    // A link, a path that climbs out, and a device are refused; regular files are read.
    const link = tar({ "a.js": "x" }, "2");
    const climb = tar({ "../evil.js": "x" });

    await assert.rejects(readArchive(link, { gzipped: true, stripFirst: true, what: "t" }), /link/);
    await assert.rejects(
        readArchive(climb, { gzipped: true, stripFirst: true, what: "t" }),
        /unsafe path/,
    );
    await assert.rejects(
        readArchive(tar({ dev: "" }, "3"), { gzipped: true, stripFirst: true, what: "t" }),
        /not a regular file/,
    );
    assert.equal(
        (await readArchive(tar({ "a/b.js": "ok" }), { gzipped: true, stripFirst: true, what: "t" }))
            .get("a/b.js")
            ?.toString(),
        "ok",
    );

    // SSRF: a repository host on a private, loopback, or link-local address is refused.
    for (const address of [
        "127.0.0.1",
        "10.1.2.3",
        "169.254.169.254",
        "::1",
        "fd00::1",
        "::ffff:192.168.1.1",
    ]) {
        assert.equal(publicAddress(address), false, address);
    }

    assert.equal(publicAddress("93.184.215.14"), true);
    assert.throws(() => gitSpec("git+https://user:token@example.com/x.git"), /no credentials/);
    assert.throws(() => gitSpec("git+http://example.com/x.git"), /no credentials/);

    if (sandboxMode() === "env-only-fallback") {
        return t.skip("this machine has no OS network sandbox");
    }

    // In the sandbox, a connection fails and a file outside the work folder cannot be read.
    const work = join(root, "sandbox-work");

    mkdirSync(join(work, "tmp"), { recursive: true });

    const result = await runSandboxed({
        command: process.execPath,
        args: [
            "-e",
            `require("net").connect(443, "93.184.215.14").on("error", (e) => { console.log("net", e.code); try { require("fs").readFileSync(${JSON.stringify(join(root, "data", "config.json"))}); console.log("read") } catch (e) { console.log("fs", e.code) } }).on("connect", () => console.log("connected"))`,
        ],
        workdir: work,
        readable: [],
        executable: [],
        timeoutMs: 20_000,
    });

    assert.doesNotMatch(result.stdout, /connected|read/);
    assert.match(result.stdout, /net E/);
});

test("only the owner's local launcher can preview, run, or activate a build", async () => {
    const { depRoutes } = await import("../src/server/http/dep-routes.ts");
    const unused = new Proxy({} as DepBuilder, {
        get: () => () => assert.fail("a refused request must not reach the builder"),
    });
    const call = (role: string, headers: Record<string, string>, address = "127.0.0.1") =>
        depRoutes(
            {
                user: { role },
                request: { method: "POST", headers, socket: { remoteAddress: address } },
                response: {},
            } as never,
            ["preview"],
            unused,
        );

    await assert.rejects(call("member", { authorization: "Bearer x" }), { status: 403 });
    await assert.rejects(call("owner", { cookie: "a=b", authorization: "Bearer x" }), {
        status: 403,
    });
    await assert.rejects(call("owner", {}), { status: 403 });
    await assert.rejects(call("owner", { authorization: "Bearer x" }, "10.0.0.2"), {
        status: 403,
    });
});
