import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    openApp,
    owner,
    root,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { HeldDoc, IssuedUploadsDoc } from "../src/server/docs.ts";
import {
    ATTACHMENTS_HEADING,
    isUserEntryKind,
    readInputStamp,
    stripUserPrefixes,
} from "../src/server/entry-format.ts";
import { createHandler } from "../src/server/http.ts";
import { conversationRoutes } from "../src/server/http/conversation-routes.ts";
import type { ApiRequest } from "../src/server/http/io.ts";
import {
    imageWork,
    issuedModelImage,
    MAX_INLINE_IMAGE,
    prepareValidatedModelImage,
} from "../src/server/model-images.ts";
import { entryText, projectEntry } from "../src/server/projection.ts";
import { userContent } from "../src/server/resend.ts";
import type { Attachment } from "../src/server/upload-references.ts";

after(cleanUp);

// Small valid image fixtures (1×1 PNG, 2×2 blue PNG, 1×1 GIF, 1×1 WebP, 1×1 BMP, and fixture HEIC).
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);
const BLUE_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgYPgPRmAKABf2A/1+6zfzAAAAAElFTkSuQmCC",
    "base64",
);
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const WEBP = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
const BMP = Buffer.from(
    "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==",
    "base64",
);
const HEIC = readFileSync(new URL("./fixtures/photo.heic", import.meta.url));
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');

const SSH_URI = "ssh://dev/srv/app";
const SSH_URI_2 = "ssh://dev/srv/other";
const GONDOLIN_URI = "gondolin://sb-1/workspace";
const SANDBOX_URI = "sandbox://box/work";

const VISION_MODEL = { provider: "faux", modelId: "faux-vision" };
const TEXT_MODEL = { provider: "faux", modelId: "faux-text" };

function makeModels(route: FauxResponseStep = () => fauxAssistantMessage([fauxText("ok")])) {
    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [
            { id: "faux-text", input: ["text"] },
            { id: "faux-vision", input: ["text", "image"] },
        ],
    });

    faux.setResponses(Array.from({ length: 1000 }, () => route));

    return faux;
}

async function startSession(app: App, cwd: string, model = TEXT_MODEL): Promise<ConversationId> {
    app.config.lastModel ??= { ...model, thinkingLevel: "off" };
    const { id } = await app.commands.createSession(owner(app), { cwd });

    await app.commands.configure(id, owner(app), { model, thinkingLevel: "off" });

    return id;
}

type CapturedRequest = {
    messages: { role: string; content: unknown }[];
};

function makeSpyRemoteEnv(dir: string): { env: ExecutionEnv; writes: string[] } {
    mkdirSync(dir, { recursive: true });
    const inner = new NodeExecutionEnv({ cwd: dir });
    const writes: string[] = [];

    const env = new Proxy(inner, {
        get(target, prop, receiver) {
            if (
                prop === "writeFile" ||
                prop === "appendFile" ||
                prop === "createDir" ||
                prop === "renameFile" ||
                prop === "remove" ||
                prop === "exec"
            ) {
                return (...args: unknown[]) => {
                    writes.push(`${String(prop)}(${JSON.stringify(args[0])})`);

                    return (target[prop] as (...a: unknown[]) => unknown)(...args);
                };
            }

            const value = Reflect.get(target, prop, receiver);

            return typeof value === "function" ? value.bind(target) : value;
        },
    });

    return { env, writes };
}

async function startHttpServer(app: App) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        port,
        base: `http://127.0.0.1:${port}`,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
}

