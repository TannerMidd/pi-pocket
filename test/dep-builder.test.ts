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
    renameSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { after, before, test } from "node:test";
import type { BuildArtifactPreview, BuildPreview } from "../src/server/api/dep-builder.ts";
import { readArchive } from "../src/server/dep-archive.ts";
import { fetchGitSource, git, gitSpec, publicAddress } from "../src/server/dep-git-source.ts";
import { hostPlatform } from "../src/server/dep-lockfile.ts";
import type { DepBuilder } from "../src/server/dep-npm-bridge.ts";
import { runSandboxed, sandboxDisclosure, sandboxMode } from "../src/server/dep-sandbox.ts";
import { pinnedBundler } from "../src/server/dep-builder.ts";
import { collectBuilds, liveReceipt, removeFolder } from "../src/server/dep-receipt.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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
        // The build makes glyph.ts from this entry, so the review sees every registration.
        "src/server.ts": `import pad from "pad-dep";

export default function setup(host: any, web: any) {
    web.client("glyph", { access: "owner" });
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
let native: string | false = false;

// "build <spec>" from the owner: Pi asks for the machine build, as it would for a person.
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const spec = role === "user" ? /^build (\S+)$/.exec(text)?.[1] : undefined;

    return spec
        ? fauxAssistantMessage(
              [fauxToolCall("apply_customization", { kind: "build", package: spec })],
              { stopReason: "toolUse" },
          )
        : fauxAssistantMessage([fauxText(text)]);
});

before(async () => {
    if (!pinnedBundler()) {
        skip = "needs the pinned esbuild (npm install with optional dependencies)";

        return;
    }

    publish("@test/card", "1.0.0", {
        "package.json": JSON.stringify({
            name: "@test/card",
            version: "1.0.0",
            piPocket: { module: "card", api: 2, build: { serverEntry: "src/server.ts" } },
        }),
        "src/server.ts": `export default function setup(_host: any, web: any) {
    (globalThis as any).__card = "on";
    web.onDispose(() => {});
}
`,
    });
    app = await openApp(model, data);
    builder = app.depth.depBuilder!;
    builder.fetch = fetchStandIn;

    const one = platform && addon(42);
    const two = platform && addon(43);

    if (!platform || !one || !two) {
        native = "needs a supported platform and a C compiler for the test addon";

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

async function twoCards(action: "install" | "update", spec: string) {
    const lockfile = await builder.preview({ action, spec });

    assert.equal(lockfile.phase, "lockfile");

    const seen = fetches;
    const built = await builder.run(lockfile.digest);

    assert.equal(fetches, seen, "Stage B reads nothing from the network");
    assert.equal(existsSync(marker), false, "no package script ran");

    return { lockfile, built, result: await builder.activate(owner(app), built.digest) };
}

test("an npm build with a native addon: two cards, the addon's check, update, offline Undo, one card", async (t) => {
    if (skip || native) {
        return t.skip(skip || native || undefined);
    }

    assert.equal(app.depth.depBuilder !== undefined, true);
    assert.equal(builder.status().sandboxMode, sandboxMode());

    // A plain npm install of a package that needs a build is refused: it must go through the build.
    await assert.rejects(
        import("../src/server/npm-package.ts").then(({ npmPackage }) =>
            npmPackage(fetchStandIn as never, { name: "@test/glyph", version: "1.0.0" }),
        ),
        // The refusal names the build's real route.
        /must build it on this machine\. Use the machine build \(POST \/api\/extensions\/build\/preview-lockfile\)\./,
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
        "glyph.ts",
        "glyph/agent.ts",
        "glyph/index.js",
    ]);
    assert.equal(receipt.nativeAddons.answer!.platform, platform);
    assert.equal(built.restartRequiredOnUpdateOrUndo, true);
    assert.deepEqual(kept(), [receipt.buildDigest]);

    // It went live, and its server part loaded the checked addon.
    assert.equal((globalThis as { __glyph?: string }).__glyph, "v1:42");
    assert.equal(liveReceipt(dropIns, "glyph")?.buildDigest, receipt.buildDigest);
    assert.equal(existsSync(marker), false);

    // The built agent entry is plain JavaScript where an agent facet lives, and Node loads it.
    const agent = await import(pathToFileURL(join(dropIns, "glyph", "agent.ts")).href);

    assert.equal(agent.default(), "v1:agent");

    // One changed byte of the kept addon: it does not load.
    const binary = join(artifacts(), receipt.buildDigest, "native", "answer.node");
    const good = readFileSync(binary);

    // A new file in its place, never a write into it: this process maps the loaded addon. On Linux, a truncation of a
    // mapped library drops its relocated pages, and at exit the process calls a destructor that is not relocated: a
    // segmentation fault after every test passed.
    const replace = (bytes: Buffer) => {
        writeFileSync(`${binary}.new`, bytes);
        renameSync(`${binary}.new`, binary);
    };

    chmodSync(join(artifacts(), receipt.buildDigest, "native"), 0o755);
    replace(Buffer.concat([good.subarray(0, -1), Buffer.from([good.at(-1)! ^ 1])]));
    assert.throws(() => builder.native.load("glyph", "answer"), /changed on disk/);
    replace(good);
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
    assert.equal(liveReceipt(dropIns, "glyph")?.buildDigest, receipt.buildDigest);

    // The approved v2 lockfile builds the same bytes again: one combined card.
    const again = await builder.preview({ spec: "@test/glyph@2.0.0" });

    assert.equal(again.phase, "combined");
    assert.match(
        (await builder.activate(owner(app), again.digest)) as string,
        /is on, built on this machine/,
    );
    assert.equal((globalThis as { __glyph?: string }).__glyph, "v2:43");

    // An Undo whose kept artifacts changed is refused: nothing unapproved goes live.
    const running = app.loader.runningVersion("glyph.ts");
    const v1Folder = join(artifacts(), receipt.buildDigest);

    chmodSync(v1Folder, 0o755);
    chmodSync(join(v1Folder, "glyph.ts"), 0o644);
    writeFileSync(join(v1Folder, "glyph.ts"), "export default () => {};\n");
    await assert.rejects(
        app.loader.applyStaged("glyph.ts", { undo: true, still: () => {} }),
        /has a changed glyph\.ts/,
    );
    assert.equal(app.loader.runningVersion("glyph.ts"), running);
    assert.match(readFileSync(join(dropIns, "glyph.ts"), "utf8"), /"v2:"/);
});

test("a git source is pinned to its commit, and a link in it is refused", async (t) => {
    if (skip || native) {
        return t.skip(skip || native || undefined);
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
    assert.equal(source.files.get("src/server.ts")?.toString(), files["src/server.ts"]);
    assert.equal(existsSync(trap), false);

    // A moved branch is refused where a commit is expected.
    await assert.rejects(
        fetchGitSource(gitSpec(`git+${url}#main`), { transport, expected: linked }),
        /not the approved/,
    );

    // The whole build from the commit, through both cards, from the local repository.
    builder.gitRemote = (asked) => (asked === url ? repo : undefined);

    try {
        const preview: BuildPreview = await builder.preview({ spec: `git+${url}#main` });

        assert.equal(preview.phase, "lockfile");
        assert.equal(
            preview.phase === "lockfile" && preview.lockfile.source.kind === "git"
                ? preview.lockfile.source.commitSha
                : undefined,
            clean,
        );

        const built = await builder.run(preview.digest, undefined, "glyph");

        assert.match(await builder.activate(owner(app), built.digest, "glyph"), /is on/);
        assert.equal((globalThis as { __glyph?: string }).__glyph, "v1:42");
        assert.equal(existsSync(trap), false);
    } finally {
        builder.gitRemote = () => undefined;
    }
});

