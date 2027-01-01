/**
 * Machine builds of extensions (design §3; beta 5 §2.4 rule 3). The preparation (`prepare`) runs before the first
 * card. Stage A, on every platform: fetch a pinned source (npm or a git commit) and its locked dependency tree as data, in
 * the caps of `FETCH_LIMITS`, and verify every input (the pinned commit, each SHA-512 integrity). No package code runs.
 * Stage B unpacks and bundles the declared entry points offline, from the verified tarballs only, with Pi Pocket's
 * pinned esbuild (`--ignore-scripts` by construction: no package script ever runs). Where an OS network sandbox exists
 * (macOS, Linux with user namespaces), Stage B runs in it before the card too, and 1 card shows the lockfile and the
 * built bytes. In `env-only-fallback` (Windows, Linux without user namespaces), Stage B waits for the owner's tap on
 * the lockfile card, and a second card shows the built bytes. The drop-in goes live through the normal staged change, with
 * its native addons and their sidecar libraries in the content-addressed `extensions/.artifacts/` store that Undo uses
 * offline.
 */
import { randomUUID } from "node:crypto";
import {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { OwnedStoreDisclosure } from "./api/owned-store.ts";
import type {
    BuildAction,
    BuildArtifactPreview,
    BuildCombinedPreview,
    BuildFetch,
    BuildLockfilePreview,
    BuildPreparation,
    BuildPreview,
    BuildReceipt,
    BuildStatus,
    PocketBuildManifest,
    PocketDepsLockfile,
    SandboxMode,
} from "./api/dep-builder.ts";
import type { PocketApp } from "./app.ts";
import { browserSummary, withinReview } from "./browser-review.ts";
import type { User } from "./config.ts";
import { counts } from "./dropin-digest.ts";
import { HttpError } from "./errors.ts";
import type { WebPart } from "./extension-web.ts";
import { OLDEST_POCKET_API, POCKET_API } from "./extension-web.ts";
import { fileProblem, NAME } from "./gallery/entry.ts";
import type { Fetcher } from "./gallery/fetch.ts";
import { readArchive, writeTree } from "./dep-archive.ts";
import {
    nativeBinaries,
    resolveTree,
    otherPlatformPackages,
    sourceRelease,
    TarballCache,
    FETCH_LIMITS,
} from "./dep-fetcher.ts";
import { fetchGitSource, gitSpec, type GitTransport } from "./dep-git-source.ts";
import {
    besideAddon,
    digestOf,
    hostPlatform,
    MAX_LIBRARIES,
    nodeAbi,
    sealLockfile,
    tarballUrl,
} from "./dep-lockfile.ts";
import { buildManifest } from "./dep-manifest.ts";
import { checkNativeBinary, NATIVE_LIMIT, NativeAddons } from "./dep-native.ts";
import {
    approveBuild,
    addonPath,
    approvedBuilds,
    ARTIFACTS,
    artifactFolder,
    collectBuilds,
    liveReceipt,
    makeReceipt,
    type NativeFiles,
    receiptBytes,
    receiptModule,
    receiptPath,
    removeFolder,
    sealFolder,
    verifyArtifacts,
    writeApprovals,
} from "./dep-receipt.ts";
import {
    nodePermissionFlags,
    runSandboxed,
    SANDBOX_DISCLOSURE,
    sandboxMode,
} from "./dep-sandbox.ts";
import { checkNpmCode } from "./npm-code.ts";
import { turnOn } from "./npm-extensions.ts";
import { npmHooks, type NpmReviews } from "./npm-hooks.ts";
import { packageSpec, receipt as npmReceipt, semver, type Receipt } from "./npm-package.ts";
import { recordReview, type RecordCall } from "./npm-records.ts";
import { STORE_PART_KEY } from "./npm-store-review.ts";
import { shippedPlugins } from "./plugin-metadata.ts";
import { differences, digestsOf, packageStage, read, recordedNpm } from "./staged-dropins.ts";
import { hash, load } from "./staged-group-paths.ts";
import { pocketPackage } from "./versions.ts";

const MiB = 1024 * 1024;

/** The caps of Stage B (design §3.1). */
export const BUILD_LIMITS = {
    /** The unpacked work folder: source and every dependency. */
    workdir: 1024 * MiB,
    /** Built JavaScript and web files. */
    output: 24 * MiB,
    /** How long the sandboxed bundler may run. */
    buildMs: 5 * 60_000,
    /** How long a preview waits for the owner's tap. */
    pendingMs: 30 * 60_000,
    /** Previews kept at once (each can hold a source tree in memory). */
    pending: 4,
} as const;

const bad = (message: string) => new HttpError(400, message);
const conflict = (message: string) => new HttpError(409, message);
const stale = () => conflict("The build or the installed extension changed. Review a new preview.");

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WORKER = fileURLToPath(new URL("./dep-builder-worker.ts", import.meta.url));

/** Pi Pocket's pinned esbuild, or undefined when it is not installed (an install without optional dependencies). */
export function pinnedBundler():
    { main: string; packageDir: string; binaryDir: string; version: string } | undefined {
    try {
        const pinned = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
            .optionalDependencies?.esbuild as string | undefined;
        const main = realpathSync(require.resolve("esbuild"));
        const packageDir = dirname(dirname(main));
        const version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
        const binary = createRequire(join(packageDir, "package.json")).resolve(
            `@esbuild/${process.platform}-${process.arch}/package.json`,
        );

        if (version !== pinned) {
            return undefined;
        }

        return { main, packageDir, binaryDir: dirname(realpathSync(binary)), version };
    } catch {
        return undefined;
    }
}

/** The extension package, read from its source (Stage A). */
interface Source {
    readonly kind: "npm" | "git";
    readonly name: string;
    readonly version: string;
    /** npm: the tarball's; git: of its file list (`treeDigests`). */
    readonly integrity: string;
    readonly files: Map<string, Buffer>;
    readonly lock: PocketDepsLockfile["source"];
    readonly summary: string;
}

/** What one preview pinned: the source, the checked manifest, the lockfile, and the drop-in state it saw. */
interface Plan {
    readonly action: BuildAction;
    readonly module: string;
    readonly file: string;
    readonly api: number;
    readonly source: Source;
    readonly build: PocketBuildManifest;
    readonly lockfile: PocketDepsLockfile;
    readonly direct: string[];
    readonly on: boolean;
    readonly revision: string | undefined;
    readonly old: Receipt | undefined;
    readonly fetched: BuildFetch;
}

/** What Stage B made. */
interface Built {
    readonly receipt: BuildReceipt;
    /** The drop-in's files as they go live. */
    readonly files: Map<string, Buffer>;
    readonly browser: ReturnType<typeof checkNpmCode>;
    readonly records: RecordCall[];
    /** What the depth hooks said of the built files (`npm-hooks.ts`), as for an npm release: an owned store. */
    readonly depth: NpmReviews | undefined;
}

type Pending =
    | {
          readonly phase: "lockfile";
          readonly plan: Plan;
          readonly preview: BuildLockfilePreview;
          readonly expires: number;
      }
    | {
          readonly phase: "artifacts" | "combined";
          readonly plan: Plan;
          readonly built: Built;
          readonly preview: BuildArtifactPreview | BuildCombinedPreview;
          readonly expires: number;
      };

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

const short = (digest: string) => digest.slice(0, 16);

/**
 * `build` with the sidecar libraries of each native prebuild (`nativeAddons.<addon>.platforms.<platform>.libraries`),
 * read from the raw `piPocket.build`, checked: at most `MAX_LIBRARIES` per addon, each a file in the folder of its
 * `binaryPath` or below it, with no 2 at one place.
 */
function withLibraries(build: PocketBuildManifest, raw: unknown): PocketBuildManifest {
    if (build.nativeAddons === undefined || !isObject(raw) || !isObject(raw.nativeAddons)) {
        return build;
    }

    const addons = raw.nativeAddons;

    return {
        ...build,
        nativeAddons: Object.fromEntries(
            Object.entries(build.nativeAddons).map(([addon, spec]) => {
                const given = isObject(addons[addon]) ? addons[addon].platforms : undefined;

                return [
                    addon,
                    {
                        ...spec,
                        platforms: Object.fromEntries(
                            Object.entries(spec.platforms).map(([platform, prebuild]) => {
                                const entry = isObject(given) ? given[platform] : undefined;
                                const libraries = isObject(entry) ? entry.libraries : undefined;

                                if (libraries === undefined) {
                                    return [platform, prebuild];
                                }

                                if (
                                    !Array.isArray(libraries) ||
                                    libraries.length === 0 ||
                                    libraries.length > MAX_LIBRARIES
                                ) {
                                    throw bad(
                                        `piPocket.build.nativeAddons.${addon}.platforms.${platform}.libraries: list 1 to ${MAX_LIBRARIES} library files.`,
                                    );
                                }

                                const places = libraries.map((each) =>
                                    besideAddon(addon, prebuild!.binaryPath, each),
                                );

                                if (new Set(places).size !== places.length) {
                                    throw bad(
                                        `piPocket.build.nativeAddons.${addon}.platforms.${platform}.libraries names a file twice.`,
                                    );
                                }

                                return [
                                    platform,
                                    { ...prebuild!, libraries: libraries as string[] },
                                ];
                            }),
                        ),
                    },
                ];
            }),
        ),
    };
}

/** The module name of `piPocket.module`, as npm installs check it. */
function moduleOf(value: unknown): string {
    if (
        typeof value !== "string" ||
        !NAME.test(value) ||
        value.startsWith("pocket-") ||
        shippedPlugins.names().has(value) ||
        fileProblem(`${value}.ts`, value) !== undefined ||
        value === "node_modules"
    ) {
        throw bad("Use a non-reserved drop-in name in piPocket.module.");
    }

    return value;
}

/** How Stage A reaches the network. The app's defaults: `app.gallery.fetch`, and git over HTTPS. */
export interface MachineBuilderOptions {
    /** The registry's fetch; tests stand in for npm with it. */
    readonly fetch?: () => Fetcher;
    /** How git reaches an HTTPS repository; tests map it to a local one. Undefined: the network. */
    readonly git?: (url: string) => GitTransport | undefined;
    /**
     * Tests only: act as on a machine with no OS network sandbox (`env-only-fallback`), the 2-card path. It can only
     * take the sandbox away, never give one.
     */
    readonly noSandbox?: () => boolean;
}

/** The app's machine builder (`app.depth.depBuilder`, through `dep-npm-bridge.ts`). */
export class MachineBuilder {
    readonly native: NativeAddons;
    readonly #app: PocketApp;
    readonly #options: MachineBuilderOptions;
    readonly #pending = new Map<string, Pending>();
    /** One build at a time: each loads the machine, and two of one module would share its artifact folder. */
    #building: Promise<unknown> = Promise.resolve();
    #closed = false;

    constructor(app: PocketApp, options: MachineBuilderOptions = {}) {
        this.#app = app;
        this.#options = options;
        this.native = new NativeAddons(this.directory, (message) => app.notice("warning", message));
    }

    /** The drop-ins' folder. */
    get directory(): string {
        const folder = join(this.#app.dataDir, "extensions");

        mkdirSync(folder, { recursive: true });

        return realpathSync.native(folder);
    }

    get #fetcher(): Fetcher {
        return this.#options.fetch?.() ?? this.#app.gallery.fetch;
    }

    get #cache(): TarballCache {
        return new TarballCache(join(this.directory, ARTIFACTS, ".fetch"));
    }

    /** The sandbox that chooses the path: 1 card with an OS network sandbox, 2 cards without. */
    #mode(): SandboxMode {
        return this.#options.noSandbox?.() === true ? "env-only-fallback" : sandboxMode();
    }

    status(): BuildStatus {
        return {
            sandboxMode: this.#mode(),
            ...(pinnedBundler() && { bundler: `esbuild ${pinnedBundler()!.version}` }),
            restartRequired: this.native.restartRequired,
        };
    }

    /**
     * The preparation before the first card (design §2.4 rule 3). On every platform: Stage A, the bounded, verified
     * fetch. With an OS network sandbox: Stage B too, offline, and 1 card (`combined`). In `env-only-fallback`: nothing
     * is unpacked or bundled; the lockfile card, and `run` after its tap.
     */
    async prepare(
        input: { spec?: unknown; action?: unknown },
        signal?: AbortSignal,
    ): Promise<BuildPreparation> {
        const plan = await this.#plan(input, signal);
        const mode = this.#mode();
        const base = {
            module: plan.module,
            file: plan.file,
            action: plan.action,
            sandboxMode: mode,
            fetched: plan.fetched,
        };

        if (mode === "env-only-fallback") {
            const preview = this.#lockfilePreview(plan, mode);

            this.#keep({ phase: "lockfile", plan, preview, expires: this.#expiry() });

            return { ...base, cards: 2, preview };
        }

        const built = await this.#stageB(plan, signal);
        const match = approvedBuilds(this.directory, plan.module).some(
            (each) =>
                each.lockfileSha256 === plan.lockfile.lockfileSha256 &&
                each.buildDigest === built.receipt.buildDigest,
        );
        const preview = this.#combinedPreview(plan, built, mode, match);

        this.#keep({ phase: "combined", plan, built, preview, expires: this.#expiry() });

        return { ...base, cards: 1, preview, files: digestsOf(built.files) };
    }

    /** The first card of `prepare`: beta 4's `preview-lockfile`. */
    async preview(
        input: { spec?: unknown; action?: unknown },
        signal?: AbortSignal,
    ): Promise<BuildPreview> {
        return (await this.prepare(input, signal)).preview;
    }

    /** 1 card for the lockfile and the built bytes together. */
    #combinedPreview(
        plan: Plan,
        built: Built,
        mode: SandboxMode,
        match: boolean,
    ): BuildCombinedPreview {
        const lockfile = this.#lockfilePreview(plan, mode);
        const artifacts = this.#artifactPreview(plan, built);

        return {
            phase: "combined",
            module: plan.module,
            title: artifacts.title,
            summary: [
                ...lockfile.summary.split("\n").slice(0, -1),
                ...artifacts.summary.split("\n").slice(1),
                match
                    ? "The same bytes as the build you approved before from this lockfile."
                    : "Built before this card, offline: no package code ran, and nothing is live until you approve.",
            ].join("\n"),
            lockfile,
            artifacts,
            deterministicMatch: match,
            digest: digestOf({
                phase: "combined",
                lockfile: lockfile.digest,
                artifacts: artifacts.digest,
            }),
        };
    }

    /** The owner approved the lockfile card: Stage B, and the second card (the exact built bytes). */
    async run(
        digest: unknown,
        signal?: AbortSignal,
        module?: unknown,
    ): Promise<BuildArtifactPreview> {
        const pending = this.#take(digest, module, "lockfile");

        this.#check(pending.plan);

        const built = await this.#stageB(pending.plan, signal);
        const preview = this.#artifactPreview(pending.plan, built);

        this.#keep({
            phase: "artifacts",
            plan: pending.plan,
            built,
            preview,
            expires: this.#expiry(),
        });

        return preview;
    }

    /** The owner approved the built bytes (or the combined card): the drop-in goes live as a staged change. */
    async activate(user: User, digest: unknown, asked?: unknown): Promise<string> {
        const pending = this.#take(digest, asked, "artifacts", "combined");
        const { plan, built } = pending as Extract<Pending, { built: Built }>;
        const { module, file } = plan;
        const directory = this.directory;

        const still = () => {
            if (
                this.#closed ||
                this.#app.closing ||
                user.role !== "owner" ||
                user.sessions !== undefined ||
                !this.#app.config.users.some((each) => each.id === user.id && each.role === "owner")
            ) {
                throw new HttpError(403, "Only the owner can install machine-built extensions.");
            }

            this.#check(plan);
        };

        still();
        verifyArtifacts(directory, built.receipt, false);

        const before = this.#liveDigest(module);
        const approvals = approvedBuilds(directory, module);

        // The staged change checks that the build is approved before it goes live (`dep-npm-bridge.ts`). A change that
        // does not go live takes the approval back (below): the same lockfile then asks for both cards again.
        approveBuild(directory, module, {
            lockfileSha256: built.receipt.lockfileSha256,
            buildDigest: built.receipt.buildDigest,
            at: Date.now(),
        });

        const base = plan.old ? this.#unchanged(plan.old) : {};
        const change = packageStage(directory, file, built.files, base, !plan.on);
        const records = recordReview(built.records, this.#app.webs.live(file), change.first);

        const checkService = (part: WebPart) => {
            if (!records.covers(part)) {
                throw conflict(
                    `${file} registered a record change outside its preview. Use explicit web.records or web.adoptRecords calls with literal list names.`,
                );
            }

            if (!withinReview(built.browser, part)) {
                throw conflict(
                    `${file} registered access outside its preview. Use explicit web.client and web.route registrations.`,
                );
            }

            // The store (and any other depth part) must be the one the card disclosed.
            npmHooks.checkPart(file, part, built.depth);
        };

        const done = this.native.staging(module, built.receipt);

        try {
            await this.#app.gallery.exclusive(async () => {
                await this.#app.loader.applyStaged(file, {
                    still,
                    release: change,
                    checkService,
                    ...(change.first
                        ? { first: { change, turnOn: () => turnOn(this.#app, change) } }
                        : {}),
                });
                this.#app.customizations.switched(file);

                if (change.first) {
                    await this.#app.extensionTurnedOn(user, file);
                } else {
                    await this.#app.moduleChanged();
                }
            });
        } catch (error) {
            if (this.#liveDigest(module) !== built.receipt.buildDigest) {
                writeApprovals(directory, module, approvals);
            }

            throw error;
        } finally {
            done();
        }

        collectBuilds(
            directory,
            module,
            new Set([built.receipt.buildDigest, ...(before ? [before] : [])]),
        );

        // Downloaded tarballs wait only for builds that are still to come.
        if (this.#pending.size === 0) {
            rmSync(join(directory, ARTIFACTS, ".fetch"), { recursive: true, force: true });
        }

        // Only a changed addon (or library) in this process needs a restart. The same bytes, or a first install, need
        // none.
        const restart = this.native.needsRestart(module);

        return `${plan.source.name}@${plan.source.version} (${file}) is on, built on this machine (${short(built.receipt.buildDigest)}).${restart ? " Restart required: the server still runs the old native addon." : ""}`;
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#pending.clear();
        rmSync(join(this.directory, ARTIFACTS, ".fetch"), { recursive: true, force: true });
    }

    /** The build digest of the live receipt, or undefined. A damaged receipt counts as none. */
    #liveDigest(module: string): string | undefined {
        try {
            return liveReceipt(this.directory, module)?.buildDigest;
        } catch {
            return undefined;
        }
    }

    #expiry(): number {
        return Date.now() + BUILD_LIMITS.pendingMs;
    }

    #keep(pending: Pending): void {
        const now = Date.now();

        for (const [digest, each] of this.#pending) {
            if (each.expires < now || each.plan.module === pending.plan.module) {
                this.#pending.delete(digest);
            }
        }

        while (this.#pending.size >= BUILD_LIMITS.pending) {
            this.#pending.delete(this.#pending.keys().next().value!);
        }

        this.#pending.set(pending.preview.digest, pending);
    }

    /** The preview the owner approved: by its digest, of `module` when the caller names one. */
    #take(digest: unknown, module: unknown, ...phases: Pending["phase"][]): Pending {
        const pending = typeof digest === "string" ? this.#pending.get(digest) : undefined;

        if (
            pending === undefined ||
            pending.expires < Date.now() ||
            !phases.includes(pending.phase) ||
            (module !== undefined && module !== pending.plan.module)
        ) {
            throw stale();
        }

        this.#pending.delete(digest as string);

        return pending;
    }

    /** The drop-in is as the preview saw it. */
    #check(plan: Plan): void {
        if (
            this.#app.loader.enabled(plan.file) !== plan.on ||
            this.#app.loader.runningVersion(plan.file) !== plan.revision ||
            !isDeepStrictEqual(this.#installed(plan.module), plan.old)
        ) {
            throw stale();
        }
    }

    /** The npm receipt of `module` that the host recorded, or undefined. */
    #installed(module: string): Receipt | undefined {
        try {
            const bytes = load(join(this.directory, `${module}.npm.json`));
            const item = npmReceipt(bytes);

            return item.module === module && recordedNpm(this.directory, module, hash(bytes))
                ? item
                : undefined;
        } catch {
            return undefined;
        }
    }

    /** The live files are the installed release's: no local edit would be lost. Returns their digests. */
    #unchanged(old: Receipt) {
        const current = read(this.directory, `${old.module}.ts`);
        const digests = digestsOf(current);
        const files = { ...digests };

        delete files[`${old.module}.npm.json`];

        if (differences(old.files, files).length > 0) {
            throw conflict(
                `Keep your local edits to ${old.module} separately. Its files differ from the installed release.`,
            );
        }

        return digests;
    }

    async #source(input: unknown, signal?: AbortSignal): Promise<Source> {
        if (typeof input === "string" && input.startsWith("git+")) {
            const spec = gitSpec(input);
            const git = await fetchGitSource(spec, {
                transport: this.#options.git?.(spec.url),
                signal,
            });
            const manifest = this.#manifest(git.files);

            return {
                kind: "git",
                name: manifest.name as string,
                version: manifest.version as string,
                integrity: git.integrity,
                files: git.files,
                lock: {
                    kind: "git",
                    url: git.url,
                    commitSha: git.commitSha,
                    treeSha256: git.treeSha256,
                },
                summary: `git ${git.url} at ${git.commitSha}`,
            };
        }

        const spec = packageSpec(input);
        const release = await sourceRelease(this.#fetcher, spec.name, spec.version, signal);
        const bytes = await this.#cache.get(
            this.#fetcher,
            tarballUrl(spec.name, release.version),
            release.integrity,
            `${spec.name}@${release.version}`,
            signal,
        );
        const files = await readArchive(bytes, {
            gzipped: true,
            stripFirst: true,
            what: `${spec.name}@${release.version}`,
        });
        const manifest = this.#manifest(files);

        if (manifest.name !== spec.name || manifest.version !== release.version) {
            throw bad("The registry did not return the requested npm package and version.");
        }

        return {
            kind: "npm",
            name: spec.name,
            version: release.version,
            integrity: release.integrity,
            files,
            lock: {
                kind: "npm",
                name: spec.name,
                version: release.version,
                integrity: release.integrity,
            },
            summary: `npm ${spec.name}@${release.version}`,
        };
    }

    #manifest(files: ReadonlyMap<string, Buffer>): Record<string, unknown> {
        let manifest: unknown;

        // Dependencies come from the lockfile only, never from the package itself.
        if ([...files.keys()].some((path) => path.split("/").includes("node_modules"))) {
            throw bad(
                "The package must not ship node_modules: Pi Pocket fetches its dependencies.",
            );
        }

        try {
            manifest = JSON.parse(files.get("package.json")?.toString("utf8") ?? "");
        } catch {
            throw bad("Cannot read the package's package.json.");
        }

        if (
            !isObject(manifest) ||
            typeof manifest.name !== "string" ||
            typeof manifest.version !== "string" ||
            semver.valid(manifest.version) !== manifest.version
        ) {
            throw bad("Give the package a name and an exact version in package.json.");
        }

        return manifest;
    }

    async #plan(input: { spec?: unknown; action?: unknown }, signal?: AbortSignal): Promise<Plan> {
        if (input.action !== undefined && input.action !== "install" && input.action !== "update") {
            throw bad("Use install or update, or leave action out: it follows what is installed.");
        }

        if (pinnedBundler() === undefined) {
            throw new HttpError(
                503,
                "Machine builds need Pi Pocket's pinned esbuild. Reinstall Pi Pocket with its optional dependencies.",
            );
        }

        const platform = hostPlatform();

        if (platform === undefined) {
            throw bad(
                `Machine builds run on ${["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"].join(", ")} only.`,
            );
        }

        const source = await this.#source(input.spec, signal);
        const manifest = this.#manifest(source.files);
        const pocket = manifest.piPocket;

        if (!isObject(pocket)) {
            throw bad("Use a Pi Pocket extension with a piPocket object in package.json.");
        }

        const extra = Object.keys(pocket).filter(
            (key) => !["module", "api", "build"].includes(key),
        );

        if (extra.length > 0) {
            throw bad(
                `A machine-built extension takes piPocket.module, api, and build only, not ${extra.join(", ")}.`,
            );
        }

        const module = moduleOf(pocket.module);
        const api = pocket.api;

        if (
            typeof api !== "number" ||
            !Number.isInteger(api) ||
            api < OLDEST_POCKET_API ||
            api > POCKET_API
        ) {
            throw bad(
                `This Pi Pocket supports extension API ${OLDEST_POCKET_API} to ${POCKET_API}. Check piPocket.api.`,
            );
        }

        const build = withLibraries(buildManifest(pocket.build), pocket.build);
        const file = `${module}.ts`;

        if (source.files.has(file) && build.serverEntry !== file) {
            throw bad(
                `The package ships ${file}, which the build makes from ${build.serverEntry}.`,
            );
        }

        const old = this.#installed(module);
        const exists =
            lstatSync(join(this.directory, file), { throwIfNoEntry: false }) !== undefined;
        const action: BuildAction =
            (input.action as BuildAction | undefined) ?? (exists ? "update" : "install");

        if (action === "install" && exists) {
            throw conflict(`${file} is installed. Use update instead.`);
        }

        if (action === "update") {
            if (old === undefined) {
                throw conflict(`${file} is not installed from npm or a machine build.`);
            }

            if (old.name !== source.name) {
                throw conflict(
                    `The installed ${file} is ${old.name}. Its identity must stay the same.`,
                );
            }

            // The same release may build again (a rebuild); an older one is not an update.
            if (source.kind === "npm" && semver.gt(old.version, source.version)) {
                throw conflict(
                    `${old.name}@${old.version} is installed. Choose this or a newer release.`,
                );
            }
        }

        const tree = await resolveTree(
            this.#fetcher,
            manifest,
            platform,
            signal,
            otherPlatformPackages(build, platform),
        );
        const binaries = nativeBinaries(build, tree, platform);
        const native = new Set(binaries.map((each) => each.package));
        let total = 0;

        // The bounded, verified fetch before card 1: each tarball once, checked against its SHA-512 integrity.
        for (const [, item] of tree) {
            const bytes = await this.#cache.get(
                this.#fetcher,
                tarballUrl(item.name, item.version),
                item.integrity,
                `${item.name}@${item.version}`,
                signal,
            );

            total += bytes.length;

            if (total > FETCH_LIMITS.total) {
                throw bad(
                    `The dependencies are larger than ${FETCH_LIMITS.total} bytes compressed.`,
                );
            }
        }

        const lockfile = sealLockfile({
            schema: 1,
            module,
            source: source.lock,
            platform,
            nodeAbi: nodeAbi(),
            packages: Object.fromEntries(
                [...tree].map(([path, item]) => [
                    path,
                    {
                        version: item.version,
                        resolved: tarballUrl(item.name, item.version),
                        integrity: item.integrity,
                        ...(native.has(item.name) && { native: true as const }),
                        ...(item.scripts && { scripts: true as const }),
                    },
                ]),
            ),
            nativeBinaries: binaries,
        });
        const direct = [...tree]
            .filter(([path]) => path.lastIndexOf("node_modules/") === 0)
            .map(([, item]) => `${item.name}@${item.version}`);

        return {
            action,
            module,
            file,
            api,
            source,
            build,
            lockfile,
            direct,
            on: this.#app.loader.enabled(file),
            revision: this.#app.loader.runningVersion(file),
            old,
            fetched: {
                source: lockfile.source,
                lockfileSha256: lockfile.lockfileSha256,
                packages: tree.size,
                bytes: total,
            },
        };
    }

    #lockfilePreview(plan: Plan, mode: SandboxMode): BuildLockfilePreview {
        const { lockfile, source } = plan;
        const packages = Object.values(lockfile.packages);
        const scripts = packages.filter((each) => each.scripts).length;
        const title = `${plan.action === "install" ? "Build and install" : "Build and update"} ${source.name}@${source.version}`;
        const summary = [
            `${plan.file} · machine build · ${source.summary}${plan.old ? ` · replaces ${plan.old.version}` : ""}`,
            plan.direct.length > 0
                ? `Dependencies: ${plan.direct.join(", ")}.`
                : "No dependencies.",
            `${packages.length} packages in all, from registry.npmjs.org, each pinned by SHA-512.`,
            scripts > 0
                ? `${scripts} declare install scripts. None runs: Pi Pocket never runs package scripts.`
                : "No package declares install scripts.",
            ...lockfile.nativeBinaries.map(
                (each) =>
                    `Native prebuild ${each.addon}: ${each.package} (${each.platform}), ${each.binaryPath}${each.libraries ? `, with the libraries ${each.libraries.join(", ")}` : ""}.`,
            ),
            SANDBOX_DISCLOSURE[mode],
            `Lockfile ${lockfile.lockfileSha256}.`,
            "Next: after your tap, Pi Pocket builds it from these verified downloads, and you approve the exact built files.",
        ].join("\n");

        return {
            phase: "lockfile",
            module: plan.module,
            title,
            summary,
            sourceSummary: source.summary,
            lockfile,
            directDeps: plan.direct,
            transitiveCount: packages.length,
            sandboxMode: mode,
            digest: digestOf({
                phase: "lockfile",
                action: plan.action,
                module: plan.module,
                lockfile: lockfile.lockfileSha256,
                summary,
                on: plan.on,
                revision: plan.revision ?? null,
                nonce: randomUUID(),
            }),
        };
    }

    #artifactPreview(plan: Plan, built: Built): BuildArtifactPreview {
        const { receipt } = built;
        const live = this.#app.webs.live(plan.file);
        const records = recordReview(built.records, live, !plan.on);
        const browser = browserSummary(built.browser, live, plan.action === "update");
        const native = Object.entries(receipt.nativeAddons);
        const restart = native.length > 0;
        const store = built.depth?.[STORE_PART_KEY]?.facts as OwnedStoreDisclosure | undefined;
        const summary = [
            `${plan.file} · built from ${plan.source.summary}`,
            ...records.lines,
            ...browser,
            ...npmHooks.lines(built.depth),
            ...Object.entries(receipt.artifacts).map(
                ([path, item]) => `${path}: ${item.bytes} bytes, SHA-256 ${item.sha256}.`,
            ),
            ...native.flatMap(([addon, item]) => [
                `Native addon ${addon} (${item.platform}): ${item.bytes} bytes, SHA-256 ${item.sha256}. In the server, an update or Undo that changes it needs a restart.`,
                ...Object.entries(item.libraries ?? {}).map(
                    ([path, library]) =>
                        `Library ${path} of ${addon}: ${library.bytes} bytes, SHA-256 ${library.sha256}.`,
                ),
            ]),
            `Built with ${receipt.builderVersion}, Node ABI ${receipt.nodeAbi}. ${SANDBOX_DISCLOSURE[receipt.sandboxMode]}`,
            `Build ${receipt.buildDigest}.`,
        ].join("\n");

        return {
            phase: "artifacts",
            module: plan.module,
            title: `${plan.action === "install" ? "Install" : "Update"} ${plan.source.name}@${plan.source.version}, built here`,
            summary,
            receipt,
            browserSummary: browser,
            recordLines: records.lines,
            ...(store && { storeDisclosure: store }),
            restartRequiredOnUpdateOrUndo: restart,
            digest: digestOf({
                phase: "artifacts",
                build: receipt.buildDigest,
                summary,
                on: plan.on,
                revision: plan.revision ?? null,
                nonce: randomUUID(),
            }),
        };
    }

    /** Stage B, after the builds before it. */
    #stageB(plan: Plan, signal?: AbortSignal): Promise<Built> {
        const next = this.#building.then(
            () => this.#build(plan, signal),
            () => this.#build(plan, signal),
        );

        this.#building = next.catch(() => {});

        return next;
    }

    /** Stage B: unpack, bundle in the sandbox, check, and keep the artifacts. Nothing goes live here. */
    async #build(plan: Plan, signal?: AbortSignal): Promise<Built> {
        if (this.#closed) {
            throw new HttpError(503, "The server is stopping.");
        }

        const bundler = pinnedBundler();

        if (bundler === undefined) {
            throw new HttpError(503, "Machine builds need Pi Pocket's pinned esbuild.");
        }

        const { module, lockfile, build } = plan;
        const work = realpathSync(mkdtempSync(join(tmpdir(), "pocket-build-")));

        try {
            const root = join(work, "pkg");
            const out = join(work, "out");
            let unpacked = 0;

            for (const folder of [root, out, join(work, "home"), join(work, "tmp")]) {
                mkdirSync(folder, { mode: 0o700 });
            }

            writeTree(root, plan.source.files);

            const native = new Map<string, NativeFiles>();
            let nativeBytes = 0;

            for (const [path, item] of Object.entries(lockfile.packages)) {
                const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
                // Offline: only the tarballs that the fetch before the card verified. Stage B makes no connection.
                const bytes = this.#cache.read(item.integrity);

                if (bytes === undefined) {
                    throw conflict(
                        `${name}@${item.version} is no longer in the verified downloads. Review a new preview.`,
                    );
                }

                const files = await readArchive(bytes, {
                    gzipped: true,
                    stripFirst: true,
                    what: `${name}@${item.version}`,
                });

                for (const each of files.values()) {
                    unpacked += each.length;
                }

                if (unpacked > BUILD_LIMITS.workdir) {
                    throw bad(
                        `The unpacked dependencies are larger than ${BUILD_LIMITS.workdir} bytes.`,
                    );
                }

                writeTree(join(root, ...path.split("/")), files);

                for (const binary of lockfile.nativeBinaries) {
                    if (binary.package === name && binary.tarballIntegrity === item.integrity) {
                        const found = files.get(binary.binaryPath);

                        if (found === undefined) {
                            throw bad(`${name}@${item.version} has no ${binary.binaryPath}.`);
                        }

                        checkNativeBinary(
                            found,
                            lockfile.platform,
                            `${binary.package}/${binary.binaryPath}`,
                        );
                        nativeBytes += found.length;

                        const libraries = new Map<string, Buffer>();

                        // The sidecar libraries it links, kept beside it, in the same native limit.
                        for (const library of binary.libraries ?? []) {
                            const bytes = files.get(library);

                            if (bytes === undefined) {
                                throw bad(`${name}@${item.version} has no ${library}.`);
                            }

                            checkNativeBinary(
                                bytes,
                                lockfile.platform,
                                `${binary.package}/${library}`,
                                false,
                            );
                            nativeBytes += bytes.length;
                            libraries.set(
                                besideAddon(binary.addon, binary.binaryPath, library),
                                bytes,
                            );
                        }

                        native.set(binary.addon, {
                            binary: found,
                            ...(binary.libraries !== undefined && { libraries }),
                        });
                    }
                }
            }

            if (nativeBytes > NATIVE_LIMIT) {
                throw bad(
                    `The native addons and their libraries are larger than ${NATIVE_LIMIT} bytes.`,
                );
            }

            for (const binary of lockfile.nativeBinaries) {
                if (!native.has(binary.addon)) {
                    throw bad(
                        `The native addon ${binary.addon} was not found in ${binary.package}.`,
                    );
                }
            }

            const entries = [
                // The module's entry itself: review then sees every registration the bundle makes.
                { kind: "server", entry: build.serverEntry, outfile: join(out, `${module}.ts`) },
                ...(build.clientEntry
                    ? [
                          {
                              kind: "client",
                              entry: build.clientEntry,
                              outfile: join(out, module, "index.js"),
                          },
                      ]
                    : []),
                ...(build.agentEntry
                    ? [
                          {
                              kind: "agent",
                              entry: build.agentEntry,
                              // Beside the module, where agent facets live: server code, not a browser file.
                              outfile: join(out, module, "agent.ts"),
                          },
                      ]
                    : []),
            ];
            const job = join(work, "job.json");

            // What Pi Pocket supplies to drop-ins stays an import of server code (`importProblems` checks it below).
            const host = ["pi-pocket", ...Object.keys(pocketPackage.dependencies ?? {})];

            writeFileSync(job, JSON.stringify({ esbuild: bundler.main, root, host, entries }), {
                mode: 0o600,
            });

            const readable = [
                WORKER,
                join(ROOT, "package.json"),
                bundler.packageDir,
                bundler.binaryDir,
            ];
            const result = await runSandboxed({
                command: process.execPath,
                args: [
                    ...nodePermissionFlags({ readable, workdir: work }),
                    "--max-old-space-size=1024",
                    WORKER,
                    job,
                ],
                workdir: work,
                readable,
                executable: [bundler.binaryDir],
                timeoutMs: BUILD_LIMITS.buildMs,
                signal,
            });
            let said: { ok?: boolean; error?: string } = {};

            try {
                said = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
            } catch {
                // Below: no answer is a failure.
            }

            if (result.timedOut) {
                throw bad(`The build took longer than ${BUILD_LIMITS.buildMs / 1000} seconds.`);
            }

            if (result.code !== 0 || said.ok !== true) {
                throw bad(
                    `The build failed: ${said.error ?? result.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 600)}`,
                );
            }

            const outputs = new Map<string, Buffer>();
            let size = 0;

            for (const entry of readdirSync(out, { withFileTypes: true, recursive: true })) {
                if (!entry.isFile()) {
                    continue;
                }

                const path = relative(out, join(entry.parentPath, entry.name))
                    .split(/[\\/]/)
                    .join("/");
                const problem = fileProblem(path, module);

                if (problem !== undefined) {
                    throw bad(`The build made ${path}, which ${problem}.`);
                }

                const bytes = readFileSync(join(entry.parentPath, entry.name));

                size += bytes.length;
                outputs.set(path, bytes);
            }

            if (size > BUILD_LIMITS.output) {
                throw bad(`The built files are larger than ${BUILD_LIMITS.output} bytes.`);
            }

            return this.#finish(plan, outputs, native);
        } finally {
            rmSync(work, { recursive: true, force: true });
        }
    }

    /** The drop-in's files, their review, the receipt, and the kept artifacts of one build. */
    #finish(plan: Plan, outputs: Map<string, Buffer>, native: Map<string, NativeFiles>): Built {
        const { module, source, lockfile } = plan;
        const bundler = pinnedBundler()!;
        // Every file that ships: the author's own drop-in files (web assets), as they are, and the built ones. The
        // receipt, the kept artifacts, and the card's hashes cover them all. The entry is built.
        const shipped = new Map<string, Buffer>();

        for (const [path, bytes] of source.files) {
            if (
                fileProblem(path, module) === undefined &&
                counts(path) &&
                path !== `${module}.ts`
            ) {
                if (outputs.has(path) || path === receiptPath(module)) {
                    throw bad(`The package ships ${path}, which the build makes.`);
                }

                shipped.set(path, bytes);
            }
        }

        for (const [path, bytes] of outputs) {
            shipped.set(path, bytes);
        }

        const receipt = makeReceipt({
            module,
            lockfile,
            builderVersion: `pi-pocket-dep-builder/1 esbuild/${bundler.version}`,
            sandboxMode: sandboxMode(),
            artifacts: shipped,
            native,
        });
        const files = new Map(shipped);

        files.set(receiptPath(module), receiptModule(receipt));

        const records: RecordCall[] = [];
        // What the depth hooks read of the built code (`reviewCode`), as `checkNpmArchive` asks them. The manifest is
        // the built release's: it needs no build anymore.
        const review = () =>
            npmHooks.review({
                module,
                manifest: {
                    name: source.name,
                    version: source.version,
                    piPocket: { module, api: plan.api },
                },
                files,
            });
        let browser: ReturnType<typeof checkNpmCode>;

        try {
            browser = checkNpmCode(
                module,
                plan.api,
                files,
                new Set(Object.keys(pocketPackage.dependencies ?? {})),
                records,
            );
        } catch (error) {
            // A refused build too: the hooks keep what they read until `review` takes it.
            review();

            throw error;
        }

        const depth = review();
        const entry: Receipt = {
            name: source.name,
            version: source.version,
            integrity: source.integrity,
            api: plan.api,
            module,
            requires: {},
            files: digestsOf(files),
        };

        files.set(`${module}.npm.json`, Buffer.from(JSON.stringify(entry, null, 2) + "\n"));
        this.#keepArtifacts(receipt, lockfile, shipped, native);

        return { receipt, files, browser, records, depth };
    }

    /** Write the content-addressed artifact folder once; a folder that is there already must verify. */
    #keepArtifacts(
        receipt: BuildReceipt,
        lockfile: PocketDepsLockfile,
        outputs: ReadonlyMap<string, Buffer>,
        native: ReadonlyMap<string, NativeFiles>,
    ): void {
        const folder = artifactFolder(this.directory, receipt.module, receipt.buildDigest);

        try {
            verifyArtifacts(this.directory, receipt, false);

            return;
        } catch {
            removeFolder(folder);
        }

        const part = join(dirname(folder), `.${receipt.buildDigest}.${randomUUID()}`);

        mkdirSync(part, { recursive: true, mode: 0o700 });

        try {
            writeTree(
                part,
                new Map<string, Uint8Array>([
                    ["receipt.json", receiptBytes(receipt)],
                    [
                        "pocket-deps.lock.json",
                        Buffer.from(JSON.stringify(lockfile, null, 2) + "\n"),
                    ],
                    ...[...outputs].map(([path, bytes]): [string, Uint8Array] => [path, bytes]),
                    ...[...native].flatMap(([addon, { binary, libraries }]) => [
                        [addonPath(addon, libraries !== undefined), binary] as [string, Uint8Array],
                        ...[...(libraries ?? [])].map(([path, bytes]): [string, Uint8Array] => [
                            `native/${addon}/${path}`,
                            bytes,
                        ]),
                    ]),
                ]),
            );
            sealFolder(part);
            renameSync(part, folder);
        } catch (error) {
            removeFolder(part);

            throw error;
        }
    }
}
