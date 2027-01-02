// Machine builds (design §3, acceptance tests 1 and 2; beta 5 §2.4 rule 3, F bugs 2 and 3): a locked npm build with a
// prebuilt N-API addon through two cards and one, the addon's check, an update and its offline Undo, and a git source
// pinned to its commit. The preparation before card 1: a bounded, verified fetch on every platform, and the offline
// build before the card only with an OS network sandbox. An addon with a sidecar library, and no false "Restart
// required". Public npm and remote git hosts are never contacted: a stand-in registry and a local repository take their
// place.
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
import dns from "node:dns";
import net from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { after, before, test } from "node:test";
import type {
    BuildArtifactPreview,
    BuildCombinedPreview,
    BuildLockfilePreview,
    BuildPreview,
} from "../src/server/api/dep-builder.ts";
import { readArchive } from "../src/server/dep-archive.ts";
import { fetchGitSource, git, gitSpec, publicAddress } from "../src/server/dep-git-source.ts";
import { FETCH_LIMITS } from "../src/server/dep-fetcher.ts";
import { hostPlatform, sha256 } from "../src/server/dep-lockfile.ts";
import type { DepBuilder } from "../src/server/dep-npm-bridge.ts";
import {
    nodePermissionFlags,
    runSandboxed,
    sandboxDisclosure,
    sandboxedCommand,
    sandboxMode,
} from "../src/server/dep-sandbox.ts";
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
/** The test addon's bytes: `answer` 42 and 43. */
let answers: { one: Buffer; two: Buffer };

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
    // Every module of the tests needs `pad-dep`, also where the test addon cannot be made (no C compiler on Windows).
    publish("pad-dep", "1.0.0", {
        "package.json": JSON.stringify({ name: "pad-dep", version: "1.0.0", main: "index.js" }),
        "index.js": 'module.exports = function (text) { return "v1:" + text; };\n',
    });
    publish("pad-dep", "2.0.0", {
        "package.json": JSON.stringify({ name: "pad-dep", version: "2.0.0", main: "index.js" }),
        "index.js": 'module.exports = function (text) { return "v2:" + text; };\n',
    });

    const one = platform && addon(42);
    const two = platform && addon(43);

    if (!platform || !one || !two) {
        native = "needs a supported platform and a C compiler for the test addon";

        return;
    }

    answers = { one, two };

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