async function httpUpload(
    base: string,
    token: string,
    id: ConversationId,
    name: string,
    bytes: Buffer,
    contentType: string,
) {
    return fetch(`${base}/api/c/${id}/upload?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": contentType,
        },
        body: new Uint8Array(bytes),
    });
}

test("ssh:// model-only image upload and send (text+image, image-only, HEIC, GIF, WebP) delivers image content with zero server paths and zero remote writes", async () => {
    const captured: CapturedRequest[] = [];
    const app = await openApp(
        makeModels((request) => {
            captured.push(structuredClone(request as CapturedRequest));

            return fauxAssistantMessage([fauxText("I see the image.")]);
        }),
        mkdtempSync(join(root, "ssh-img-ok-")),
    );
    const remoteDir = join(root, "ssh-remote-ok");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
        describe: () => ({ platform: "linux", displayPath: "/srv/app" }),
    });
    const http = await startHttpServer(app);

    try {
        const id = await startSession(app, SSH_URI, VISION_MODEL);
        const user = owner(app);

        // 1. Upload PNG + send with user text.
        const upPng = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "shot.png",
            PNG,
            "image/png",
        );

        assert.equal(upPng.status, 200);
        const pngAttachment = (await upPng.json()) as Attachment;

        assert.equal(pngAttachment.name, "shot.png");
        assert.equal(pngAttachment.mime, "image/png");
        assert.equal(pngAttachment.size, PNG.length);

        const sub1 = await app.commands.submit(id, user, {
            text: "Inspect this screenshot",
            attachments: [pngAttachment],
            requestId: "ssh-text-img-1",
        });

        await (await app.harness.submission(sub1.submissionId, context))!.wait(context);

        const req1 = captured.at(-1)!;
        const lastUser1 = req1.messages.findLast((m) => m.role === "user")!;

        assert.ok(Array.isArray(lastUser1.content));
        const parts1 = lastUser1.content as {
            type: string;
            text?: string;
            mimeType?: string;
            data?: string;
        }[];

        assert.deepEqual(parts1, [
            { type: "text", text: "[ref: m1] Inspect this screenshot" },
            { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ]);

        // Assert zero server paths or local-file hints in the user message and zero upload paths anywhere in the request.
        const serializedReq1 = JSON.stringify(req1);
        const serializedUser1 = JSON.stringify(lastUser1);

        assert.ok(!serializedUser1.includes(app.dataDir), "user message must not leak dataDir");
        assert.ok(
            !serializedUser1.includes(app.canonicalDataDir),
            "user message must not leak canonicalDataDir",
        );
        assert.ok(
            !serializedReq1.includes(pngAttachment.path),
            "request must not leak upload file path",
        );
        assert.ok(
            !serializedReq1.includes(join("uploads", String(id))),
            "request must not leak uploads dir",
        );
        assert.ok(
            !serializedReq1.includes(ATTACHMENTS_HEADING.trim()),
            "request must not include local attachments heading",
        );
        assert.ok(
            !serializedReq1.includes("saved on the server"),
            "request must not include local-file hint",
        );

        // 2. Image-only send (empty text) with GIF and WebP.
        const upGif = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "a.gif",
            GIF,
            "image/gif",
        );
        const upWebp = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "b.webp",
            WEBP,
            "image/webp",
        );

        assert.equal(upGif.status, 200);
        assert.equal(upWebp.status, 200);
        const gifAttachment = (await upGif.json()) as Attachment;
        const webpAttachment = (await upWebp.json()) as Attachment;

        const sub2 = await app.commands.submit(id, user, {
            text: "",
            attachments: [gifAttachment, webpAttachment],
            requestId: "ssh-img-only-2",
        });

        await (await app.harness.submission(sub2.submissionId, context))!.wait(context);
        const req2 = captured.at(-1)!;
        const lastUser2 = req2.messages.findLast((m) => m.role === "user")!;

        assert.ok(Array.isArray(lastUser2.content));
        const parts2 = lastUser2.content as { type: string; mimeType?: string; data?: string }[];

        assert.equal(parts2.length, 2);
        assert.equal(parts2[0]!.type, "image");
        assert.equal(parts2[0]!.mimeType, "image/gif");
        assert.equal(parts2[1]!.type, "image");
        assert.equal(parts2[1]!.mimeType, "image/webp");
        assert.ok(!JSON.stringify(lastUser2).includes(app.dataDir));
        assert.ok(!JSON.stringify(req2).includes(gifAttachment.path));
        assert.ok(!JSON.stringify(req2).includes(webpAttachment.path));
        assert.ok(!JSON.stringify(req2).includes("saved on the server"));

        // 3. HEIC photo converted to JPEG for the model, with no server path.
        const upHeic = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "photo.heic",
            HEIC,
            "application/octet-stream",
        );

        assert.equal(upHeic.status, 200);
        const heicAttachment = (await upHeic.json()) as Attachment;

        assert.equal(heicAttachment.mime, "image/heic");
        const sub3 = await app.commands.submit(id, user, {
            text: "Check photo",
            attachments: [heicAttachment],
            requestId: "ssh-heic-3",
        });

        await (await app.harness.submission(sub3.submissionId, context))!.wait(context);
        const req3 = captured.at(-1)!;
        const lastUser3 = req3.messages.findLast((m) => m.role === "user")!;
        const parts3 = lastUser3.content as {
            type: string;
            text?: string;
            mimeType?: string;
            data?: string;
        }[];

        assert.equal(parts3.length, 2);
        assert.deepEqual(parts3[0], { type: "text", text: "[ref: m3] Check photo" });
        assert.equal(parts3[1]!.type, "image");
        assert.equal(parts3[1]!.mimeType, "image/jpeg");
        assert.equal(
            Buffer.from(parts3[1]!.data!, "base64").subarray(0, 3).toString("hex"),
            "ffd8ff",
        );
        assert.ok(!JSON.stringify(req3).includes(heicAttachment.path));

        // 4. Verify ZERO remote filesystem writes or exec calls happened, and remote directory is empty.
        assert.deepEqual(spy.writes, []);
        assert.deepEqual(readdirSync(remoteDir), []);

        // 5. Stored transcript entry image is served via /image/:entry/:index, while /file, /download, /view, /files, /changes stay 400.
        const entries = (await (await app.conversation(id)).entries({}, 32, undefined, context))
            .items;
        const uploadEntries = entries.filter((entry) => entry.kind === "pocket.upload-input");

        assert.equal(uploadEntries.length, 3);
        const firstEntryId = Number(uploadEntries.at(-1)!.id);
        const imgRes = await fetch(`${http.base}/api/c/${id}/image/${firstEntryId}/0`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });

        assert.equal(imgRes.status, 200);
        assert.equal(imgRes.headers.get("content-type"), "image/png");
        assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), PNG);

        for (const blockedUrl of [
            `${http.base}/api/c/${id}/file?path=${encodeURIComponent(pngAttachment.path)}`,
            `${http.base}/api/c/${id}/download?path=${encodeURIComponent(pngAttachment.path)}`,
            `${http.base}/api/c/${id}/view?path=${encodeURIComponent(pngAttachment.path)}`,
            `${http.base}/api/c/${id}/files`,
            `${http.base}/api/c/${id}/changes`,
            `${http.base}/api/c/${id}/branches`,
        ]) {
            const res = await fetch(blockedUrl, {
                headers: { authorization: `Bearer ${app.config.ownerToken}` },
            });

            assert.equal(res.status, 400, `${blockedUrl} must remain blocked`);
        }

        // 6. Projection entryText and Markdown export render cleanly without leaking paths.
        const imageOnlyEntry = uploadEntries.find(
            (entry) => userContent(entry.model?.[0]).text === "",
        )!;
        const projected = projectEntry(imageOnlyEntry)!;

        assert.equal(projected.kind, "user");
        assert.equal(entryText(projected), "(images)");
        const exported = await app.transcripts.exportMarkdown(id, user);

        assert.ok(!exported.markdown.includes(app.dataDir));
        assert.ok(!exported.markdown.includes(pngAttachment.path));
        assert.ok(exported.markdown.includes("_(2 images)_"));
    } finally {
        http.close();
        removeSsh();
        await app.close();
    }
});

test("text-only model, model change before send, non-image, unsupported format, invalid content, and size limits are refused clearly without fallback", async () => {
    const app = await openApp(makeModels(), mkdtempSync(join(root, "ssh-img-err-")));
    const remoteDir = join(root, "ssh-remote-err");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });
    const http = await startHttpServer(app);

    try {
        const id = await startSession(app, SSH_URI, TEXT_MODEL);
        const user = owner(app);

        // 1. Text-only model (faux-text): upload refused with 409.
        const textOnlyRes = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "shot.png",
            PNG,
            "image/png",
        );

        assert.equal(textOnlyRes.status, 409);
        assert.match(
            ((await textOnlyRes.json()) as { error: string }).error,
            /does not accept images/i,
        );

        // Switch to vision model for upload validation checks.
        await app.commands.configure(id, user, { model: VISION_MODEL });

        // 2. Non-image files and unsupported image formats -> 400.
        for (const [name, bytes, mime] of [
            ["notes.txt", Buffer.from("hello"), "text/plain"],
            ["doc.pdf", Buffer.from("%PDF-1.4"), "application/pdf"],
            ["icon.svg", SVG, "image/svg+xml"],
            ["bitmap.bmp", BMP, "image/bmp"],
            ["unknown.bin", Buffer.from([1, 2, 3]), "application/octet-stream"],
        ] as const) {
            const res = await httpUpload(http.base, app.config.ownerToken, id, name, bytes, mime);

            assert.equal(res.status, 400, `${name} (${mime}) should be 400`);
            assert.match(
                ((await res.json()) as { error: string }).error,
                /PNG, JPEG, GIF, WebP, or HEIC/i,
            );
        }

        // 3. Invalid image content disguised with supported image MIME -> 400.
        for (const [name, bytes, mime] of [
            ["empty.png", Buffer.alloc(0), "image/png"],
            ["fake.png", Buffer.from("not actually a png"), "image/png"],
            [
                "truncated.png",
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
                "image/png",
            ],
            ["bmp-as-png.png", BMP, "image/png"],
            ["svg-as-png.png", SVG, "image/png"],
            ["bad.heic", Buffer.from("....ftypheic not a photo at all"), "image/heic"],
        ] as const) {
            const res = await httpUpload(http.base, app.config.ownerToken, id, name, bytes, mime);

            assert.equal(res.status, 400, `invalid ${name} should be 400`);
        }

        // 4. Size limit > 5 MB via Content-Length header -> 413.
        const tooBigHeader = {
            app,
            user,
            url: new URL("http://example.invalid/?name=big.png"),
            request: Object.assign(Readable.from([PNG]), {
                method: "POST",
                headers: {
                    "content-type": "image/png",
                    "content-length": String(MAX_INLINE_IMAGE + 1),
                },
                complete: true,
            }),
        } as unknown as ApiRequest;

        await assert.rejects(
            conversationRoutes(tooBigHeader, id, ["c", String(id), "upload"]),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 413);
                assert.match(err.message ?? "", /5 MB/i);

                return true;
            },
        );

        // 5. Size limit > 5 MB streamed without Content-Length -> 413.
        const bigChunk = Buffer.alloc(1024 * 1024, 0x41);
        const streamedTooBig = {
            app,
            user,
            url: new URL("http://example.invalid/?name=streamed.png"),
            request: Object.assign(
                Readable.from([PNG, bigChunk, bigChunk, bigChunk, bigChunk, bigChunk]),
                {
                    method: "POST",
                    headers: { "content-type": "image/png" },
                    complete: true,
                },
            ),
        } as unknown as ApiRequest;

        await assert.rejects(conversationRoutes(streamedTooBig, id, ["c", String(id), "upload"]), {
            status: 413,
        });

        // No receipts, no published files, no staging files left from any rejected upload.
        assert.deepEqual(
            (await app.harness.snapshot(IssuedUploadsDoc, id, context))?.files ?? {},
            {},
        );
        assert.deepEqual(
            readdirSync(app.dataDir).filter((file) => file.startsWith(".upload-")),
            [],
        );

        // 6. Upload succeeds under vision model, then owner switches to text-only model before send -> submit refuses with 409, no fallback!
        const okUpload = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "shot.png",
            PNG,
            "image/png",
        );

        assert.equal(okUpload.status, 200);
        const attachment = (await okUpload.json()) as Attachment;

        await app.commands.configure(id, user, { model: TEXT_MODEL });
        await assert.rejects(
            app.commands.submit(id, user, {
                text: "Send after switching",
                attachments: [attachment],
                requestId: "switch-before-send",
            }),
            (error: unknown) => {
                const err = error as { status?: number; message?: string };

                assert.equal(err.status, 409);
                assert.match(err.message ?? "", /does not accept images/i);

                return true;
            },
        );
        // Nothing was admitted to the conversation.
        const entries = (await (await app.conversation(id)).entries({}, 32, undefined, context))
            .items;

        assert.equal(entries.filter((entry) => entry.kind === "pocket.upload-input").length, 0);
        assert.deepEqual(spy.writes, []);
    } finally {
        http.close();
        removeSsh();
        await app.close();
    }
});

test("receipt isolation, moved session, lost authority, owner vs other roles, local unchanged, and other workspace schemes remain isolated", async (t) => {
    const captured: CapturedRequest[] = [];
    const app = await openApp(
        makeModels((request) => {
            captured.push(structuredClone(request as CapturedRequest));

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        mkdtempSync(join(root, "ssh-img-auth-")),
    );
    const remoteDir = join(root, "ssh-remote-auth");
    let sshUnavailable: string | undefined;
    let removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => makeSpyRemoteEnv(remoteDir).env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
        unavailable: () => sshUnavailable,
    });
    const removeGondolin = app.registerWorkspaceProvider("gondolin", {
        env: () => makeSpyRemoteEnv(remoteDir).env,
        resolveCwd: async (cwd) => cwd,
    });
    const removeSandbox = app.registerWorkspaceProvider("sandbox", {
        env: () => makeSpyRemoteEnv(remoteDir).env,
        resolveCwd: async (cwd) => cwd,
    });
    const http = await startHttpServer(app);

    try {
        const user = owner(app);
        const sshId = await startSession(app, SSH_URI, VISION_MODEL);
        const sshId2 = await startSession(app, SSH_URI_2, VISION_MODEL);
        const localId = await startSession(app, work, VISION_MODEL);
        const gondolinId = await startSession(app, GONDOLIN_URI, VISION_MODEL);
        const sandboxId = await startSession(app, SANDBOX_URI, VISION_MODEL);

        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", [String(sshId)]);

        // 1. View capability `uploads` for owner vs guest/viewer/scoped and across workspace schemes.
        const checkUploadsField = async (id: ConversationId, actor: typeof user) => {
            const tab = fakeTab(id, actor);

            await app.attach(tab.client);

            try {
                await until(() => tab.last("view") !== undefined, "view");

                return tab.field("uploads");
            } finally {
                app.detach(tab.client);
            }
        };

        assert.equal(await checkUploadsField(sshId, user), "model-images");
        assert.equal(await checkUploadsField(sshId, guest.user), "none");
        assert.equal(await checkUploadsField(sshId, viewer.user), "none");
        assert.equal(await checkUploadsField(sshId, scoped.user), "none");
        assert.equal(await checkUploadsField(localId, user), "files");
        assert.equal(await checkUploadsField(localId, guest.user), "files");
        assert.equal(await checkUploadsField(localId, viewer.user), "none");
        assert.equal(await checkUploadsField(gondolinId, user), "none");
        assert.equal(await checkUploadsField(sandboxId, user), "none");

        // 2. Non-owner roles cannot upload to ssh:// (403).
        for (const actor of [guest, viewer, scoped]) {
            const res = await httpUpload(
                http.base,
                actor.token,
                sshId,
                "shot.png",
                PNG,
                "image/png",
            );

            assert.equal(res.status, 403, `${actor.user.name} must be refused upload on ssh://`);
        }

        // 3. Other workspace schemes do NOT silently gain model-image uploads (400).
        for (const otherId of [gondolinId, sandboxId]) {
            const res = await httpUpload(
                http.base,
                app.config.ownerToken,
                otherId,
                "shot.png",
                PNG,
                "image/png",
            );

            assert.equal(res.status, 400, `scheme for ${otherId} must refuse image upload`);
        }

        // 4. Another session's receipt (from local OR another ssh:// session) is refused (400).
        const localUp = await httpUpload(
            http.base,
            app.config.ownerToken,
            localId,
            "loc.png",
            PNG,
            "image/png",
        );
        const ssh2Up = await httpUpload(
            http.base,
            app.config.ownerToken,
            sshId2,
            "other.png",
            PNG,
            "image/png",
        );

        assert.equal(localUp.status, 200);
        assert.equal(ssh2Up.status, 200);
        const localAttachment = (await localUp.json()) as Attachment;
        const ssh2Attachment = (await ssh2Up.json()) as Attachment;

        for (const foreign of [localAttachment, ssh2Attachment]) {
            await assert.rejects(
                app.commands.submit(sshId, user, {
                    text: "foreign",
                    attachments: [foreign],
                    requestId: `foreign-${foreign.name}`,
                }),
                { status: 400 },
            );
        }

        // 5. Local behavior unchanged: non-image files, text-only model with image path line, vision model with heading + image.
        const localTxt = await httpUpload(
            http.base,
            app.config.ownerToken,
            localId,
            "notes.txt",
            Buffer.from("hello local"),
            "text/plain",
        );

        assert.equal(localTxt.status, 200);
        const localTxtAtt = (await localTxt.json()) as Attachment;

        await app.commands.configure(localId, user, { model: TEXT_MODEL });
        const localSubText = await app.commands.submit(localId, user, {
            text: "Local text-only",
            attachments: [localTxtAtt, localAttachment],
            requestId: "local-text-only",
        });

        await (await app.harness.submission(localSubText.submissionId, context))!.wait(context);
        const localReq = captured.at(-1)!;
        const localMsg = JSON.stringify(localReq.messages.findLast((m) => m.role === "user"));

        assert.ok(localMsg.includes(ATTACHMENTS_HEADING.trim()));
        assert.ok(localMsg.includes(localTxtAtt.path));
        assert.ok(localMsg.includes(localAttachment.path));

        // 6. Mid-upload changes on ssh://: moved session, unavailable machine, model switched to text-only, lost steering authority.
        for (const scenario of [
            "moved-workspace",
            "moved-scheme",
            "unavailable",
            "model-text-only",
            "lost-authority",
        ] as const) {
            const raceId = await startSession(app, SSH_URI, VISION_MODEL);
            let allowSteer = true;

            if (scenario === "lost-authority") {
                removeSsh();
                removeSsh = app.registerWorkspaceProvider("ssh", {
                    env: () => makeSpyRemoteEnv(remoteDir).env,
                    resolveCwd: async (cwd) => cwd,
                    maySteer: () => allowSteer,
                    unavailable: () => sshUnavailable,
                });
            }

            const body = async function* () {
                yield PNG.subarray(0, 16);

                if (scenario === "moved-workspace") {
                    await (await app.conversation(raceId)).configure({ cwd: SSH_URI_2 }, context);
                } else if (scenario === "moved-scheme") {
                    await (
                        await app.conversation(raceId)
                    ).configure({ cwd: "sample://moved" }, context);
                } else if (scenario === "unavailable") {
                    sshUnavailable = "Remote machine was removed.";
                } else if (scenario === "model-text-only") {
                    await (
                        await app.conversation(raceId)
                    ).configure({ model: TEXT_MODEL }, context);
                } else {
                    allowSteer = false;
                }

                yield PNG.subarray(16);
            };

            const api = {
                app,
                user,
                url: new URL("http://example.invalid/?name=race.png"),
                request: Object.assign(Readable.from(body()), {
                    method: "POST",
                    headers: { "content-type": "image/png" },
                    complete: true,
                }),
            } as unknown as ApiRequest;

            const expectedStatus =
                scenario === "moved-scheme" ? 400 : scenario === "lost-authority" ? 403 : 409;

            await assert.rejects(conversationRoutes(api, raceId, ["c", String(raceId), "upload"]), {
                status: expectedStatus,
            });
            assert.deepEqual(
                (await app.harness.snapshot(IssuedUploadsDoc, raceId, context))?.files ?? {},
                {},
                `${scenario} must not leave a receipt`,
            );
            assert.deepEqual(
                readdirSync(app.dataDir).filter((file) => file.startsWith(".upload-")),
                [],
                `${scenario} must not leave staging files`,
            );

            // Restore state for next iteration.
            sshUnavailable = undefined;

            if (scenario === "lost-authority") {
                removeSsh();
                removeSsh = app.registerWorkspaceProvider("ssh", {
                    env: () => makeSpyRemoteEnv(remoteDir).env,
                    resolveCwd: async (cwd) => cwd,
                    maySteer: (_cwd, actor) => actor.role === "owner",
                    unavailable: () => sshUnavailable,
                });
            }
        }

        // 7. Unavailable ssh:// workspace (provider turned off): upload returns 409 and view.uploads is "none".
        removeSsh();
        assert.equal(await checkUploadsField(sshId, user), "none");
        const offRes = await httpUpload(
            http.base,
            app.config.ownerToken,
            sshId,
            "off.png",
            PNG,
            "image/png",
        );

        assert.equal(offRes.status, 409);

        // Silence unused mock test context lint.
        assert.ok(t);
    } finally {
        http.close();
        removeSsh();
        removeGondolin();
        removeSandbox();
        await app.close();
    }
});

