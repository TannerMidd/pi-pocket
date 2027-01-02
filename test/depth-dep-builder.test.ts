// Part 3 (machine-built dependencies, Track 4). Acceptance test 1: an npm extension with a prebuilt N-API addon is
// locked, approved, built offline without its install scripts, checked byte for byte, loaded, refused when tampered,
// rebuilt behind one card when the lockfile matches, updated, and undone offline with no rebuild. Test 2: a git source
// is pinned to its commit, a symlink that escapes is refused, and no git hook runs. Public npm and git hosts are never
// contacted: Track 4's `fetch` and `gitRemote` seams stand in for them, as `app.gallery.fetch` does for npm previews.
//
// The native addon is a real one: `@earendil-works/pi-tui` ships N-API prebuilds for all 5 platforms.
import { cleanUp, root } from "./helpers.ts";
import {
    DEP_BUILDER_SEAM,
    type DepBuilderSeam,
    type DepthWorld,
    landed,
    openWorld,
    seamOf,
} from "./fixtures/depth-kit.ts";
import { tar } from "./npm-tar.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type {
    BuildArtifactPreview,
    BuildCombinedPreview,
    BuildLockfilePreview,
    SupportedPlatformArch,
} from "../src/server/api/dep-builder.ts";
import { pinnedBundler } from "../src/server/dep-builder.ts";
import { approvedBuilds, liveReceipt, removeFolder } from "../src/server/dep-receipt.ts";

after(cleanUp);

const REGISTRY = "https://registry.npmjs.org";
const PLATFORMS: Readonly<Record<SupportedPlatformArch, string>> = {
    "darwin-arm64": "darwin/prebuilds/darwin-arm64/darwin-platform.node",
    "darwin-x64": "darwin/prebuilds/darwin-x64/darwin-platform.node",
    "linux-x64": "linux/prebuilds/linux-x64/linux-platform-x11.node",
    "linux-arm64": "linux/prebuilds/linux-arm64/linux-platform-x11.node",
    "win32-x64": "win32/prebuilds/win32-x64/win32-platform.node",
};
const HOST = `${process.platform}-${process.arch}` as SupportedPlatformArch;
const NAME = "@depth/native-demo";
const MODULE = "nativedemo";
const FILE = `${MODULE}.ts`;
const ran = join(root, "dep-code-ran");

const sha = (algorithm: "sha256" | "sha512", bytes: Buffer) =>
    createHash(algorithm)
        .update(bytes)
        .digest(algorithm === "sha512" ? "base64" : "hex");

/** A stand-in for registry.npmjs.org, and the addresses fetched. */
function registry() {
    const files = new Map<string, Buffer>();
    const fetched: string[] = [];
    let offline = false;

    const publish = (name: string, version: string, bytes: Buffer) => {
        const tarball = `${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
        const integrity = `sha512-${sha("sha512", bytes)}`;
        const metadata = Buffer.from(
            JSON.stringify({ name, version, dist: { tarball, integrity } }),
        );
        const path = `${REGISTRY}/${name.replace("/", "%2f")}`;

        files.set(`${path}/${version}`, metadata);
        files.set(`${path}/latest`, metadata);
        files.set(tarball, bytes);

        return { tarball, integrity };
    };

    return {
        publish,
        fetched,
        goOffline: () => (offline = true),
        async fetch(url: string): Promise<Response> {
            assert.equal(offline, false, `fetched ${url} while offline`);
            fetched.push(url);

            const bytes = files.get(url);

            return bytes === undefined
                ? new Response("not found", { status: 404 })
                : new Response(new Uint8Array(bytes));
        },
    };
}

/** Publish version `version` of the demo extension and its 5 platform packages. */
function publishDemo(npm: ReturnType<typeof registry>, version: string) {
    const prebuilds = join(
        import.meta.dirname,
        "..",
        "node_modules",
        "@earendil-works",
        "pi-tui",
        "native",
    );
    const script = `node -e "require('fs').appendFileSync('${ran.replaceAll("\\", "/")}', 'script\\n')"`;
    const platforms = Object.fromEntries(
        Object.keys(PLATFORMS).map((platform) => [
            platform,
            { package: `${NAME}-${platform}`, binaryPath: "platform.node" },
        ]),
    );
    const platformTarballs: Record<string, string> = {};

    for (const [platform, path] of Object.entries(PLATFORMS)) {
        const name = `${NAME}-${platform}`;
        const [os, cpu] = platform.split("-");

        platformTarballs[platform] = npm.publish(
            name,
            version,
            tar({
                "package.json": JSON.stringify({
                    name,
                    version,
                    os: [os],
                    cpu: [cpu],
                    scripts: { postinstall: script },
                }),
                "platform.node": readFileSync(join(prebuilds, path)),
            }),
        ).tarball;
    }

    const main = npm.publish(
        NAME,
        version,
        tar({
            "package.json": JSON.stringify({
                name: NAME,
                version,
                scripts: { preinstall: script, postinstall: script, prepare: script },
                optionalDependencies: Object.fromEntries(
                    Object.keys(PLATFORMS).map((platform) => [`${NAME}-${platform}`, version]),
                ),
                piPocket: {
                    module: MODULE,
                    api: 2,
                    build: {
                        serverEntry: "server.ts",
                        nativeAddons: { platform: { minNapiVersion: 8, platforms } },
                    },
                },
            }),
            "server.ts": `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(ran)}, "server ${version}\\n");
