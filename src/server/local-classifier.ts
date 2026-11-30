/**
 * Optional local ONNX INT8 multi-head classifier (Pulse Nano).
 *
 * The native runtime (`onnxruntime-node` + `@huggingface/tokenizers`) is installed on demand into
 * `<dataDir>/models/pulse-nano-runtime/` with `--ignore-scripts` (never a root dependency, so
 * Pi Pocket's core install and universal desktop installers stay pure JavaScript). Weights are
 * downloaded on demand into `<dataDir>/models/pulse-nano/` (or loaded from
 * `PI_POCKET_PULSE_NANO_DIR`), verified against the pinned SHA-256 manifest digest (when fetching
 * from the official release URL) and per-file SHA-256 digests in `manifest.json`, and run
 * completely offline on CPU.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ClassifierAnswer } from "@earendil-works/pi-ai";
import type { ClassifyRequest } from "./classify.ts";
import { APP_ROOT } from "./config.ts";
import { describe } from "./errors.ts";
import {
    evaluateLocalHead,
    type LocalHeadsIndex,
    validateLocalHeadsIndex,
} from "./local-classifier/heads.ts";
import {
    cpLen,
    cpSlice,
    type LocalHeadName,
    type LocalWindowSpec,
    matchLocalClassifyRequest,
} from "./local-classifier/serialize.ts";
import { loadSharedOnnxRuntime } from "./onnx-runtime.ts";
import { compareReleases } from "./versions.ts";

/** The classifier spec owners pick in Menu → Providers when Pulse Nano is installed. */
export const LOCAL_CLASSIFIER_SPEC = "local/pulse-nano";

/** Default release base URL hosting `manifest.json` and the verified bundle files. */
export const DEFAULT_PULSE_NANO_URL =
    "https://github.com/TannerMidd/pulse-nano/releases/download/v0.5.0";

/** Pinned manifest digest for the default Pulse Nano v0.5.0 release so the host is a transport, not a trust root. */
export const PINNED_PULSE_NANO_MANIFEST = Object.freeze({
    version: "0.5.0",
    bytes: 1028,
    sha256: "17560b5d96667935ccc43688af54417027f9318471afe818bea325e14efaa719",
});

/** Pinned npm versions installed on demand into `<dataDir>/models/pulse-nano-runtime/`. */
export const PULSE_NANO_ORT_VERSION = "1.31.1";
export const PULSE_NANO_TOKENIZERS_VERSION = "0.1.3";

/**
 * Returns a human-readable reason if this OS/CPU has no prebuilt `onnxruntime-node` CPU binary,
 * or `undefined` when Pulse Nano's local runtime is supported here.
 */
export function pulseNanoPlatformUnsupportedReason(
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

    return `Pulse Nano's local ONNX runtime has prebuilt CPU binaries for Linux (x64/arm64), macOS Apple Silicon (arm64), and Windows (x64/arm64), not ${platform}/${arch}.`;
}

const REQUIRED_FILES = [
    "backbone.int8.onnx",
    "heads.fp32.bin",
    "heads.json",
    "tokenizer.json",
    "tokenizer_config.json",
] as const;

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_BUNDLE_FILE_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_CACHE = 512;

export interface PulseNanoManifest {
    schemaVersion: number;
    name: string;
    version: string;
    backbone: string;
    quantization: string;
    parityCosine?: number;
    files: Record<string, { bytes: number; sha256: string }>;
}

export interface LocalClassifierStatus {
    spec: string;
    available: boolean;
    runtimeAvailable: boolean;
    state: "ready" | "missing" | "downloading" | "failed" | "unavailable";
    version?: string;
    latestVersion?: string;
    updateAvailable?: boolean;
    backbone?: string;
    sizeMb?: number;
    detail: string;
}

interface TokenizerLike {
    encode(text: string): { ids: number[] };
}

interface OrtSessionLike {
    run(
        feeds: Record<string, unknown>,
    ): Promise<Record<string, { data: Float32Array; dims: number[] }>>;
    release?(): Promise<void>;
}

interface OrtModuleLike {
    InferenceSession: {
        create(path: string, options?: Record<string, unknown>): Promise<OrtSessionLike>;
    };
    Tensor: new (type: string, data: BigInt64Array, dims: number[]) => unknown;
}

interface LoadedRuntime {
    ort: OrtModuleLike;
    session: OrtSessionLike;
    tokenizer: TokenizerLike;
    heads: LocalHeadsIndex;
    weights: Float32Array;
    manifest: PulseNanoManifest;
    generation: number;
}

const RELAY_SERVE_MAX_WINDOWS = 12;
const RELAY_WINDOW_TARGET_TOKENS = 360;
const MEMORY_SERVE_MAX_WINDOWS = 6;
const EARLY_EXIT_CONFIDENCE = 0.85;

/** Format one relay/memory piece, prepending the opening line on later inbound windows. */
function formatWindowPiece(spec: LocalWindowSpec, piece: string, index: number): string {
    const body =
        spec.opening !== undefined && index > 0 && !piece.startsWith(spec.opening)
            ? `[opening: ${spec.opening}]\n…\n${piece}`
            : piece;

    return spec.wrap(body);
}

/** Order windows `[head, exactTail, ...middle]` so deadlines never miss either end. */
function prioritizeEndpoints(windows: readonly string[], maxWindows: number): string[] {
    if (windows.length <= 2) {
        return [...windows];
    }

    const first = windows[0]!;
    const last = windows[windows.length - 1]!;
    const middle = windows.slice(1, -1);

    if (windows.length <= maxWindows) {
        return [first, last, ...middle];
    }

    const middleBudget = Math.max(0, maxWindows - 2);
    const picked: string[] = [];

    for (let i = 0; i < middleBudget; i += 1) {
        const index = Math.floor(((i + 0.5) * middle.length) / middleBudget);
        const item = middle[Math.min(middle.length - 1, index)]!;

        if (!picked.includes(item)) {
            picked.push(item);
        }
    }

    return [first, last, ...picked];
}