test("git that exits before it reads its input is no broken pipe: its own exit code counts", async () => {
    const home = join(root, "git-epipe");

    mkdirSync(home, { recursive: true });

    // `git --version` reads no input: writing 8 MiB to it breaks the pipe, and git still succeeds.
    const out = await git(["--version"], {
        home,
        pinned: [],
        input: "x".repeat(8 * 1024 * 1024),
        limit: 1024 * 1024,
    });

    assert.match(out.toString(), /^git version/);
    // A git that fails early reports its own error, not the broken pipe.
    await assert.rejects(
        git(["no-such-command"], {
            home,
            pinned: [],
            input: "x".repeat(8 * 1024 * 1024),
            limit: 1024,
        }),
        (error: Error) => /git failed/.test(error.message) && !/EPIPE/.test(error.message),
    );
});

// Windows keeps a loaded native addon's file open: removing its folder fails with EPERM, after the build went live.
test("a kept build whose files are in use stays for the next collection, and the collection never throws", () => {
    const directory = join(root, "collect");
    const builds = join(directory, ".artifacts", "mod");
    const busy = join(builds, "a".repeat(64));
    const old = join(builds, "b".repeat(64));

    for (const folder of [busy, old]) {
        mkdirSync(join(folder, "native"), { recursive: true });
        writeFileSync(join(folder, "native", "addon.node"), "x");
    }

    const rmSync = fs.rmSync;

    fs.rmSync = ((path: string, options?: fs.RmOptions) => {
        if (path === busy) {
            throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), {
                code: "EPERM",
            });
        }

        rmSync(path, options);
    }) as typeof fs.rmSync;
    syncBuiltinESMExports();

    try {
        collectBuilds(directory, "mod", new Set());
        assert.equal(existsSync(old), false, "the build not in use is gone");
        assert.equal(existsSync(busy), true, "the build in use stays");
    } finally {
        fs.rmSync = rmSync;
        syncBuiltinESMExports();
    }

    // Once the file is free (after a restart), the next collection of the module removes it.
    collectBuilds(directory, "mod", new Set());
    assert.equal(existsSync(busy), false);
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

    // Windows holds a build in no Job object: its card says what the OS does not limit there.
    const windows = sandboxDisclosure("env-only-fallback", "win32");

    assert.match(windows, /does not block its network/);
    assert.match(windows, /does not limit what the build reads or writes, or its memory/);
    assert.match(windows, /only the Node worker has a heap limit/);
    assert.match(windows, /the bundler it started ends when it loses its pipe/);
    assert.doesNotMatch(sandboxDisclosure("env-only-fallback", "linux"), /Windows/);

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
            ["preview-lockfile"],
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

