/**
 * Local downloads for one artifact version: its raw native file (HTML, Markdown, or SVG) when it has no bundled
 * local assets, or a ZIP archive with the main file and every bundled local asset. Never publishes a share link.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { ArtifactType } from "./docs.ts";
import { type ZipEntry, zip } from "./zip.ts";

export interface ArtifactDownloadBundle {
    readonly meta: { readonly type: ArtifactType; readonly title: string };
    readonly version: number;
    readonly content: string;
    readonly assets: readonly { readonly name: string; readonly bytes: Buffer }[];
}

export interface ArtifactDownloadFile {
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Buffer;
    readonly disposition: string;
}

const EXTENSION: Record<ArtifactType, string> = {
    html: "html",
    markdown: "md",
    svg: "svg",
};

const CONTENT_TYPE: Record<ArtifactType, string> = {
    html: "text/html; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    svg: "image/svg+xml",
};

/** Safe ASCII filename stem from an artifact id, falling back to `"artifact"`. */
export function safeArtifactStem(id: string): string {
    const cleaned = id
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/\.{2,}/g, ".")
        .replace(/^[.-]+|[.-]+$/g, "")
        .slice(0, 100);

    return cleaned === "" ? "artifact" : cleaned;
}

/** RFC 6266 attachment Content-Disposition header with ASCII fallback and UTF-8 filename*. */
export function contentDisposition(filename: string): string {
    const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const encoded = encodeURIComponent(filename).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );

    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Main archive entry name, avoiding any collision with bundled asset paths. */
function mainEntryName(type: ArtifactType, safeId: string, assetNames: readonly string[]): string {
    const ext = EXTENSION[type];
    const taken = new Set(assetNames.map((name) => name.toLowerCase()));
    const candidates = type === "html" ? ["index.html", `${safeId}.${ext}`] : [`${safeId}.${ext}`];

    for (const candidate of candidates) {
        if (!taken.has(candidate.toLowerCase())) {
            return candidate;
        }
    }

    let suffix = 1;

    while (taken.has(`${safeId}-${suffix}.${ext}`.toLowerCase())) {
        suffix += 1;
    }

    return `${safeId}-${suffix}.${ext}`;
}

/** Build the downloadable payload for an already-loaded artifact bundle. */
export function buildArtifactDownload(
    id: string,
    bundle: ArtifactDownloadBundle,
): ArtifactDownloadFile {
    const safeId = safeArtifactStem(id);
    const type = bundle.meta.type;
    const rawBytes = Buffer.from(bundle.content, "utf8");

    if (bundle.assets.length === 0) {
        const filename = `${safeId}-v${bundle.version}.${EXTENSION[type]}`;

        return {
            filename,
            contentType: CONTENT_TYPE[type],
            bytes: rawBytes,
            disposition: contentDisposition(filename),
        };
    }

    const mainName = mainEntryName(
        type,
        safeId,
        bundle.assets.map((asset) => asset.name),
    );
    const entries: ZipEntry[] = [
        { name: mainName, bytes: rawBytes },
        ...bundle.assets.map((asset) => ({ name: asset.name, bytes: asset.bytes })),
    ];
    const filename = `${safeId}-v${bundle.version}.zip`;

    return {
        filename,
        contentType: "application/zip",
        bytes: zip(entries),
        disposition: contentDisposition(filename),
    };
}

/**
 * Load one artifact version (or its latest when `version` is omitted) and package it for local download.
 * Callers must check conversation read access (`app.requireSee`) first.
 */
export async function artifactDownload(
    app: PocketApp,
    conversation: ConversationId,
    artifact: string,
    version?: number,
): Promise<ArtifactDownloadFile> {
    const bundle = await app.artifactBundle(conversation, artifact, version);

    return buildArtifactDownload(artifact, bundle);
}
