/**
 * Optional local ONNX INT8 multi-head classifier (Pulse Nano).
 *
 * Weights are downloaded on demand into `<dataDir>/models/pulse-nano/` (or loaded from
 * `PI_POCKET_PULSE_NANO_DIR`), verified against SHA-256 digests in `manifest.json`, and run
 * completely offline on CPU via `onnxruntime-node` + `@huggingface/tokenizers`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ClassifierAnswer } from "@earendil-works/pi-ai";
import type { ClassifyRequest } from "./classify.ts";
import { describe } from "./errors.ts";
import { evaluateLocalHead, type LocalHeadsIndex } from "./local-classifier/heads.ts";
import { type LocalHeadName, matchLocalClassifyRequest } from "./local-classifier/serialize.ts";

/** The classifier spec owners pick in Menu → Providers when Pulse Nano is installed. */
export const LOCAL_CLASSIFIER_SPEC = "local/pulse-nano";

/** Default release base URL hosting `manifest.json` and the verified bundle files. */
export const DEFAULT_PULSE_NANO_URL =
    "https://github.com/TannerMidd/pulse-nano/releases/download/v0.2.0";

const REQUIRED_FILES = [
    "backbone.int8.onnx",
    "heads.fp32.bin",
    "heads.json",
    "tokenizer.json",
    "tokenizer_config.json",
] as const;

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
}

function sha256Of(buffer: Buffer): string {
    return createHash("sha256").update(buffer).digest("hex");
}

function isSafeFilename(name: string): boolean {
    return name !== "" && basename(name) === name && !name.includes("..") && !name.includes("/");
}

