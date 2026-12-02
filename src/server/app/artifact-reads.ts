/**
 * The artifact reads of `PocketApp`: the artifacts overview, and an artifact's body, one of its assets, or its whole
 * bundle. Callers must check conversation access first. `PocketApp` keeps each as a method that calls the function here.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    type ArtifactMeta,
    ArtifactsDoc,
    type ArtifactType,
    type SessionMeta,
} from "../docs.ts";
import { HttpError } from "../errors.ts";

const context = BACKGROUND_CONTEXT;

/** How many sessions the artifacts overview reads at once. */
const OVERVIEW_BATCH = 8;

/** One artifact in the artifacts overview: where it is, and which of its versions is the current one. */
export type ArtifactOverviewEntry = {
    session: number;
    sessionTitle: string;
    id: string;
    title: string;
    type: ArtifactType;
    kind?: "page" | "deck";
    group?: string;
    /** The number of the latest version: the one a person sees first. */
    current: number;
    /** How many versions there are. */
    versions: number;
    size: number;
    updatedAt: number;
};

/**
 * Every artifact in the sessions this person can see, for the artifacts overview: one entry for each, with its
 * current (latest) version and how many versions it has. Archived sessions are left out. Newest first.
 */
export async function artifactOverview(
    app: PocketApp,
    catalogue: Readonly<Record<string, SessionMeta>>,
    user: User,
): Promise<ArtifactOverviewEntry[]> {
    const one = async (session: string, meta: SessionMeta): Promise<ArtifactOverviewEntry[]> => {
        const id = Number(session) as unknown as ConversationId;

        // A PiP is its owner's assistant, and kept out of the session list.
        if (meta.archived === true || meta.pip !== undefined || !app.canSee(user, id)) {
            return [];
        }

        try {
            const index = await app.harness.snapshot(ArtifactsDoc, id, context);
            const entries: ArtifactOverviewEntry[] = [];

            for (const [artifact, item] of Object.entries(index?.items ?? {})) {
                const current = item.versions.at(-1);

                if (current === undefined) {
                    continue;
                }

                entries.push({
                    session: Number(session),
                    sessionTitle: meta.title ?? "",
                    id: artifact,
                    title: item.title,
                    type: item.type,
                    ...(item.kind === undefined ? {} : { kind: item.kind }),
                    ...(item.group === undefined ? {} : { group: item.group }),
                    current: current.version,
                    versions: item.versions.length,
                    size: current.size,
                    updatedAt: current.createdAt,
                });
            }

            return entries;
        } catch (error) {
            // One session's broken artifacts must not hide the others'.
            console.error(`Artifacts of session ${session} could not be read:`, error);

            return [];
        }
    };

    const sessions = Object.entries(catalogue);
    const found: ArtifactOverviewEntry[] = [];

    // A few sessions at a time: a person with many sessions does not make the server read all of them at once.
    for (let from = 0; from < sessions.length; from += OVERVIEW_BATCH) {
        const batch = sessions.slice(from, from + OVERVIEW_BATCH);

        found.push(...(await Promise.all(batch.map(([id, meta]) => one(id, meta)))).flat());
    }

    // The person as they are now: a share removed while this ran takes its entries out.
    const now = app.config.userById(user.id);

    return found
        .filter(
            (entry) =>
                now !== undefined && app.canSee(now, entry.session as unknown as ConversationId),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function artifactBody(
    app: PocketApp,
    id: ConversationId,
    artifact: string,
    version?: number,
) {
    const index = await app.harness.snapshot(ArtifactsDoc, id, context);
    // Its own entries only: `__proto__` and the like name no artifact.
    const meta =
        index !== undefined && Object.hasOwn(index.items, artifact)
            ? (index.items[artifact] as ArtifactMeta)
            : undefined;

    if (meta === undefined) {
        throw new HttpError(404, "No such artifact");
    }

    const chosen =
        version === undefined
            ? meta.versions.at(-1)
            : meta.versions.find((each) => each.version === version);

    if (chosen === undefined) {
        throw new HttpError(404, "No such version");
    }

    const body = await app.harness.snapshot(
        ArtifactBodyDoc,
        id,
        `${artifact}@${chosen.version}`,
        context,
    );

    if (body === undefined) {
        throw new HttpError(404, "Artifact content is missing");
    }

    return { meta, version: chosen.version, content: body.content };
}

/** One manifest asset. Missing names must not load the rest of a potentially large bundle. */
export async function artifactAsset(
    app: PocketApp,
    id: ConversationId,
    artifact: string,
    version: number,
    name: string,
) {
    const found = await app.artifactBody(id, artifact, version);
    const manifest = found.meta.versions.find((each) => each.version === found.version)!.assets;
    const asset =
        manifest !== undefined && Object.hasOwn(manifest, name) ? manifest[name] : undefined;

    if (asset === undefined) {
        throw new HttpError(404, "No such asset");
    }

    const stored = await app.harness.snapshot(ArtifactAssetDoc, asset.hash, context);

    if (stored === undefined) {
        throw new HttpError(404, "Artifact asset is missing");
    }

    return {
        name,
        type: asset.type,
        bytes: Buffer.from(stored.base64, "base64"),
        title: found.meta.title,
    };
}

/** A complete bundle for rendering and export. Callers must check conversation access first. */
export async function artifactBundle(
    app: PocketApp,
    id: ConversationId,
    artifact: string,
    version?: number,
) {
    const found = await app.artifactBody(id, artifact, version);
    const manifest = found.meta.versions.find((each) => each.version === found.version)!.assets;
    const assets = await Promise.all(
        Object.entries(manifest ?? {}).map(async ([name, asset]) => {
            const stored = await app.harness.snapshot(ArtifactAssetDoc, asset.hash, context);

            if (stored === undefined) {
                throw new HttpError(404, "Artifact asset is missing");
            }

            return { name, type: asset.type, bytes: Buffer.from(stored.base64, "base64") };
        }),
    );

    return { ...found, assets };
}