/** Through the cards this machine gives: 1 with an OS network sandbox, 2 without. */
async function throughCards(spec: string, action?: "install" | "update") {
    const prepared = await builder.prepare({ spec, action });
    const card: BuildPreview =
        prepared.cards === 2 ? await builder.run(prepared.preview.digest) : prepared.preview;

    return { prepared, card, result: await builder.activate(owner(app), card.digest) };
}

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

    // The 2-card path of `env-only-fallback` (Windows, Linux without user namespaces), on every machine.
    builder.noSandbox = true;
    t.after(() => (builder.noSandbox = false));

    assert.equal(app.depth.depBuilder !== undefined, true);
    assert.equal(builder.status().sandboxMode, "env-only-fallback");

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
    assert.equal(lockfile.sandboxMode, "env-only-fallback");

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

    // With an OS network sandbox, the approved v2 lockfile builds the same bytes again before its 1 card, which says so.
    builder.noSandbox = false;

    const again = await throughCards("@test/glyph@2.0.0");

    if (again.prepared.cards === 1) {
        assert.equal(again.card.phase, "combined");
        assert.equal((again.card as BuildCombinedPreview).deterministicMatch, true);
        assert.match(again.card.summary, /The same bytes as the build you approved before/);
    }

    assert.match(again.result, /is on, built on this machine/);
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
    builder.noSandbox = true;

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
        builder.noSandbox = false;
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

    const sandboxed = (flags: readonly string[]) =>
        runSandboxed({
            command: process.execPath,
            args: [
                ...flags,
                "-e",
                `require("net").connect(443, "93.184.215.14").on("error", (e) => { console.log("net", e.code); try { require("fs").readFileSync(${JSON.stringify(join(root, "data", "config.json"))}); console.log("read") } catch (e) { console.log("fs", e.code) } }).on("connect", () => console.log("connected"))`,
            ],
            workdir: work,
            readable: [],
            executable: [],
            timeoutMs: 20_000,
        });
    // `unshare --net` takes only the network away (its card says no more); `sandbox-exec` and `bwrap` also hide the
    // files outside the folders of the run.
    const hidesFiles = !sandboxedCommand({
        command: process.execPath,
        args: [],
        workdir: work,
        readable: [],
        executable: [],
        timeoutMs: 0,
    }).command.endsWith("/unshare");
    const result = await sandboxed([]);

    assert.doesNotMatch(result.stdout, hidesFiles ? /connected|read/ : /connected/);
    assert.match(result.stdout, /net E/);

    // As the build's Node worker runs, with Node's permission model where this Node has it: in every OS sandbox, no
    // connection and no read outside the folders of the run.
    const flags = nodePermissionFlags({ readable: [], workdir: work });

    if (flags.length > 0) {
        const worker = await sandboxed(flags);

        assert.doesNotMatch(worker.stdout, /connected|read/);
        assert.match(worker.stdout, /net E/);
        assert.match(worker.stdout, /fs E/);
    }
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

    // Without an OS network sandbox: 2 cards. Decline the lockfile card: nothing is built, kept, or installed.
    builder.noSandbox = true;
    t.after(() => (builder.noSandbox = false));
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

    // With an OS network sandbox: 1 card shows the lockfile and the built bytes, and the tap turns it on.
    if (sandboxMode() === "env-only-fallback") {
        return;
    }

    builder.noSandbox = false;
    publish("@test/card", "1.0.1", {
        "package.json": JSON.stringify({
            name: "@test/card",
            version: "1.0.1",
            piPocket: { module: "card", api: 2, build: { serverEntry: "src/server.ts" } },
        }),
        "src/server.ts": `export default function setup(_host: any, web: any) {
    (globalThis as any).__card = "on 1.0.1";
    web.onDispose(() => {});
}
`,
    });
    await send("build @test/card@1.0.1");

    const one = await card();

    assert.equal(one.customization.build.phase, "combined");
    assert.equal(existsSync(join(dropIns, "card", "build.ts")), true, "1.0.0 is still live");
    assert.equal(
        (globalThis as { __card?: string }).__card,
        "on",
        "nothing is live before the tap",
    );
    await allow(one);
    await until(() => !app.isBusy(id), "the build", 60_000);
    assert.equal(app.approvals.forConversation(id).length, 0, "no second card");
    assert.equal((globalThis as { __card?: string }).__card, "on 1.0.1");
});

/** The hex build folders kept for `module`. */
const builds = (module: string) =>
    existsSync(join(dropIns, ".artifacts", module))
        ? readdirSync(join(dropIns, ".artifacts", module))
              .filter((name) => /^[a-f0-9]{64}$/.test(name))
              .sort()
        : [];

/** A release of module `module` (package `@test/<module>`), with `pad-dep` and install scripts that must never run. */
function plain(module: string, version: string, extra: Record<string, unknown> = {}) {
    publish(
        `@test/${module}`,
        version,
        {
            "package.json": JSON.stringify({
                name: `@test/${module}`,
                version,
                piPocket: { module, api: 2, build: { serverEntry: "src/server.ts" } },
                dependencies: { "pad-dep": "^1.0.0" },
                scripts: { preinstall: script, postinstall: script, prepare: script },
                ...extra,
            }),
            "src/server.ts": `import pad from "pad-dep";

export default function setup(_host: any, web: any) {
    (globalThis as any).__${module} = pad("${version}");
    web.onDispose(() => {});
}
`,
        },
        { hasInstallScript: true },
    );
}

/**
 * The offline net-block shim of the showcases (`data-lab/dev/offline-net-block.mjs`), in this process: every socket,
 * name lookup and `fetch` that leaves the loopback fails and is noted.
 */
