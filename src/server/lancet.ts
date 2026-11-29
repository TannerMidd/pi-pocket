/**
 * Lancet Guard for Pi Pocket's tools.
 *
 * Pi Pocket runs its tools outside Pi, so Pi's extensions do not see them. This module loads the gate, rules, and
 * classifier of `specpi-lancet-guard` — installed on demand into `<dataDir>/models/lancet-guard/` from Menu →
 * Extensions (never a root dependency, so core installs stay pure JavaScript) or borrowed from the user's Pi install —
 * and exposes one `judge()` call. The guard's settings file (`~/.pi/lancet-guard.json`) decides whether it is on,
 * shared with Pi.
 */
import { spawn } from "node:child_process";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { describe } from "./errors.ts";
import { loadSharedOnnxRuntime } from "./onnx-runtime.ts";

/** Pinned `specpi-lancet-guard` npm version installed on demand by Menu → Extensions → LANCET Guard. */
export const LANCET_GUARD_VERSION = "0.7.0";

const INSTALL_TIMEOUT_MS = 10 * 60_000;

/**
 * Returns a human-readable reason if this OS/CPU has no prebuilt `onnxruntime-node` CPU binary for
 * `specpi-lancet-guard`, or `undefined` when one-click setup is supported here.
 */
export function lancetPlatformUnsupportedReason(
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

    return `LANCET Guard's local ONNX runtime has prebuilt CPU binaries for Linux (x64/arm64), macOS Apple Silicon (arm64), and Windows (x64/arm64), not ${platform}/${arch}.`;
}

/**
 * Install the pinned `specpi-lancet-guard` package on demand into a private staging directory with
 * `--ignore-scripts`, verify its entry points exist, and atomically swap it into place.
 */
async function installLancetPackage(installDir: string, signal: AbortSignal): Promise<void> {
    const parent = dirname(installDir);

    mkdirSync(parent, { recursive: true, mode: 0o700 });

    if (lstatSync(parent).isSymbolicLink()) {
        throw new Error(
            "The LANCET Guard models directory is a symbolic link; refusing to install into it.",
        );
    }

    const staging = `${installDir}.staging-${process.pid}-${Date.now()}`;
    let retired: string | undefined;

    try {
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        writeFileSync(
            join(staging, "package.json"),
            JSON.stringify({ name: "pocket-lancet-guard", private: true }),
            { flag: "wx", mode: 0o600 },
        );

        const bin = dirname(process.execPath);
        const bundledNpmCli =
            process.platform === "win32"
                ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
                : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
        const installArgs = [
            "install",
            `specpi-lancet-guard@${LANCET_GUARD_VERSION}`,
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
        const combined = AbortSignal.any([signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);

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
                            `Installing specpi-lancet-guard@${LANCET_GUARD_VERSION} failed (exit ${code ?? "unknown"})${tail.trim() ? `: ${tail.trim()}` : ""}`,
                        ),
                    );
                }
            });
        });

        const pkgDir = join(staging, "node_modules", "specpi-lancet-guard");

        if (
            !existsSync(join(pkgDir, "src", "gate.ts")) ||
            !existsSync(join(pkgDir, "src", "model-store.mjs"))
        ) {
            throw new Error(
                `Installed specpi-lancet-guard@${LANCET_GUARD_VERSION} is missing src/gate.ts or src/model-store.mjs.`,
            );
        }

        if (existsSync(installDir)) {
            if (lstatSync(installDir).isSymbolicLink()) {
                throw new Error(
                    "The LANCET Guard install path is a symbolic link; refusing to replace it.",
                );
            }

            retired = `${installDir}.replaced-${process.pid}-${Date.now()}`;
            renameSync(installDir, retired);
        }

        renameSync(staging, installDir);
    } catch (error) {
        rmSync(staging, { recursive: true, force: true });

        if (retired !== undefined && !existsSync(installDir)) {
            try {
                renameSync(retired, installDir);
            } catch {
                // Best-effort rollback.
            }
        }

        throw error;
    } finally {
        if (retired !== undefined && existsSync(retired) && existsSync(installDir)) {
            try {
                rmSync(retired, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup after successful swap.
            }
        }
    }
}