export default (host: any, web: any) => {
    web.route("GET", "addon", () => ({ version: "${version}", type: typeof host.loadNativeAddon(web, "platform") }));
};
`,
        }),
    );

    return { main, platformTarballs };
}

async function build<T>(world: DepthWorld, step: string, body: object): Promise<T> {
    const reply = await world.call<T>(`extensions/build/${step}`, { body });

    assert.equal(reply.status, 200, `${step}: ${reply.text}`);

    return reply.body;
}

function builder(t: TestContext, world: DepthWorld): DepBuilderSeam | undefined {
    const seam = seamOf<DepBuilderSeam>(world.app.depth.depBuilder, DEP_BUILDER_SEAM);

    if (!landed(t, 4, seam !== undefined, "DepBuilder.fetch and gitRemote (depth-kit.ts)")) {
        return undefined;
    }

    // esbuild is an optional dependency: without it, builds answer 503.
    if (world.app.depth.depBuilder?.status().bundler === undefined) {
        t.skip("Track 4: the pinned esbuild is not installed (an optional dependency)");

        return undefined;
    }

    // These tests follow the 2 cards of `env-only-fallback` on every machine (beta 5 §2.4 rule 3). With an OS network
    // sandbox, 1 card shows both (`dep-builder.test.ts`).
    world.app.depth.depBuilder!.noSandbox = true;

    return seam;
}

const codeRan = () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []);

test("a prebuilt native addon is locked, built offline, checked, loaded, and undone with no rebuild", async (t) => {
    const world = await openWorld(["depBuilder"]);

    try {
        const seam = builder(t, world);

        if (seam === undefined) {
            return;
        }

        const npm = registry();
        const v1 = publishDemo(npm, "1.0.0");

        seam.fetch = npm.fetch;

        // Phase 1: the lockfile, with only this platform's prebuild, and no code run.
        const locked = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: `${NAME}@1.0.0`,
        });

        assert.equal(locked.phase, "lockfile");
        assert.equal(locked.lockfile.platform, HOST);
        assert.deepEqual(
            locked.lockfile.nativeBinaries.map(({ platform }) => platform),
            [HOST],
        );
        // The extension is the lockfile's source; `packages` keys are install paths (`node_modules/<name>`).
        assert.equal(
            locked.lockfile.source.kind === "npm" && locked.lockfile.source.integrity,
            v1.main.integrity,
        );

        for (const [platform, tarball] of Object.entries(v1.platformTarballs)) {
            assert.equal(npm.fetched.includes(tarball), platform === HOST, platform);
        }

        assert.equal(locked.sandboxMode, "env-only-fallback");
        assert.deepEqual(codeRan(), [], "no code before approval");

        // Stage B offline, then Phase 2: every built byte has its hash, and no install script ran.
        const built = await build<BuildArtifactPreview>(world, "run", {
            module: MODULE,
            digest: locked.digest,
        });
        const artifacts = join(world.folder, ".artifacts", MODULE, built.receipt.buildDigest);

        assert.equal(built.phase, "artifacts");
        assert.equal(built.restartRequiredOnUpdateOrUndo, true);

        for (const [path, { sha256 }] of Object.entries(built.receipt.artifacts)) {
            assert.equal(sha("sha256", readFileSync(join(artifacts, path))), sha256, path);
        }

        const addon = built.receipt.nativeAddons.platform!;
        const addonPath = join(artifacts, addon.relativePath);

        assert.equal(addon.platform, HOST);
        assert.equal(sha("sha256", readFileSync(addonPath)), addon.sha256);
        assert.deepEqual(codeRan(), [], "no install script, no module code");

        await build(world, "activate", { module: MODULE, digest: built.digest });

        // A changed byte is refused before the addon loads; the approved bytes load.
        // Kept artifacts are read-only (files 0o444, folders 0o555): open them up to tamper.
        chmodSync(dirname(addonPath), 0o755);
        chmodSync(addonPath, 0o644);

        const bytes = readFileSync(addonPath);
        const tampered = Buffer.from(bytes);

        tampered.writeUInt8(tampered.readUInt8(tampered.length - 1) ^ 0xff, tampered.length - 1);
        writeFileSync(addonPath, tampered);
        assert.notEqual((await world.call(`x/${MODULE}/addon`)).status, 200);
        writeFileSync(addonPath, bytes);
        assert.deepEqual((await world.call(`x/${MODULE}/addon`)).body, {
            version: "1.0.0",
            type: "object",
        });

        // The same lockfile again: without an OS network sandbox, the lockfile card first (nothing is built before the
        // tap). With one, 1 combined card that says it is the build approved before.
        const again = await build<BuildCombinedPreview | BuildLockfilePreview>(
            world,
            "preview-lockfile",
            { spec: `${NAME}@1.0.0` },
        );

        assert.equal(again.phase, "lockfile");

        const sandbox = world.app.depth.depBuilder!;

        sandbox.noSandbox = false;

        if (sandbox.status().sandboxMode !== "env-only-fallback") {
            const one = await build<BuildCombinedPreview>(world, "preview-lockfile", {
                spec: `${NAME}@1.0.0`,
            });

            assert.equal(one.phase, "combined");
            assert.equal(one.deterministicMatch, true);
            assert.equal(one.artifacts.receipt.buildDigest, built.receipt.buildDigest);
        }

        sandbox.noSandbox = true;

        // v2, then Undo: v1 again, offline, from the kept artifacts.
        publishDemo(npm, "1.1.0");

        const locked2 = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: `${NAME}@1.1.0`,
        });
        const built2 = await build<BuildArtifactPreview>(world, "run", {
            module: MODULE,
            digest: locked2.digest,
        });

        await build(world, "activate", { module: MODULE, digest: built2.digest });

        const kept = readdirSync(join(world.folder, ".artifacts", MODULE)).sort();

        npm.goOffline();
        await world.undo(FILE);
        assert.deepEqual(readdirSync(join(world.folder, ".artifacts", MODULE)).sort(), kept);
        assert.equal(liveReceipt(world.folder, MODULE)?.buildDigest, built.receipt.buildDigest);
    } finally {
        await world.close();

        // Kept artifacts are read-only: remove them before cleanUp. Windows keeps the file of a loaded native addon
        // open until the process ends, and Node cannot unload it: this test process loaded the v1 addon, so its file
        // stays, and cleanUp says what it could not remove.
        try {
            removeFolder(join(world.folder, ".artifacts"));
        } catch (error) {
            if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") {
                throw error;
            }
        }
    }
});

test("a git source is pinned to its commit, refuses an escaping symlink, and runs no hook", async (t) => {
    const world = await openWorld(["depBuilder"]);
    const template = join(root, "git-template");
    const trap = join(root, "git-hook-ran");
    const before = process.env.GIT_TEMPLATE_DIR;

    try {
        const seam = builder(t, world);

        if (seam === undefined) {
            return;
        }

        // A hook that every clone made with this environment would get, and run on checkout.
        mkdirSync(join(template, "hooks"), { recursive: true });
        writeFileSync(
            join(template, "hooks", "post-checkout"),
            `#!/bin/sh\necho ran > "${trap}"\n`,
            { mode: 0o755 },
        );
        process.env.GIT_TEMPLATE_DIR = template;

        const work = join(root, "sample-work");
        const bare = join(root, "sample.git");
        const git = (...args: string[]) =>
            execFileSync("git", args, {
                cwd: work,
                env: {
                    ...process.env,
                    GIT_TEMPLATE_DIR: "",
                    GIT_AUTHOR_NAME: "t",
                    GIT_AUTHOR_EMAIL: "t@t",
                    GIT_COMMITTER_NAME: "t",
                    GIT_COMMITTER_EMAIL: "t@t",
                },
            })
                .toString()
                .trim();

        mkdirSync(work, { recursive: true });
        git("init", "-q", "-b", "main");
        writeFileSync(
            join(work, "package.json"),
            JSON.stringify({
                name: "sample-ext",
                version: "1.0.0",
                piPocket: { module: "sample", api: 2, build: { serverEntry: "server.ts" } },
            }),
        );
        writeFileSync(
            join(work, "server.ts"),
            'export default (_host: any, web: any) => web.route("GET", "hi", () => ({ hi: 1 }));\n',
        );
        symlinkSync("../../../../../etc/hosts", join(work, "escape"));
        git("add", "-A");
        git("commit", "-q", "-m", "with a symlink");
        execFileSync("git", ["clone", "-q", "--bare", work, bare], {
            env: { ...process.env, GIT_TEMPLATE_DIR: "" },
        });

        const url = "https://git.example.test/depth/sample.git";

        seam.gitRemote = (asked) => (asked === url ? bare : undefined);

        const refused = await world.call("extensions/build/preview-lockfile", {
            body: { spec: `git+${url}#main` },
        });

        assert.equal(refused.status >= 400 && refused.status < 500, true, refused.text);
        assert.match(refused.text, /symlink|link/i);

        // Without the symlink: pinned to the exact commit, built, and live. No hook ran at any step.
        git("rm", "-q", "escape");
        git("commit", "-q", "-m", "clean");
        execFileSync("git", ["push", "-q", bare, "main"], {
            cwd: work,
            env: { ...process.env, GIT_TEMPLATE_DIR: "" },
        });

        const commit = git("rev-parse", "main");
        const locked = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: `git+${url}#main`,
        });

        assert.equal(locked.lockfile.source.kind, "git");
        assert.equal(
            locked.lockfile.source.kind === "git" && locked.lockfile.source.commitSha,
            commit,
        );

        const built = await build<BuildArtifactPreview>(world, "run", {
            module: "sample",
            digest: locked.digest,
        });

        await build(world, "activate", { module: "sample", digest: built.digest });
        assert.deepEqual((await world.call("x/sample/hi")).body, { hi: 1 });
        assert.equal(existsSync(trap), false, "no git hook ran");
    } finally {
        if (before === undefined) {
            delete process.env.GIT_TEMPLATE_DIR;
        } else {
            process.env.GIT_TEMPLATE_DIR = before;
        }

        await world.close();
        // Kept artifacts are read-only: remove them before cleanUp.
        removeFolder(join(world.folder, ".artifacts"));
    }
});