function blockNetwork(): { attempts: string[]; restore: () => void } {
    const attempts: string[] = [];
    const local = (host: unknown) =>
        host === undefined ||
        host === "localhost" ||
        host === "::1" ||
        /^127\./.test(String(host)) ||
        String(host).startsWith("/");
    const connect = net.Socket.prototype.connect;
    const lookup = dns.lookup;
    const fetch = globalThis.fetch;

    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const host =
            typeof first === "object" && first !== null
                ? ((first as { path?: string; host?: string }).path ??
                  (first as { host?: string }).host)
                : typeof args[1] === "string"
                  ? args[1]
                  : undefined;

        if (!local(host)) {
            attempts.push(`connect ${String(host)}`);
            process.nextTick(() => this.destroy(new Error("offline test")));

            return this;
        }

        return connect.apply(this, args as never);
    } as typeof connect;
    dns.lookup = ((host: string, ...rest: unknown[]) => {
        if (!local(host)) {
            attempts.push(`dns ${host}`);

            const callback = rest.at(-1) as (error: Error) => void;

            process.nextTick(() => callback(new Error("offline test")));

            return {};
        }

        return (lookup as (...all: unknown[]) => unknown)(host, ...rest);
    }) as typeof dns.lookup;
    globalThis.fetch = (async (input: unknown) => {
        attempts.push(`fetch ${String(input)}`);

        throw new TypeError("offline test");
    }) as typeof fetch;

    return {
        attempts,
        restore: () => {
            net.Socket.prototype.connect = connect;
            dns.lookup = lookup;
            globalThis.fetch = fetch;
        },
    };
}

test("with an OS network sandbox, the build runs before its 1 card: offline, with no package script, and nothing live", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    if (sandboxMode() === "env-only-fallback") {
        return t.skip("this machine has no OS network sandbox: the 2-card test covers it");
    }

    plain("prep", "1.0.0");

    // Each address the preparation asks for, and how often.
    const asked = new Map<string, number>();
    const fetch = builder.fetch;

    builder.fetch = async (url, init) => {
        asked.set(String(url), (asked.get(String(url)) ?? 0) + 1);

        return fetch(url, init);
    };

    const offline = blockNetwork();
    let prepared;

    try {
        prepared = await builder.prepare({ spec: "@test/prep@1.0.0" });
    } finally {
        offline.restore();
        builder.fetch = fetch;
    }

    assert.equal(prepared.cards, 1);
    assert.equal(prepared.sandboxMode, sandboxMode());
    assert.equal(prepared.preview.phase, "combined");

    const card = prepared.preview as BuildCombinedPreview;
    const receipt = card.artifacts.receipt;

    // The bundling made no connection, and asked the registry for nothing: each address once, all by the fetch.
    assert.deepEqual(offline.attempts, []);
    assert.deepEqual(
        [...asked].filter(([, times]) => times !== 1),
        [],
        "each address is fetched once, before the build",
    );
    assert.equal(prepared.fetched.packages, Object.keys(card.lockfile.lockfile.packages).length);
    assert.ok(prepared.fetched.bytes > 0);
    assert.equal(prepared.fetched.lockfileSha256, card.lockfile.lockfile.lockfileSha256);
    assert.equal(existsSync(marker), false, "no package script ran");

    // Built before the tap: the card has every built byte, and the tap binds them. Nothing is live.
    assert.deepEqual(builds("prep"), [receipt.buildDigest]);
    assert.equal(
        prepared.files?.["prep.ts"],
        sha256(readFileSync(join(dropIns, ".artifacts", "prep", receipt.buildDigest, "prep.ts"))),
    );
    assert.match(card.summary, /Built before this card, offline/);
    assert.equal(card.deterministicMatch, false);
    assert.equal(existsSync(join(dropIns, "prep.ts")), false);
    assert.equal(app.loader.enabled("prep.ts"), false);
    assert.equal((globalThis as { __prep?: string }).__prep, undefined);

    assert.match(await builder.activate(owner(app), card.digest), /is on/);
    assert.equal((globalThis as { __prep?: string }).__prep, "v1:1.0.0");
});

test("in env-only-fallback, nothing is unpacked or bundled before the first tap, also for a lockfile approved before", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    builder.noSandbox = true;
    t.after(() => (builder.noSandbox = false));
    plain("later", "1.0.0");

    const first = await builder.prepare({ spec: "@test/later@1.0.0" });

    assert.equal(first.cards, 2);
    assert.equal(first.sandboxMode, "env-only-fallback");
    assert.equal(first.preview.phase, "lockfile");
    assert.equal(first.files, undefined);
    assert.deepEqual(builds("later"), [], "nothing built before the tap");
    assert.match(first.preview.summary, /Next: after your tap/);

    // The tap on the lockfile card: then the build, and the card of the built bytes.
    const built = await builder.run(first.preview.digest);

    assert.equal(built.phase, "artifacts");
    assert.equal(existsSync(marker), false, "no package script ran");
    await builder.activate(owner(app), built.digest);
    assert.equal((globalThis as { __later?: string }).__later, "v1:1.0.0");

    // The same lockfile, approved before: still its lockfile card first, with nothing unpacked or bundled for it.

    const again = await builder.prepare({ spec: "@test/later@1.0.0", action: "update" });

    assert.equal(again.cards, 2);
    assert.equal(again.preview.phase, "lockfile");
    assert.deepEqual(builds("later"), [built.receipt.buildDigest]);
});

