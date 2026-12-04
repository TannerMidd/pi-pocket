// The staged installer of `onnxruntime-node` (Pulse Nano, LANCET Guard, and, through
// `extensions/local-models/local-model.ts`, Hush and Pippen voice), and its one loader for the whole process. On Linux
// and macOS two installs loaded into one process collide on the versioned symbols of `libonnxruntime.so.1` (the
// dynamic linker keeps the first by SONAME and refuses the second addon), so the first one loaded is shared.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

let shared: Promise<unknown> | undefined;
let loadedFrom: string | undefined;

export function loadSharedOnnxRuntime(resolvedPath: string): Promise<unknown> {
    if (shared !== undefined) {
        return shared;
    }

    const pending = import(pathToFileURL(resolvedPath).href);

    shared = pending;
    loadedFrom = resolvedPath;
    pending.catch(() => {
        if (shared === pending) {
            shared = undefined;
            loadedFrom = undefined;
        }
    });

    return pending;
}

export function sharedOnnxRuntimePath(): string | undefined {
    return loadedFrom;
}

export function resetSharedOnnxRuntimeForTest(): void {
    shared = undefined;
    loadedFrom = undefined;
}

/** Pinned ONNX runtime package versions. */
export const ONNX_RUNTIME_NODE_VERSION = "1.31.1";
export const HF_TOKENIZERS_VERSION = "0.1.3";

/** Timeout for one staged `npm install`. */
const NPM_INSTALL_TIMEOUT_MS = 10 * 60_000;

export function onnxPlatformUnsupportedReason(
    feature: string,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): string | undefined {
    if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
        return undefined;
    }

    if (platform === "darwin" && arch === "arm64") {
        return undefined;
    }

    if (platform === "win32" && (arch === "x64" || arch === "arm64")) {
        return undefined;
    }

    return `${feature}'s local ONNX runtime has prebuilt CPU binaries for Linux (x64/arm64), macOS Apple Silicon (arm64), and Windows (x64/arm64), not ${platform}/${arch}.`;
}

export interface StagedNpmInstall {
    target: string;
    /** The `name` of the staging folder's own `package.json`. */
    packageName: string;
    /** What to install, as `name@version`. */
    packages: readonly string[];
    signal: AbortSignal;
    /** The start of the error when npm fails, as in `Installing local ONNX runtime`. */
    failure: string;
    /** The error when the target's parent folder is a symbolic link. */
    parentIsLink: string;
    /** The error when the target itself is a symbolic link. */
    targetIsLink: string;
    /** Throws when the staged install lacks what the caller needs. */
    verify(staging: string): void;
    /** An `npm-cli.js` to run with this Node in place of the one bundled with it, for tests. */
    npmCli?: string;
}

/** Run `npm install --ignore-scripts` in a private staging dir, verify, and swap into `target`. */
export async function installStagedNpmPackages(options: StagedNpmInstall): Promise<void> {
    const { target, signal } = options;
    const parent = dirname(target);

    mkdirSync(parent, { recursive: true, mode: 0o700 });

    if (lstatSync(parent).isSymbolicLink()) {
        throw new Error(options.parentIsLink);
    }

    const staging = `${target}.staging-${process.pid}-${Date.now()}`;
    let retired: string | undefined;

    try {
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        writeFileSync(
            join(staging, "package.json"),
            JSON.stringify({ name: options.packageName, private: true }),
            { flag: "wx", mode: 0o600 },
        );

        const bin = dirname(process.execPath);
        const bundledNpmCli =
            options.npmCli ??
            (process.platform === "win32"
                ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
                : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
        const installArgs = [
            "install",
            ...options.packages,
            "--save-exact",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--no-update-notifier",
        ];
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ONNXRUNTIME_NODE_INSTALL: "skip",
            NPM_CONFIG_UPDATE_NOTIFIER: "false",
            NPM_CONFIG_FUND: "false",
            NPM_CONFIG_AUDIT: "false",
        };
        const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

        env[pathKey] = `${bin}${process.platform === "win32" ? ";" : ":"}${env[pathKey] ?? ""}`;

        const useBundled = existsSync(bundledNpmCli);
        const command = useBundled
            ? process.execPath
            : process.platform === "win32"
              ? "npm.cmd"
              : "npm";
        const args = useBundled ? [bundledNpmCli, ...installArgs] : installArgs;
        const combined = AbortSignal.any([signal, AbortSignal.timeout(NPM_INSTALL_TIMEOUT_MS)]);

        await new Promise<void>((resolveInstall, rejectInstall) => {
            const child = spawn(command, args, {
                cwd: staging,
                env,
                shell: !useBundled && process.platform === "win32",
                stdio: ["ignore", "pipe", "pipe"],
                signal: combined,
            });
            let tail = "";

            const collect = (chunk: Buffer) => {
                tail = (tail + chunk.toString("utf8")).slice(-2000);
            };

            child.stdout.on("data", collect);
            child.stderr.on("data", collect);
            child.once("error", rejectInstall);
            child.once("close", (code) => {
                if (code === 0) {
                    resolveInstall();
                } else {
                    rejectInstall(
                        new Error(
                            `${options.failure} failed (exit ${code ?? "unknown"})${tail.trim() ? `: ${tail.trim()}` : ""}`,
                        ),
                    );
                }
            });
        });

        options.verify(staging);

        if (existsSync(target)) {
            if (lstatSync(target).isSymbolicLink()) {
                throw new Error(options.targetIsLink);
            }

            retired = `${target}.replaced-${process.pid}-${Date.now()}`;
            renameSync(target, retired);
        }

        renameSync(staging, target);
    } catch (error) {
        rmSync(staging, { recursive: true, force: true });

        if (retired !== undefined && !existsSync(target)) {
            try {
                renameSync(retired, target);
            } catch {}
        }

        throw error;
    } finally {
        if (retired !== undefined && existsSync(retired) && existsSync(target)) {
            try {
                rmSync(retired, { recursive: true, force: true });
            } catch {}
        }
    }
}
