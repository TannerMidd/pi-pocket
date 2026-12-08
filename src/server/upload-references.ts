/** The server issues upload descriptors. Only a placed input's references can pass on to a fork. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { IssuedUploadsDoc } from "./docs.ts";
import { UPLOAD_INPUT } from "./entry-format.ts";
import { HttpError } from "./errors.ts";
import { forModel } from "./model-images.ts";
import { openNoFollow } from "./no-follow.ts";
import { type BoundUpload, withUploadBytes } from "./upload-content.ts";

export type Attachment = { path: string; name: string; mime: string; size: number };

export const MODEL_IMAGE_TYPES_ERROR =
    "SSH sessions only accept PNG, JPEG, GIF, WebP, or HEIC images for the model.";
export const MODEL_IMAGE_SIZE_ERROR = "Images in SSH sessions can be up to 5 MB.";
export const MODEL_IMAGE_UNSUPPORTED_MODEL_ERROR =
    "The current model does not accept images. Switch to an image-capable model first.";

/** Check that the session is on an available `ssh://` workspace (and still on `expectedCwd` when bound). */
export function requireSshModelImageWorkspace(
    app: PocketApp,
    id: ConversationId,
    expectedCwd?: string,
): string {
    const currentCwd = app.cwdOf(id);

    if (app.workspaceScheme(currentCwd) !== "ssh") {
        throw new HttpError(
            400,
            "Local file and Git operations are not available for remote workspaces.",
        );
    }

    if (expectedCwd !== undefined && currentCwd !== expectedCwd) {
        throw new HttpError(
            409,
            "This session moved to another workspace while the request was in flight.",
        );
    }

    const unavailable =
        typeof app.workspaceUnavailable === "function"
            ? app.workspaceUnavailable(currentCwd)
            : undefined;

    if (unavailable !== undefined) {
        throw new HttpError(409, unavailable);
    }

    return currentCwd;
}

/** Check that `modelRef` names a known model that accepts image inputs. */
export function requireImageCapableModel(
    app: PocketApp,
    modelRef: { provider: string; modelId: string } | undefined,
    message = MODEL_IMAGE_UNSUPPORTED_MODEL_ERROR,
): void {
    const model =
        modelRef === undefined
            ? undefined
            : app.models.getModel(modelRef.provider, modelRef.modelId);

    if (model === undefined) {
        throw new HttpError(409, "Pick a model for this conversation first.");
    }

    if (!model.input.includes("image")) {
        throw new HttpError(409, message);
    }
}

/**
 * Shared transactional eligibility check for model-only image operations in an `ssh://` session:
 * enforces scheme, bound `expectedCwd` when captured, workspace availability, and current `AgentDoc` image capability.
 */
export async function requireSshModelImagesTx(
    app: PocketApp,
    tx: Tx,
    id: ConversationId,
    options?: { expectedCwd?: string; unsupportedModelMessage?: string },
): Promise<void> {
    requireSshModelImageWorkspace(app, id, options?.expectedCwd);
    const agent = await tx.doc(AgentDoc, id);

    requireImageCapableModel(app, agent.model, options?.unsupportedModelMessage);
}

const validRef = (ref: unknown): ref is string =>
    typeof ref === "string" && /^[1-9]\d*\/(?!\.{1,2}$)[^/\\\x00-\x1f]+$/u.test(ref);

export function uploadInput(refs: readonly string[], options?: { modelOnly?: boolean }) {
    return refs.length === 0
        ? {}
        : {
              entry: {
                  kind: UPLOAD_INPUT,
                  data: {
                      uploads: [...refs],
                      ...(options?.modelOnly === true ? { modelOnly: true as const } : {}),
                  },
              },
          };
}

export function uploadData(entry: unknown) {
    const input = entry as
        { kind?: unknown; data?: { uploads?: unknown; modelOnly?: unknown } } | null | undefined;

    return input?.kind === UPLOAD_INPUT ? input.data : undefined;
}

export function isModelOnlyUpload(entry: unknown): boolean {
    return uploadData(entry)?.modelOnly === true;
}

export function uploadRefs(entry: unknown): string[] {
    const refs = uploadData(entry)?.uploads;

    return Array.isArray(refs) ? refs.filter(validRef) : [];
}

function notIssued(): HttpError {
    return new HttpError(400, "Not a file uploaded to this session. Attach the file again.");
}

type UploadStore = Pick<PocketApp, "dataDir" | "canonicalDataDir" | "managedStorage">;

function intact(path: string, expected: string) {
    try {
        return realpathSync.native(path) === expected;
    } catch {
        return false;
    }
}

function pinnedFolder(app: UploadStore, id: ConversationId, create = false): string {
    try {
        const folder = app.managedStorage.uploadFolder(Number(id), create);

        if (folder === join(app.canonicalDataDir, "uploads", String(id))) {
            return folder;
        }
    } catch {
        // Do not accept a directory that no longer has the identity recorded by the store.
    }

    throw notIssued();
}