export type GateDecision =
    | { action: "allow"; source: string; reason: string; audited: boolean; score?: number }
    | { action: "block"; source: string; reason: string; score?: number; terminate: boolean }
    | { action: "ask"; source: string; reason: string; score?: number };

interface GuardSettings {
    enabled: boolean;
    [key: string]: unknown;
}

interface LancetModules {
    judgeCommand(
        command: string,
        shell: "bash",
        settings: GuardSettings,
        score: Scorer,
    ): Promise<GateDecision>;
    judgePath(target: string, cwd: string, settings: GuardSettings): GateDecision | undefined;
    loadSettings(globalFile: string, projectFile?: string): GuardSettings;
    classifier(): Promise<{ score: Scorer }>;
}

type Scorer = (
    command: string,
    shell: string,
) => Promise<{
    classification: "risky" | "not_flagged" | "review";
    score: number | null;
    reason: string | null;
    windows?: number;
}>;

/** Where the LANCET guard package + model stand on disk: installed on demand, not bundled with Pi Pocket. */
export interface ModelStatus {
    state: "ready" | "missing" | "downloading" | "failed" | "unavailable";
    detail: string;
}

export interface GuardStatus {
    available: boolean;
    enabled: boolean;
    detail: string;
    /** Absent when the guard package is not installed (or too old to carry the model downloader). */
    model?: ModelStatus;
}

/** The package's `model-store.mjs`: it checks for the model and downloads it, verified against pinned digests. */
interface ModelStore {
    modelState(): { installed: boolean; problem?: string };
    installModel(options: {
        signal?: AbortSignal;
        onProgress?: (step: string) => void;
    }): Promise<{ installed: boolean; reason: string }>;
}

export interface ToolJudgement {
    decision: GateDecision;
    /** What the decision is about, for the approval card: a command or a path. */
    subject: string;
}

const SHELL_TOOLS = new Set(["bash", "background"]);
const FILE_TOOLS = new Set(["write", "edit"]);

/** What a call is about, for the block's message: its command, or its tool and path. */
function subjectOf(tool: string, args: Record<string, unknown>): string {
    if (typeof args.command === "string") {
        return args.command;
    }

    return typeof args.path === "string" ? `${tool} ${args.path}` : tool;
}

export class LancetGuard {
    readonly installDir: string | undefined;
    readonly settingsFile: string;
    readonly #installPackage: (installDir: string, signal: AbortSignal) => Promise<void>;
    readonly #platform: NodeJS.Platform;
    readonly #arch: string;
    #modules: Promise<LancetModules> | undefined;
    #loadError: string | undefined;
    #store: Promise<ModelStore> | undefined;
    #download: Promise<void> | undefined;
    #step: string | undefined;
    #failure: string | undefined;
    readonly #abort = new AbortController();
    readonly #verdicts = new Map<string, Awaited<ReturnType<Scorer>>>();

    /**
     * Core's rule, judged before the guard's own (`secrets.ts`): why a call would read a file that holds Pi Pocket's
     * secrets, or undefined. It needs neither the guard's package nor its model, so it blocks while the Lancet Guard
     * module is on, whatever the package, its settings file, or PI_POCKET_GUARD say.
     */
    protect:
        | ((tool: string, args: Record<string, unknown>, cwd: string) => string | undefined)
        | undefined;

    /** True when PI_POCKET_GUARD=off turned the guard off for this process. */
    readonly disabled = process.env.PI_POCKET_GUARD === "off";

    constructor(
        dataDir?: string,
        options: {
            installDir?: string;
            settingsFile?: string;
            installPackage?: (installDir: string, signal: AbortSignal) => Promise<void>;
            platform?: NodeJS.Platform;
            arch?: string;
        } = {},
    ) {
        this.installDir =
            options.installDir !== undefined
                ? resolve(options.installDir)
                : dataDir !== undefined
                  ? join(dataDir, "models", "lancet-guard")
                  : undefined;
        this.settingsFile = options.settingsFile ?? join(homedir(), ".pi", "lancet-guard.json");
        this.#installPackage = options.installPackage ?? installLancetPackage;
        this.#platform = options.platform ?? process.platform;
        this.#arch = options.arch ?? process.arch;
    }

