// Makes the app folder that the Windows and macOS installers ship: the pi-pocket package of a checkout, with its
// production dependencies, in a private npm prefix with the layout of `npm install --global`, so Menu → Update Pi Pocket
// finds it. Usage: node bundle-app.mjs <checkout> <prefix> <version>
//
// The tree must be the same on every machine of the target OS (the macOS package is one for both kinds of Mac): the check
// fails on a package for one platform only. The one exception is the pinned esbuild of machine builds: the app folder
// brings its binary for each kind of machine that the installer serves (`ESBUILD_TARGETS`), each checked against the
// integrity in the package's lockfile, and no other.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/**
 * The esbuild platform packages that the app folder of each OS brings. The macOS package serves both kinds of Mac, and
 * esbuild picks the binary as it runs. The Windows installer is for x64 only (Windows on ARM runs it emulated).
 */
export const ESBUILD_TARGETS = {
    darwin: ["darwin-arm64", "darwin-x64"],
    win32: ["win32-x64"],
};

const ESBUILD_PLATFORM = "node_modules/@esbuild/";

function packageFolder(prefix, platform = process.platform) {
    return platform === "win32"
        ? join(prefix, "node_modules", "pi-pocket")
        : join(prefix, "lib", "node_modules", "pi-pocket");
}

export function checkApp(prefix, version, platform = process.platform) {
    const folder = packageFolder(prefix, platform);
    const problems = [];
    let manifest;

    try {
        manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    } catch {
        return [`${folder} holds no package.json`];
    }

    if (manifest.version !== version) {
        problems.push(`pi-pocket is version ${manifest.version}, not ${version}`);
    }

    if (!existsSync(join(folder, "bin", "pi-pocket.js"))) {
        problems.push(`${join(folder, "bin", "pi-pocket.js")} is missing`);
    }

    const shim =
        platform === "win32" ? join(prefix, "pi-pocket.cmd") : join(prefix, "bin", "pi-pocket");

    try {
        lstatSync(shim);
    } catch {
        problems.push(`npm made no ${shim}`);
    }

    let shrinkwrap;

    try {
        shrinkwrap = JSON.parse(readFileSync(join(folder, "npm-shrinkwrap.json"), "utf8"));
    } catch {
        problems.push(
            "the package has no npm-shrinkwrap.json: its dependencies are not the npm release's",
        );

        return problems;
    }

    const pinned = manifest.optionalDependencies?.esbuild;
    const wanted = esbuildPaths(platform);

    for (const [path, entry] of Object.entries(shrinkwrap.packages ?? {})) {
        if (
            path === "" ||
            entry.dev === true ||
            (entry.os === undefined && entry.cpu === undefined)
        ) {
            continue;
        }

        // esbuild lists a package for each platform: only those of this OS are in the app folder, at the pinned version.
        if (isEsbuildPlatform(path, entry, pinned)) {
            const there = existsSync(join(folder, ...path.split("/")));

            if (wanted.includes(path) && !there) {
                problems.push(`${path} is missing: machine builds need it`);
            } else if (!wanted.includes(path) && there) {
                problems.push(`${path} is for another platform: leave it out`);
            }

            continue;
        }

        problems.push(`${path} is for one platform only: build the app folder for each platform`);
    }

    if (pinned !== undefined && wanted.length > 0) {
        problems.push(...checkEsbuild(folder, pinned, platform));
    }

    return problems;
}

const esbuildPaths = (platform) =>
    (ESBUILD_TARGETS[platform] ?? []).map((target) => ESBUILD_PLATFORM + target);

function isEsbuildPlatform(path, entry, pinned) {
    return (
        pinned !== undefined &&
        path.startsWith(ESBUILD_PLATFORM) &&
        !path.slice(ESBUILD_PLATFORM.length).includes("/") &&
        entry.version === pinned &&
        entry.optional === true
    );
}

/** Whether the app finds the pinned esbuild with each binary, as `pinnedBundler` (`src/server/dep-builder.ts`) looks. */
function checkEsbuild(folder, pinned, platform) {
    const problems = [];
    const manifest = join(folder, "node_modules", "esbuild", "package.json");
    let version;

    try {
        version = JSON.parse(readFileSync(manifest, "utf8")).version;
    } catch {
        return [`${manifest} is missing: machine builds need the pinned esbuild ${pinned}`];
    }

    if (version !== pinned) {
        return [`esbuild is version ${version}, not the pinned ${pinned}`];
    }

    const require = createRequire(manifest);

    for (const target of ESBUILD_TARGETS[platform]) {
        try {
            const found = JSON.parse(
                readFileSync(require.resolve(`@esbuild/${target}/package.json`), "utf8"),
            ).version;

            if (found !== pinned) {
                problems.push(`@esbuild/${target} is version ${found}, not the pinned ${pinned}`);
            }
        } catch {
            problems.push(`esbuild does not find @esbuild/${target}`);
        }
    }

    return problems;
}

/**
 * The files of an npm tarball (strict ustar, as npm pack writes it, with PAX paths), below its `package/` folder.
 * Refuses links and paths that leave it.
 */