/**
 * Publish a machine-built extension `module` whose server entry is `server`, with no dependencies. `files` are more
 * files of the package.
 */
function publishPlain(
    npm: ReturnType<typeof registry>,
    module: string,
    server: string,
    files: Readonly<Record<string, string>> = {},
) {
    npm.publish(
        `@depth/${module}`,
        "1.0.0",
        tar({
            "package.json": JSON.stringify({
                name: `@depth/${module}`,
                version: "1.0.0",
                piPocket: { module, api: 2, build: { serverEntry: "server.ts" } },
            }),
            "server.ts": server,
            ...files,
        }),
    );
}

// `web.md` tells authors to import `pi-pocket/store`; a library Pi Pocket supplies may stay out of the package too.
test("a machine build leaves Pi Pocket's own packages as imports, and the module resolves them when it loads", async (t) => {
    const world = await openWorld(["depBuilder"]);

    try {
        const seam = builder(t, world);

        if (seam === undefined) {
            return;
        }

        const npm = registry();

        seam.fetch = npm.fetch;
        publishPlain(
            npm,
            "hostlibs",
            `import { str, table } from "pi-pocket/store";
import { valid } from "semver";
const rows = table("rows", { version: 3, columns: { id: str() }, key: ["id"] });
export default (_host: any, web: any) => {
    web.route("GET", "hi", () => ({ table: rows.name, version: rows.version, valid: valid("1.2.3") }));
};
`,
        );

        const locked = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/hostlibs",
        });
        const built = await build<BuildArtifactPreview>(world, "run", {
            module: "hostlibs",
            digest: locked.digest,
        });
        const code = readFileSync(
            join(world.folder, ".artifacts", "hostlibs", built.receipt.buildDigest, "hostlibs.ts"),
            "utf8",
        );

        assert.match(code, /from "pi-pocket\/store"/);
        assert.match(code, /from "semver"/);
        await build(world, "activate", { module: "hostlibs", digest: built.digest });
        assert.deepEqual((await world.call("x/hostlibs/hi")).body, {
            table: "rows",
            version: 3,
            valid: "1.2.3",
        });

        // Only Pi Pocket's public entries: a private path stays out.
        publishPlain(
            npm,
            "private",
            `import { HttpError } from "pi-pocket/src/server/errors.ts";
export default (_host: any, web: any) => web.route("GET", "hi", () => ({ hi: String(HttpError) }));
`,
        );

        const other = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/private",
        });
        const refused = await world.call("extensions/build/run", {
            body: { module: "private", digest: other.digest },
        });

        assert.equal(refused.status, 400, refused.text);
        assert.match(refused.text, /outside its drop-in or the public Pi Pocket libraries/);
    } finally {
        await world.close();
        // Kept artifacts are read-only: remove them before cleanUp.
        removeFolder(join(world.folder, ".artifacts"));
    }
});