    /** Resolved `specpi-lancet-guard` package directory (env override, Pi Pocket on-demand install, or Pi CLI install). */
    get directory(): string | undefined {
        const candidates = [
            process.env.PI_POCKET_LANCET_DIR,
            this.installDir !== undefined
                ? join(this.installDir, "node_modules", "specpi-lancet-guard")
                : undefined,
            join(getAgentDir(), "npm", "node_modules", "specpi-lancet-guard"),
            join(
                getAgentDir(),
                "git",
                "github.com",
                "TannerMidd",
                "SpecPi",
                "packages",
                "lancet-guard",
            ),
        ].filter((candidate): candidate is string => candidate !== undefined && candidate !== "");

        return candidates.find((candidate) => existsSync(join(candidate, "src", "gate.ts")));
    }

    #load(): Promise<LancetModules> {
        const dir = this.directory;

        if (dir === undefined) {
            return Promise.reject(new Error("specpi-lancet-guard is not installed"));
        }

        this.#modules ??= (async () => {
            const src = join(dir, "src");
            // The package ships TypeScript inside node_modules, which Node will not strip; jiti can.
            const jiti = createJiti(import.meta.url, { moduleCache: true });
            const gate = (await jiti.import(join(src, "gate.ts"))) as Pick<
                LancetModules,
                "judgeCommand" | "judgePath"
            >;
            const settings = (await jiti.import(join(src, "settings.ts"))) as Pick<
                LancetModules,
                "loadSettings"
            >;
            const runtime = (await import(pathToFileURL(join(src, "runtime.mjs")).href)) as {
                classifier(): Promise<{ score: Scorer }>;
                useRuntimeImporter(importer: () => Promise<unknown>): void;
            };
            const onnx = createRequire(join(src, "index.ts")).resolve("onnxruntime-node");

            runtime.useRuntimeImporter(() => loadSharedOnnxRuntime(onnx));