export function untar(tgz) {
    const bytes = gunzipSync(tgz);
    const files = new Map();
    let longName;

    for (let at = 0; at + 512 <= bytes.length;) {
        const header = bytes.subarray(at, at + 512);

        if (header.every((byte) => byte === 0)) {
            break;
        }

        const text = (start, length) =>
            header.toString("utf8", start, start + length).replace(/\0.*$/s, "");
        const size = parseInt(text(124, 12).trim() || "0", 8);
        const type = text(156, 1) || "0";
        const prefix = text(345, 155);
        const body = bytes.subarray(at + 512, at + 512 + size);
        const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));

        at += 512 + Math.ceil(size / 512) * 512;
        longName = undefined;

        if (type === "x") {
            longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
            continue;
        }

        if (type === "g" || type === "5") {
            continue;
        }

        const path = name.replace(/^package\//, "");

        if (
            (type !== "0" && type !== "7") ||
            !name.startsWith("package/") ||
            path.split("/").some((part) => part === "" || part === "." || part === "..")
        ) {
            throw new Error(`The tarball has an entry that is not a plain file: ${name}`);
        }

        files.set(path, {
            bytes: Buffer.from(body),
            mode: parseInt(text(100, 8).trim() || "644", 8),
        });
    }

    return files;
}

/**
 * Put in the esbuild platform packages of `platform` that npm did not install, as it installs only the one of this
 * machine. Each tarball must match the integrity in the package's lockfile; one that npm installed must have the same
 * files as its tarball.
 */
function addEsbuild(prefix, platform, work, env) {
    const folder = packageFolder(prefix, platform);
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    const pinned = manifest.optionalDependencies?.esbuild;

    if (pinned === undefined) {
        return;
    }

    const lock =
        JSON.parse(readFileSync(join(folder, "npm-shrinkwrap.json"), "utf8")).packages ?? {};
    const fetched = join(work, "esbuild");

    mkdirSync(fetched, { recursive: true });

    for (const path of esbuildPaths(platform)) {
        const entry = lock[path];

        if (entry === undefined || !isEsbuildPlatform(path, entry, pinned)) {
            throw new Error(`The lockfile has no ${path} at the pinned esbuild ${pinned}`);
        }

        const name = path.slice("node_modules/".length);
        const [packed] = JSON.parse(
            npm(["pack", "--json", "--pack-destination", fetched, `${name}@${pinned}`], work, env),
        );
        const tgz = readFileSync(join(fetched, packed.filename));
        const [algorithm, digest] = entry.integrity.split("-", 2);
        const actual = createHash(algorithm).update(tgz).digest("base64");

        if (actual !== digest) {
            throw new Error(
                `${name}@${pinned} is not the one in the lockfile: ${algorithm} ${actual}`,
            );
        }

        const files = untar(tgz);
        const into = join(folder, ...path.split("/"));

        if (existsSync(into)) {
            for (const [file, { bytes }] of files) {
                if (!readFileSync(join(into, ...file.split("/"))).equals(bytes)) {
                    throw new Error(`${path}/${file} is not the file of the lockfile's tarball`);
                }
            }

            console.log(`${name}@${pinned}: npm installed it, as the lockfile has it`);
            continue;
        }

        const part = `${into}.part`;

        rmSync(part, { recursive: true, force: true });

        for (const [file, { bytes, mode }] of files) {
            const target = join(part, ...file.split("/"));

            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, bytes);
            chmodSync(target, mode & 0o111 ? 0o755 : 0o644);
        }

        renameSync(part, into);
        console.log(
            `${name}@${pinned}: added from its tarball, as the lockfile has it (${tgz.length} bytes)`,
        );
    }
}

export function measure(folder) {
    let files = 0;
    let bytes = 0;

    for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
        if (!entry.isDirectory()) {
            files++;
            bytes += lstatSync(join(entry.parentPath, entry.name)).size;
        }
    }

    return { files, bytes };
}

function npm(args, cwd, env) {
    const bin = dirname(process.execPath);
    const cli =
        process.platform === "win32"
            ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
            : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    const merged = { ...process.env, ...env };
    // This Node.js first on PATH, for the package's prepack script. Windows spells the name in any case.
    const pathKey = Object.keys(merged).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

    merged[pathKey] = `${bin}${process.platform === "win32" ? ";" : ":"}${merged[pathKey] ?? ""}`;
    console.log(`> npm ${args.join(" ")}`);
    const result = spawnSync(process.execPath, [cli, ...args], {
        cwd,
        env: merged,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        maxBuffer: 64 * 1024 * 1024,
        timeout: 15 * 60_000,
    });

    if (result.status !== 0) {
        throw new Error(
            `npm ${args[0]} exited with ${result.status ?? result.error?.message}\n${result.stdout}`,
        );
    }

    return result.stdout;
}

function main() {
    const [checkout, prefixArgument, version] = process.argv.slice(2);

    if (!checkout || !prefixArgument || !version) {
        console.error("Usage: node bundle-app.mjs <checkout> <prefix> <version>");

        return 2;
    }

    const prefix = resolve(prefixArgument);
    const work = mkdtempSync(join(tmpdir(), "pi-pocket-bundle-"));

    try {
        const env = {
            NPM_CONFIG_CACHE: join(work, "npm-cache"),
            NPM_CONFIG_UPDATE_NOTIFIER: "false",
            NPM_CONFIG_FUND: "false",
            NPM_CONFIG_AUDIT: "false",
        };
        const packed = JSON.parse(
            npm(["pack", "--json", "--pack-destination", work], resolve(checkout), env),
        );
        const tarball = join(work, packed[0].filename);

        rmSync(prefix, { recursive: true, force: true });
        npm(["install", "--global", "--omit=dev", "--ignore-scripts", tarball], work, {
            ...env,
            NPM_CONFIG_PREFIX: prefix,
        });
        addEsbuild(prefix, process.platform, work, env);
        const problems = checkApp(prefix, version);

        if (problems.length > 0) {
            console.error(`The app folder ${prefix} is wrong:\n- ${problems.join("\n- ")}`);

            return 1;
        }

        const { files, bytes } = measure(prefix);

        console.log(
            `Bundled pi-pocket ${version} in ${prefix}: ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MB.`,
        );

        return 0;
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exitCode = main();
}
