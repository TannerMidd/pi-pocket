/** The author builds locally. Validate and test exactly what npm pack emits, never the source tree instead. */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { lstat, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dropInCompilerOptions } from "../src/server/dropin-config.ts";
import { LIMITS } from "../src/server/gallery/entry.ts";
import { npmCommand } from "../src/server/npm-install.ts";
import { checkNpmArchive, compatible } from "../src/server/npm-package.ts";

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
    const archive = (await readdir(cwd)).find((name) => name.endsWith(".tgz"));
    const path = archive && join(cwd, archive);

    if (!path || (await lstat(path)).size > LIMITS.index) {
        throw new Error("npm pack must produce one archive within the package size limit.");
    }

    const bytes = await readFile(path);
    const release = await checkNpmArchive(bytes);

    console.log(`${release.entry.name}@${release.entry.version}: npm archive and imports checked.`);

    return { ...release, bytes };
}

/** Resolve public types from this installation and only the published type exports of the supplied peers. */
async function checkTypes(projects, modules) {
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

    await writeFile(config, JSON.stringify({ compilerOptions, files: paths }));
    tool(cwd, { file: "tsc", shell: process.platform === "win32" }, [
        "--pretty",
        "false",
        "--project",
        ".",
    ]);
    console.log("TypeScript passed on the packed sources and their public type imports.");
}

export async function inspectNpm(root, options, modules) {
    if (options.from) {
        throw new Error("--from takes a Gallery pack, not an npm project.");
    }

    const current = await packed(root);
    const requirements = Object.entries(current.entry.requires);
    const peers = new Map();
    const names = new Set([current.entry.module]);

    for (const folder of options.peers) {
        const candidate = await packed(resolve(folder));
        const { entry } = candidate;
        const match = requirements.find(([name, need]) => compatible(name, need, entry));

        if (
            !match ||
            peers.has(match[0]) ||
            names.has(entry.module) ||
            entry.name === current.entry.name
        ) {
            throw new Error(
                `${entry.name}@${entry.version} is not a distinct, compatible required extension.`,
            );
        }

        names.add(entry.module);
        peers.set(match[0], candidate);
    }

    for (const [name] of requirements) {
        if (!peers.has(name)) {
            throw new Error(
                `Add the project folder for ${name} after ${root}. No peers are installed automatically.`,
            );
        }
    }

    await checkTypes([current, ...peers.values()], modules);

    return { ...current, peers };
}