test("queued edit, held edit/send, tamper rejection, fork, and resend preserve invariants with no path leakage or invented grants", async () => {
    const captured: CapturedRequest[] = [];
    const app = await openApp(
        makeModels((request) => {
            captured.push(structuredClone(request as CapturedRequest));
            const asked = lastText(request as never).text;

            return fauxAssistantMessage([
                fauxText(asked.includes("keep busy") ? "word ".repeat(8000) : "Answered."),
            ]);
        }),
        mkdtempSync(join(root, "ssh-img-queue-")),
    );
    const remoteDir = join(root, "ssh-remote-queue");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });
    const http = await startHttpServer(app);

    try {
        const id = await startSession(app, SSH_URI, VISION_MODEL);
        const user = owner(app);

        const uploadPng = async (name: string, bytes: Buffer = PNG) => {
            const res = await httpUpload(
                http.base,
                app.config.ownerToken,
                id,
                name,
                bytes,
                "image/png",
            );

            assert.equal(res.status, 200);

            return (await res.json()) as Attachment;
        };

        const img1 = await uploadPng("one.png", PNG);
        const img2 = await uploadPng("two.png", BLUE_PNG);
        const imgTampered = await uploadPng("tampered.png", PNG);
        const imgMissing = await uploadPng("missing.png", PNG);

        // Start a busy run so follow-up messages queue in InboxDoc.
        await app.commands.submit(id, user, { text: "keep busy", requestId: "busy-1" });
        await until(() => app.isBusy(id), "busy run");

        const queuedTextImg = await app.commands.submit(id, user, {
            text: "Look at this queued image",
            attachments: [img1],
            mode: "followUp",
            requestId: "q-text-img",
        });
        const queuedImgOnly = await app.commands.submit(id, user, {
            text: "",
            attachments: [img2],
            mode: "followUp",
            requestId: "q-img-only",
        });
        const queuedTampered = await app.commands.submit(id, user, {
            text: "Tampered image",
            attachments: [imgTampered],
            mode: "followUp",
            requestId: "q-tampered",
        });
        const queuedMissing = await app.commands.submit(id, user, {
            text: "Missing image",
            attachments: [imgMissing],
            mode: "followUp",
            requestId: "q-missing",
        });

        // 1. Valid editQueued restores clean original text (and empty string for image-only) + verified attachments, no path leakage.
        const restored1 = await app.commands.editQueued(
            id,
            user,
            Number(queuedTextImg.submissionId),
        );

        assert.deepEqual(restored1, { text: "Look at this queued image", attachments: [img1] });

        // 2. Tampering on disk or deleting file rejects editQueued with 409 and preserves queued input.
        writeFileSync(imgTampered.path, Buffer.alloc(PNG.length));
        unlinkSync(imgMissing.path);

        await assert.rejects(
            app.commands.editQueued(id, user, Number(queuedTampered.submissionId)),
            { status: 409 },
        );
        await assert.rejects(
            app.commands.editQueued(id, user, Number(queuedMissing.submissionId)),
            { status: 409 },
        );

        // Inject an unverified extra image into queuedImgOnly's InboxDoc entry -> editQueued rejects with 409.
        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(InboxDoc, id)).items.find(
                (each) => each.id === queuedImgOnly.submissionId,
            )!;

            assert.ok(item.mode !== "write" && Array.isArray(item.content));
            item.content.push({
                type: "image",
                mimeType: "image/png",
                data: PNG.toString("base64"),
            });
        }, context);
        await assert.rejects(
            app.commands.editQueued(id, user, Number(queuedImgOnly.submissionId)),
            { status: 409 },
        );

        // Restore original content on queuedImgOnly and put img1 back in queue so Stop holds them.
        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(InboxDoc, id)).items.find(
                (each) => each.id === queuedImgOnly.submissionId,
            )!;

            assert.ok(item.mode !== "write" && Array.isArray(item.content));
            item.content.pop();
        }, context);

        await app.commands.abort(id, user);
        await until(() => !app.isBusy(id), "run stopped");

        const heldItems = (await app.harness.snapshot(HeldDoc, id, context))!.items;
        const heldImgOnly = heldItems.find(
            (each) => each.key === String(queuedImgOnly.submissionId),
        )!;
        const heldTampered = heldItems.find(
            (each) => each.key === String(queuedTampered.submissionId),
        )!;

        // 3. editHeld rejects tampered item (409) and preserves it; editHeld restores valid image-only item cleanly.
        await assert.rejects(app.commands.editHeld(id, user, heldTampered.key), { status: 409 });
        const restoredHeld = await app.commands.editHeld(id, user, heldImgOnly.key);

        assert.deepEqual(restoredHeld, { text: "", attachments: [img2] });

        // 4. sendHeld refuses with 409 if model switched to text-only.
        await app.commands.configure(id, user, { model: TEXT_MODEL });
        await assert.rejects(app.commands.sendHeld(id, user), { status: 409 });

        // Drop remaining tampered/missing held items and switch back to vision model.
        for (const item of (await app.harness.snapshot(HeldDoc, id, context))!.items) {
            await app.commands.dropHeld(id, user, item.key);
        }

        await app.commands.configure(id, user, { model: VISION_MODEL });

        // 5. Send a fresh message with img1 and an image-only message with img2, then fork and resend.
        const sentText = await app.commands.submit(id, user, {
            text: "Original SSH prompt",
            attachments: [img1],
            requestId: "ssh-sent-text",
        });

        await (await app.harness.submission(sentText.submissionId, context))!.wait(context);
        const sentOnly = await app.commands.submit(id, user, {
            text: "",
            attachments: [img2],
            requestId: "ssh-sent-only",
        });

        await (await app.harness.submission(sentOnly.submissionId, context))!.wait(context);

        const entries = (await (await app.conversation(id)).entries({}, 32, undefined, context))
            .items;
        const textEntry = entries.find(
            (entry) =>
                entry.kind === "pocket.upload-input" &&
                stripUserPrefixes(userContent(entry.model?.[0]).text, {
                    stamp: readInputStamp(entry),
                }) === "Original SSH prompt",
        )!;
        const onlyEntry = entries.find(
            (entry) =>
                entry.kind === "pocket.upload-input" &&
                stripUserPrefixes(userContent(entry.model?.[0]).text, {
                    stamp: readInputStamp(entry),
                }) === "",
        )!;
        const latestAnswer = entries.find((entry) => entry.kind === "pi.assistant")!;

        // 6. Fork of ssh:// session gets NO invented raw-file upload grant.
        const forked = await app.commands.fork(id, user, { entryId: Number(latestAnswer.id) });

        assert.deepEqual(app.sessionMeta(forked.id)?.inheritedUploads ?? [], []);
        assert.deepEqual(app.sessionMeta(forked.id)?.inheritedUploadContent ?? {}, {});

        // 7. Resend to text-only model is refused with 409.
        await assert.rejects(
            app.commands.resend(id, user, {
                entryId: Number(textEntry.id),
                model: TEXT_MODEL,
            }),
            { status: 409 },
        );

        // 8. Resend edited text+image and image-only to vision model succeeds with exact images, no server paths, and no invented grants.
        const resentText = await app.commands.resend(id, user, {
            entryId: Number(textEntry.id),
            text: "Edited SSH prompt",
        });
        const resentOnly = await app.commands.resend(id, user, {
            entryId: Number(onlyEntry.id),
        });

        for (const branch of [resentText, resentOnly]) {
            assert.deepEqual(app.sessionMeta(branch.id)?.inheritedUploads ?? [], []);
            assert.deepEqual(app.sessionMeta(branch.id)?.inheritedUploadContent ?? {}, {});
        }

        const waitUserEntry = async (branchId: ConversationId) => {
            let found: ReturnType<typeof userContent> | undefined;

            await until(async () => {
                const items = (
                    await (await app.conversation(branchId)).entries({}, 32, undefined, context)
                ).items;
                const lastUser = items.find((entry) => isUserEntryKind(entry.kind));

                if (lastUser) {
                    const content = userContent(lastUser.model?.[0]);

                    found = {
                        ...content,
                        text: stripUserPrefixes(content.text, { stamp: readInputStamp(lastUser) }),
                    };

                    return true;
                }

                return false;
            }, `resend entry in ${branchId}`);

            return found!;
        };

        const resentTextContent = await waitUserEntry(resentText.id);

        assert.equal(resentTextContent.text, "Edited SSH prompt");
        assert.deepEqual(resentTextContent.images, [
            { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ]);

        const resentOnlyContent = await waitUserEntry(resentOnly.id);

        assert.equal(resentOnlyContent.text, "");
        assert.deepEqual(resentOnlyContent.images, [
            { type: "image", mimeType: "image/png", data: BLUE_PNG.toString("base64") },
        ]);
        assert.deepEqual(spy.writes, []);
    } finally {
        http.close();
        removeSsh();
        await app.close();
    }
});