/** A server entry with an owned store of 1 GiB that uses the intent journal. `quota` is its code for `quotaMiB`. */
const storeServer = (quota: string) => `import { str, table } from "pi-pocket/store";
const rows = table("secretrows", { version: 1, columns: { id: str() }, key: ["id"] });
export default (_host: any, web: any) => {
    web.store({ optIn: true, purpose: "Rows.", tables: [rows], durableIntents: true, quotaMiB: ${quota} });
    web.route("GET", "hi", () => ({ hi: 1 }));
};
`;

// As for an npm release: the card discloses the store, and activation refuses a store the card did not cover.
test("the card of the built files discloses the owned store, and activation holds the store to it", async (t) => {
    const world = await openWorld(["depBuilder", "ownedStores"]);

    try {
        const seam = builder(t, world);

        if (seam === undefined) {
            return;
        }

        const npm = registry();

        seam.fetch = npm.fetch;
        publishPlain(npm, "builtstore", storeServer("1024"));

        const locked = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/builtstore",
        });
        const built = await build<BuildArtifactPreview>(world, "run", {
            module: "builtstore",
            digest: locked.digest,
        });

        assert.match(built.summary, /^Owned SQLite store — builtstore$/m);
        assert.match(built.summary, /Tables: secretrows v1 \(new\) · Quota: 1024 MiB/);
        assert.match(built.summary, /intent journal/);
        assert.equal(built.storeDisclosure?.quotaMiB, 1024);
        assert.equal(built.storeDisclosure?.usesDurableIntents, true);
        await build(world, "activate", { module: "builtstore", digest: built.digest });
        assert.equal((await world.call("x/builtstore/hi")).status, 200);

        // A quota the review cannot read is not disclosed: the store does not open, and the build does not go live.
        // The package's own files ship as they are: the receipt and the card hash them as the built ones.
        const agent = "export default () => ({ tools: [] });\n";

        publishPlain(npm, "hiddenquota", storeServer("512 * 2"), {
            "hiddenquota/agent.ts": agent,
        });

        const other = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/hiddenquota",
        });
        const hidden = await build<BuildArtifactPreview>(world, "run", {
            module: "hiddenquota",
            digest: other.digest,
        });

        assert.match(hidden.summary, /Quota: 256 MiB/);

        const shipped = hidden.receipt.artifacts["hiddenquota/agent.ts"];

        assert.equal(shipped?.sha256, sha("sha256", Buffer.from(agent)));
        assert.ok(
            hidden.summary.includes(
                `hiddenquota/agent.ts: ${shipped.bytes} bytes, SHA-256 ${shipped.sha256}.`,
            ),
            hidden.summary,
        );

        const refused = await world.call("extensions/build/activate", {
            body: { module: "hiddenquota", digest: hidden.digest },
        });

        assert.notEqual(refused.status, 200, refused.text);
        assert.match(refused.text, /approval did not cover: a quota of 1024 MiB/);
        assert.notEqual((await world.call("x/hiddenquota/hi")).status, 200);
        // A build that did not go live is not approved: the same lockfile asks for both cards again.
        assert.deepEqual(approvedBuilds(world.folder, "hiddenquota"), []);
        assert.equal(
            (
                await build<BuildLockfilePreview | BuildCombinedPreview>(
                    world,
                    "preview-lockfile",
                    { spec: "@depth/hiddenquota" },
                )
            ).phase,
            "lockfile",
        );

        // A build refused after the review read its store leaves nothing behind for the next build of that module.
        const stale = storeServer("1024").replace('"secretrows"', '"oldrows"');

        publishPlain(npm, "restore", `import "pi-pocket/src/server/errors.ts";\n${stale}`);

        const bad = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/restore",
        });

        assert.equal(
            (
                await world.call("extensions/build/run", {
                    body: { module: "restore", digest: bad.digest },
                })
            ).status,
            400,
        );
        publishPlain(npm, "restore", storeServer("1024"));

        const good = await build<BuildLockfilePreview>(world, "preview-lockfile", {
            spec: "@depth/restore",
        });
        const fresh = await build<BuildArtifactPreview>(world, "run", {
            module: "restore",
            digest: good.digest,
        });

        assert.match(fresh.summary, /Tables: secretrows v1 \(new\) · Quota: 1024 MiB/);
        assert.equal(fresh.storeDisclosure?.dynamicDeclaration, false);
    } finally {
        await world.close();
        // Kept artifacts are read-only: remove them before cleanUp.
        removeFolder(join(world.folder, ".artifacts"));
    }
});