test("the owner builds through the conversation cards, and a decline changes nothing", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    const id = await newSession(app);
    // Not `say`: it waits for the turn, which waits for the card.
    const send = (text: string) =>
        app.commands.submit(id, owner(app), { text, requestId: crypto.randomUUID() });

    const card = async () => {
        await until(
            () => app.approvals.forConversation(id).length > 0 || !app.isBusy(id),
            "a build card",
            60_000,
        );

        const approval = app.approvals.forConversation(id)[0];

        assert.ok(approval?.customization?.build, JSON.stringify(await modelTexts(app, id)));
        assert.equal(approval.ownerOnly, true);

        return approval as typeof approval & {
            customization: { build: { phase: string; digest: string } };
        };
    };

    const allow = (approval: Awaited<ReturnType<typeof card>>) =>
        app.customizations.allow(approval.id, owner(app), undefined, {
            schema: "build",
            digest: approval.customization.build.digest,
        });

    // Decline the lockfile card: nothing is built, kept, or installed.
    await send("build @test/card@1.0.0");

    const declined = await card();

    assert.equal(declined.customization.build.phase, "lockfile");
    await app.answerApproval(declined.id, false, owner(app));
    await until(() => !app.isBusy(id), "the decline");
    assert.equal(existsSync(join(dropIns, "card.ts")), false);
    assert.equal(existsSync(join(dropIns, ".artifacts", "card")), false);
    assert.match((await modelTexts(app, id)).join("\n"), /declined the build/);

    // The lockfile card, then the card of the built files: then it is on.
    await send("build @test/card@1.0.0");

    const lockfile = await card();

    assert.equal(lockfile.customization.build.phase, "lockfile");
    await assert.rejects(
        app.customizations.allow(lockfile.id, owner(app), undefined, {
            schema: "build",
            digest: "another",
        }),
        { status: 409 },
    );
    await allow(lockfile);
    await until(
        () => app.approvals.forConversation(id)[0]?.id !== lockfile.id || !app.isBusy(id),
        "the artifacts card",
        60_000,
    );

    const built = await card();

    assert.equal(built.customization.build.phase, "artifacts");
    assert.equal(existsSync(join(dropIns, "card.ts")), false, "nothing is live before the tap");
    await allow(built);
    await until(() => !app.isBusy(id), "the build", 60_000);
    assert.equal(app.loader.enabled("card.ts"), true, JSON.stringify(await modelTexts(app, id)));
    assert.equal((globalThis as { __card?: string }).__card, "on");
});