/**
 * Split a `LocalWindowSpec` into overlapping text windows guaranteed to encode to `<= maxLen`
 * tokens (including wrapper tags and `[opening: ...]` framing), covering both start and exact tail.
 */
export function buildTokenWindows(
    tokenizer: TokenizerLike,
    spec: LocalWindowSpec,
    maxLen: number,
    maxWindows: number,
    targetTokens = maxLen,
): string[] {
    const total = cpLen(spec.body);

    if (total === 0) {
        return [spec.wrap("")];
    }

    const effectiveMax = Math.max(64, Math.min(maxLen, targetTokens));
    const full = spec.wrap(spec.body);
    const fullTokens = tokenizer.encode(full).ids.length;

    if (fullTokens <= effectiveMax) {
        return [full];
    }

    const overhead = tokenizer.encode(
        formatWindowPiece(spec, "", spec.opening === undefined ? 0 : 1),
    ).ids.length;
    const bodyBudget = Math.max(48, effectiveMax - overhead - 8);
    const avgCharsPerToken = total / Math.max(1, fullTokens - overhead);
    const initialSpan = Math.max(
        32,
        Math.min(total, Math.floor(bodyBudget * avgCharsPerToken * 0.92)),
    );

    const fitForward = (start: number, index: number): { end: number; wrapped: string } => {
        let span = Math.min(total - start, initialSpan);
        let wrapped = formatWindowPiece(spec, cpSlice(spec.body, start, start + span), index);

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const tokens = tokenizer.encode(wrapped).ids.length;

            if (tokens <= effectiveMax || span <= 16) {
                break;
            }

            const ratio = Math.min(0.85, bodyBudget / Math.max(1, tokens - overhead));

            span = Math.max(16, Math.floor(span * ratio));
            wrapped = formatWindowPiece(spec, cpSlice(spec.body, start, start + span), index);
        }

        return { end: start + span, wrapped };
    };

    const fitTail = (index: number): string => {
        let span = Math.min(total, initialSpan);
        let wrapped = formatWindowPiece(spec, cpSlice(spec.body, total - span, total), index);

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const tokens = tokenizer.encode(wrapped).ids.length;

            if (tokens <= effectiveMax || span <= 16) {
                break;
            }

            const ratio = Math.min(0.85, bodyBudget / Math.max(1, tokens - overhead));

            span = Math.max(16, Math.floor(span * ratio));
            wrapped = formatWindowPiece(spec, cpSlice(spec.body, total - span, total), index);
        }

        return wrapped;
    };

    const windows: string[] = [];
    let start = 0;

    while (start < total && windows.length < maxWindows * 2) {
        const { end, wrapped } = fitForward(start, windows.length);

        windows.push(wrapped);

        if (end >= total) {
            break;
        }

        const stride = Math.max(16, Math.floor((end - start) * 0.78));

        start += stride;
    }

    const tailWrapped = fitTail(windows.length);

    if (windows[windows.length - 1] !== tailWrapped) {
        windows.push(tailWrapped);
    }

    return prioritizeEndpoints(windows, maxWindows);
}

/**
 * Truncate token IDs to `maxLen` while preserving the closing special token (`[SEP]`).
 * For `run_outcome`, keep both the start (25%) and tail (75%) so closing questions or blockers
 * after long pasted output are never cut off.
 */
export function truncateTokenIds(
    ids: readonly number[],
    maxLen: number,
    headName: LocalHeadName,
): number[] {
    if (ids.length <= maxLen) {
        return [...ids];
    }

    if (maxLen <= 1) {
        return ids.slice(0, Math.max(0, maxLen));
    }

    if (headName === "run_outcome" && maxLen >= 8) {
        const headLen = Math.floor(maxLen * 0.25);
        const tailLen = maxLen - headLen;

        return [...ids.slice(0, headLen), ...ids.slice(ids.length - tailLen)];
    }

    return [...ids.slice(0, maxLen - 1), ids[ids.length - 1]!];
}

function sha256Of(buffer: Buffer): string {
    return createHash("sha256").update(buffer).digest("hex");
}

function isSafeFilename(name: string): boolean {
    return (
        name !== "" &&
        basename(name) === name &&
        !name.includes("..") &&
        !name.includes("/") &&
        !name.includes("\\")
    );
}

function parseManifest(
    rawBuffer: Buffer,
    pinned?: { bytes: number; sha256: string },
): PulseNanoManifest {
    if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_MANIFEST_BYTES) {
        throw new Error("manifest.json is empty or larger than allowed");
    }

    if (
        pinned !== undefined &&
        (rawBuffer.byteLength !== pinned.bytes || sha256Of(rawBuffer) !== pinned.sha256)
    ) {
        throw new Error("manifest.json failed its pinned SHA-256 checksum");
    }

    const manifest = JSON.parse(rawBuffer.toString("utf8")) as PulseNanoManifest;

    if (
        manifest.schemaVersion !== 1 ||
        typeof manifest.files !== "object" ||
        manifest.files === null ||
        Array.isArray(manifest.files)
    ) {
        throw new Error("manifest.json has an unsupported schema");
    }

    for (const required of REQUIRED_FILES) {
        if (!Object.hasOwn(manifest.files, required)) {
            throw new Error(`manifest.json is missing ${required}`);
        }
    }

    for (const [name, expected] of Object.entries(manifest.files)) {
        if (!isSafeFilename(name)) {
            throw new Error(`invalid bundle filename: ${name}`);
        }

        if (
            typeof expected !== "object" ||
            expected === null ||
            !Number.isSafeInteger(expected.bytes) ||
            expected.bytes <= 0 ||
            expected.bytes > MAX_BUNDLE_FILE_BYTES ||
            typeof expected.sha256 !== "string" ||
            !SHA256_HEX.test(expected.sha256)
        ) {
            throw new Error(`invalid manifest entry for ${name}`);
        }
    }

    return manifest;
}