test("the fetch before card 1 stays in its caps and verifies every input, with and without an OS network sandbox", async (t) => {
    if (skip) {
        return t.skip(skip);
    }

    const limits = FETCH_LIMITS as { packages: number; total: number };
    const caps = { ...limits };

    t.after(() => {
        Object.assign(limits, caps);
        builder.noSandbox = false;
    });

    // A dependency whose tarball is not the bytes its integrity names (a registry or a cache that lies).
    publish("lying-dep", "1.0.0", {
        "package.json": JSON.stringify({ name: "lying-dep", version: "1.0.0" }),
    });
    registry.set(
        `${REGISTRY}/lying-dep/-/lying-dep-1.0.0.tgz`,
        tar({ "package.json": JSON.stringify({ name: "lying-dep", version: "1.0.0", x: 1 }) }),
    );
    // A dependency whose tarball is not on the registry.
    publish("elsewhere-dep", "1.0.0", {
        "package.json": JSON.stringify({ name: "elsewhere-dep", version: "1.0.0" }),
    });
    (
        packuments.get("elsewhere-dep")!.versions["1.0.0"] as { dist: { tarball: string } }
    ).dist.tarball = "https://example.test/elsewhere-dep-1.0.0.tgz";
    plain("lying", "1.0.0", { dependencies: { "lying-dep": "1.0.0" } });
    plain("elsewhere", "1.0.0", { dependencies: { "elsewhere-dep": "1.0.0" } });
    plain("wide", "1.0.0", { dependencies: { "pad-dep": "^1.0.0", "lying-dep": "1.0.0" } });
    plain("roomy", "1.0.0");

    for (const noSandbox of [false, true]) {
        builder.noSandbox = noSandbox;

        const refused = async (spec: string, pattern: RegExp) => {
            await assert.rejects(builder.prepare({ spec }), pattern, `${spec}, ${noSandbox}`);
            assert.deepEqual(builds(spec.slice("@test/".length, spec.indexOf("@", 1))), []);
        };

        await refused("@test/lying@1.0.0", /lying-dep@1\.0\.0 failed its SHA-512 integrity check/);
        await refused("@test/elsewhere@1.0.0", /elsewhere-dep@1\.0\.0 has no registry tarball/);

        limits.packages = 1;
        await refused("@test/wide@1.0.0", /more than 1 packages/);
        Object.assign(limits, caps);

        limits.total = 16;
        await refused("@test/roomy@1.0.0", /larger than 16 bytes/);
        Object.assign(limits, caps);
    }

    assert.equal(existsSync(marker), false);
});

/**
 * A sidecar shared library with `side_answer()`, and an N-API addon that links it by its install name: as DuckDB's
 * `duckdb.node` links `@rpath/libduckdb.dylib` with `LC_RPATH @loader_path` (`$ORIGIN` on Linux).
 */
function sidecar(): { addon: Buffer; library: Buffer; name: string } | undefined {
    if (process.platform !== "darwin" && process.platform !== "linux") {
        return undefined;
    }

    const darwin = process.platform === "darwin";
    const folder = join(root, "sidecar");
    const name = darwin ? "libside.dylib" : "libside.so";

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "side.c"), "int side_answer(void) { return 7; }\n");
    writeFileSync(
        join(folder, "addon.c"),
        `#include <stdint.h>
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
extern int napi_create_int32(napi_env, int32_t, napi_value*);
extern int napi_set_named_property(napi_env, napi_value, const char*, napi_value);
extern int side_answer(void);
__attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) { return 8; }
__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value v; napi_create_int32(env, side_answer(), &v); napi_set_named_property(env, exports, "answer", v); return exports;
}
`,
    );

    const library = spawnSync("cc", [
        "-shared",
        "-fPIC",
        "-O1",
        ...(darwin ? ["-install_name", `@rpath/${name}`] : [`-Wl,-soname,${name}`]),
        "-o",
        join(folder, name),
        join(folder, "side.c"),
    ]);
    const addon = spawnSync("cc", [
        "-shared",
        "-fPIC",
        "-O1",
        ...(darwin
            ? ["-undefined", "dynamic_lookup", "-Wl,-rpath,@loader_path"]
            : ["-Wl,-rpath,$ORIGIN"]),
        "-o",
        join(folder, "side.node"),
        join(folder, "addon.c"),
        `-L${folder}`,
        "-lside",
    ]);

    return library.status === 0 && addon.status === 0
        ? {
              addon: readFileSync(join(folder, "side.node")),
              library: readFileSync(join(folder, name)),
              name,
          }
        : undefined;
}

