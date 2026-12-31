/** Author-side only. No registry, scripts, package hooks or lookup in the CLI's own dependencies. */
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { sha256 } from "../src/server/gallery/entry.ts";
import { exists } from "../src/server/gallery/files.ts";

export function buildInputs(root, manifest, { lock, locked }) {
    const inputs = new Set();
    let bytes = 0;
    const project = realpath(root);
    const outside = (name) => isAbsolute(name) || name === ".." || name.startsWith("../");

    async function input(path) {
        // esbuild can report the real project root while the CLI uses a linked parent.
        // Match either root without resolving links inside node_modules out of the lock.
        const from = (base) => relative(base, path).split(sep).join("/");
        const local = from(root);
        const name = outside(local) ? from(await project) : local;

        if (outside(name)) {
            throw new Error(`Bundle only project files and local node_modules, not ${name}.`);
        }

        if (!inputs.has(name)) {
            inputs.add(name);
            const stat = await lstat(path);

            bytes += stat.size;

            if (
                !name.startsWith("node_modules/") &&
                !(await realpath(path)).startsWith((await project) + sep)
            ) {
                throw new Error(`${name}: keep source files inside the project.`);
            }

            if (!stat.isFile() || inputs.size > 4096 || bytes > 128 * 1024 ** 2) {
                throw new Error(
                    `${name}: use up to 4096 regular build inputs and 128 MiB. For larger graphs, supply a prebuilt release.`,
                );
            }
        }
    }

    // Called for both server and browser, including CSS, assets and split points.
    const plugin = {
        name: "pocket-inputs",
        setup(build) {
            build.onLoad({ filter: /.*/, namespace: "file" }, ({ path }) => input(path));
        },
    };

    async function verify(builder) {
        const declared = manifest.piPocket.bundled ?? {};
        const packages = new Set(["node_modules/esbuild"]);
        const files = new Set();

        for (const path of inputs) {
            const match = /^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path);

            if (match) {
                packages.add(match[1]);
                files.add(path);
            }
        }

        const libraries = [];

        for (const path of [...packages].sort()) {
            const name = path.split("node_modules/").at(-1);
            const file = `${path}/package.json`;

            await input(join(root, file));
            const { version } = JSON.parse(await readFile(join(root, file), "utf8"));

            files.add(file);

            if (
                path === `node_modules/${name}` &&
                Object.hasOwn(declared, name) &&
                declared[name] !== version
            ) {
                throw new Error(
                    `piPocket.bundled expects ${name}@${declared[name]}, found ${version}.`,
                );
            }

            libraries.push(`${name}@${version}`);
        }

        for (const name of Object.keys(declared)) {
            if (!packages.has(`node_modules/${name}`)) {
                throw new Error(
                    `piPocket.bundled lists ${name}, but the build used no files from it.`,
                );
            }
        }

        console.log(
            `Build inputs: ${inputs.size} files, ${bytes} bytes. Packages: ${libraries.join(", ")}.`,
        );

        if (!lock && !locked) {
            return;
        }

        // Hash the consumed files themselves, not just versions or a possibly stale install record.
        // Leave src/ editable. Keep npm's complete dependency resolution when the project has one.
        const path = join(root, "pocket-build.lock");
        const hashes = {};

        if (await exists(join(root, "package-lock.json"))) {
            files.add("package-lock.json");
        }

        files.add("node_modules/esbuild/lib/main.js");

        for (const name of [...files].sort()) {
            const file = join(root, name);

            await input(file);
            hashes[name] = sha256(await readFile(file));
        }

        const text =
            JSON.stringify({ version: 1, esbuild: builder.version, hashes }, null, 2) + "\n";

        if (lock) {
            await writeFile(path, text, { flag: "wx" });
            console.log(
                "Created pocket-build.lock. Commit it with package-lock.json; use build --locked for subsequent builds.",
            );
        } else {
            const stat = await lstat(path).catch(() => undefined);

            if (
                !stat?.isFile() ||
                stat.size !== Buffer.byteLength(text) ||
                (await readFile(path, "utf8")) !== text
            ) {
                throw new Error(
                    "pocket-build.lock does not match the compiler or dependency inputs. Restore the reviewed dependencies or move the lock aside and review a new build --lock.",
                );
            }

            console.log("Matched pocket-build.lock.");
        }
    }

    return { plugin, verify };
}