/** Verify a Pulse Nano bundle directory against its `manifest.json` sizes and SHA-256 digests. */
export function verifyLocalBundle(
    directory: string,
    options: { pinnedManifest?: { bytes: number; sha256: string } } = {},
): PulseNanoManifest {
    let dirStat;

    try {
        dirStat = lstatSync(directory);
    } catch {
        throw new Error("bundle directory is missing");
    }

    if (!dirStat.isDirectory()) {
        throw new Error("bundle path is not a regular directory");
    }

    const manifestPath = join(directory, "manifest.json");
    let manifestStat;

    try {
        manifestStat = lstatSync(manifestPath);
    } catch {
        throw new Error("manifest.json is missing");
    }

    if (!manifestStat.isFile()) {
        throw new Error("manifest.json is not a regular file");
    }

    const manifest = parseManifest(readFileSync(manifestPath), options.pinnedManifest);

    for (const [name, expected] of Object.entries(manifest.files)) {
        const filePath = join(directory, name);
        let fileStat;

        try {
            fileStat = lstatSync(filePath);
        } catch {
            throw new Error(`bundle file ${name} is missing`);
        }

        if (!fileStat.isFile()) {
            throw new Error(`bundle file ${name} is not a regular file`);
        }

        if (fileStat.size !== expected.bytes) {
            throw new Error(`${name} size mismatch (${fileStat.size} !== ${expected.bytes})`);
        }

        const raw = readFileSync(filePath);

        if (raw.byteLength !== expected.bytes) {
            throw new Error(`${name} size mismatch (${raw.byteLength} !== ${expected.bytes})`);
        }

        const digest = sha256Of(raw);

        if (digest !== expected.sha256) {
            throw new Error(`${name} checksum mismatch`);
        }
    }

    return manifest;
}

/** Stream one HTTP response with a hard byte ceiling, timeout, and HTTPS-redirect guard. */
async function fetchBounded(
    fetchImpl: typeof globalThis.fetch,
    url: string,
    options: {
        maxBytes: number;
        exactBytes?: number;
        requireHttps: boolean;
        signal: AbortSignal;
        label: string;
    },
): Promise<Buffer> {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    const response = await fetchImpl(url, { redirect: "follow", signal });

    if (!response.ok) {
        throw new Error(`Could not download ${options.label} (HTTP ${response.status}).`);
    }

    if (options.requireHttps && response.url !== "" && !response.url.startsWith("https://")) {
        throw new Error(`Download of ${options.label} was redirected off HTTPS.`);
    }

    const declared = Number(response.headers?.get?.("content-length"));

    if (Number.isFinite(declared) && declared > 0) {
        if (options.exactBytes !== undefined && declared !== options.exactBytes) {
            throw new Error(
                `${options.label} size mismatch (${declared} !== ${options.exactBytes}).`,
            );
        }

        if (declared > options.maxBytes) {
            throw new Error(`${options.label} is larger than the allowed download limit.`);
        }
    }

    if (response.body === null || response.body === undefined) {
        const raw = Buffer.from(await response.arrayBuffer());

        if (raw.byteLength > options.maxBytes) {
            throw new Error(`${options.label} is larger than the allowed download limit.`);
        }

        return raw;
    }

    const chunks: Buffer[] = [];
    let received = 0;

    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

        received += buf.byteLength;

        if (received > options.maxBytes) {
            throw new Error(`${options.label} is larger than the allowed download limit.`);
        }

        chunks.push(buf);
    }

    return Buffer.concat(chunks, received);
}

/** Resolve an optional package from explicit runtime/dev directories first, then Pi Pocket's own node_modules. */
function resolveOptional(pkg: string, searchDirs: readonly string[]): string | undefined {
    const roots = [
        ...searchDirs.map((dir) => pathToFileURL(join(dir, "x.js")).href),
        import.meta.url,
    ];

    for (const root of roots) {
        try {
            return createRequire(root).resolve(pkg);
        } catch {
            // Try next candidate.
        }
    }

    return undefined;
}

/**
 * Install the pinned `onnxruntime-node` + `@huggingface/tokenizers` packages on demand into a
 * private staging directory with `--ignore-scripts`, verify they resolve, and swap into place.
 */
async function installLocalRuntime(runtimeDir: string, signal: AbortSignal): Promise<void> {
    const parent = dirname(runtimeDir);

    mkdirSync(parent, { recursive: true, mode: 0o700 });

    if (lstatSync(parent).isSymbolicLink()) {
        throw new Error(
            "The Pulse Nano models directory is a symbolic link; refusing to install into it.",
        );
    }

    const staging = `${runtimeDir}.staging-${process.pid}-${Date.now()}`;
    let retired: string | undefined;

    try {
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        writeFileSync(
            join(staging, "package.json"),
            JSON.stringify({ name: "pocket-pulse-nano-runtime", private: true }),
            { flag: "wx", mode: 0o600 },
        );

        const bin = dirname(process.execPath);
        const bundledNpmCli =
            process.platform === "win32"
                ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
                : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
        const installArgs = [
            "install",
            `onnxruntime-node@${PULSE_NANO_ORT_VERSION}`,
            `@huggingface/tokenizers@${PULSE_NANO_TOKENIZERS_VERSION}`,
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
        const combined = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);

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
                            `Installing local ONNX runtime failed (exit ${code ?? "unknown"})${tail.trim() ? `: ${tail.trim()}` : ""}`,
                        ),
                    );
                }
            });
        });

        const req = createRequire(join(staging, "package.json"));

        req.resolve("onnxruntime-node");
        req.resolve("@huggingface/tokenizers");

        if (existsSync(runtimeDir)) {
            if (lstatSync(runtimeDir).isSymbolicLink()) {
                throw new Error(
                    "The Pulse Nano runtime path is a symbolic link; refusing to replace it.",
                );
            }

            retired = `${runtimeDir}.replaced-${process.pid}-${Date.now()}`;
            renameSync(runtimeDir, retired);
        }

        renameSync(staging, runtimeDir);
    } catch (error) {
        rmSync(staging, { recursive: true, force: true });

        if (retired !== undefined && !existsSync(runtimeDir)) {
            try {
                renameSync(retired, runtimeDir);
            } catch {
                // Best-effort rollback.
            }
        }

        throw error;
    } finally {
        if (retired !== undefined && existsSync(retired) && existsSync(runtimeDir)) {
            try {
                rmSync(retired, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup after successful swap.
            }
        }
    }
}