const PLAIN = `export default (host: any, web: any) => {
    web.route("GET", "hi", () => ({ hi: 1 }));
};
`;

// esbuild is an optional dependency. An install without it still opens with machine builds on: the build answers a
// clear error, and the rest of the app works.
test("without the pinned esbuild, the app opens with machine builds on, and a build answers a clear error", async (t) => {
    if (pinnedBundler() !== undefined) {
        t.skip("the pinned esbuild is installed: the other machine-build tests run");

        return;
    }

    const world = await openWorld(["depBuilder"]);

    try {
        assert.equal(world.app.depth.flags.depBuilder, true);
        assert.equal(world.app.depth.depBuilder?.status().bundler, undefined);

        const refused = await world.call<{ error: string }>("extensions/build/preview-lockfile", {
            body: { spec: `${NAME}@1.0.0` },
        });

        assert.equal(refused.status, 503);
        assert.match(refused.body.error, /pinned esbuild/);
        assert.equal((await world.call("extensions/build/status")).status, 200);
        await world.dropIn({ "plain.ts": PLAIN }, "plain.ts");
        assert.equal(world.error("plain.ts"), undefined);
        assert.deepEqual((await world.call("x/plain/hi")).body, { hi: 1 });
        assert.equal((await world.call("me")).status, 200);
    } finally {
        await world.close();
    }
});