export function uploadDirectory(app: UploadStore, id: ConversationId): string {
    pinnedFolder(app, id, true);

    return join(app.dataDir, "uploads", String(id));
}

/** Keep the bytes outside the published upload tree until the receipt admits them. */
export async function createUpload(
    app: PocketApp,
    id: ConversationId,
    name: string,
    options?: { mode?: "local" | "model-images"; expectedCwd?: string },
) {
    const mode = options?.mode ?? "local";
    const expectedCwd = options?.expectedCwd;

    if (name !== basename(name) || !validRef(String(id) + "/" + name)) {
        throw notIssued();
    }

    const dir = uploadDirectory(app, id);
    const targetDir = pinnedFolder(app, id);
    const target = join(targetDir, name);
    const path = join(dir, name);
    const stage = join(app.canonicalDataDir, ".upload-" + randomUUID());
    const handle = await open(stage, "wx", 0o600);

    try {
        const original = await handle.stat({ bigint: true });

        const ours = (file: string) => {
            if (!intact(file, file)) {
                return false;
            }

            const found = lstatSync(file, { bigint: true, throwIfNoEntry: false });

            return found?.isFile() && found.dev === original.dev && found.ino === original.ino;
        };

        if (!ours(stage)) {
            throw notIssued();
        }

        return {
            handle,
            /** Decode only the same staged bytes that matched the incoming digest. */
            async withVerifiedBytes<T>(
                size: number,
                received: string,
                use: (bytes: Buffer) => Promise<T>,
            ): Promise<T> {
                if (!ours(stage)) {
                    throw notIssued();
                }

                return withUploadBytes({ path: stage, content: { size, sha256: received } }, use);
            },
            async accept(by: string, metadata: Omit<Attachment, "path">, received: string) {
                const file = { ...metadata, path };
                const sha256 = await fileDigest(stage, stage, file.size);

                if (sha256 !== received) {
                    throw notIssued();
                }

                const authorize = () => {
                    if (mode === "model-images") {
                        const live = app.steeringUser(id, by);

                        if (live === undefined) {
                            throw new HttpError(403, "You can no longer upload to this session.");
                        }

                        if (live.role !== "owner" || live.sessions !== undefined) {
                            throw new HttpError(
                                403,
                                "Only the owner can attach images in an SSH session.",
                            );
                        }

                        requireSshModelImageWorkspace(app, id, expectedCwd);

                        if (!forModel(file.mime, file.size)) {
                            throw new HttpError(400, MODEL_IMAGE_TYPES_ERROR);
                        }
                    } else {
                        // First: a session moved to a workspace address takes no upload from anyone, whoever may steer there.
                        app.workspace.requireLocal(id);

                        if (!app.steeringUser(id, by)) {
                            throw new HttpError(403, "You can no longer upload to this session.");
                        }
                    }

                    if (
                        pinnedFolder(app, id) !== targetDir ||
                        !intact(dir, targetDir) ||
                        !ours(stage)
                    ) {
                        throw notIssued();
                    }

                    if (lstatSync(target, { throwIfNoEntry: false })) {
                        throw new HttpError(409, "An upload with this name already exists.");
                    }
                };

                await recordUpload(app, id, file, sha256, async (tx) => {
                    authorize();

                    if (mode === "model-images") {
                        await requireSshModelImagesTx(app, tx, id, { expectedCwd });
                    }
                });

                try {
                    authorize();

                    // Only place complete bytes after their receipt is durable. Never overwrite a file.
                    if (!linked(stage, target)) {
                        await copyUpload(stage, target, file.size, sha256);
                    } else if (!ours(target)) {
                        throw notIssued();
                    }
                } catch (error) {
                    await app.harness.commit(async (tx) => {
                        const issued = await tx.doc(IssuedUploadsDoc, id);
                        const receipt = issued.files[name];

                        if (
                            receipt?.name === file.name &&
                            receipt.mime === file.mime &&
                            receipt.size === file.size &&
                            receipt.sha256 === sha256
                        ) {
                            delete issued.files[name];
                        }
                    }, BACKGROUND_CONTEXT);

                    throw error;
                }

                return file;
            },
            async close() {
                try {
                    if (ours(stage)) {
                        unlinkSync(stage);
                    }
                } catch {
                    app.log("Could not remove a private upload staging file.");
                } finally {
                    await handle.close();
                }
            },
        };
    } catch (error) {
        await handle.close();

        throw error;
    }
}

/** Android app data and some mounts refuse hard links. Those uploads fall back to a copy. */
function linked(stage: string, target: string): boolean {
    try {
        linkSync(stage, target);

        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";

        if (["EPERM", "EACCES", "EXDEV", "ENOTSUP", "EOPNOTSUPP"].includes(code)) {
            return false;
        }

        throw error;
    }
}

