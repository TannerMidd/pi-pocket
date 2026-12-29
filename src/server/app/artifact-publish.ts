/** Durable, session-bound publication. A caller can supply asset bytes but never a content hash or a document key. */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import {
    assetName,
    assetType,
    MAX_BYTES,
    MAX_ASSETS,
    MAX_ASSET_BYTES,
    MAX_ASSETS_BYTES,
    type Publication,
    type ToolArtifacts,
} from "../api/artifacts.ts";
import { expandHome, workspaceScheme } from "../api/paths.ts";
import { keepAssets, nextVersion } from "../artifacts.ts";
import { openNoFollow } from "../no-follow.ts";
import { readBundle } from "../design/bundle.ts";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    ArtifactsDoc,
    type ArtifactAsset,
    type ArtifactVersion,
} from "../docs.ts";

/** Agent-local files, not browser file access: parent links are allowed, the final file must not be a link. */
async function readFileBytes(path: string, limit: number): Promise<Buffer> {
    const handle = await openNoFollow(path);

    try {
        const info = await handle.stat();

        if (!info.isFile()) {
            throw new Error("Artifact paths must name a regular file.");
        }

        if (info.size > limit) {
            throw new Error(`Files are limited to ${limit} bytes.`);
        }

        // Read at most one byte beyond the limit, even when the file grows after stat.
        const buffer = Buffer.alloc(limit + 1);
        let size = 0;

        while (true) {
            const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);

            if (bytesRead === 0) {
                break;
            }

            size += bytesRead;

            if (size > limit) {
                throw new Error(`Files are limited to ${limit} bytes.`);
            }
        }

        // Do not retain the full limit-sized backing allocation for each small bundle file.
        return Buffer.from(buffer.subarray(0, size));
    } finally {
        await handle.close();
    }
}

async function readArtifact(path: string): Promise<string> {
    const bytes = await readFileBytes(path, MAX_BYTES);

    try {
        if (bytes.includes(0)) {
            throw new Error("Binary data");
        }

        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new Error("Artifact paths must contain UTF-8 text, not binary data.");
    }
}

export function preparedAsset(name: string, bytes: Buffer) {
    if (!assetName(name)) {
        throw new Error(`Invalid asset name: ${name}`);
    }

    if (bytes.length > MAX_ASSET_BYTES) {
        throw new Error(`Assets are limited to ${MAX_ASSET_BYTES} bytes each.`);
    }

    return {
        asset: {
            hash: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
            type: assetType(name),
        },
        bytes,
    };
}

export async function retain(tx: Tx, prepared: Map<string, ReturnType<typeof preparedAsset>>) {
    for (const { asset, bytes } of prepared.values()) {
        await tx.doc(ArtifactAssetDoc, asset.hash, { base64: bytes.toString("base64") });
    }

    if (prepared.size > 0) {
        await keepAssets(
            tx,
            [...prepared.values()].map(({ asset }) => asset.hash),
        );
    }
}

export function checkManifest(assets: Record<string, ArtifactAsset>) {
    if (Object.keys(assets).length > MAX_ASSETS) {
        throw new Error(`One version keeps at most ${MAX_ASSETS} assets.`);
    }

    if (Object.values(assets).reduce((total, asset) => total + asset.size, 0) > MAX_ASSETS_BYTES) {
        throw new Error(`Bundle assets are limited to ${MAX_ASSETS_BYTES} bytes.`);
    }
}