/** Verify a Pulse Nano bundle directory against its `manifest.json` sizes and SHA-256 digests. */
export function verifyLocalBundle(directory: string): PulseNanoManifest {
    const manifestPath = join(directory, "manifest.json");

    if (!existsSync(manifestPath)) {
        throw new Error("manifest.json is missing");
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PulseNanoManifest;

    if (
        manifest.schemaVersion !== 1 ||
        typeof manifest.files !== "object" ||
        manifest.files === null
    ) {
        throw new Error("manifest.json has an unsupported schema");
    }

    for (const required of REQUIRED_FILES) {
        if (!Object.hasOwn(manifest.files, required)) {
            throw new Error(`manifest.json is missing ${required}`);
        }
    }

    for (const name of Object.keys(manifest.files)) {
        if (!isSafeFilename(name)) {
            throw new Error(`invalid bundle filename: ${name}`);
        }
    }

    for (const [name, expected] of Object.entries(manifest.files)) {
        const filePath = join(directory, name);

        if (!existsSync(filePath)) {
            throw new Error(`bundle file ${name} is missing`);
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

/** Resolve an optional package from Pi Pocket's own node_modules or a dev sibling folder. */
function resolveOptional(pkg: string, extraDirs: readonly string[]): string | undefined {
    const roots = [
        import.meta.url,
        ...extraDirs.map((dir) => pathToFileURL(join(dir, "x.js")).href),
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

export class LocalClassifier {
    readonly directory: string;
    readonly #baseUrl: string;
    readonly #fetchImpl: typeof globalThis.fetch;
    readonly #extraResolveDirs: readonly string[];
    readonly #abort = new AbortController();
    readonly #cache = new Map<string, ClassifierAnswer>();
    #loaded: Promise<LoadedRuntime> | undefined;
    #download: Promise<void> | undefined;
    #step: string | undefined;
    #failure: string | undefined;
    #verified: { mtimeDir: string; manifest: PulseNanoManifest } | undefined;

    constructor(
        dataDir: string,
        options: {
            bundleDir?: string;
            baseUrl?: string;
            fetch?: typeof globalThis.fetch;
            extraResolveDirs?: readonly string[];
        } = {},
    ) {
        const override = options.bundleDir ?? process.env.PI_POCKET_PULSE_NANO_DIR;

        this.directory =
            override !== undefined && override.trim() !== ""
                ? resolve(override.trim())
                : join(dataDir, "models", "pulse-nano");
        this.#baseUrl = (
            options.baseUrl ??
            process.env.PI_POCKET_PULSE_NANO_URL ??
            DEFAULT_PULSE_NANO_URL
        ).replace(/\/+$/, "");
        this.#fetchImpl = options.fetch ?? globalThis.fetch;
        this.#extraResolveDirs = options.extraResolveDirs ?? [
            resolve(process.cwd(), "tools", "pulse-nano"),
        ];
    }

    #resolveDeps(): { ort: string; tokenizers: string } | undefined {
        const ort = resolveOptional("onnxruntime-node", this.#extraResolveDirs);
        const tokenizers = resolveOptional("@huggingface/tokenizers", this.#extraResolveDirs);

        return ort !== undefined && tokenizers !== undefined ? { ort, tokenizers } : undefined;
    }

    /** Check whether the bundle is installed and passes SHA-256 verification. */
    #checkBundle(): { manifest?: PulseNanoManifest; problem?: string } {
        if (!existsSync(join(this.directory, "manifest.json"))) {
            this.#verified = undefined;

            return { problem: "not downloaded" };
        }

        if (this.#verified?.mtimeDir === this.directory) {
            return { manifest: this.#verified.manifest };
        }

        try {
            const manifest = verifyLocalBundle(this.directory);

            this.#verified = { mtimeDir: this.directory, manifest };

            return { manifest };
        } catch (error) {
            this.#verified = undefined;

            return { problem: describe(error) };
        }
    }

    /** True when both optional ONNX deps and a verified model bundle are present on disk. */
    isReady(): boolean {
        return this.#resolveDeps() !== undefined && this.#checkBundle().manifest !== undefined;
    }

    status(): LocalClassifierStatus {
        const deps = this.#resolveDeps();
        const runtimeAvailable = deps !== undefined;

        if (!runtimeAvailable) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: false,
                state: "unavailable",
                detail: "Local ONNX runtime (onnxruntime-node / @huggingface/tokenizers) is not available on this platform.",
            };
        }

        if (this.#download !== undefined) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: true,
                state: "downloading",
                detail: this.#step ?? "Downloading Pulse Nano (~117 MB)…",
            };
        }

        const checked = this.#checkBundle();

        if (checked.manifest !== undefined) {
            const totalBytes = Object.values(checked.manifest.files).reduce(
                (sum, file) => sum + file.bytes,
                0,
            );
            const sizeMb = Math.round((totalBytes / (1024 * 1024)) * 10) / 10;

            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: true,
                runtimeAvailable: true,
                state: "ready",
                version: checked.manifest.version,
                backbone: checked.manifest.backbone,
                sizeMb,
                detail: `Pulse Nano v${checked.manifest.version} is installed (${sizeMb} MB, offline CPU).`,
            };
        }

        if (this.#failure !== undefined) {
            return {
                spec: LOCAL_CLASSIFIER_SPEC,
                available: false,
                runtimeAvailable: true,
                state: "failed",
                detail: `Pulse Nano download failed: ${this.#failure}`,
            };
        }

        return {
            spec: LOCAL_CLASSIFIER_SPEC,
            available: false,
            runtimeAvailable: true,
            state: "missing",
            detail:
                checked.problem === "not downloaded"
                    ? "Pulse Nano is not downloaded (~117 MB on-demand download)."
                    : `Pulse Nano bundle is not usable: ${checked.problem}.`,
        };
    }

    /** Download and checksum-verify the Pulse Nano bundle on demand. One download at a time. */
    setupModel(changed: () => void = () => {}): Promise<void> {
        if (this.#download !== undefined) {
            return this.#download;
        }

        if (this.#resolveDeps() === undefined) {
            return Promise.reject(
                new Error(
                    "Local ONNX runtime is not installed on this platform (onnxruntime-node / @huggingface/tokenizers).",
                ),
            );
        }

        this.#failure = undefined;
        this.#step = "Fetching Pulse Nano manifest…";

        const run = (async () => {
            const staging = `${this.directory}.staging-${Date.now()}`;

            try {
                mkdirSync(staging, { recursive: true });
                const manifestResp = await this.#fetchImpl(`${this.#baseUrl}/manifest.json`, {
                    signal: this.#abort.signal,
                });

                if (!manifestResp.ok) {
                    throw new Error(`Could not fetch manifest.json (HTTP ${manifestResp.status}).`);
                }

                const manifestRaw = await manifestResp.text();
                const manifest = JSON.parse(manifestRaw) as PulseNanoManifest;

                if (
                    manifest.schemaVersion !== 1 ||
                    typeof manifest.files !== "object" ||
                    manifest.files === null
                ) {
                    throw new Error("Downloaded manifest.json has an unsupported schema.");
                }

                for (const required of REQUIRED_FILES) {
                    if (!Object.hasOwn(manifest.files, required)) {
                        throw new Error(`Downloaded manifest.json is missing ${required}.`);
                    }
                }

                writeFileSync(join(staging, "manifest.json"), manifestRaw, "utf8");

                const entries = Object.entries(manifest.files);

                for (let i = 0; i < entries.length; i += 1) {
                    const [name, expected] = entries[i]!;

                    if (!isSafeFilename(name)) {
                        throw new Error(`Unsafe filename in manifest: ${name}`);
                    }

                    const mb = (expected.bytes / (1024 * 1024)).toFixed(1);

                    this.#step = `Downloading ${name} (${mb} MB, ${i + 1}/${entries.length})…`;
                    changed();

                    const response = await this.#fetchImpl(`${this.#baseUrl}/${name}`, {
                        signal: this.#abort.signal,
                    });

                    if (!response.ok) {
                        throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
                    }

                    const data = Buffer.from(await response.arrayBuffer());

                    if (data.byteLength !== expected.bytes) {
                        throw new Error(
                            `${name} size mismatch (${data.byteLength} !== ${expected.bytes}).`,
                        );
                    }

                    if (sha256Of(data) !== expected.sha256) {
                        throw new Error(`${name} SHA-256 checksum mismatch.`);
                    }

                    writeFileSync(join(staging, name), data);
                }

                this.#step = "Verifying checksums…";
                changed();
                verifyLocalBundle(staging);

                await this.#unload();
                rmSync(this.directory, { recursive: true, force: true });
                mkdirSync(resolve(this.directory, ".."), { recursive: true });
                renameSync(staging, this.directory);
                this.#verified = undefined;
                this.#checkBundle();
            } catch (error) {
                rmSync(staging, { recursive: true, force: true });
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

    /** Remove the downloaded Pulse Nano bundle from disk and release its ONNX session. */
    async removeModel(): Promise<void> {
        await this.#unload();
        this.#verified = undefined;
        this.#failure = undefined;
        rmSync(this.directory, { recursive: true, force: true });
    }

    async #load(): Promise<LoadedRuntime> {
        const deps = this.#resolveDeps();

        if (deps === undefined) {
            throw new Error(
                "Pulse Nano cannot run here: optional dependencies onnxruntime-node and @huggingface/tokenizers are not installed.",
            );
        }

        const checked = this.#checkBundle();

        if (checked.manifest === undefined) {
            throw new Error(
                `Pulse Nano is not installed (${checked.problem ?? "not downloaded"}). Download it in Menu → Providers.`,
            );
        }

        this.#loaded ??= (async () => {
            const ortMod = (await import(
                pathToFileURL(deps.ort).href
            )) as unknown as OrtModuleLike & {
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

            const heads = JSON.parse(
                readFileSync(join(this.directory, "heads.json"), "utf8"),
            ) as LocalHeadsIndex;
            const rawBin = readFileSync(join(this.directory, "heads.fp32.bin"));
            const weights = new Float32Array(
                rawBin.buffer.slice(rawBin.byteOffset, rawBin.byteOffset + rawBin.byteLength),
            );

            const session = await ort.InferenceSession.create(
                join(this.directory, "backbone.int8.onnx"),
                {
                    executionProviders: ["cpu"],
                    intraOpNumThreads: 4,
                    interOpNumThreads: 1,
                    graphOptimizationLevel: "all",
                },
            );

            return { ort, session, tokenizer, heads, weights, manifest: checked.manifest! };
        })();

        this.#loaded.catch(() => {
            this.#loaded = undefined;
        });

        return this.#loaded;
    }

    async #unload(): Promise<void> {
        this.#cache.clear();
        const pending = this.#loaded;

        this.#loaded = undefined;

        if (pending !== undefined) {
            try {
                const loaded = await pending;

                await loaded.session.release?.();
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

        await this.#load();
    }

    /** Classify one Pi Pocket `host.classify` request locally on CPU. */
    async classify(request: ClassifyRequest): Promise<Record<string, ClassifierAnswer>> {
        const matched = matchLocalClassifyRequest(request);

        if (matched === undefined) {
            throw new Error(
                `host.classify: ${LOCAL_CLASSIFIER_SPEC} supports Pi Pocket's six text tasks (run outcomes, stall verdicts, relay inbound/outbound, memory suggestions, PiP search); images and custom schemas need a cloud classifier.`,
            );
        }

        const runtime = await this.#load();
        const answers = await this.#predictBatch(
            runtime,
            matched.head,
            matched.items.map((item) => item.text),
        );
        const result: Record<string, ClassifierAnswer> = {};

        for (let i = 0; i < matched.items.length; i += 1) {
            result[matched.items[i]!.questionId] = answers[i]!;
        }

        return result;
    }

    async #predictBatch(
        runtime: LoadedRuntime,
        headName: LocalHeadName,
        texts: readonly string[],
    ): Promise<ClassifierAnswer[]> {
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

        const maxLen = head.maxLength;
        const encoded = missingTexts.map((text) => {
            const ids = runtime.tokenizer.encode(text).ids;

            return ids.length > maxLen ? ids.slice(0, maxLen) : ids;
        });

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
        const pooled = outputs.pooled!.data;
        const pooledDim = runtime.heads.pooledDim;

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
        this.#abort.abort();
        void this.#unload();
    }
}
