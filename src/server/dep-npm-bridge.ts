/**
 * Track 4 seam: machine-built dependencies (`api/dep-builder.ts`). `app.ts` calls `createDepBuilder` once at start only
 * while the `depBuilder` depth flag is on. The builder registers its hooks here: npm review (`npm-hooks.ts`) accepts
 * `piPocket.build` but refuses to install such a package without a build, and the loader hooks (`loader-hooks.ts`)
 * keep the before and after build digests with each staged change, check a build's kept artifacts before it goes live
 * (also on Undo), and flag "Restart required" when a server-loaded native addon changes.
 */
import type { PocketApp } from "./app.ts";
import type { BuildArtifactPreview, BuildPreview, BuildStatus } from "./api/dep-builder.ts";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";
import { MachineBuilder, type MachineBuilderOptions } from "./dep-builder.ts";
import { wantsBuild } from "./dep-manifest.ts";
import type { NativeAddons } from "./dep-native.ts";
import {
    approvedBuilds,
    collectBuilds,
    liveReceipt,
    receiptIn,
    verifyArtifacts,
} from "./dep-receipt.ts";
import type { StageEvent } from "./loader-hooks.ts";
import { npmHooks } from "./npm-hooks.ts";

/** The app's dependency builder (`app.depth.depBuilder`). */
export interface DepBuilder {
    /** The server's loaded native addons (`host.loadNativeAddon`). */
    readonly native: NativeAddons;
    status(): BuildStatus;
    /** Stage A and the first card (`lockfile`), or one `combined` card. */
    preview(
        input: { action?: unknown; source?: unknown },
        signal?: AbortSignal,
    ): Promise<BuildPreview>;
    /** After the lockfile card: Stage B and the artifacts card. */
    run(digest: unknown, signal?: AbortSignal): Promise<BuildArtifactPreview>;
    /** After the artifacts or combined card: the staged change goes live. */
    activate(user: User, digest: unknown): Promise<string>;
    /** The server stops: end running builds. */
    close(): Promise<void>;
}

const HOOK = "dep-builder";

/**
 * The receipt a staged change brings, or undefined. A damaged one refuses the change of a module that has approved
 * builds; any other drop-in may keep a `build.json` of its own.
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

export function createDepBuilder(app: PocketApp, options: MachineBuilderOptions = {}): DepBuilder {
    const builder = new MachineBuilder(app, options);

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
            `${name} declares piPocket.build: Pi Pocket must build it on this machine. Use the machine build (POST /api/extensions/build/preview).`,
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
        preview: (input, signal) => builder.preview(input, signal),
        run: (digest, signal) => builder.run(digest, signal),
        activate: (user, digest) => builder.activate(user, digest),
        close: async () => {
            removeNpm();
            removeLoader();
            await builder.close();
        },
    };
}