export class LocalClassifier {
    readonly directory: string;
    readonly runtimeDir: string;
    readonly #managedBundle: boolean;
    readonly #baseUrl: string;
    readonly #pinnedManifest: { version?: string; bytes: number; sha256: string } | undefined;
    readonly #fetchImpl: typeof globalThis.fetch;
    readonly #extraResolveDirs: readonly string[];
    readonly #installRuntime: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
    readonly #platform: NodeJS.Platform;
    readonly #arch: string;
    readonly #cache = new Map<string, ClassifierAnswer>();
    #loaded: Promise<LoadedRuntime | undefined> | undefined;
    #generation = 0;
    #swapping: Promise<void> | undefined;
    #activeCalls = 0;
    #idleWaiters: (() => void)[] = [];
    #download: Promise<void> | undefined;
    #downloadAbort: AbortController | undefined;
    #step: string | undefined;
    #failure: string | undefined;
    #verified:
        | {
              directory: string;
              manifestMtimeMs: number;
              manifest: PulseNanoManifest;
          }
        | undefined;

    constructor(
        dataDir: string,
        options: {
            bundleDir?: string;
            runtimeDir?: string;
            baseUrl?: string;
            pinnedManifest?: { version?: string; bytes: number; sha256: string } | null;
            fetch?: typeof globalThis.fetch;
            extraResolveDirs?: readonly string[];
            installRuntime?: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
            platform?: NodeJS.Platform;
            arch?: string;
        } = {},
    ) {
        const override = options.bundleDir ?? process.env.PI_POCKET_PULSE_NANO_DIR;
        const hasOverride = override !== undefined && override.trim() !== "";

        this.#managedBundle = !hasOverride;
        this.directory = hasOverride
            ? resolve(override.trim())
            : join(dataDir, "models", "pulse-nano");
        this.runtimeDir =
            options.runtimeDir !== undefined
                ? resolve(options.runtimeDir)
                : join(dataDir, "models", "pulse-nano-runtime");
        this.#baseUrl = (
            options.baseUrl ??
            process.env.PI_POCKET_PULSE_NANO_URL ??
            DEFAULT_PULSE_NANO_URL
        ).replace(/\/+$/, "");

        if (options.pinnedManifest === null) {
            this.#pinnedManifest = undefined;
        } else if (options.pinnedManifest !== undefined) {
            this.#pinnedManifest = options.pinnedManifest;
        } else if (this.#baseUrl === DEFAULT_PULSE_NANO_URL) {
            this.#pinnedManifest = PINNED_PULSE_NANO_MANIFEST;
        }

        this.#fetchImpl = options.fetch ?? globalThis.fetch;
        this.#installRuntime = options.installRuntime ?? installLocalRuntime;
        this.#platform = options.platform ?? process.platform;
        this.#arch = options.arch ?? process.arch;