test("staged upload validation bounds waiting work (503 on saturation), defers byte loads, and never starves model sends", async () => {
    const app = await openApp(makeModels(), mkdtempSync(join(root, "ssh-img-sat-")));
    const remoteDir = join(root, "ssh-remote-sat");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });

    try {
        const id = await startSession(app, SSH_URI, VISION_MODEL);
        const user = owner(app);
        const firstGate = Promise.withResolvers<void>();
        const restGate = Promise.withResolvers<void>();
        let loaded = 0;
        const order: string[] = [];
        const pending: Promise<unknown>[] = [];

        try {
            // Saturate both running slots (AT_ONCE = 2) and all 24 waiting slots (AHEAD = 24).
            for (let i = 0; i < 26; i++) {
                const gate = i === 0 ? firstGate.promise : restGate.promise;

                pending.push(
                    prepareValidatedModelImage(
                        async (use) => {
                            loaded += 1;
                            await gate;
                            order.push(`upload-${i}`);

                            return use(PNG);
                        },
                        "image/png",
                        PNG.length,
                    ),
                );
            }

            // Only the 2 active conversion slots invoked their byte reader; the 24 waiting uploads kept 0 bytes loaded.
            assert.deepEqual(imageWork(), { running: 2, waiting: 24 });
            assert.equal(loaded, 2);

            // An HTTP upload arriving while saturated is rejected cleanly with 503 and leaves no published file, receipt, or staging file.
            const saturatedApi = {
                app,
                user,
                url: new URL("http://example.invalid/?name=overflow.png"),
                request: Object.assign(Readable.from([PNG]), {
                    method: "POST",
                    headers: { "content-type": "image/png" },
                    complete: true,
                }),
            } as unknown as ApiRequest;

            await assert.rejects(
                conversationRoutes(saturatedApi, id, ["c", String(id), "upload"]),
                {
                    status: 503,
                },
            );
            assert.deepEqual(
                (await app.harness.snapshot(IssuedUploadsDoc, id, context))?.files ?? {},
                {},
            );
            assert.deepEqual(readdirSync(app.workspace.uploadDirectory(id)), []);
            assert.deepEqual(
                readdirSync(app.dataDir).filter((file) => file.startsWith(".upload-")),
                [],
            );

            // A model send (issuedModelImage) jumps ahead of the 24 waiting upload validations when one slot opens.
            const sendFile = join(mkdtempSync(join(root, "send-prio-")), "send.png");

            writeFileSync(sendFile, BLUE_PNG);
            const sendPromise = issuedModelImage({
                path: sendFile,
                mime: "image/png",
                content: {
                    size: BLUE_PNG.length,
                    sha256: createHash("sha256").update(BLUE_PNG).digest("hex"),
                },
            }).then((made) => {
                order.push("send");

                return made;
            });

            firstGate.resolve();
            const sentImage = await sendPromise;

            assert.equal(sentImage.image.data, BLUE_PNG.toString("base64"));
            assert.equal(order[0], "upload-0");
            assert.equal(
                order[1],
                "send",
                "model send must run ahead of queued upload validations",
            );
            assert.ok(loaded <= 3, "only the slot released after send may start a queued upload");

            restGate.resolve();
            await Promise.all(pending);
            assert.equal(loaded, 26);
            assert.deepEqual(imageWork(), { running: 0, waiting: 0 });
        } finally {
            firstGate.resolve();
            restGate.resolve();
            await Promise.allSettled(pending);
        }
    } finally {
        removeSsh();
        await app.close();
    }
});

