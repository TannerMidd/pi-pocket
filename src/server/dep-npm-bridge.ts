/**
 * The seam of machine-built dependencies (`api/dep-builder.ts`). `app.ts` calls `createDepBuilder` once at start only
 * while the `depBuilder` depth flag is on. The builder registers its hooks here: npm review (`npm-hooks.ts`) accepts
 * `piPocket.build` but refuses to install such a package without a build, and the loader hooks (`loader-hooks.ts`)
 * keep the before and after build digests with each staged change, check a build's kept artifacts before it goes live
 * (also on Undo), and flag "Restart required" when a server-loaded native addon changes.
 */
import type { PocketApp } from "./app.ts";
import type {
    BuildArtifactPreview,
    BuildPreparation,
    BuildPreview,
    BuildStatus,
} from "./api/dep-builder.ts";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";
import { MachineBuilder } from "./dep-builder.ts";
import { localTransport } from "./dep-git-source.ts";
import type { Fetcher } from "./gallery/fetch.ts";
import { wantsBuild } from "./dep-manifest.ts";
import type { NativeAddons } from "./dep-native.ts";
import { join } from "node:path";
import {
    approvedBuilds,
    ARTIFACTS,
    collectBuilds,
    liveReceipt,
    receiptIn,
    removeUnused,
    verifyArtifacts,
} from "./dep-receipt.ts";
import type { StageEvent } from "./loader-hooks.ts";
import { npmHooks } from "./npm-hooks.ts";

/** The app's dependency builder (`app.depth.depBuilder`). */
export interface DepBuilder {
    /** The server's loaded native addons (`host.loadNativeAddon`). */
    readonly native: NativeAddons;
    status(): BuildStatus;
    /**
     * The preparation API (design §2.4 rule 3): the bounded, verified fetch before card 1 on every platform, and, where
     * an OS network sandbox exists, the offline build too. `cards` says whether 1 card shows it all or `run` follows
     * the tap on the lockfile card. `spec` and `action` as for `preview`.
     */
    prepare(
        input: { spec?: unknown; action?: unknown },
        signal?: AbortSignal,
    ): Promise<BuildPreparation>;
    /**
     * The first card of `prepare`: `combined` with an OS network sandbox, else `lockfile`. `spec`: `<name>[@<version>]` (npm, `npm:` prefix
     * optional) or `git+https://<host>/<path>[#<ref>]`. `action` (`install`, `update`) follows what is installed when
     * left out.
     */
    preview(
        input: { spec?: unknown; action?: unknown },
        signal?: AbortSignal,
    ): Promise<BuildPreview>;
    /** After the lockfile card: Stage B and the artifacts card. `module`, when given, must be the preview's. */
    run(digest: unknown, signal?: AbortSignal, module?: unknown): Promise<BuildArtifactPreview>;
    /** After the artifacts or combined card: the staged change goes live. */
    activate(user: User, digest: unknown, module?: unknown): Promise<string>;
    /** Stage A's registry fetch: `app.gallery.fetch` until a test replaces it. */
    fetch: Fetcher;
    /** Tests only: a local bare repository for an HTTPS git URL, or undefined for the network. */
    gitRemote: (url: string) => string | undefined;
    /** Tests only: act as in `env-only-fallback` (2 cards). It can only take the OS network sandbox away. */
    noSandbox: boolean;
    /** The server stops: end running builds. */
    close(): Promise<void>;
}

const HOOK = "dep-builder";

/**
 * The receipt a staged change brings, or undefined. A damaged one refuses the change of a module that has approved
 * builds; any other drop-in may keep a `build.ts` of its own.
 */
function stagedReceipt(directory: string, stage: StageEvent) {
    try {
        return receiptIn(stage.change.files, stage.module);
    } catch (error) {
        if (approvedBuilds(directory, stage.module).length === 0) {
            return undefined;
        }

        throw new HttpError(409, `${stage.file}: ${(error as Error).message}`);
    }
}