/** The copy never replaces a file, and its bytes must match the receipt before it counts. */
async function copyUpload(stage: string, target: string, size: number, sha256: string) {
    const out = await open(target, "wx", 0o600);
    const made = await out.stat({ bigint: true }).catch(async (error: unknown) => {
        await out.close();

        throw error;
    });

    // Remove only the file this copy made.
    const remove = () => {
        try {
            const found = lstatSync(target, { bigint: true, throwIfNoEntry: false });

            if (found?.dev === made.dev && found.ino === made.ino) {
                unlinkSync(target);
            }
        } catch {
            // Nothing of this copy is left to remove.
        }
    };

    try {
        try {
            const source = await openNoFollow(stage);

            try {
                for await (const chunk of source.createReadStream()) {
                    await out.write(chunk as Buffer);
                }
            } finally {
                await source.close();
            }

            await out.sync();
        } finally {
            await out.close();
        }

        if ((await fileDigest(target, target, size)) !== sha256) {
            throw notIssued();
        }
    } catch (error) {
        remove();

        throw error;
    }
}

function digest(app: UploadStore, id: ConversationId, path: string, size: number): Promise<string> {
    const parts = ["uploads", String(id), basename(path)];

    if (path !== join(app.dataDir, ...parts)) {
        throw notIssued();
    }

    return fileDigest(path, join(pinnedFolder(app, id), basename(path)), size);
}

async function fileDigest(path: string, target: string, size: number): Promise<string> {
    try {
        if ((await realpath(path)) !== target) {
            throw notIssued();
        }

        const file = await openNoFollow(target);

        try {
            const stat = await file.stat();

            if (!stat.isFile() || stat.size !== size) {
                throw notIssued();
            }

            const hash = createHash("sha256");

            for await (const chunk of file.createReadStream()) {
                hash.update(chunk);
            }

            return hash.digest("hex");
        } finally {
            await file.close();
        }
    } catch {
        throw notIssued();
    }
}

/** Trusted setup of an existing file. An HTTP upload must go through createUpload().accept(). */
export async function issueUpload(
    app: PocketApp,
    id: ConversationId,
    file: Attachment,
): Promise<void> {
    await recordUpload(app, id, file, await digest(app, id, file.path, file.size));
}

async function recordUpload(
    app: PocketApp,
    id: ConversationId,
    file: Attachment,
    sha256: string,
    admit?: (tx: Tx) => void | Promise<void>,
): Promise<void> {
    const key = basename(file.path);
    const { name, mime, size } = file;

    await app.harness.commit(async (tx) => {
        const issued = await tx.doc(IssuedUploadsDoc, id);

        if (Object.hasOwn(issued.files, key)) {
            throw new HttpError(409, "Upload already issued.");
        }

        await admit?.(tx);
        issued.files[key] = { name, mime, size, sha256 };
    }, BACKGROUND_CONTEXT);
}

/** Submission keeps the receipt for conversion. Editing gets only the public descriptors. */
export function checkedUploads(
    app: PocketApp,
    id: ConversationId,
    request: { attachments: Attachment[] },
): Promise<(Attachment & BoundUpload)[]>;
export function checkedUploads(
    app: PocketApp,
    id: ConversationId,
    request: { refs: string[] },
): Promise<Attachment[]>;

export async function checkedUploads(
    app: PocketApp,
    id: ConversationId,
    request: { attachments: Attachment[] } | { refs: string[] },
): Promise<Attachment[]> {
    const inputs = "refs" in request ? request.refs : request.attachments;

    if (inputs.length === 0) {
        return [];
    }

    const files = (await app.harness.snapshot(IssuedUploadsDoc, id, BACKGROUND_CONTEXT))?.files;
    const attachments: Attachment[] = [];
    const checked = new Set<string>();

    for (const input of inputs) {
        if (typeof input === "string" && !("refs" in request)) {
            throw notIssued();
        }

        const key =
            typeof input === "string"
                ? input.split("/")[1]
                : typeof input?.path === "string"
                  ? basename(input.path)
                  : undefined;

        if (!key || !validRef(String(id) + "/" + key) || !files || !Object.hasOwn(files, key)) {
            throw notIssued();
        }

        const path = join(app.dataDir, "uploads", String(id), key);
        const { name, mime, size, sha256 } = files[key]!;

        if (
            (typeof input === "string"
                ? input !== String(id) + "/" + key
                : input.path !== path ||
                  input.name !== name ||
                  input.mime !== mime ||
                  input.size !== size) ||
            (!checked.has(key) && (await digest(app, id, path, size)) !== sha256)
        ) {
            throw notIssued();
        }

        checked.add(key);
        const file = { path, name, mime, size };
        const checkedFile = "refs" in request ? file : { ...file, content: { size, sha256 } };

        attachments.push(checkedFile);
    }

    return attachments;
}