export function toolArtifacts(
    api: ToolExecutionApi,
    context: Context,
    check: () => void,
): ToolArtifacts {
    const { conversationId, taskId, callId } = api;
    const mine = (version: ArtifactVersion) =>
        version.taskId === taskId && (version.callId ?? callId) === callId;

    const local = async (path: string, message: string) => {
        check();
        const agent = await api.agent(context);

        if (workspaceScheme(agent.cwd ?? "") !== undefined) {
            throw new Error(message);
        }

        check();

        return resolve(agent.cwd ?? process.cwd(), expandHome(path));
    };

    const status: ToolArtifacts["status"] = async (id) => {
        check();
        const index = await api.snapshot(ArtifactsDoc, conversationId, context);

        check();
        const item = index && Object.hasOwn(index.items, id) ? index.items[id] : undefined;

        return item === undefined
            ? undefined
            : {
                  type: item.type,
                  latest: item.versions.at(-1)?.version,
                  replay: item.versions.find(mine)?.version,
              };
    };

    return {
        status,
        async body(id, version) {
            check();

            if (
                !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
                !Number.isSafeInteger(version) ||
                version < 1
            ) {
                throw new Error("Invalid artifact or version.");
            }

            const index = await api.snapshot(ArtifactsDoc, conversationId, context);

            check();

            if (
                !index ||
                !Object.hasOwn(index.items, id) ||
                !index.items[id]!.versions.some((each) => each.version === version)
            ) {
                return undefined;
            }

            const body = await api.snapshot(
                ArtifactBodyDoc,
                conversationId,
                `${id}@${version}`,
                context,
            );

            check();

            return body?.content;
        },
        async bundle(id, version) {
            check();
            const bundle = await readBundle(api.snapshot, conversationId, id, version, context);

            check();

            return bundle;
        },
        async publish(args: Publication) {
            check();
            const { id, inline, base } = args;

            if (
                !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
                typeof args.title !== "string" ||
                !["html", "markdown", "svg"].includes(args.type) ||
                (args.kind !== undefined && args.kind !== "page" && args.kind !== "deck")
            ) {
                throw new Error("Invalid artifact metadata.");
            }

            if (
                (args.content === undefined) === (args.path === undefined) ||
                (args.content !== undefined && typeof args.content !== "string") ||
                (args.path !== undefined && (typeof args.path !== "string" || !args.path.trim())) ||
                (inline && (args.type !== "html" || args.path !== undefined))
            ) {
                throw new Error(
                    "Give a single artifact source; an inline page requires HTML content.",
                );
            }

            let type = args.type;
            const content =
                args.path === undefined
                    ? args.content!
                    : await readArtifact(
                          await local(
                              args.path,
                              "A remote session's files are not on this machine: give content.",
                          ),
                      );

            if (Buffer.byteLength(content) > MAX_BYTES) {
                throw new Error(`Artifacts are limited to ${MAX_BYTES} bytes.`);
            }

            if (args.group !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(args.group)) {
                throw new Error("The group must be a lowercase kebab-case slug.");
            }

            if (args.group !== undefined && args.group.length > 64) {
                throw new Error("The group is limited to 64 characters.");
            }

            if (
                (args.assets?.length ?? 0) > MAX_ASSETS ||
                (args.links?.names.length ?? 0) > MAX_ASSETS ||
                (args.removeAssets?.length ?? 0) > MAX_ASSETS
            ) {
                throw new Error(`Give at most ${MAX_ASSETS} assets or removals.`);
            }

            for (const name of args.removeAssets ?? []) {
                if (!assetName(name)) {
                    throw new Error(`Invalid asset name: ${name}`);
                }
            }

            const prepared = new Map<string, { asset: ArtifactAsset; bytes: Buffer }>();
            let preparedSize = 0;

            for (const entry of args.assets ?? []) {
                if (!assetName(entry.name) || prepared.has(entry.name)) {
                    throw new Error(`Invalid or repeated asset name: ${entry.name}`);
                }

                if ((entry.path === undefined) === (entry.content === undefined)) {
                    throw new Error(`Asset ${entry.name}: give exactly one of path or content.`);
                }

                let bytes: Buffer;

                if (entry.path !== undefined) {
                    if (entry.path.trim() === "") {
                        throw new Error("Give a local file path.");
                    }

                    bytes = await readFileBytes(
                        await local(
                            entry.path,
                            "A remote session's files are not on this machine: give content.",
                        ),
                        MAX_ASSET_BYTES,
                    );
                } else {
                    if (Buffer.byteLength(entry.content!, "utf8") > MAX_ASSET_BYTES) {
                        throw new Error(`Assets are limited to ${MAX_ASSET_BYTES} bytes each.`);
                    }

                    bytes = Buffer.from(entry.content!, "utf8");
                }

                if (bytes.length > MAX_ASSET_BYTES) {
                    throw new Error(`Assets are limited to ${MAX_ASSET_BYTES} bytes each.`);
                }

                preparedSize += bytes.length;

                if (preparedSize > MAX_ASSETS_BYTES) {
                    throw new Error(`Bundle assets are limited to ${MAX_ASSETS_BYTES} bytes.`);
                }

                prepared.set(entry.name, preparedAsset(entry.name, bytes));
            }

            if (args.links && type === "html") {
                const wanted = args.links.names.filter(
                    (name) =>
                        content.includes(name) &&
                        !prepared.has(name) &&
                        !args.removeAssets?.includes(name),
                );

                if (wanted.length) {
                    const linked = await args.links.resolve([...wanted]);

                    check();

                    for (const name of new Set(wanted)) {
                        if (Object.hasOwn(linked, name)) {
                            const value = linked[name]!;

                            if (
                                typeof value !== "string" ||
                                Buffer.byteLength(value) > MAX_ASSET_BYTES
                            ) {
                                throw new Error(
                                    `Assets are limited to ${MAX_ASSET_BYTES} bytes each.`,
                                );
                            }

                            preparedSize += Buffer.byteLength(value);

                            if (preparedSize > MAX_ASSETS_BYTES) {
                                throw new Error(
                                    `Bundle assets are limited to ${MAX_ASSETS_BYTES} bytes.`,
                                );
                            }

                            prepared.set(name, preparedAsset(name, Buffer.from(value, "utf8")));
                        }
                    }
                }
            }

            check();

            return api.commit(async (tx) => {
                check();
                const doc = await tx.doc(ArtifactsDoc, conversationId);
                const current = Object.hasOwn(doc.items, id) ? doc.items[id] : undefined;
                const again = current?.versions.find(mine);

                if (again !== undefined) {
                    return again.version;
                }

                // Edits made on a version that was deleted while this call read it would bring its page back, also
                // under an artifact published again with the same id (its numbers never repeat a deleted one's).
                if (
                    base !== undefined &&
                    (current === undefined ||
                        !current.versions.some((each) => each.version === base))
                ) {
                    throw new Error(`Artifact ${id} was deleted; send content.`);
                }

                if (inline && current !== undefined && current.type !== "html") {
                    throw new Error(
                        `Artifact ${id} is ${current.type}, not HTML: publish it without inline.`,
                    );
                }

                if (args.path !== undefined && current !== undefined) {
                    if (!args.inferred && args.type !== current.type) {
                        throw new Error("A path cannot change an existing artifact's type.");
                    }

                    type = current.type;
                }

                // A card in a reply names a version, and the page it gets is by the artifact's type: so it stays HTML.
                if (
                    current !== undefined &&
                    current.type !== type &&
                    current.versions.some((each) => each.inline === true)
                ) {
                    throw new Error(
                        `Artifact ${id} has versions shown as cards in replies, so it stays HTML: publish the ${type} under a new id.`,
                    );
                }

                const assets: Record<string, ArtifactAsset> = Object.fromEntries(
                    Object.entries(current?.versions.at(-1)?.assets ?? {}),
                );

                for (const name of args.removeAssets ?? []) {
                    delete assets[name];
                }

                for (const [name, value] of prepared) {
                    Object.defineProperty(assets, name, {
                        value: value.asset,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                }

                checkManifest(assets);
                await retain(tx, prepared);
                const next = nextVersion(doc, id);
                const record: ArtifactVersion = {
                    version: next,
                    taskId,
                    callId,
                    size: Buffer.byteLength(content),
                    createdAt: Date.now(),
                    ...(inline ? { inline: true as const } : {}),
                    ...(Object.keys(assets).length > 0 ? { assets } : {}),
                };

                if (current === undefined) {
                    doc.items[id] = { title: args.title, type, versions: [record] };
                } else {
                    current.title = args.title;
                    current.type = type;
                    current.versions.push(record);
                }

                const meta = doc.items[id]!;

                if (args.group !== undefined) {
                    meta.group = args.group;
                }

                if (args.kind !== undefined) {
                    meta.kind = args.kind;
                }

                const body = await tx.doc(ArtifactBodyDoc, conversationId, `${id}@${next}`, {
                    content,
                });

                if (body.content !== content) {
                    body.content = content;
                }

                check();

                return next;
            }, context);
        },
    };
}