test("an addon that links a sidecar library keeps it beside the addon, hashed on the card, and loads: the DuckDB probe", async (t) => {
    const side = !skip && !native ? sidecar() : undefined;

    if (side === undefined) {
        return t.skip(skip || native || "needs macOS or Linux and a C compiler");
    }

    const [os, cpu] = platform!.split("-");
    const prebuild = `@test/side-${platform}`;

    publish(
        prebuild,
        "1.0.0",
        {
            "package.json": JSON.stringify({
                name: prebuild,
                version: "1.0.0",
                os: [os],
                cpu: [cpu],
            }),
            "side.node": side.addon,
            [side.name]: side.library,
        },
        { os: [os], cpu: [cpu] },
    );
    publish("@test/duckprobe", "1.0.0", {
        "package.json": JSON.stringify({
            name: "@test/duckprobe",
            version: "1.0.0",
            piPocket: {
                module: "duckprobe",
                api: 2,
                build: {
                    serverEntry: "src/server.ts",
                    nativeAddons: {
                        side: {
                            minNapiVersion: 8,
                            platforms: {
                                [platform!]: {
                                    package: prebuild,
                                    binaryPath: "side.node",
                                    libraries: [side.name],
                                },
                            },
                        },
                    },
                },
            },
            optionalDependencies: { [prebuild]: "1.0.0" },
        }),
        "src/server.ts": `export default function setup(host: any, web: any) {
    (globalThis as any).__side = host.loadNativeAddon(web, "side").answer;
    web.onDispose(() => {});
}
`,
    });

    const { prepared, card } = await throughCards("@test/duckprobe@1.0.0");
    const artifacts = card.phase === "combined" ? card.artifacts : (card as BuildArtifactPreview);
    const item = artifacts.receipt.nativeAddons.side!;
    const library = item.libraries?.[side.name];

    // The library is in the lockfile, in the receipt with its own SHA-256, and on the card.
    assert.deepEqual(
        (card.phase === "combined"
            ? card.lockfile.lockfile
            : (prepared.preview as BuildLockfilePreview).lockfile
        ).nativeBinaries[0]!.libraries,
        [side.name],
    );
    assert.equal(item.relativePath, "native/side/side.node");
    assert.deepEqual(library, {
        relativePath: `native/side/${side.name}`,
        sha256: sha256(side.library),
        bytes: side.library.length,
    });
    assert.ok(
        artifacts.summary.includes(
            `Library ${side.name} of side: ${side.library.length} bytes, SHA-256 ${sha256(side.library)}.`,
        ),
    );

    // It loads, with its library beside it.
    assert.equal((globalThis as { __side?: number }).__side, 7);

    // A changed byte of the library: the addon does not load.
    const folder = join(dropIns, ".artifacts", "duckprobe", artifacts.receipt.buildDigest);
    const path = join(folder, "native", "side", side.name);
    const good = readFileSync(path);

    chmodSync(join(folder, "native", "side"), 0o755);
    writeFileSync(`${path}.new`, Buffer.concat([good, Buffer.from([0])]));
    renameSync(`${path}.new`, path);
    assert.throws(
        () => builder.native.load("duckprobe", "side"),
        /The library libside\.(dylib|so) of the native addon side of duckprobe changed on disk/,
    );
    writeFileSync(`${path}.new`, good);
    renameSync(`${path}.new`, path);
    assert.equal(builder.native.load<{ answer: number }>("duckprobe", "side").answer, 7);
});

