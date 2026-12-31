/** The author builds locally. Validate and test exactly what npm pack emits, never the source tree instead. */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { lstat, mkdir, mkdtemp, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { browserSummary } from "../src/server/browser-review.ts";
import { dropInCompilerOptions } from "../src/server/dropin-config.ts";
import { openNoFollow } from "../src/server/no-follow.ts";
import { applyNpm, prepareNpm } from "../src/server/npm-extensions.ts";
import { npmCommand } from "../src/server/npm-install.ts";
import {
    checkNpmArchive,
    compatible,
    NPM_LIMITS,
    receipt,
    semver,
    serviceKey,
} from "../src/server/npm-package.ts";
import { differences, digestsOf, read, recordedNpm } from "../src/server/staged-dropins.ts";

/** No project scripts, npm configuration, plugins, shell arguments from a manifest or network access by npm. */
function tool(cwd, command, args) {
    const { file, shell } = command;
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
            /^(?:PATH|PATHEXT|HOME|USERPROFILE|TMP|TEMP|TMPDIR|SYSTEMROOT|COMSPEC)$/i.test(key),
        ),
    );
    const result = spawnSync(shell ? `"${file}"` : file, args, {
        cwd,
        env,
        shell,
        encoding: "utf8",
        timeout: 60000,
    });

    if (result.status !== 0) {
        const detail = result.error?.message || result.stdout || result.stderr;

        throw new Error(`${file} failed. Put npm and TypeScript (tsc) on PATH.\n${detail?.trim()}`);
    }
}

/** Snapshot a local tarball once. Never unpack it on disk or give its path to npm. */
async function archive(path) {
    const invalid = () =>
        new Error(`Use a regular .tgz file within the package size limit: ${path}`);

    if (!path.endsWith(".tgz") || !(await lstat(path)).isFile()) {
        throw invalid();
    }

    const file = await openNoFollow(path);
    let bytes;

    try {
        const stat = await file.stat();

        if (!stat.isFile() || stat.size > NPM_LIMITS.application.archive) {
            throw invalid();
        }

        bytes = Buffer.alloc(stat.size);

        if (
            (await file.read(bytes)).bytesRead !== stat.size ||
            (await file.stat()).size !== stat.size
        ) {
            throw new Error(`${path} changed while checking it. Try again.`);
        }
    } finally {
        await file.close();
    }

    const release = await checkNpmArchive(bytes);

    console.log(
        `${release.entry.name}@${release.entry.version}: npm archive and imports checked. ${bytes.length} packed bytes. ${release.entry.integrity}`,
    );

    for (const line of [
        ...browserSummary(release.browser, undefined, false),
        ...release.provided,
    ]) {
        console.log(line);
    }

    return { ...release, bytes };
}

async function packed(root) {
    if (!(await lstat(root)).isDirectory() || !(await lstat(join(root, "package.json"))).isFile()) {
        throw new Error(`Use a regular project folder and package.json: ${root}`);
    }

    const cwd = await mkdtemp(join(tmpdir(), "pack-"));

    // A fixed argument, even on Windows. Running outside the project also keeps .npmrc out.
    await symlink(root, join(cwd, "source"), "junction");
    tool(cwd, npmCommand(), [
        "pack",
        "./source",
        "--offline",
        "--ignore-scripts",
        "--no-update-notifier",
    ]);
    const archives = (await readdir(cwd)).filter((name) => name.endsWith(".tgz"));

    if (archives.length !== 1) {
        throw new Error("npm pack must produce one archive within the package size limit.");
    }

    return archive(join(cwd, archives[0]));
}

/** Resolve public types from this installation and only the published type exports of the supplied peers. */
async function checkTypes(projects, modules, peers) {
    const cwd = await mkdtemp(join(tmpdir(), "types-"));
    const paths = [];

    for (const { entry, files, types, manifest } of projects) {
        for (const [name, bytes] of files) {
            if (/\.[cm]?[jt]s$/.test(name)) {
                const file = join(cwd, name);

                await mkdir(dirname(file), { recursive: true });
                await writeFile(file, bytes, { flag: "wx" });
                paths.push(name);
            }
        }

        if (types) {
            const pkg = join(cwd, "node_modules", entry.name);

            await mkdir(pkg, { recursive: true });
            await writeFile(join(pkg, "package.json"), JSON.stringify(manifest));
            await writeFile(join(pkg, "contract.d.ts"), types);
        }
    }

    const config = join(cwd, "tsconfig.json");
    const compilerOptions = {
        ...dropInCompilerOptions(modules),
        allowJs: true,
        verbatimModuleSyntax: true,
    };

    // The reader's type-only import stays fixed. Map just its public contract to the selected
    // implementation's packed declaration, never a package name, runtime import or private file.
    for (const [name, { entry }] of peers) {
        if (entry.name !== name && entry.contract?.capability) {
            compilerOptions.paths[`${name}/contract`] = [
                join(cwd, "node_modules", entry.name, "contract.d.ts").replaceAll("\\", "/"),
            ];
        }
    }

    await writeFile(config, JSON.stringify({ compilerOptions, files: paths }));
    tool(cwd, { file: "tsc", shell: process.platform === "win32" }, [
        "--pretty",
        "false",
        "--project",
        ".",
    ]);
    console.log("TypeScript passed on the packed sources and their public type imports.");
}

