/** Local downloads for one artifact version: raw native file, or ZIP with bundled local assets. */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { ArtifactType } from "./docs.ts";
import { zip } from "./api/zip.ts";

const EXT: Record<ArtifactType, string> = { html: "html", markdown: "md", svg: "svg" };
const MIME: Record<ArtifactType, string> = {
    html: "text/html; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    svg: "image/svg+xml",
};

const safeStem = (id: string) =>
    id
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/\.{2,}/g, ".")
        .replace(/^[.-]+|[.-]+$/g, "")
        .slice(0, 100) || "artifact";

function mainEntryName(type: ArtifactType, safeId: string, assets: readonly string[]): string {
    const ext = EXT[type];
    const taken = new Set(assets.map((name) => name.split(/[/\\]/)[0]!.toLowerCase()));
    const names = type === "html" ? ["index.html", `${safeId}.${ext}`] : [`${safeId}.${ext}`];

    for (const name of names) {
        if (!taken.has(name.toLowerCase())) {
            return name;
        }
    }

    let n = 1;

    while (taken.has(`${safeId}-${n}.${ext}`.toLowerCase())) {
        n += 1;
    }

    return `${safeId}-${n}.${ext}`;
}

export function buildArtifactDownload(
    id: string,
    bundle: {
        meta: { type: ArtifactType };
        version: number;
        content: string;
        assets: readonly { name: string; bytes: Buffer }[];
    },
) {
    const safeId = safeStem(id);
    const { type } = bundle.meta;
    const raw = Buffer.from(bundle.content, "utf8");
    const bundled = bundle.assets.length > 0;
    const filename = `${safeId}-v${bundle.version}.${bundled ? "zip" : EXT[type]}`;
    const names = bundle.assets.map((asset) => asset.name);
    const main = bundled ? mainEntryName(type, safeId, names) : "";
    const bytes = bundled ? zip([{ name: main, bytes: raw }, ...bundle.assets]) : raw;

    return {
        filename,
        contentType: bundled ? "application/zip" : MIME[type],
        bytes,
        disposition: `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    };
}

export async function artifactDownload(
    app: PocketApp,
    conversation: ConversationId,
    artifact: string,
    version?: number,
) {
    return buildArtifactDownload(
        artifact,
        await app.artifactBundle(conversation, artifact, version),
    );
}