            return {
                judgeCommand: gate.judgeCommand,
                judgePath: gate.judgePath,
                loadSettings: settings.loadSettings,
                classifier: () => runtime.classifier(),
            };
        })();
        this.#modules.catch((error: unknown) => {
            this.#loadError = describe(error);
            this.#modules = undefined;
        });

        return this.#modules;
    }

    #modelStore(): Promise<ModelStore> {
        const dir = this.directory;

        if (dir === undefined) {
            return Promise.reject(new Error("specpi-lancet-guard is not installed"));
        }

        this.#store ??= import(pathToFileURL(join(dir, "src", "model-store.mjs")).href).then(
            (store) => store as ModelStore,
        );
        this.#store.catch(() => {
            this.#store = undefined;
        });

        return this.#store;
    }

    /** Whether the LANCET package + model are on disk, being set up, failed, or unavailable on this platform. */
    async model(): Promise<ModelStatus | undefined> {
        if (this.#download !== undefined) {
            return {
                state: "downloading",
                detail:
                    this.#step === "install"
                        ? `Installing specpi-lancet-guard@${LANCET_GUARD_VERSION}…`
                        : this.#step === "verify"
                          ? "Checking the LANCET model against its checksums."
                          : "Downloading the LANCET model (about 113 MB).",
            };
        }

        if (this.directory === undefined) {
            if (this.installDir === undefined) {
                return undefined;
            }

            const unsupported = lancetPlatformUnsupportedReason(this.#platform, this.#arch);

            if (unsupported !== undefined) {
                return { state: "unavailable", detail: unsupported };
            }

            return this.#failure === undefined
                ? {
                      state: "missing",
                      detail: `Installs specpi-lancet-guard@${LANCET_GUARD_VERSION} and downloads the LANCET Nano model (~113 MB) on demand.`,
                  }
                : { state: "failed", detail: `LANCET Guard setup failed: ${this.#failure}` };
        }

        let state: ReturnType<ModelStore["modelState"]>;

        try {
            state = (await this.#modelStore()).modelState();
        } catch {
            // A package from before the model downloader: Pi's `/lancet-guard setup` is the way.
            return undefined;
        }

        if (state.installed) {
            return { state: "ready", detail: "The LANCET model is installed." };
        }

        return this.#failure === undefined
            ? {
                  state: "missing",
                  detail:
                      state.problem === "not downloaded"
                          ? "The LANCET model is not downloaded."
                          : `The LANCET model is not usable: ${state.problem}.`,
              }
            : { state: "failed", detail: `The LANCET model download failed: ${this.#failure}` };
    }

    /**
     * Install `specpi-lancet-guard` on demand if missing, download and verify the pinned LANCET model, and enable
     * `~/.pi/lancet-guard.json` if no settings file exists yet. One setup at a time: a second call joins it.
     */
    setupModel(changed: () => void = () => {}): Promise<void> {
        if (this.#download !== undefined) {
            return this.#download;
        }

        const needsInstall = this.directory === undefined;

        if (needsInstall) {
            if (this.installDir === undefined) {
                return Promise.reject(new Error("specpi-lancet-guard is not installed"));
            }

            const unsupported = lancetPlatformUnsupportedReason(this.#platform, this.#arch);

            if (unsupported !== undefined) {
                return Promise.reject(new Error(unsupported));
            }
        }

        this.#failure = undefined;
        this.#step = needsInstall ? "install" : "download";

        const run = (async () => {
            await Promise.resolve();

            try {
                if (this.directory === undefined) {
                    this.#step = "install";
                    changed();
                    await this.#installPackage(this.installDir!, this.#abort.signal);
                    this.#modules = undefined;
                    this.#store = undefined;
                    this.#loadError = undefined;

                    if (this.directory === undefined) {
                        throw new Error(
                            "specpi-lancet-guard installed, but src/gate.ts could not be found.",
                        );
                    }
                }

                const store = await this.#modelStore();

                if (!store.modelState().installed) {
                    this.#step = "download";
                    changed();
                    await store.installModel({
                        signal: this.#abort.signal,
                        onProgress: (step) => {
                            this.#step = step;
                            changed();
                        },
                    });
                }

                // A user setting up from Pi Pocket with no Pi CLI config yet expects the guard to be on immediately.
                if (!existsSync(this.settingsFile)) {
                    try {
                        mkdirSync(dirname(this.settingsFile), { recursive: true });
                        writeFileSync(this.settingsFile, '{"enabled":true}\n', {
                            flag: "wx",
                            mode: 0o600,
                        });
                    } catch {
                        // Already created concurrently or unwritable; status() will report clearly.
                    }
                }
            } catch (error) {
                this.#failure = describe(error);

                throw error;
            } finally {
                this.#download = undefined;
                this.#step = undefined;
            }
        })();

        this.#download = run;
        run.catch(() => {});

        return run;
    }

    /** Stop a download in progress. */
    close(): void {
        this.#abort.abort();
    }

    /**
     * Whether the settings file turns the guard on, read as the guard reads it: off unless `enabled` is true, and off
     * when the file is missing or unreadable. Needs none of the guard's code, so it answers when the guard cannot load.
     */
    #switchedOn(): boolean {
        try {
            const parsed: unknown = JSON.parse(
                readFileSync(this.settingsFile, "utf8").replace(/^\uFEFF/, ""),
            );

            return (
                typeof parsed === "object" &&
                parsed !== null &&
                (parsed as { enabled?: unknown }).enabled === true
            );
        } catch {
            return false;
        }
    }

    async status(options: { verifyClassifier?: boolean } = {}): Promise<GuardStatus> {
        if (this.disabled) {
            return {
                available: false,
                enabled: false,
                detail: "Lancet Guard is off (PI_POCKET_GUARD=off); tools run unguarded.",
            };
        }

        if (this.directory === undefined) {
            const model = await this.model();

            return {
                available: false,
                enabled: false,
                detail:
                    model?.state === "downloading"
                        ? model.detail
                        : model?.state === "unavailable"
                          ? model.detail
                          : model !== undefined
                            ? "LANCET Guard is not set up yet. Click Set up below to install it and download the LANCET Nano model."
                            : "Lancet Guard is not installed in Pi; tools run unguarded.",
                ...(model === undefined ? {} : { model }),
            };
        }

        try {
            const modules = await this.#load();
            const settings = modules.loadSettings(this.settingsFile);
            const model = await this.model();
            const withModel = model === undefined ? {} : { model };

            if (settings.enabled === true && model !== undefined && model.state !== "ready") {
                return {
                    available: false,
                    enabled: true,
                    detail: `Lancet Guard is on but has no model yet, so bash calls the local rules leave open are blocked: ${model.detail}`,
                    ...withModel,
                };
            }

            if (settings.enabled === true && options.verifyClassifier !== false) {
                try {
                    await modules.classifier();
                } catch (classifierError) {
                    return {
                        available: false,
                        enabled: true,
                        detail: `Lancet Guard is on but its classifier failed to load, so bash calls the local rules leave open are blocked: ${describe(classifierError)}`,
                        ...withModel,
                    };
                }
            }

            return {
                available: true,
                enabled: settings.enabled === true,
                detail: settings.enabled
                    ? "Lancet Guard checks bash, background, write, and edit calls."
                    : `Lancet Guard is off in ${this.settingsFile}.`,
                ...withModel,
            };
        } catch (error) {
            const reason = this.#loadError ?? describe(error);

            return this.#switchedOn()
                ? {
                      available: false,
                      enabled: true,
                      detail: `Lancet Guard is on but failed to load, so bash, background, write, and edit calls are blocked: ${reason}`,
                  }
                : {
                      available: false,
                      enabled: false,
                      detail: `Lancet Guard failed to load (it is off in ${this.settingsFile}): ${reason}`,
                  };
        }
    }

    /** Warm the classifier so the first gated call does not pay for loading it. */
    async warm(): Promise<void> {
        if (this.disabled) {
            return;
        }

        const modules = await this.#load();

        if (modules.loadSettings(this.settingsFile).enabled) {
            await modules.classifier();
        }
    }

    /**
     * The guard's decision for one tool call, or undefined when the guard does not apply (another tool, or off).
     * Fails closed: a guard that is on but cannot load blocks the call. One that is off stays out of the way.
     */
    async judge(
        tool: string,
        args: Record<string, unknown>,
        cwd: string,
    ): Promise<ToolJudgement | undefined> {
        // A background task's command is judged as bash's is; reading or stopping one runs nothing.
        if (tool === "background" && args.action !== "start") {
            return undefined;
        }

        const secret = this.protect?.(tool, args, cwd);

        if (secret !== undefined) {
            return {
                subject: subjectOf(tool, args),
                decision: {
                    action: "block",
                    source: "secret-files",
                    reason: `it would read a file Pi Pocket keeps secrets in (${secret})`,
                    terminate: false,
                },
            };
        }

        if (!SHELL_TOOLS.has(tool) && !FILE_TOOLS.has(tool)) {
            return undefined;
        }

        if (this.disabled || this.directory === undefined) {
            return undefined;
        }

        let modules: LancetModules;

        try {
            modules = await this.#load();
        } catch (error) {
            if (!this.#switchedOn()) {
                return undefined;
            }

            return {
                subject: tool,
                decision: {
                    action: "block",
                    source: "unavailable",
                    reason: `Lancet Guard could not load: ${describe(error)}`,
                    terminate: false,
                },
            };
        }

        const settings = modules.loadSettings(this.settingsFile);

        if (settings.enabled !== true) {
            return undefined;
        }

        if (SHELL_TOOLS.has(tool)) {
            const command = typeof args.command === "string" ? args.command : "";

            const score: Scorer = async (text, shell) => {
                const key = `${shell}\0${text}`;
                const hit = this.#verdicts.get(key);

                if (hit !== undefined) {
                    return hit;
                }

                const verdict = await (await modules.classifier()).score(text, shell);

                this.#verdicts.set(key, verdict);

                if (this.#verdicts.size > 200) {
                    this.#verdicts.delete(this.#verdicts.keys().next().value!);
                }

                return verdict;
            };

            return {
                subject: command,
                decision: await modules.judgeCommand(command, "bash", settings, score),
            };
        }

        const target = typeof args.path === "string" ? args.path : "";
        const decision = modules.judgePath(target, cwd, settings);

        return decision === undefined
            ? undefined
            : { subject: `${tool} ${target || "(missing path)"}`, decision };
    }
}