/** Check the whole fixed set before any setup. As in the installer, the named package takes priority. */
function requiredPeers(current, previous, supplied) {
    const peers = new Map();
    const order = new Set();
    const visiting = new Set();

    function visit(entry) {
        for (const [name, need] of Object.entries(entry.requires)) {
            const key = typeof need === "string" ? undefined : serviceKey(need.contract);
            const matches = key
                ? supplied.filter(
                      ({ entry }) => entry.contract && serviceKey(entry.contract) === key,
                  )
                : [];

            if (matches.length > 1) {
                throw new Error(`Ambiguous provider for ${key}. Supply only one implementation.`);
            }

            const peer = supplied.find((p) => p.entry.name === name) ?? matches[0];

            if (!peer) {
                throw new Error(
                    `Add the project folder or .tgz for ${name} required by ${entry.name}@${entry.version}. No peers are installed automatically.`,
                );
            }

            if (!compatible(name, need, peer.entry)) {
                const range =
                    typeof need === "string"
                        ? need
                        : `${need.version}, ${key} contract ${need.contract.version}`;

                throw new Error(
                    `${peer.entry.name}@${peer.entry.version} is not a compatible required extension for ${entry.name}@${entry.version} (${name} ${range}).`,
                );
            }

            if (peers.has(name) && peers.get(name) !== peer) {
                throw new Error(`Use one provider for ${name} throughout the trial.`);
            }

            peers.set(name, peer);

            if (visiting.has(peer)) {
                throw new Error(`Circular npm extension requirement: ${name}.`);
            }

            if (!order.has(peer)) {
                visiting.add(peer);
                visit(peer.entry);
                visiting.delete(peer);
                order.add(peer);
            }
        }
    }

    visit(current.entry);

    if (previous) {
        visit(previous.entry);
    }

    for (const peer of supplied) {
        if (!order.has(peer)) {
            throw new Error(`${peer.entry.name} is not a required extension.`);
        }
    }

    return { peers, order };
}

export async function inspectNpm(root, options, modules) {
    const current = options.archive ? await archive(resolve(options.archive)) : await packed(root);
    const previous = options.from ? await archive(resolve(options.from)) : undefined;
    const { name, version, module } = current.entry;

    if (
        previous &&
        (previous.entry.name !== name ||
            previous.entry.module !== module ||
            !semver.gt(version, previous.entry.version))
    ) {
        throw new Error(
            `--from needs an older release of ${name} with the same module (${module}).`,
        );
    }

    const supplied = [];

    for (const input of options.peers) {
        const path = resolve(input);
        const peer = (await lstat(path)).isDirectory() ? await packed(path) : await archive(path);

        if (
            [current, ...supplied].some(
                ({ entry }) => entry.name === peer.entry.name || entry.module === peer.entry.module,
            )
        ) {
            throw new Error(
                `Use distinct package and module names: ${peer.entry.name} (${peer.entry.module}).`,
            );
        }

        supplied.push(peer);
    }

    const { peers, order } = requiredPeers(current, previous, supplied);

    await checkTypes([current, ...order], modules, peers);

    return { ...current, previous, peers, order };
}

/** Only the throwaway app gets this registry. Its entire contents are the exact checked bytes. */
export async function installNpmTrial(app, owner, current) {
    const registry = new Map();
    const base = "https://registry.npmjs.org";

    const releases = [...current.order, current];

    if (current.previous) {
        releases.push(current.previous);
    }

    for (const { entry, bytes, manifest } of releases) {
        const { name, version, integrity } = entry;
        const tarball = `${base}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;

        registry.set(
            `${base}/${name.replace("/", "%2f")}/${version}`,
            JSON.stringify({
                name,
                version,
                piPocket: manifest.piPocket,
                dist: { tarball, integrity },
            }),
        );
        registry.set(tarball, bytes);
    }

    app.gallery.fetch = async (address) => {
        if (!registry.has(address)) {
            throw new Error("Only the supplied npm releases are available in this trial.");
        }

        return new Response(registry.get(address));
    };

    const apply = async (action, { entry }) => {
        const plan = await prepareNpm(app, action, `${entry.name}@${entry.version}`);

        await applyNpm(app, owner, plan, plan.preview.digest);
    };

    for (const peer of current.order) {
        await apply("install", peer);
    }

    await apply("install", current.previous ?? current);

    return {
        update: () => apply("update", current),
        remove: () => apply("remove", current.previous ?? current),
    };
}

/** The installed files and the journaled receipt must both match, including after staged Undo. */
export function checkNpmTrial(directory, entry) {
    const files = read(directory, `${entry.module}.ts`);
    const path = `${entry.module}.npm.json`;
    const digests = digestsOf(files);
    const digest = digests[path];

    delete digests[path];

    if (
        !digest ||
        !recordedNpm(directory, entry.module, digest) ||
        !isDeepStrictEqual(receipt(files.get(path)), entry) ||
        differences(entry.files, digests).length
    ) {
        throw new Error(`Trial files or npm receipt do not match ${entry.name}@${entry.version}.`);
    }
}