test("in-flight ssh:// submit binds to the original SSH cwd and refuses if moved before admission", async () => {
    const app = await openApp(makeModels(), mkdtempSync(join(root, "ssh-img-bind-")));
    const remoteDir = join(root, "ssh-remote-bind");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });
    const http = await startHttpServer(app);

    try {
        const id = await startSession(app, SSH_URI, VISION_MODEL);
        const user = owner(app);
        const up = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "bound.png",
            PNG,
            "image/png",
        );

        assert.equal(up.status, 200);
        const attachment = (await up.json()) as Attachment;

        // Simulate the session moving to another ssh:// workspace between submit preparation and admission.
        await assert.rejects(
            app.commands.submit(
                id,
                user,
                {
                    text: "Check bound workspace",
                    attachments: [attachment],
                    requestId: "bound-cwd-race",
                },
                undefined,
                {
                    async beforeSubmit() {
                        await (await app.conversation(id)).configure({ cwd: SSH_URI_2 }, context);

                        return { user, context };
                    },
                    afterSubmit() {},
                },
            ),
            { status: 409 },
        );

        const entries = (await (await app.conversation(id)).entries({}, 32, undefined, context))
            .items;

        assert.equal(entries.filter((entry) => entry.kind === "pocket.upload-input").length, 0);
        assert.deepEqual(spy.writes, []);
    } finally {
        http.close();
        removeSsh();
        await app.close();
    }
});