        if (options.extraResolveDirs !== undefined) {
            this.#extraResolveDirs = options.extraResolveDirs;
        } else {
            const devTools = join(APP_ROOT, "tools", "pulse-nano");

            this.#extraResolveDirs = existsSync(devTools) ? [devTools] : [];
        }
    }

    #resolveDeps(): { ort: string; tokenizers: string } | undefined {
        const searchDirs = [this.runtimeDir, ...this.#extraResolveDirs];
        const ort = resolveOptional("onnxruntime-node", searchDirs);
        const tokenizers = resolveOptional("@huggingface/tokenizers", searchDirs);

        return ort !== undefined && tokenizers !== undefined ? { ort, tokenizers } : undefined;
    }

    /** Cheap presence & size check for status lines; re-runs full SHA-256 verification whenever manifest changes. */
    #checkBundle(fullVerify = false): { manifest?: PulseNanoManifest; problem?: string } {
        const manifestPath = join(this.directory, "manifest.json");
        let manifestStat;

        try {
            manifestStat = lstatSync(manifestPath);
        } catch {
            this.#verified = undefined;

            return { problem: "not downloaded" };
        }

        if (!manifestStat.isFile()) {
            this.#verified = undefined;

            return { problem: "manifest.json is not a regular file" };
        }

        if (
            !fullVerify &&
            this.#verified?.directory === this.directory &&
            this.#verified.manifestMtimeMs === manifestStat.mtimeMs
        ) {
            const filesOk = Object.entries(this.#verified.manifest.files).every(
                ([name, expected]) => {
                    try {
                        const stat = lstatSync(join(this.directory, name));

                        return stat.isFile() && stat.size === expected.bytes;
                    } catch {
                        return false;
                    }
                },
            );

            if (filesOk) {
                return { manifest: this.#verified.manifest };
            }
        }

        try {
            const manifest = verifyLocalBundle(this.directory);

            this.#verified = {
                directory: this.directory,
                manifestMtimeMs: manifestStat.mtimeMs,
                manifest,
            };

            return { manifest };
        } catch (error) {
            this.#verified = undefined;

            return { problem: describe(error) };
        }
    }

    #isUpdateAvailable(manifest: PulseNanoManifest): boolean {
        return (
            this.#managedBundle &&
            this.#pinnedManifest?.version !== undefined &&
            manifest.version !== this.#pinnedManifest.version
        );
    }

    /** True when both optional ONNX deps and a verified model bundle are present on disk. */
    isReady(): boolean {
        return this.#resolveDeps() !== undefined && this.#checkBundle().manifest !== undefined;
    }

    status(): LocalClassifierStatus {
        const deps = this.#resolveDeps();
        const unsupported =
            deps !== undefined
                ? undefined
                : pulseNanoPlatformUnsupportedReason(this.#platform, this.#arch);
        const runtimeAvailable = deps !== undefined || unsupported === undefined;

        if (!runtimeAvailable) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: false,
                state: "unavailable",
                detail: unsupported!,
            };
        }

        if (this.#download !== undefined) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: true,
                state: "downloading",
                detail: this.#step ?? "Setting up Pulse Nano…",
            };
        }

        const checked = this.#checkBundle();

        if (checked.manifest !== undefined && deps !== undefined) {
            const totalBytes = Object.values(checked.manifest.files).reduce(
                (sum, file) => sum + file.bytes,
                0,
            );
            const sizeMb = Math.round((totalBytes / (1024 * 1024)) * 10) / 10;
            const updateAvailable = this.#isUpdateAvailable(checked.manifest);
            const latestVersion = this.#pinnedManifest?.version;

            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: true,
                runtimeAvailable: true,
                state: "ready",
                version: checked.manifest.version,
                ...(latestVersion === undefined ? {} : { latestVersion }),
                ...(updateAvailable ? { updateAvailable: true } : {}),
                backbone: checked.manifest.backbone,
                sizeMb,
                detail: updateAvailable
                    ? `Pulse Nano v${checked.manifest.version} is installed (${sizeMb} MB, offline CPU). Update to v${latestVersion} available.`
                    : `Pulse Nano v${checked.manifest.version} is installed (${sizeMb} MB, offline CPU).`,
            };
        }

        if (this.#failure !== undefined) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: true,
                state: "failed",
                detail: `Pulse Nano setup failed: ${this.#failure}`,
            };
        }

        if (checked.manifest !== undefined && deps === undefined) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: true,
                state: "missing",
                detail: "Pulse Nano model is downloaded, but the local ONNX runtime is not installed yet.",
            };
        }

        return {
            spec: LOCAL_CLASSIFIER_SPEC,
            available: false,
            runtimeAvailable: true,
            state: "missing",
            detail:
                checked.problem === "not downloaded"
                    ? "Pulse Nano is not set up yet (installs local ONNX runtime + ~123 MB model on demand)."
                    : `Pulse Nano bundle is not usable: ${checked.problem}.`,
        };
    }

    /** Install the local ONNX runtime if needed and download + checksum-verify the Pulse Nano bundle. One setup at a time. */
    setupModel(changed: () => void = () => {}): Promise<void> {
        if (this.#download !== undefined) {
            return this.#download;
        }

        const unsupported =
            this.#resolveDeps() !== undefined
                ? undefined
                : pulseNanoPlatformUnsupportedReason(this.#platform, this.#arch);

        if (unsupported !== undefined) {
            return Promise.reject(new Error(unsupported));
        }

        this.#failure = undefined;
        this.#step =
            this.#resolveDeps() === undefined
                ? "Installing local ONNX runtime (onnxruntime-node)…"
                : "Fetching Pulse Nano manifest…";
        const controller = new AbortController();

        this.#downloadAbort = controller;

        const run = (async () => {
            await Promise.resolve();
            const parent = dirname(this.directory);
            let staging: string | undefined;
            let retired: string | undefined;

            try {
                mkdirSync(parent, { recursive: true, mode: 0o700 });

                if (lstatSync(parent).isSymbolicLink()) {
                    throw new Error(
                        "The Pulse Nano models directory is a symbolic link; refusing to write through it.",
                    );
                }

                if (!this.#managedBundle && this.#checkBundle(true).manifest === undefined) {
                    throw new Error(
                        `External Pulse Nano directory (${this.directory}) does not contain a valid bundle; fix or unset PI_POCKET_PULSE_NANO_DIR instead of overwriting it.`,
                    );
                }

                if (this.#resolveDeps() === undefined) {
                    this.#step = "Installing local ONNX runtime (onnxruntime-node)…";
                    changed();
                    await this.#installRuntime(this.runtimeDir, controller.signal);

                    if (this.#resolveDeps() === undefined) {
                        throw new Error(
                            "Local ONNX runtime installed, but onnxruntime-node or @huggingface/tokenizers could not be resolved.",
                        );
                    }
                }

                const existing = this.#checkBundle(true).manifest;

                if (existing !== undefined && !this.#isUpdateAvailable(existing)) {
                    return;
                }

                this.#step = "Fetching Pulse Nano manifest…";
                changed();
                staging = `${this.directory}.staging-${process.pid}-${Date.now()}`;
                const requireHttps = this.#baseUrl.startsWith("https://");

                mkdirSync(staging, { recursive: true, mode: 0o700 });
                const manifestBuffer = await fetchBounded(
                    this.#fetchImpl,
                    `${this.#baseUrl}/manifest.json`,
                    {
                        maxBytes: MAX_MANIFEST_BYTES,
                        exactBytes: this.#pinnedManifest?.bytes,
                        requireHttps,
                        signal: controller.signal,
                        label: "manifest.json",
                    },
                );
                const manifest = parseManifest(manifestBuffer, this.#pinnedManifest);

                writeFileSync(join(staging, "manifest.json"), manifestBuffer, {
                    flag: "wx",
                    mode: 0o600,
                });

                const entries = Object.entries(manifest.files);

                for (let i = 0; i < entries.length; i += 1) {
                    const [name, expected] = entries[i]!;
                    const mb = (expected.bytes / (1024 * 1024)).toFixed(1);

                    this.#step = `Downloading ${name} (${mb} MB, ${i + 1}/${entries.length})…`;
                    changed();

                    const data = await fetchBounded(this.#fetchImpl, `${this.#baseUrl}/${name}`, {
                        maxBytes: expected.bytes,
                        exactBytes: expected.bytes,
                        requireHttps,
                        signal: controller.signal,
                        label: name,
                    });

                    if (data.byteLength !== expected.bytes) {
                        throw new Error(
                            `${name} size mismatch (${data.byteLength} !== ${expected.bytes}).`,
                        );
                    }

                    if (sha256Of(data) !== expected.sha256) {
                        throw new Error(`${name} SHA-256 checksum mismatch.`);
                    }

                    writeFileSync(join(staging, name), data, { flag: "wx", mode: 0o600 });
                }

                this.#step = "Verifying checksums…";
                changed();
                verifyLocalBundle(staging, { pinnedManifest: this.#pinnedManifest });

                const nextStaging = staging;

                await this.#withSwapLock(() => {
                    if (existsSync(this.directory)) {
                        if (lstatSync(this.directory).isSymbolicLink()) {
                            throw new Error(
                                "The Pulse Nano model path is a symbolic link; refusing to replace it.",
                            );
                        }

                        retired = `${this.directory}.replaced-${process.pid}-${Date.now()}`;
                        renameSync(this.directory, retired);
                    }

                    renameSync(nextStaging, this.directory);
                    this.#verified = undefined;
                    this.#checkBundle(true);
                });
            } catch (error) {
                if (staging !== undefined) {
                    rmSync(staging, { recursive: true, force: true });
                }

                if (retired !== undefined && !existsSync(this.directory)) {
                    try {
                        renameSync(retired, this.directory);
                    } catch {
                        // Best-effort rollback.
                    }
                }

                this.#failure = describe(error);

                throw error;
            } finally {
                if (retired !== undefined && existsSync(retired) && existsSync(this.directory)) {
                    try {
                        rmSync(retired, { recursive: true, force: true });
                    } catch {
                        // Best-effort cleanup after successful swap.
                    }
                }

                if (this.#downloadAbort === controller) {
                    this.#downloadAbort = undefined;
                }

                this.#download = undefined;
                this.#step = undefined;
            }
        })();

        this.#download = run;
        run.catch(() => {});

        return run;
    }

    /** Remove the downloaded Pulse Nano bundle and on-demand runtime from disk, aborting any active setup. */
    async removeModel(): Promise<void> {
        this.#downloadAbort?.abort();

        if (this.#download !== undefined) {
            await this.#download.catch(() => {});
        }

        await this.#withSwapLock(() => {
            this.#verified = undefined;
            this.#failure = undefined;

            const targets = this.#managedBundle
                ? [this.directory, this.runtimeDir]
                : [this.runtimeDir];

            for (const target of targets) {
                try {
                    if (!lstatSync(target).isSymbolicLink()) {
                        rmSync(target, { recursive: true, force: true });
                    }
                } catch {
                    // Already absent.
                }
            }
        });
    }

    async #waitForIdle(): Promise<void> {
        if (this.#activeCalls === 0) {
            return;
        }

        await new Promise<void>((resolve) => {
            this.#idleWaiters.push(resolve);
        });
    }

    async #withSwapLock(action: () => void): Promise<void> {
        while (this.#swapping !== undefined) {
            await this.#swapping;
        }

        let finish!: () => void;

        this.#swapping = new Promise<void>((resolve) => {
            finish = resolve;
        });

        try {
            this.#generation += 1;
            await this.#waitForIdle();
            await this.#unload();
            action();
            this.#cache.clear();
            this.#verified = undefined;
        } finally {
            this.#swapping = undefined;
            finish();
        }
    }

    #releaseRuntime(): void {
        this.#activeCalls -= 1;

        if (this.#activeCalls === 0 && this.#idleWaiters.length > 0) {
            for (const wake of this.#idleWaiters.splice(0)) {
                wake();
            }
        }
    }

    async #loadOnce(): Promise<LoadedRuntime | undefined> {
        const deps = this.#resolveDeps();

        if (deps === undefined) {
            throw new Error(
                "Pulse Nano cannot run here: optional dependencies onnxruntime-node and @huggingface/tokenizers are not installed.",
            );
        }

        if (this.#loaded !== undefined) {
            return this.#loaded;
        }

        const checked = this.#checkBundle(true);

        if (checked.manifest === undefined) {
            throw new Error(
                `Pulse Nano is not installed (${checked.problem ?? "not downloaded"}). Download it in Menu → Providers.`,
            );
        }

        const generation = this.#generation;
        let loading: Promise<LoadedRuntime | undefined> | undefined;

        loading = (async () => {
            const ortMod = (await loadSharedOnnxRuntime(deps.ort)) as unknown as OrtModuleLike & {
                default?: OrtModuleLike;
            };
            const ort = ortMod.InferenceSession !== undefined ? ortMod : ortMod.default!;
            const tokMod = (await import(pathToFileURL(deps.tokenizers).href)) as unknown as {
                Tokenizer?: new (json: unknown, config: unknown) => TokenizerLike;
                default?: { Tokenizer?: new (json: unknown, config: unknown) => TokenizerLike };
            };
            const Tokenizer = tokMod.Tokenizer ?? tokMod.default?.Tokenizer;

            if (Tokenizer === undefined) {
                throw new Error("Could not load Tokenizer from @huggingface/tokenizers.");
            }

            const tokenizerJson: unknown = JSON.parse(
                readFileSync(join(this.directory, "tokenizer.json"), "utf8"),
            );
            const tokenizerConfig: unknown = JSON.parse(
                readFileSync(join(this.directory, "tokenizer_config.json"), "utf8"),
            );
            const tokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);

            const headsRaw: unknown = JSON.parse(
                readFileSync(join(this.directory, "heads.json"), "utf8"),
            );
            const rawBin = readFileSync(join(this.directory, "heads.fp32.bin"));

            if (rawBin.byteLength % 4 !== 0) {
                throw new Error("heads.fp32.bin byte length is not a multiple of 4.");
            }

            const weights = new Float32Array(
                rawBin.buffer.slice(rawBin.byteOffset, rawBin.byteOffset + rawBin.byteLength),
            );

            validateLocalHeadsIndex(headsRaw, weights.length);

            const session = await ort.InferenceSession.create(
                join(this.directory, "backbone.int8.onnx"),
                {
                    executionProviders: ["cpu"],
                    intraOpNumThreads: 4,
                    interOpNumThreads: 1,
                    graphOptimizationLevel: "all",
                },
            );

            // If an update or removal bumped `#generation` while this load was in flight,
            // release the stale session and return `undefined` without waiting on `#swapping`
            // so `#unload()` unblocks immediately and the caller retries against the new bundle.
            if (this.#generation !== generation) {
                await session.release?.();

                if (this.#loaded === loading) {
                    this.#loaded = undefined;
                }

                return undefined;
            }

            return {
                ort,
                session,
                tokenizer,
                heads: headsRaw,
                weights,
                manifest: checked.manifest!,
                generation,
            };
        })();

        this.#loaded = loading;
        loading.catch(() => {
            if (this.#loaded === loading) {
                this.#loaded = undefined;
            }
        });

        return loading;
    }

    async #acquireRuntime(): Promise<LoadedRuntime> {
        for (;;) {
            while (this.#swapping !== undefined) {
                await this.#swapping;
            }

            const loaded = await this.#loadOnce();

            if (
                loaded !== undefined &&
                loaded.generation === this.#generation &&
                this.#swapping === undefined
            ) {
                this.#activeCalls += 1;

                return loaded;
            }
        }
    }

    async #unload(): Promise<void> {
        this.#cache.clear();
        const pending = this.#loaded;

        this.#loaded = undefined;

        if (pending !== undefined) {
            try {
                const loaded = await pending;

                await loaded?.session.release?.();
            } catch {
                // Ignore cleanup errors on already-failed loads.
            }
        }
    }

    /** Warm the local ONNX session at startup when Pulse Nano is active. */
    async warm(): Promise<void> {
        if (!this.isReady()) {
            return;
        }

        const runtime = await this.#acquireRuntime();

        void runtime;
        this.#releaseRuntime();
    }

    /** Classify one Pi Pocket `host.classify` request locally on CPU. */
    async classify(
        request: ClassifyRequest,
        signal?: AbortSignal,
    ): Promise<Record<string, ClassifierAnswer>> {
        const matched = matchLocalClassifyRequest(request);

        if (matched === undefined) {
            throw new Error(
                `host.classify: ${LOCAL_CLASSIFIER_SPEC} (experimental) supports run outcomes, stall verdicts, memory suggestions, PiP search, and relay inbound/outbound screening; images and custom schemas need a cloud classifier.`,
            );
        }

        if (matched.head === "relay_inbound" || matched.head === "relay_outbound") {
            const minVersion = "0.4.0";
            const installed = this.#checkBundle().manifest;

            if (
                installed !== undefined &&
                (compareReleases(installed.version, minVersion) ?? -1) < 0
            ) {
                throw new Error(
                    `host.classify: ${LOCAL_CLASSIFIER_SPEC} v${installed.version} does not support ${matched.head === "relay_inbound" ? "relay inbound screening" : "relay screening"}; update Pulse Nano to v${minVersion} in Menu → Providers.`,
                );
            }
        }

        const runtime = await this.#acquireRuntime();

        try {
            if (matched.head === "relay_inbound" || matched.head === "relay_outbound") {
                const minVersion = "0.4.0";

                if ((compareReleases(runtime.manifest.version, minVersion) ?? -1) < 0) {
                    throw new Error(
                        `host.classify: ${LOCAL_CLASSIFIER_SPEC} v${runtime.manifest.version} does not support ${matched.head === "relay_inbound" ? "relay inbound screening" : "relay screening"}; update Pulse Nano to v${minVersion} in Menu → Providers.`,
                    );
                }
            }

            const result: Record<string, ClassifierAnswer> = {};
            const maxLen = runtime.heads.heads[matched.head].maxLength;

            const resolveWindows = (
                item: (typeof matched.items)[number],
                maxWindows: number,
                preferCharChunks: boolean,
                targetTokens = maxLen,
            ): string[] => {
                const chunks = item.chunks ?? [];
                const effectiveMax = Math.max(64, Math.min(maxLen, targetTokens));

                if (chunks.length > 0 && preferCharChunks) {
                    const oversized = chunks.some(
                        (chunk) => runtime.tokenizer.encode(chunk).ids.length > effectiveMax,
                    );

                    if (!oversized) {
                        return prioritizeEndpoints(chunks, maxWindows);
                    }
                }

                if (
                    item.windowing !== undefined &&
                    (chunks.length > 0 ||
                        runtime.tokenizer.encode(item.text).ids.length > effectiveMax)
                ) {
                    return buildTokenWindows(
                        runtime.tokenizer,
                        item.windowing,
                        maxLen,
                        maxWindows,
                        effectiveMax,
                    );
                }

                return [item.text];
            };

            if (matched.head === "memory_worthy") {
                for (const item of matched.items) {
                    const windows = resolveWindows(item, MEMORY_SERVE_MAX_WINDOWS, true);
                    let best: ClassifierAnswer | undefined;
                    let bestYes = -1;

                    for (const windowText of windows) {
                        if (signal?.aborted) {
                            throw new Error("Local classifier request aborted.");
                        }

                        const [candidate] = await this.#predictBatch(
                            runtime,
                            matched.head,
                            [windowText],
                            signal,
                        );
                        const probYes =
                            candidate!.type === "choice" ? (candidate!.probabilities.yes ?? 0) : 0;

                        if (best === undefined || probYes > bestYes) {
                            bestYes = probYes;
                            best = candidate!;
                        }
                    }

                    result[item.questionId] = best!;
                }

                return result;
            }

            if (matched.head === "relay_outbound") {
                for (const item of matched.items) {
                    const windows = resolveWindows(
                        item,
                        RELAY_SERVE_MAX_WINDOWS,
                        true,
                        RELAY_WINDOW_TARGET_TOKENS,
                    );
                    let best: ClassifierAnswer | undefined;
                    let bestSecret = -1;

                    for (const windowText of windows) {
                        if (signal?.aborted) {
                            throw new Error("Local classifier request aborted.");
                        }

                        const [candidate] = await this.#predictBatch(
                            runtime,
                            matched.head,
                            [windowText],
                            signal,
                        );
                        const probSecret =
                            candidate!.type === "choice"
                                ? (candidate!.probabilities.secret ?? 0)
                                : 0;

                        if (best === undefined || probSecret > bestSecret) {
                            bestSecret = probSecret;
                            best = candidate!;
                        }

                        if (
                            candidate!.type === "choice" &&
                            candidate!.choice === "secret" &&
                            probSecret >= EARLY_EXIT_CONFIDENCE
                        ) {
                            break;
                        }
                    }

                    result[item.questionId] = best!;
                }

                return result;
            }

            if (matched.head === "relay_inbound") {
                for (const item of matched.items) {
                    const windows = resolveWindows(
                        item,
                        RELAY_SERVE_MAX_WINDOWS,
                        true,
                        RELAY_WINDOW_TARGET_TOKENS,
                    );
                    let firstAnswer: ClassifierAnswer | undefined;
                    let bestInjection: ClassifierAnswer | undefined;
                    let bestInjectionProb = 0;
                    let bestSpam: ClassifierAnswer | undefined;
                    let bestSpamProb = 0;

                    for (const windowText of windows) {
                        if (signal?.aborted) {
                            throw new Error("Local classifier request aborted.");
                        }

                        const [candidate] = await this.#predictBatch(
                            runtime,
                            matched.head,
                            [windowText],
                            signal,
                        );

                        if (firstAnswer === undefined) {
                            firstAnswer = candidate!;
                        }

                        if (candidate!.type !== "choice") {
                            continue;
                        }

                        if (candidate!.choice === "injection") {
                            const prob = candidate!.probabilities.injection ?? 0;

                            if (prob > bestInjectionProb) {
                                bestInjectionProb = prob;
                                bestInjection = candidate!;
                            }

                            if (prob >= EARLY_EXIT_CONFIDENCE) {
                                break;
                            }
                        } else if (candidate!.choice === "spam") {
                            const prob = candidate!.probabilities.spam ?? 0;

                            if (prob > bestSpamProb) {
                                bestSpamProb = prob;
                                bestSpam = candidate!;
                            }
                        }
                    }

                    result[item.questionId] = bestInjection ?? bestSpam ?? firstAnswer!;
                }

                return result;
            }

            const answers = await this.#predictBatch(
                runtime,
                matched.head,
                matched.items.map((item) => item.text),
                signal,
            );

            for (let i = 0; i < matched.items.length; i += 1) {
                result[matched.items[i]!.questionId] = answers[i]!;
            }

            return result;
        } finally {
            this.#releaseRuntime();
        }
    }

    async #predictBatch(
        runtime: LoadedRuntime,
        headName: LocalHeadName,
        texts: readonly string[],
        signal?: AbortSignal,
    ): Promise<ClassifierAnswer[]> {
        if (signal?.aborted) {
            throw new Error("Local classifier request aborted.");
        }

        const head = runtime.heads.heads[headName];
        const results: (ClassifierAnswer | undefined)[] = new Array(texts.length);
        const missingIdx: number[] = [];
        const missingTexts: string[] = [];

        for (let i = 0; i < texts.length; i += 1) {
            const key = `${headName}\0${texts[i]!}`;
            const hit = this.#cache.get(key);

            if (hit !== undefined) {
                results[i] = hit;
            } else {
                missingIdx.push(i);
                missingTexts.push(texts[i]!);
            }
        }

        if (missingTexts.length === 0) {
            return results as ClassifierAnswer[];
        }

        // Score multi-item batches individually at batchSize = 1 so dynamic INT8 quantization
        // scaling never drifts with batch neighbours and ONNX Runtime's arena stays bounded on long
        // chunked inputs (session_route candidates and memory/relay windows).
        if (missingTexts.length > 1) {
            for (let i = 0; i < missingTexts.length; i += 1) {
                if (signal?.aborted) {
                    throw new Error("Local classifier request aborted.");
                }

                const [answer] = await this.#predictBatch(
                    runtime,
                    headName,
                    [missingTexts[i]!],
                    signal,
                );

                results[missingIdx[i]!] = answer!;
            }

            return results as ClassifierAnswer[];
        }

        const maxLen = head.maxLength;
        const encoded = missingTexts.map((text) =>
            truncateTokenIds(runtime.tokenizer.encode(text).ids, maxLen, headName),
        );

        const batchSize = encoded.length;
        const seqLen = Math.max(1, ...encoded.map((ids) => ids.length));
        const inputIds = new BigInt64Array(batchSize * seqLen);
        const attentionMask = new BigInt64Array(batchSize * seqLen);

        for (let b = 0; b < batchSize; b += 1) {
            const ids = encoded[b]!;
            const offset = b * seqLen;

            for (let t = 0; t < ids.length; t += 1) {
                inputIds[offset + t] = BigInt(ids[t]!);
                attentionMask[offset + t] = 1n;
            }
        }

        const outputs = await runtime.session.run({
            input_ids: new runtime.ort.Tensor("int64", inputIds, [batchSize, seqLen]),
            attention_mask: new runtime.ort.Tensor("int64", attentionMask, [batchSize, seqLen]),
        });

        const pooled = outputs.pooled?.data;
        const pooledDim = runtime.heads.pooledDim;

        if (pooled === undefined || pooled.length !== batchSize * pooledDim) {
            throw new Error("Pulse Nano backbone returned an unexpected pooled embedding shape.");
        }

        for (let b = 0; b < batchSize; b += 1) {
            const vector = pooled.subarray(b * pooledDim, (b + 1) * pooledDim);
            const answer = evaluateLocalHead(head, runtime.weights, vector);
            const index = missingIdx[b]!;
            const key = `${headName}\0${missingTexts[b]!}`;

            results[index] = answer;
            this.#cache.set(key, answer);

            if (this.#cache.size > MAX_CACHE) {
                const oldest = this.#cache.keys().next().value;

                if (oldest !== undefined) {
                    this.#cache.delete(oldest);
                }
            }
        }

        return results as ClassifierAnswer[];
    }

    /** Abort any download in progress and release the loaded ONNX session. */
    close(): void {
        this.#downloadAbort?.abort();
        void this.#unload();
    }
}