export function createDepBuilder(app: PocketApp): DepBuilder {
    const seams: Pick<DepBuilder, "fetch" | "gitRemote" | "noSandbox"> = {
        fetch: (url, init) => app.gallery.fetch(url, init),
        gitRemote: () => undefined,
        noSandbox: false,
    };
    const builder = new MachineBuilder(app, {
        fetch: () => seams.fetch,
        git: (url) => {
            const folder = seams.gitRemote(url);

            return folder === undefined ? undefined : localTransport(url, folder);
        },
        noSandbox: () => seams.noSandbox,
    });

    const live = (module: string) => {
        try {
            return liveReceipt(builder.directory, module);
        } catch {
            return undefined;
        }
    };

    // A package that asks for a build is never installed as it is: its sources and libraries are inputs of the build.
    const refuse = (name: string) =>
        new HttpError(
            400,
            `${name} declares piPocket.build: Pi Pocket must build it on this machine. Use the machine build (POST /api/extensions/build/preview-lockfile).`,
        );
    const removeNpm = npmHooks.register(HOOK, {
        manifestKeys: ["build"],
        library: ({ name, manifest }) => {
            if (wantsBuild(manifest)) {
                throw refuse(name);
            }

            return undefined;
        },
        review: ({ module, manifest }) => {
            if (wantsBuild(manifest)) {
                throw refuse(module);
            }

            return undefined;
        },
    });

    /** The build each module had before its last change: kept for its Undo. */
    const before = new Map<string, string>();

    const removeLoader = app.loaderHooks.register(HOOK, {
        extraDigests: (stage) => {
            const was = live(stage.module)?.buildDigest;
            const after = stagedReceipt(builder.directory, stage)?.buildDigest;

            if (was === undefined) {
                before.delete(stage.module);
            } else {
                before.set(stage.module, was);
            }

            return was === undefined && after === undefined
                ? undefined
                : { before: was ?? null, after: after ?? null };
        },
        onBeforeStageActivate: (stage) => {
            const receipt = stagedReceipt(builder.directory, stage);

            // A build goes live only from its approved, unchanged artifacts: on Undo too, offline, with no rebuild.
            if (receipt !== undefined) {
                verifyArtifacts(builder.directory, receipt);
            }
        },
        // The module is removed: its kept builds go with it. A native addon still loaded holds its folder on Windows:
        // that one stays.
        onStageWithdraw: (stage) => {
            removeUnused(join(builder.directory, ARTIFACTS, stage.module));
        },
        onAfterStagePublish: (stage) => {
            const receipt = stagedReceipt(builder.directory, stage);

            builder.native.published(stage.module, receipt);

            const recorded = stage.change.recorded?.[HOOK];
            const keep = new Set(
                [
                    receipt?.buildDigest,
                    before.get(stage.module),
                    recorded?.before,
                    recorded?.after,
                ].filter((each): each is string => typeof each === "string"),
            );

            if (receipt !== undefined || keep.size > 0) {
                collectBuilds(builder.directory, stage.module, keep);
            }
        },
    });

    return {
        native: builder.native,
        status: () => builder.status(),
        prepare: (input, signal) => builder.prepare(input, signal),
        preview: (input, signal) => builder.preview(input, signal),
        run: (digest, signal, module) => builder.run(digest, signal, module),
        activate: (user, digest, module) => builder.activate(user, digest, module),
        get fetch() {
            return seams.fetch;
        },
        set fetch(fetch) {
            seams.fetch = fetch;
        },
        get gitRemote() {
            return seams.gitRemote;
        },
        set gitRemote(map) {
            seams.gitRemote = map;
        },
        get noSandbox() {
            return seams.noSandbox;
        },
        set noSandbox(off) {
            // A test can take the sandbox away, and give it back; nothing else reaches this.
            seams.noSandbox = off === true;
        },
        close: async () => {
            removeNpm();
            removeLoader();
            await builder.close();
        },
    };
}