test("resending a model-only ssh:// message preserves literal attachment-heading text without inventing a file list", async () => {
    const app = await openApp(makeModels(), mkdtempSync(join(root, "ssh-img-literal-")));
    const remoteDir = join(root, "ssh-remote-literal");
    const spy = makeSpyRemoteEnv(remoteDir);
    const removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => spy.env,
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
    });
    const http = await startHttpServer(app);

    try {
        const id = await startSession(app, SSH_URI, VISION_MODEL);
        const user = owner(app);
        const up = await httpUpload(
            http.base,
            app.config.ownerToken,
            id,
            "literal.png",
            PNG,
            "image/png",
        );

        assert.equal(up.status, 200);
        const attachment = (await up.json()) as Attachment;
        const literal = `Why did this marker show up?${ATTACHMENTS_HEADING}- /fake/server/path.txt (fake.txt, text/plain, 5 bytes)`;

        const submitted = await app.commands.submit(id, user, {
            text: literal,
            attachments: [attachment],
            requestId: "ssh-literal-heading",
        });

        await (await app.harness.submission(submitted.submissionId, context))!.wait(context);
        const entries = (await (await app.conversation(id)).entries({}, 32, undefined, context))
            .items;
        const input = entries.find((entry) => entry.kind === "pocket.upload-input")!;

        const waitUser = async (branchId: ConversationId) => {
            let found: ReturnType<typeof userContent> | undefined;

            await until(async () => {
                const items = (
                    await (await app.conversation(branchId)).entries({}, 32, undefined, context)
                ).items;
                const foundEntry = items.find((entry) => isUserEntryKind(entry.kind));

                if (foundEntry) {
                    const content = userContent(foundEntry.model?.[0]);

                    found = {
                        ...content,
                        text: stripUserPrefixes(content.text, {
                            stamp: readInputStamp(foundEntry),
                        }),
                    };

                    return true;
                }

                return false;
            }, `resend user entry in ${branchId}`);

            return found!;
        };

        // 1. Unedited retry round-trips the literal marker text verbatim with the image and no invented upload grants.
        const retried = await app.commands.resend(id, user, { entryId: Number(input.id) });
        const retriedContent = await waitUser(retried.id);

        assert.equal(retriedContent.text, literal);
        assert.deepEqual(retriedContent.images, [
            { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ]);
        assert.deepEqual(app.sessionMeta(retried.id)?.inheritedUploads ?? [], []);

        // 2. Edited resend replaces the entire literal text without re-appending the fake file list.
        const edited = await app.commands.resend(id, user, {
            entryId: Number(input.id),
            text: "Updated prompt without marker",
        });
        const editedContent = await waitUser(edited.id);

        assert.equal(editedContent.text, "Updated prompt without marker");
        assert.deepEqual(editedContent.images, [
            { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ]);
        assert.deepEqual(app.sessionMeta(edited.id)?.inheritedUploads ?? [], []);
        assert.deepEqual(spy.writes, []);
    } finally {
        http.close();
        removeSsh();
        await app.close();
    }
});
