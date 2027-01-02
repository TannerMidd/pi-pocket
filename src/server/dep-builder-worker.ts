/**
 * Stage B's worker: bundles a package's declared entry points with Pi Pocket's pinned esbuild, offline, inside the
 * sandbox of `dep-sandbox.ts`. It never runs package code or lifecycle scripts: esbuild only reads and parses files.
 * A path that resolves out of the package's folder is refused. Server code keeps the packages that Pi Pocket supplies to
 * drop-ins as imports (`pi-pocket/store`, and a library the package does not have): they resolve from Pi Pocket when the
 * module loads. It imports nothing of Pi Pocket's own, so the sandbox reads only this file, Node, and esbuild. Input:
 * the path of a job file; output: one JSON line.
 */
import { readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";

interface Job {
    /** esbuild's `lib/main.js`. */
    readonly esbuild: string;
    /** The package's folder: every input must be in it. */
    readonly root: string;
    /** The packages Pi Pocket supplies to drop-ins: `pi-pocket` and its own dependencies. */
    readonly host: readonly string[];
    readonly entries: readonly {
        readonly kind: "server" | "agent" | "client";
        readonly entry: string;
        readonly outfile: string;
    }[];
}

interface Message {
    readonly text: string;
    readonly location?: { readonly file: string; readonly line: number } | null;
}

interface Esbuild {
    build(options: Record<string, unknown>): Promise<{ errors: Message[] }>;
}

interface PluginBuild {
    onResolve(
        options: { filter: RegExp },
        callback: (args: {
            path: string;
            kind: string;
            importer: string;
            resolveDir: string;
            pluginData?: { guarded?: boolean };
        }) => Promise<unknown>,
    ): void;
    resolve(
        path: string,
        options: Record<string, unknown>,
    ): Promise<{ errors: Message[]; external: boolean; path: string }>;
}

/** CommonJS dependencies in an ES module still call `require` for Node's own modules. */
const NODE_BANNER =
    'import { createRequire as __pocketCreateRequire } from "node:module";\nconst require = __pocketCreateRequire(import.meta.url);';

/** A package's name from a specifier: `@scope/name` or `name`, without the path in it. */
function packageOf(spec: string): string {
    const parts = spec.split("/");

    return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

function say(value: unknown): void {
    process.stdout.write(JSON.stringify(value) + "\n");
}

async function main(): Promise<void> {
    const job = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Job;
    const root = realpathSync(job.root);
    const inside = (path: string) => path === root || path.startsWith(root + sep);
    const loaded = (await import(pathToFileURL(job.esbuild).href)) as Esbuild & {
        default?: Esbuild;
    };
    const esbuild = loaded.default ?? loaded;
    const host = new Set(job.host);

    const guard = (node: boolean) => ({
        name: "pocket-inside",
        setup(build: PluginBuild) {
            build.onResolve({ filter: /.*/ }, async (args) => {
                if (args.pluginData?.guarded || args.kind === "entry-point") {
                    return undefined;
                }

                if (isBuiltin(args.path)) {
                    return undefined;
                }

                // Pi Pocket itself is never bundled: its public entries resolve from the server that loads the module.
                if (node && packageOf(args.path) === "pi-pocket") {
                    return { path: args.path, external: true };
                }

                if (/\.node$/i.test(args.path)) {
                    return {
                        errors: [
                            {
                                text: `${args.path}: a native addon is not bundled. Load it with host.loadNativeAddon.`,
                            },
                        ],
                    };
                }

                const result = await build.resolve(args.path, {
                    kind: args.kind,
                    importer: args.importer,
                    resolveDir: args.resolveDir,
                    pluginData: { guarded: true },
                });

                // A library Pi Pocket supplies, which the package does not have: Pi Pocket's copy, when it loads.
                if (
                    node &&
                    result.errors.length > 0 &&
                    /^[@a-z]/i.test(args.path) &&
                    host.has(packageOf(args.path))
                ) {
                    return { path: args.path, external: true };
                }

                if (result.errors.length > 0 || result.external) {
                    return result;
                }

                let real: string;

                try {
                    real = realpathSync(result.path);
                } catch {
                    return result;
                }

                if (!inside(real)) {
                    return { errors: [{ text: `${args.path} resolves outside the package.` }] };
                }

                return result;
            });
        },
    });

    for (const { kind, entry, outfile } of job.entries) {
        const node = kind !== "client";
        const result = await esbuild
            .build({
                entryPoints: [entry],
                absWorkingDir: root,
                outfile,
                bundle: true,
                write: true,
                platform: node ? "node" : "browser",
                format: "esm",
                target: node ? "node22" : "es2022",
                ...(node && { banner: { js: NODE_BANNER } }),
                define: { "process.env.NODE_ENV": '"production"' },
                legalComments: "none",
                charset: "utf8",
                sourcemap: false,
                minify: false,
                nodePaths: [],
                logLevel: "silent",
                plugins: [guard(node)],
            })
            .catch((error: { errors?: Message[]; message?: string }) => ({
                errors: error.errors ?? [{ text: error.message ?? String(error) }],
            }));

        if (result.errors.length > 0) {
            say({
                ok: false,
                error: result.errors
                    .slice(0, 5)
                    .map(
                        (each) =>
                            `${kind}: ${each.location ? `${each.location.file}:${each.location.line}: ` : ""}${each.text}`,
                    )
                    .join("\n"),
            });

            return;
        }
    }

    say({ ok: true });
}

main().catch((error: unknown) => {
    say({ ok: false, error: error instanceof Error ? error.message : String(error) });
});