// The staged change must take `<module>/pocket.json`: until `reload.ts` (Track B2) lets it through, this test is a todo.
test(
    "the beta 5 form builds: the manifest's build.native, a library beside a nested addon, and the built manifest",
    {
        todo: "reload.ts must stage <module>/pocket.json (Track B2)",
    },
    async (t) => {
        const side = !skip && !native ? sidecar() : undefined;

        if (side === undefined) {
            return t.skip(skip || native || "needs macOS or Linux and a C compiler");
        }

        const prebuild = `@test/side-${platform}`;

        // `piPocket` is the module's manifest, with `build.native`. The addon is in a folder of its package, and its
        // library right beside it. The build keeps the manifest, with the built paths.
        publish(`${prebuild}-nested`, "1.0.0", {
            "package.json": JSON.stringify({ name: `${prebuild}-nested`, version: "1.0.0" }),
            "prebuilds/side.node": side.addon,
            [`prebuilds/${side.name}`]: side.library,
        });
        publish("@test/duckprobe5", "1.0.0", {
            "package.json": JSON.stringify({
                name: "@test/duckprobe5",
                version: "1.0.0",
                piPocket: {
                    name: "duckprobe5",
                    api: 2,
                    server: "src/server.ts",
                    build: {
                        native: {
                            side: {
                                minNapiVersion: 8,
                                platforms: {
                                    [platform!]: {
                                        package: `${prebuild}-nested`,
                                        binary: "prebuilds/side.node",
                                        libraries: [side.name],
                                    },
                                },
                            },
                        },
                    },
                },
                dependencies: { [`${prebuild}-nested`]: "1.0.0" },
            }),
            "src/server.ts": `export default function setup(host: any, web: any) {
    (globalThis as any).__side5 = host.loadNativeAddon(web, "side").answer;
    web.onDispose(() => {});
}
`,
        });

        const five = await throughCards("@test/duckprobe5@1.0.0");
        const built =
            five.card.phase === "combined"
                ? five.card.artifacts
                : (five.card as BuildArtifactPreview);

        assert.match(five.result, /is on/);
        assert.equal((globalThis as { __side5?: number }).__side5, 7);
        assert.equal(
            built.receipt.nativeAddons.side!.libraries?.[side.name]?.sha256,
            sha256(side.library),
        );
        assert.deepEqual(
            JSON.parse(readFileSync(join(dropIns, "duckprobe5", "pocket.json"), "utf8")).server,
            "duckprobe5.ts",
        );
        assert.ok(
            built.receipt.artifacts["duckprobe5/pocket.json"],
            "the card hashes the built manifest",
        );
    },
);

test("a build says Restart required only when the server's native addon changes its bytes", async (t) => {
    if (skip || native) {
        return t.skip(skip || native || undefined);
    }

    const [os, cpu] = platform!.split("-");
    const prebuild = `@test/steady-${platform}`;

    for (const [version, binary] of [
        ["1.0.0", answers.one],
        ["1.1.0", answers.one],
        ["2.0.0", answers.two],
    ] as const) {
        publish(
            prebuild,
            version,
            {
                "package.json": JSON.stringify({ name: prebuild, version, os: [os], cpu: [cpu] }),
                "answer.node": binary,
            },
            { os: [os], cpu: [cpu] },
        );
        publish("@test/steady", version, {
            "package.json": JSON.stringify({
                name: "@test/steady",
                version,
                piPocket: {
                    module: "steady",
                    api: 2,
                    build: {
                        serverEntry: "src/server.ts",
                        nativeAddons: {
                            answer: {
                                minNapiVersion: 8,
                                platforms: {
                                    [platform!]: { package: prebuild, binaryPath: "answer.node" },
                                },
                            },
                        },
                    },
                },
                optionalDependencies: { [prebuild]: version },
            }),
            "src/server.ts": `export default function setup(host: any, web: any) {
    (globalThis as any).__steady = "${version}:" + host.loadNativeAddon(web, "answer").answer;
    web.onDispose(() => {});
}
`,
        });
    }

    const steady = () => (globalThis as { __steady?: string }).__steady;

    // A first install: nothing old is loaded.
    const install = await throughCards("@test/steady@1.0.0");

    assert.equal(steady(), "1.0.0:42");
    assert.doesNotMatch(install.result, /Restart required/);

    // New JavaScript, the same addon bytes: the loaded addon is the approved one.
    const same = await throughCards("@test/steady@1.1.0", "update");

    assert.equal(steady(), "1.1.0:42");
    assert.doesNotMatch(same.result, /Restart required/);
    assert.equal(builder.status().restartRequired.includes("steady"), false);

    // Other addon bytes: Node cannot unload the old ones.
    const changed = await throughCards("@test/steady@2.0.0", "update");

    assert.match(changed.result, /Restart required/);
    assert.equal(builder.status().restartRequired.includes("steady"), true);
});
