// End-to-end tests of the server core with a scripted model: no network, no API keys, no Pi config.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    modelTexts,
    openApp,
    owner as ownerOf,
    root,
    say as sayTo,
    scriptedModel,
    newSession as startSession,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { withAbortSignal } from "@earendil-works/chord/context";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { after, before, mock, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc, LiveDoc, type Storage } from "@earendil-works/pi-durable";
import type { Attachment } from "../src/server/commands.ts";
import { HeldDoc, InterruptsDoc, TurnsDoc } from "../src/server/docs.ts";
import type { Interrupt } from "../src/server/resend.ts";
import createArtifacts from "../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../src/server/host.ts";
import { issueUpload } from "../src/server/upload-references.ts";

/** The provider session id each request carried, with the message it answered. */
const requests: { sessionId: string | undefined; text: string }[] = [];

/** One scripted model for every conversation, answering by the last message, like a tiny real model. */
const route: FauxResponseStep = (context, options) => {
    const { role, text } = lastText(context as never);

    requests.push({ sessionId: (options as { sessionId?: string } | undefined)?.sessionId, text });
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.includes("make an artifact")) {
        return call("artifact", { id: "Demo Page", title: "Demo", content: "<h1>one</h1>" });
    }

    if (text.includes("write a markdown artifact")) {
        return call("artifact", {
            id: "notes",
            title: "Notes",
            type: "markdown",
            content: "# Notes\n\nSome **text**.",
        });
    }

    if (text.includes("fix the artifact")) {
        return call("artifact", {
            id: "demo-page",
            title: "Demo",
            edits: [{ oldText: "one", newText: "two" }],
        });
    }

    if (text.includes("start a helper")) {
        return call("subagent", { action: "spawn", name: "helper", message: "say hi please" });
    }

    if (text.includes("run a script")) {
        return call("codemode", {
            code: 'for (const body of ["<p>one</p>", "<p>two</p>"]) await tools.artifact({ id: "notes", title: "Notes", content: body });\nreturn await tools.read({ path: "hello.txt" });',
        });
    }

    if (text.startsWith("read the image ")) {
        return call("read", { path: text.slice("read the image ".length) });
    }

    if (text.includes("say hi please")) {
        return fauxAssistantMessage([fauxText("hi from helper")]);
    }

    // A long thought and a large file: what a view's first part leaves out.
    if (text.includes("think and write a big file")) {
        return fauxAssistantMessage(
            [
                fauxThinking("pondering ".repeat(200)),
                fauxToolCall("write", { path: "big.txt", content: "line\n".repeat(400) }),
            ],
            { stopReason: "toolUse" },
        );
    }

    // About 5 s of streaming at the scripted model's 2000 tokens a second.
    if (text.includes("stream a long answer")) {
        return fauxAssistantMessage([fauxText("word ".repeat(8000))]);
    }

    if (text.startsWith("[subagent helper answered")) {
        return fauxAssistantMessage([fauxText("noted")]);
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const faux = scriptedModel(route);

let app: App;
const open = () => openApp(faux);
const owner = () => ownerOf(app);
const newSession = () => startSession(app);
const say = (id: ConversationId, text: string, attachments?: Attachment[]) =>
    sayTo(app, id, text, attachments);

before(async () => {
    app = await open();
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("the artifact tool publishes versions, edits the latest, and serves the body", async () => {
    const id = await newSession();

    await say(id, "please make an artifact");
    const first = await app.artifactBody(id, "demo-page", undefined);

    assert.equal(first.version, 1);
    assert.equal(first.content, "<h1>one</h1>");
    await say(id, "now fix the artifact");
    const second = await app.artifactBody(id, "demo-page", undefined);

    assert.equal(second.version, 2);
    assert.equal(second.content, "<h1>two</h1>");
    assert.equal((await app.artifactBody(id, "demo-page", 1)).content, "<h1>one</h1>");
});

/** Real document commits, with a fixed tool-call identity so the test can replay the same call. */
async function artifactCall() {
    const id = await newSession();
    const tool = createArtifacts({} as PocketHost).tools![0]!;
    const api = {
        conversationId: id,
        taskId: 987_654,
        callId: "publish-file",
        agent: async () => ({ cwd: work }),
        snapshot: app.harness.snapshot.bind(app.harness),
        commit: app.harness.commit.bind(app.harness),
    };
    const publish = (args: Record<string, unknown>) =>
        tool.execute(
            { id: "from-file", title: "From file", ...args } as never,
            api as never,
            context,
        );

    return { id, api, publish };
}

test("artifact paths snapshot UTF-8 bytes and replay without rereading the source", async () => {
    const { id, api, publish } = await artifactCall();
    const path = join(work, "artifact-source.md");
    const content = "# Café\n";

    writeFileSync(path, content);
    await publish({ path: "artifact-source.md" });
    writeFileSync(path, "changed");
    await publish({ path: "artifact-source.md" });
    unlinkSync(path);
    await publish({ path: "artifact-source.md" });
    const first = await app.artifactBody(id, "from-file", 1);

    assert.equal(first.content, content);
    assert.equal(first.meta.type, "markdown");
    assert.equal(first.meta.versions.length, 1);
    assert.equal(first.meta.versions[0]!.size, Buffer.byteLength(content));
    api.callId = "publish-next";
    const next = join(work, "artifact-next.html");

    writeFileSync(next, "# Next");
    await assert.rejects(publish({ path: next, type: "html" }), /cannot change/);
    await publish({ path: next });
    const latest = await app.artifactBody(id, "from-file", undefined);

    assert.equal(latest.version, 2);
    assert.equal(latest.meta.type, "markdown");
    assert.equal((await app.artifactBody(id, "from-file", 1)).content, content);
});

test("artifact paths reject oversized and nonregular files instead of publishing a partial body", async () => {
    const { id, publish } = await artifactCall();
    const path = join(work, "artifact-large.html");

    writeFileSync(path, Buffer.alloc(2_000_001, 120));
    await assert.rejects(publish({ path }), /limited to 2000000 bytes/);
    writeFileSync(path, Buffer.from([0xc3, 0x28]));
    await assert.rejects(publish({ path }), /UTF-8 text/);
    await assert.rejects(publish({ path: work, type: "html" }), /regular file/);
    await assert.rejects(app.artifactBody(id, "from-file", undefined), /No such artifact/);
});

test("the page that runs a reply's HTML is for people signed in, sandboxed, and runs only what the app sends it", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/a/frame`;

    try {
        assert.equal((await fetch(url)).status, 401);
        const response = await fetch(url, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });
        const body = await response.text();

        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
        // An opaque origin even when opened in a tab of its own: no cookies, no app.
        assert.match(
            response.headers.get("content-security-policy") ?? "",
            /^sandbox allow-scripts /,
        );
        assert.doesNotMatch(
            response.headers.get("content-security-policy") ?? "",
            /allow-same-origin/,
        );
        assert.ok(body.includes('self.origin !== "null"'), "it runs nothing outside a sandbox");
        assert.ok(
            body.includes("event.source !== bridge.realParent"),
            "it takes HTML from its parent only",
        );
        assert.ok(
            body.includes("event.origin !== location.origin"),
            "a parent at the app's address",
        );
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test("a Markdown artifact's viewer colors cannot inject anything into its page", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const id = await newSession();

    await say(id, "please write a markdown artifact");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const page = async (artifact: string, query = "") => {
        const response = await fetch(
            `http://127.0.0.1:${port}/a/${id}/${artifact}/latest${query}`,
            {
                headers: { authorization: `Bearer ${app.config.ownerToken}` },
            },
        );

        assert.equal(response.status, 200);

        return response.text();
    };

    const style = (body: string) => /<style>(.*)<\/style>/s.exec(body)?.[1] ?? "";

    try {
        const plain = style(await page("notes"));

        // Only hex colors get in; without a good background and foreground, the page keeps the browser's look.
        const tricked = await page(
            "notes",
            `?mode=light&bg=${encodeURIComponent("fff}body{display:none")}&fg=${encodeURIComponent("</style><script>alert(1)</script>")}`,
        );

        assert.equal(style(tricked), plain);
        assert.doesNotMatch(tricked, /display:none|alert\(1\)/);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test("each conversation sends its own provider session id, the same on every request and after a reopen", async () => {
    const first = await newSession();
    const second = await newSession();
    const sent = (text: string) => requests.findLast((request) => request.text === text)?.sessionId;

    await say(first, "session id one");
    await say(first, "session id two");
    await say(second, "session id three");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    assert.match(sent("session id one") ?? "", uuid, "OpenCode refuses requests without one");
    assert.equal(sent("session id two"), sent("session id one"));
    assert.notEqual(sent("session id three"), sent("session id one"));
    await app.close();
    app = await open();
    await say(first, "session id four");
    assert.equal(sent("session id four"), sent("session id one"));
});

test("a sign-in that needs this installation's id gets Pi's, the same every time", async () => {
    const calls: unknown[][] = [];
    const login = app.models.login;

    app.models.login = (async (...args: unknown[]) => {
        calls.push(args);

        return {} as never;
    }) as typeof login;

    try {
        app.providers.startLogin(owner(), "openai-chatgpt", "oauth");
        app.providers.startLogin(owner(), "openai-chatgpt", "oauth");
        await until(() => calls.length === 2, "both sign-ins to start");
        const ids = calls.map((args) =>
            (args[3] as { getDeviceId?: () => string } | undefined)?.getDeviceId?.(),
        );

        assert.match(
            ids[0] ?? "",
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.equal(ids[1], ids[0]);
        const { readFileSync } = await import("node:fs");

        assert.equal(
            JSON.parse(
                readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), "utf8"),
            ).deviceId,
            ids[0],
            "kept in Pi's settings",
        );
    } finally {
        app.models.login = login;
    }
});

test("a script's nested calls each do their own work", async () => {
    writeFileSync(join(work, "hello.txt"), "hello from a file\n");
    const id = await newSession();

    await say(id, "please run a script");
    assert.equal((await app.artifactBody(id, "notes", 1)).content, "<p>one</p>");
    assert.equal(
        (await app.artifactBody(id, "notes", undefined)).version,
        2,
        "the second nested artifact call made its own version",
    );
});

test("a pasted image is stored with its message and read back", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
    );
    const path = join(app.workspace.uploadDirectory(id), "dot.png");
    const file = { path, name: "dot.png", mime: "image/png", size: png.length };

    writeFileSync(path, png);
    await issueUpload(app, id, file);
    await say(id, "look at this", [file]);
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const conversation = (await app.harness.conversation(id, BACKGROUND_CONTEXT))!;
    const entries = await conversation.entries({}, 256, undefined, BACKGROUND_CONTEXT);
    const user = entries.items.find((entry) => entry.kind === "pocket.upload-input")!;
    const image = await app.transcripts.entryImage(id, user.id as unknown as number, 0);

    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(image?.data, png);
    assert.equal(
        await app.transcripts.entryImage(
            (Number(id) + 1000) as unknown as ConversationId,
            user.id as unknown as number,
            0,
        ),
        undefined,
    );
});

/** A grey PNG, `width` by `height`. */
function greyPng(width: number, height: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const frame = Buffer.alloc(8);

        frame.writeUInt32BE(data.length, 0);
        frame.writeUInt32BE(crc32(body), 4);

        return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
    };

    const header = Buffer.alloc(13);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 2], 8);
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);

    return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

test("a big pasted image goes to the model at most 2000 pixels a side", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const png = greyPng(10, 3000);
    const path = join(app.workspace.uploadDirectory(id), "tall.png");
    const file = { path, name: "tall.png", mime: "image/png", size: png.length };

    writeFileSync(path, png);
    await issueUpload(app, id, file);
    await say(id, "how tall?", [file]);
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const conversation = (await app.harness.conversation(id, BACKGROUND_CONTEXT))!;
    const entries = await conversation.entries({}, 256, undefined, BACKGROUND_CONTEXT);
    const user = entries.items.find((entry) => entry.kind === "pocket.upload-input")!;
    const image = (await app.transcripts.entryImage(id, user.id as unknown as number, 0))!;

    // Pi 1.5 sends the smaller of PNG and JPEG.
    assert.ok(["image/png", "image/jpeg"].includes(image.mimeType));
    assert.equal(heightOf(image.data), 2000, "its height, from the image's header");
});

test("read shrinks an image larger than 2000 pixels a side, not refuses it", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const path = join(work, "wide-screenshot.png");

    writeFileSync(path, greyPng(1198, 2626));
    await say(id, `read the image ${path}`);
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const conversation = (await app.harness.conversation(id, BACKGROUND_CONTEXT))!;
    const { messages } = await conversation.context(BACKGROUND_CONTEXT);
    const result = messages.findLast((message) => message.role === "toolResult")!;
    const parts = result.content as { type: string; text?: string; data?: string }[];
    const image = parts.find((part) => part.type === "image");

    assert.ok(image, `an image, not ${JSON.stringify(parts.map((part) => part.text))}`);
    assert.equal(heightOf(Buffer.from(image.data!, "base64")), 2000);
});

/** An image's height in pixels: from a PNG's header, or a JPEG's first frame header. */
function heightOf(bytes: Buffer): number {
    if (bytes.readUInt32BE(0) === 0x89504e47) {
        return bytes.readUInt32BE(20);
    }

    for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
        const marker = bytes[at + 1]!;

        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return bytes.readUInt16BE(at + 5);
        }
    }

    throw new Error("no image header");
}

test("a HEIC attachment reaches the model as a JPEG, and its line says so", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const heic = readFileSync(new URL("./fixtures/photo.heic", import.meta.url));
    const path = join(app.workspace.uploadDirectory(id), "photo.heic");
    const file = { path, name: "photo.heic", mime: "image/heic", size: heic.length };

    writeFileSync(path, heic);
    await issueUpload(app, id, file);
    await say(id, "look", [file]);
    const history = await app.transcripts.history(id, Number.MAX_SAFE_INTEGER);
    const user = history.findLast((entry) => entry.kind === "user")!;
    const image = (await app.transcripts.entryImage(id, user.id, 0))!;

    assert.match(user.text, /bytes\) \[Image: shown to you as JPEG\.\]$/);
    assert.equal(image.mimeType, "image/jpeg");
    assert.deepEqual(readFileSync(path), heic, "the original stays in uploads");
});

test("long polling delivers the stream's events, resends until acknowledged, and waits for new ones", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    type Poll = {
        session: string;
        events: { seq: number; event: string; data: Record<string, unknown> }[];
    };
    const poll = async (query: string): Promise<Poll> =>
        (
            await fetch(`http://127.0.0.1:${port}/api/poll?${query}`, {
                headers: { authorization: `Bearer ${app.config.ownerToken}` },
            })
        ).json() as Promise<Poll>;

    try {
        const id = await newSession();
        const first = await poll(`tab=t1&c=${id}`);

        assert.deepEqual(
            first.events.slice(0, 2).map((each) => each.event),
            ["hello", "sessions"],
        );
        assert.ok(first.events.some((each) => each.event === "view" && each.data.full === true));
        // Without an acknowledgement, the same events come again (a debounced update may follow them).
        const again = await poll(`tab=t1&c=${id}&session=${first.session}&ack=0`);

        assert.deepEqual(
            again.events.slice(0, first.events.length).map((each) => each.seq),
            first.events.map((each) => each.seq),
        );
        let ack = first.events.at(-1)!.seq;
        const sent = say(id, "hello by polling");
        let seen = false;

        for (let round = 0; round < 20 && !seen; round++) {
            const next = await poll(`tab=t1&c=${id}&session=${first.session}&ack=${ack}`);

            assert.equal(next.session, first.session);
            assert.ok(next.events.every((each) => each.seq > ack));

            for (const each of next.events) {
                ack = each.seq;
                const entries = (each.data.entries ?? []) as { kind: string; text?: string }[];

                if (
                    each.event === "view" &&
                    entries.some(
                        (entry) => entry.kind === "user" && entry.text === "hello by polling",
                    )
                ) {
                    seen = true;
                }
            }
        }

        await sent;
        assert.ok(seen, "the new message arrived by polling");
        await poll(`session=${first.session}&close=1`);
        const fresh = await poll(`tab=t1&c=${id}&session=${first.session}&ack=${ack}`);

        assert.notEqual(fresh.session, first.session, "a closed session starts over");
        await poll(`session=${fresh.session}&close=1`);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test("the owner turns extensions off and on, the guard follows its switch, and the choice survives a restart", async () => {
    const module = (file: string) => app.loader.list().find((each) => each.file === file)!;

    // Lancet Guard is off until the owner turns it on.
    assert.equal(module("guard.ts").enabled, false);
    assert.ok(!app.loader.extensionNames().includes("pocket-guard"));
    await app.setExtensionEnabled(owner(), "guard.ts", true);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));

    await app.setExtensionEnabled(owner(), "subagents.ts", false);
    assert.equal(module("subagents.ts").enabled, false);
    assert.deepEqual(module("subagents.ts").extensions, []);
    assert.ok(!app.loader.extensionNames().includes("pocket-subagents"));

    await app.setExtensionEnabled(owner(), "guard.ts", false);
    assert.equal((await app.guardStatus()).enabled, false);

    await app.close();
    app = await open();
    assert.equal(module("subagents.ts").enabled, false);
    assert.ok(!app.loader.extensionNames().includes("pocket-subagents"));
    assert.equal(module("guard.ts").enabled, false);

    await app.setExtensionEnabled(owner(), "subagents.ts", true);
    await app.setExtensionEnabled(owner(), "guard.ts", true);
    assert.deepEqual(module("subagents.ts").extensions[0]?.tools, ["subagent"]);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));

    // Turned on, it stays on after a restart.
    await app.close();
    app = await open();
    assert.equal(module("guard.ts").enabled, true);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));
});

test("everyone signed in gets the desktop's theme colors; only the owner gets its wallpaper", async () => {
    const { createServer } = await import("node:http");
    const { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createHandler } = await import("../src/server/http.ts");
    const home = mkdtempSync(join(tmpdir(), "pocket-desktop-"));
    const current = join(home, ".local/state/omarchy/current");

    mkdirSync(join(current, "theme"), { recursive: true });
    writeFileSync(
        join(current, "theme", "colors.toml"),
        'background = "#111111"\nforeground = "#eeeeee"\n',
    );
    writeFileSync(join(current, "theme.name"), "gruvbox\n");
    // A real PNG header, so the image check accepts it.
    writeFileSync(
        join(current, "theme", "wall.png"),
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    );
    let hasWallpaper = true;

    try {
        symlinkSync(join(current, "theme", "wall.png"), join(current, "background"), "file");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
            throw error;
        }

        hasWallpaper = false;
    }

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const guest = app.config.addUser("Guest", "guest");
    const call = (token: string, path: string) =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            headers: { authorization: `Bearer ${token}` },
        });
    const realHome = process.env.HOME;
    const realUserProfile = process.env.USERPROFILE;

    process.env.HOME = home;
    process.env.USERPROFILE = home;

    try {
        type Theme = { theme: { name: string; wallpaper: boolean; stamp: string } };
        const owner = (await (await call(app.config.ownerToken, "theme")).json()) as Theme;

        assert.equal(owner.theme.name, "gruvbox");
        assert.equal(owner.theme.wallpaper, hasWallpaper);
        assert.ok(!owner.theme.stamp.includes(home), "the stamp names no paths");
        const theirs = (await (await call(guest.token, "theme")).json()) as Theme;

        assert.equal(theirs.theme.name, "gruvbox");
        assert.equal(theirs.theme.wallpaper, false);
        assert.equal((await call(guest.token, "theme/wallpaper")).status, 403);
        assert.equal(
            (await call(app.config.ownerToken, "theme/wallpaper")).status,
            hasWallpaper ? 200 : 404,
        );
    } finally {
        if (realHome === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = realHome;
        }

        if (realUserProfile === undefined) {
            delete process.env.USERPROFILE;
        } else {
            process.env.USERPROFILE = realUserProfile;
        }

        app.config.removeUser(guest.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("anyone signed in can list extensions; only the owner can change them", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const guest = app.config.addUser("Guest", "guest");
    const call = (token: string, path: string, body?: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    try {
        assert.equal((await call(guest.token, "extensions")).status, 200);
        assert.equal(
            (await call(guest.token, "extensions/guard.ts", { enabled: false })).status,
            403,
        );
        assert.equal((await call(guest.token, "extensions/guard.ts/reload", {})).status, 403);
        assert.equal(
            (await call(app.config.ownerToken, "extensions/guard.ts", { enabled: true })).status,
            200,
        );
        assert.equal(
            (await call(app.config.ownerToken, "extensions/guard.ts/reload", {})).status,
            200,
        );
    } finally {
        app.config.removeUser(guest.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("people chat beside Pi: presence, one post per request, and the chat survives a reopen", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Alex", "guest");

    type Event = { event: string; data: Record<string, unknown> };
    const tab = (name: string, user: (typeof guest)["user"], events: Event[]) => ({
        id: name,
        connection: name,
        user,
        conversationId: id,
        sentEntries: new Set<number>(),
        orderKey: "",
        send: (event: string, data: unknown) =>
            events.push({ event, data: data as Record<string, unknown> }),
    });
    const mine: Event[] = [];
    const ownerTab = tab("tab-owner", owner(), mine);
    const guestTab = tab("tab-guest", guest.user, []);

    type People = { name: string }[];
    const people = () =>
        (mine.findLast((each) => each.event === "presence")?.data.people ?? []) as People;

    try {
        await app.attach(ownerTab);
        assert.deepEqual(mine.find((each) => each.event === "chat")?.data, {
            conversationId: id,
            full: true,
            messages: [],
        });
        await app.attach(guestTab);
        assert.deepEqual(
            people()
                .map((each) => each.name)
                .sort(),
            ["Alex", owner().name].sort(),
        );

        const posted = await app.collab.postChat(id, guest.user, {
            text: "  hi team  ",
            requestId: "r1",
        });

        assert.equal(
            (await app.collab.postChat(id, guest.user, { text: "hi team", requestId: "r1" })).id,
            posted.id,
            "a retry does not post twice",
        );
        await until(
            () =>
                mine.some(
                    (each) =>
                        each.event === "chat" &&
                        (each.data.messages as { id: string }[]).some(
                            (message) => message.id === posted.id,
                        ),
                ),
            "the message to reach the other tab",
        );

        app.detach(guestTab);
        await until(() => people().length === 1, "Alex to leave");
    } finally {
        app.detach(ownerTab);
        app.detach(guestTab);
        app.config.removeUser(guest.user.id);
    }

    await app.close();
    app = await open();
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const { ChatDoc } = await import("../src/server/docs.ts");
    const stored = await app.harness.snapshot(ChatDoc, id, BACKGROUND_CONTEXT);

    assert.deepEqual(
        stored?.messages.map((message) => [message.name, message.text]),
        [["Alex", "hi team"]],
    );
});

/** A fake browser tab attached to a conversation, recording what the server sends it. */
test("viewers read and chat but never steer; people invited to one session see only that session", async () => {
    const id = await newSession();
    const other = await newSession();
    const viewer = app.config.addUser("Vee", "viewer").user;
    const scoped = app.config.addUser("Sam", "guest", [String(id)]).user;

    try {
        await assert.rejects(
            app.commands.submit(id, viewer, { text: "hi", requestId: "v1" }),
            /not steer/,
        );
        await assert.rejects(app.commands.abort(id, viewer), /not steer/);
        await assert.rejects(app.commands.createSession(viewer, { cwd: work }), /not steer/);
        await assert.rejects(app.answerApproval("nope", true, viewer), /not steer/);
        assert.equal(
            (await app.collab.postChat(id, viewer, { text: "just watching", requestId: "v2" }))
                .text,
            "just watching",
        );

        assert.deepEqual(
            app.sessions(scoped).map((each) => each.id),
            [Number(id)],
        );
        assert.ok(app.sessions(owner()).length >= 2);
        await assert.rejects(
            app.commands.submit(other, scoped, { text: "hi", requestId: "s1" }),
            /not shared/,
        );
        await assert.rejects(app.commands.createSession(scoped, { cwd: work }), /one session/);
        // Nor move it elsewhere: what they may read is its folder.
        await assert.rejects(
            app.commands.configure(id, scoped, { cwd: "/etc" }),
            /cannot move it to another folder/,
        );
        assert.equal(app.cwdOf(id), work);
        const tab = fakeTab(other, scoped);

        await app.attach(tab.client);
        assert.match(String(tab.last("missing")?.message), /not shared/);
        app.detach(tab.client);

        // The owner widens Sam's access and makes Vee a guest.
        app.setAccess(owner(), scoped.id, { sessions: null });
        assert.equal(app.config.userById(scoped.id)?.sessions, undefined);
        app.setAccess(owner(), viewer.id, { role: "guest" });
        assert.equal(app.config.userById(viewer.id)?.role, "guest");
        assert.throws(() => app.setAccess(viewer, scoped.id, { role: "viewer" }), /owner/);
        assert.throws(
            () => app.setAccess(owner(), owner().id, { role: "viewer" }),
            /owner can do everything/,
        );
    } finally {
        app.config.removeUser(viewer.id);
        app.config.removeUser(scoped.id);
    }
});

test("take turns: only the driver steers, others ask, the driver hands over", async () => {
    const id = await newSession();
    const alex = app.config.addUser("Alex", "guest").user;
    const ownerTab = fakeTab(id, owner());
    const alexTab = fakeTab(id, alex);

    try {
        await app.attach(ownerTab.client);
        await app.attach(alexTab.client);
        await app.collab.turns(id, owner(), { action: "on" });
        await assert.rejects(
            app.commands.submit(id, alex, { text: "my turn?", requestId: "t1" }),
            /is driving/,
        );
        await assert.rejects(app.collab.turns(id, alex, { action: "claim" }), /is driving/);
        await app.collab.turns(id, alex, { action: "ask" });
        await until(
            () =>
                (alexTab.field("turns") as { asks?: string[] } | undefined)?.asks?.includes(
                    alex.id,
                ) === true,
            "the ask to show",
        );
        await app.collab.turns(id, owner(), { action: "handover", to: alex.id });
        await until(
            () => (ownerTab.field("turns") as { driver?: string } | undefined)?.driver === alex.id,
            "Alex to drive",
        );
        await assert.rejects(
            app.commands.submit(id, owner(), { text: "me again", requestId: "t2" }),
            /Alex is driving/,
        );
        await app.commands.submit(id, alex, { text: "hello from the driver", requestId: "t3" });
    } finally {
        app.detach(ownerTab.client);
        app.detach(alexTab.client);
        app.config.removeUser(alex.id);
    }
});

test("a tab gets the queue when it changes, not with each update of a turn, and only the start of each message", async () => {
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const id = await newSession();
    const tab = fakeTab(id, owner());
    const late = fakeTab(id, owner());

    type Row = { text?: string };
    const queue = (of = tab) => (of.field("inbox") ?? []) as Row[];
    const views = () => tab.events.flatMap((each) => (each.event === "view" ? [each.data] : []));
    const streaming = () =>
        (tab.last("view")?.live as { generation?: unknown } | undefined)?.generation !== undefined;

    await app.attach(tab.client);

    try {
        const conversation = (await app.harness.conversation(id, BACKGROUND_CONTEXT))!;

        await app.commands.submit(id, owner(), {
            text: "stream a long answer",
            requestId: crypto.randomUUID(),
        });
        await until(streaming, "the answer to stream");
        // While it streams: a long paste and a picture.
        await app.commands.submit(id, owner(), {
            text: `paste: ${"x".repeat(200_000)}`,
            requestId: crypto.randomUUID(),
        });
        await conversation.submit(
            {
                type: "input",
                content: [
                    { type: "text", text: "look at this" },
                    { type: "image", mimeType: "image/png", data: "A".repeat(300_000) },
                ],
                whenBusy: "followUp",
                requestId: "queue-picture",
            },
            BACKGROUND_CONTEXT,
        );
        await until(() => queue().length === 2, "both to wait");
        const from = views().length;

        // The answer streams on, updating the view every 90 ms.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.ok(streaming(), "it still streams");
        const later = views().slice(from);

        assert.ok(later.length >= 5, `${later.length} updates as it streamed`);
        assert.equal(
            later.filter((view) => "inbox" in view).length,
            0,
            "no update repeated the queue",
        );

        const [paste, picture] = queue();

        assert.equal(paste!.text!.length, 501);
        assert.equal(picture!.text, "look at this", "its text, not the picture");
        assert.ok(JSON.stringify(queue()).length < 2000);

        // A tab that comes now gets the queue with its first view.
        await app.attach(late.client);
        assert.deepEqual(queue(late), queue());

        // A change is sent: stopping withdraws them.
        await app.commands.abort(id, owner());
        await until(() => queue().length === 0 && queue(late).length === 0, "the queue to empty");
    } finally {
        app.detach(tab.client);
        app.detach(late.client);
    }
});

test("a tab of protocol 3 gets the answer being written as what changed, an older tab whole", async () => {
    const { liveMessage } = (await import(new URL("../web/live.js", import.meta.url).href)) as {
        liveMessage: (current: unknown, update: unknown) => unknown;
    };
    const id = await newSession();
    const tab = fakeTab(id, owner(), 3);
    const old = fakeTab(id, owner(), 2);

    type Live = { generation?: { message?: { keep?: number } } };
    const lives = (of: typeof tab) =>
        of.events.flatMap((each) => (each.event === "view" ? [each.data.live as Live] : []));
    const size = (of: typeof tab) => JSON.stringify(lives(of)).length;

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await app.commands.submit(id, owner(), {
            text: "stream a long answer",
            requestId: crypto.randomUUID(),
        });
        await until(() => size(old) > 200_000, "the answer to stream a while");
        // Both tabs get each update at once: the new one's changes add up to the old one's whole message.
        let shown: unknown = undefined;

        for (const live of lives(tab)) {
            shown = liveMessage(shown, live.generation?.message);
        }

        assert.deepEqual(shown, lives(old).at(-1)!.generation?.message);
        assert.ok(lives(tab).some((live) => live.generation?.message?.keep !== undefined));
        assert.ok(lives(old).every((live) => live.generation?.message?.keep === undefined));
        assert.ok(size(tab) * 5 < size(old), `${size(tab)} bytes, against ${size(old)}`);
        await app.commands.abort(id, owner());
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab of protocol 4 opens a long session with its newest rows, and asks for earlier ones", async () => {
    const id = await newSession();

    // 90 messages and 90 answers: more rows than a view brings.
    for (let n = 1; n <= 90; n++) {
        await say(id, `message ${n}`);
    }

    const tab = fakeTab(id, owner(), 4);
    const old = fakeTab(id, owner(), 3);

    type Entry = { id: number; kind: string; text?: string };
    const view = (of: typeof tab) =>
        of.events.find((each) => each.event === "view")!.data as {
            entries: Entry[];
            order: number[];
        };
    const isRow = (entry: Entry) => entry.kind === "user" || entry.kind === "assistant";

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await until(
            () => tab.last("view") !== undefined && old.last("view") !== undefined,
            "the views",
        );
        const all = view(old).entries;
        const first = view(tab).entries;

        // Older code gets every entry; the new, the order of all of them and the entries of the newest 80 rows, with the
        // turn before the oldest, which says what was open there (`turnStart`).
        assert.equal(all.filter(isRow).length, 180);
        assert.deepEqual(view(tab).order, view(old).order);
        assert.equal(first.filter(isRow).length, 82);
        assert.deepEqual(first, all.slice(-first.length));
        assert.equal(first[0]!.kind, "user");

        // Earlier ones as asked: some rows (from a message on), up to an entry, or all of them.
        const room = await app.room(id);

        try {
            const rows = room.entriesBefore(first[0]!.id, { rows: 20 });

            assert.equal(rows.filter(isRow).length, 22);
            assert.deepEqual(rows, all.slice(-first.length - rows.length, -first.length));
            assert.deepEqual(
                room.entriesBefore(first[0]!.id, { from: all[3]!.id }),
                all.slice(2, -first.length),
            );
            assert.deepEqual(room.entriesBefore(first[0]!.id), all.slice(0, -first.length));
            assert.deepEqual(room.entriesBefore(-1), []);
        } finally {
            app.releaseRoom(room);
        }

        // An update brings only what is new, not the entries the first view left out.
        await say(id, "one more");
        const sent = () =>
            tab.events
                .filter((each) => each.event === "view")
                .slice(1)
                .flatMap((each) => each.data.entries as Entry[])
                .filter(isRow)
                .map((entry) => entry.text ?? entry.kind);

        await until(() => sent().length >= 2, "the update with the answer");
        assert.deepEqual(sent(), ["one more", "assistant"]);
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab of protocol 5 gets a session's newest entries light first, and whole right after", async () => {
    const id = await newSession();

    await say(id, "think and write a big file");
    const tab = fakeTab(id, owner(), 5);
    const old = fakeTab(id, owner(), 4);

    type Block = { type: string; text?: string; args?: { content?: string }; partial?: boolean };
    type Entry = {
        id: number;
        kind: string;
        text?: string;
        blocks?: Block[];
        partial?: boolean;
    };
    const views = (of: typeof tab) =>
        of.events
            .filter((each) => each.event === "view")
            .map((each) => each.data as { full: boolean; entries: Entry[] });

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await until(() => views(tab).length >= 2 && views(old).length >= 1, "the views");
        const whole = views(old)[0]!.entries;
        const [first, next] = views(tab);
        const call = whole.find((entry) =>
            entry.blocks?.some((block) => block.type === "thinking"),
        )!;
        const result = whole.find((entry) => entry.kind === "toolResult")!;
        const light = first!.entries.find((entry) => entry.id === call.id)!;

        // The first view has the same entries, the thought without its words and the file cut short, marked partial.
        assert.equal(first!.full, true);
        assert.deepEqual(
            first!.entries.map((entry) => entry.id),
            whole.map((entry) => entry.id),
        );
        assert.equal(light.partial, true);
        assert.deepEqual(
            light.blocks!.map((block) => [block.type, block.partial]),
            [
                ["thinking", true],
                ["toolCall", true],
            ],
        );
        assert.equal(light.blocks![0]!.text, "");
        assert.equal(light.blocks![1]!.args!.content!.length, 300);
        // A short result is whole already, and words are never cut.
        assert.equal(first!.entries.find((entry) => entry.id === result.id)!.partial, undefined);
        assert.ok(first!.entries.every((entry) => entry.kind !== "user" || !entry.partial));

        // The next update brings the light ones whole, and nothing else.
        assert.equal(next!.full, false);
        assert.deepEqual(next!.entries, [call]);

        // And later updates do not bring them again.
        await say(id, "one more");
        await until(
            () =>
                views(tab).some((each) => each.entries.some((entry) => entry.text === "one more")),
            "the update with the message",
        );
        assert.ok(
            views(tab)
                .slice(2)
                .every((each) => each.entries.every((entry) => entry.id !== call.id)),
        );
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab of protocol 6 that kept a session gets only what came after, and the end of the order", async () => {
    const { fingerprint } = (await import(
        new URL("../web/text-hash.js", import.meta.url).href
    )) as {
        fingerprint: (text: string) => string;
    };
    const id = await newSession();

    for (let n = 1; n <= 3; n++) {
        await say(id, `message ${n}`);
    }

    type Entry = { id: number; kind: string; text?: string; partial?: boolean };
    type View = { full: boolean; entries: Entry[]; order?: number[]; orderFrom?: number };
    const views = (of: ReturnType<typeof fakeTab>) =>
        of.events.filter((each) => each.event === "view").map((each) => each.data as View);

    const settled = async (of: ReturnType<typeof fakeTab>, count: number) => {
        await until(() => views(of).length >= count, "the views");
        // The light first view's whole entries come right after it: let them.
        await new Promise((resolve) => setTimeout(resolve, 50));
    };

    // A tab opens the session as any does, and keeps what it got.
    const first = fakeTab(id, owner(), 6);

    await app.attach(first.client);
    await settled(first, 1);
    app.detach(first.client);
    const order = views(first)[0]!.order!;
    const kept = (count: number, from = 0, build = app.build) => ({
        from,
        count,
        key: fingerprint(order.slice(0, count).join(",")),
        build,
    });

    // Nothing new since: the view names where the order goes on, and brings nothing.
    const again = fakeTab(id, owner(), 6);

    again.client.have = kept(order.length);
    await app.attach(again.client);
    await settled(again, 1);
    app.detach(again.client);
    const [none, ...rest] = views(again);

    assert.deepEqual(
        {
            full: none!.full,
            entries: none!.entries.length,
            order: none!.order,
            orderFrom: none!.orderFrom,
        },
        { full: true, entries: 0, order: [], orderFrom: order.length },
    );
    assert.ok(rest.every((each) => each.entries.length === 0 && each.order === undefined));

    // Two messages later: only their entries, and their part of the order.
    await say(id, "message 4");
    const later = fakeTab(id, owner(), 6);

    later.client.have = kept(order.length);
    await app.attach(later.client);
    await settled(later, 1);
    const view = views(later)[0]!;

    assert.equal(view.orderFrom, order.length);
    assert.deepEqual(
        view.entries.map((entry) => entry.id),
        view.order,
    );
    assert.deepEqual(
        view.entries.map((entry) => entry.text ?? entry.kind),
        ["message 4", "assistant"],
    );

    // An update of a tab that has the order brings only the end of it, too.
    await say(id, "message 5");
    await until(
        () => views(later).some((each) => each.entries.some((entry) => entry.text === "message 5")),
        "the update with the message",
    );
    const update = views(later).find((each) =>
        each.entries.some((entry) => entry.text === "message 5"),
    )!;

    assert.equal(update.full, false);
    assert.equal(update.orderFrom, order.length + 2);
    assert.ok(update.order!.length <= 2, `${update.order!.length} ids`);
    app.detach(later.client);

    // What does not fit gets the whole first view, as a tab that kept nothing: a key that is not the order's, a count
    // past its end, an older server's entries, or older code.
    for (const [what, have, protocol] of [
        ["another order", { ...kept(order.length), key: "abc" }, 6],
        ["more than there is", { ...kept(order.length), count: order.length + 99 }, 6],
        ["another build's", kept(order.length, 0, app.build === "0" ? "1" : "0"), 6],
        ["older code", kept(order.length), 5],
    ] as const) {
        const tab = fakeTab(id, owner(), protocol);

        tab.client.have = have;
        await app.attach(tab.client);
        await settled(tab, 1);
        app.detach(tab.client);
        const whole = views(tab)[0]!;

        assert.equal(whole.orderFrom, undefined, what);
        assert.equal(whole.order!.length, order.length + 4, what);
        assert.ok(whole.entries.length > 4, what);
    }

    // Entries the tab kept only from a point on (it never loaded the earliest): the newest rows' entries it lacks come,
    // with what is new, and none it has.
    const part = fakeTab(id, owner(), 6);

    part.client.have = kept(order.length, 4);
    await app.attach(part.client);
    await settled(part, 1);
    app.detach(part.client);
    const opened = views(part)[0]!;
    const sent = new Set(views(part).flatMap((each) => each.entries.map((entry) => entry.id)));

    assert.equal(opened.orderFrom, order.length);
    assert.ok(
        order.slice(0, 4).every((entry) => sent.has(entry)),
        "the ones it lacks",
    );
    assert.ok(
        order.slice(4).every((entry) => !sent.has(entry)),
        "none it has",
    );
    assert.ok(
        opened.order!.every((entry) => sent.has(entry)),
        "what is new",
    );
});

test("hello names the server's build, the same for the same code, and whether browsers may keep sessions on the device", async () => {
    const { serverBuild } = await import("../src/server/build.ts");
    const hello = await app.hello(owner());

    assert.match(app.build, /^[0-9a-f]{16}$/);
    assert.equal(
        serverBuild(),
        app.build,
        "the same code, the same build: a restart keeps what tabs kept",
    );
    assert.equal(hello.server.build, app.build);
    assert.equal(hello.server.deviceCache, true, "on by default");

    process.env.PI_POCKET_SESSION_CACHE = "off";

    try {
        assert.equal((await app.hello(owner())).server.deviceCache, false);
    } finally {
        delete process.env.PI_POCKET_SESSION_CACHE;
    }
});

test("a tab switches session on the connection it has: the new one comes, and nothing else again", async () => {
    const { fingerprint } = (await import(
        new URL("../web/text-hash.js", import.meta.url).href
    )) as {
        fingerprint: (text: string) => string;
    };
    const first = await newSession();
    const second = await newSession();

    await say(first, "in the first");
    await say(second, "in the second");

    type View = {
        full: boolean;
        conversation: { id: number };
        entries: { id: number; text?: string; kind: string }[];
        order?: number[];
        orderFrom?: number;
    };
    const tab = fakeTab(first, owner(), 6);
    const watcher = fakeTab(first, owner(), 6);
    const views = (of: ReturnType<typeof fakeTab>, id: ConversationId) =>
        of.events
            .filter((each) => each.event === "view")
            .map((each) => each.data as View)
            .filter((each) => each.conversation.id === Number(id));
    const names = (from: number) => tab.events.slice(from).map((each) => each.event);

    await app.attach(watcher.client);
    await app.attach(tab.client);
    await until(() => views(tab, first).length > 0, "the first session");
    await until(
        () =>
            ((watcher.last("presence")?.people as { tabs?: number }[] | undefined) ?? []).some(
                (each) => each.tabs === 2,
            ),
        "both tabs there",
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    const watched = watcher.events.length;
    const before = tab.events.length;

    // To the second: `switched` first, then its view, chat, notes, and browser, as a new connection gets them; no hello,
    // list, or PiP state again.
    assert.equal(app.switchTo(owner(), tab.client.connection, second, undefined, 1), true);
    await until(() => views(tab, second).length > 0, "the second session");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const after = names(before);

    assert.equal(after[0], "switched");
    assert.deepEqual(tab.events[before]!.data, { seq: 1, conversationId: Number(second) });

    for (const each of ["view", "chat", "notes", "browser"]) {
        assert.ok(after.includes(each), each);
    }

    for (const each of ["hello", "users", "pip"]) {
        assert.ok(!after.includes(each), `no ${each}`);
    }

    assert.ok(
        views(tab, second)[0]!.entries.some((entry) => entry.text === "in the second"),
        "the second session's entries",
    );
    // The first session's room no longer has it, and the person stayed: the other tab sees one tab there, and no change
    // in who is online.
    await until(
        () =>
            ((watcher.last("presence")?.people as { tabs?: number }[] | undefined) ?? []).some(
                (each) => each.tabs === 1,
            ),
        "one tab left there",
    );
    assert.ok(
        !watcher.events.slice(watched).some((each) => each.event === "users"),
        "nobody left the app",
    );

    // Updates of the session it left no longer come; those of the one it shows do.
    const shown = tab.events.length;

    await say(first, "while away");
    await say(second, "while here");
    await until(
        () =>
            views(tab, second).some((each) =>
                each.entries.some((entry) => entry.text === "while here"),
            ),
        "the update of the session shown",
    );
    assert.ok(
        !tab.events
            .slice(shown)
            .some(
                (each) =>
                    each.event === "view" && (each.data as View).conversation.id === Number(first),
            ),
        "none of the session left",
    );

    // A switch that arrives after a newer one is dropped.
    const late = tab.events.length;

    app.switchTo(owner(), tab.client.connection, undefined, undefined, 3);
    app.switchTo(owner(), tab.client.connection, first, undefined, 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(tab.client.conversationId, undefined, "the list, as the newer one asked");
    assert.deepEqual(
        tab.events
            .slice(late)
            .filter((each) => each.event === "switched")
            .map((each) => each.data.seq),
        [3],
    );
    assert.ok(!tab.events.slice(late).some((each) => each.event === "view"), "no view on the list");

    // Back to the first with what it kept: only what came after it.
    const order = views(tab, first)[0]!.order!;

    app.switchTo(
        owner(),
        tab.client.connection,
        first,
        {
            from: 0,
            count: order.length,
            key: fingerprint(order.join(",")),
            build: app.build,
        },
        4,
    );
    await until(
        () => views(tab, first).some((each) => each.orderFrom === order.length),
        "the first again, going on from what it kept",
    );
    const goesOn = views(tab, first).find((each) => each.orderFrom === order.length)!;

    assert.deepEqual(
        goesOn.entries.map((entry) => entry.text ?? entry.kind),
        ["while away", "assistant"],
    );

    // No such connection (it closed, or the server started again): the tab connects again instead.
    assert.equal(app.switchTo(owner(), "no-such-connection", first, undefined, 5), false);

    // Not this person's: the switch goes through, and the session is missing.
    const guest = app.config.addUser("Rex", "guest", [String(first)]);
    const theirs = fakeTab(first, guest.user, 6);

    try {
        await app.attach(theirs.client);
        await until(
            () => theirs.events.some((each) => each.event === "view"),
            "the guest's session",
        );
        assert.equal(
            app.switchTo(guest.user, theirs.client.connection, second, undefined, 1),
            true,
        );
        await until(() => theirs.last("missing") !== undefined, "missing");
        assert.equal(theirs.last("missing")!.conversationId, Number(second));
        assert.ok(
            !theirs.events.some(
                (each) =>
                    each.event === "view" && (each.data as View).conversation.id === Number(second),
            ),
            "nothing of it",
        );
        // Another person's connection is not theirs to switch.
        assert.equal(app.switchTo(owner(), theirs.client.connection, second, undefined, 2), false);
    } finally {
        app.detach(theirs.client);
        app.config.removeUser(guest.user.id);
    }

    app.detach(tab.client);
    app.detach(watcher.client);
});

test("a session no longer shared while its room opens sends nothing of it, on a new connection or a switch", async () => {
    type View = { conversation: { id: number } };
    const room = app.room.bind(app);

    /** The owner stops sharing `id` with `userId` just as its room starts to open. */
    const unshareAsItOpens = (id: ConversationId, userId: string, keep: string[]) => {
        let hit = false;

        (app as { room: typeof room }).room = (opened) => {
            const opening = room(opened);

            if (!hit && opened === id) {
                hit = true;
                app.setAccess(owner(), userId, { sessions: keep });
            }

            return opening;
        };

        return () => hit;
    };

    const nothingOf = (tab: ReturnType<typeof fakeTab>, id: ConversationId, what: string) => {
        for (const event of ["view", "chat", "notes", "browser"]) {
            assert.ok(
                !tab.events.some(
                    (each) =>
                        each.event === event &&
                        (event === "view"
                            ? (each.data as View).conversation.id
                            : each.data.conversationId) === Number(id),
                ),
                `${what}: no ${event} of it`,
            );
        }

        assert.equal(tab.last("missing")?.conversationId, Number(id), `${what}: missing`);
    };

    const first = await newSession();
    const second = await newSession();
    const third = await newSession();
    const guest = app.config.addUser("Uma", "guest", [
        String(first),
        String(second),
        String(third),
    ]);

    try {
        // A new connection to it.
        const fresh = fakeTab(first, guest.user, 6);
        let hit = unshareAsItOpens(first, guest.user.id, [String(second), String(third)]);

        await app.attach(fresh.client);
        await new Promise((resolve) => setTimeout(resolve, 300));
        (app as { room: typeof room }).room = room;
        assert.ok(hit(), "its room opened");
        nothingOf(fresh, first, "a new connection");
        app.detach(fresh.client);

        // A switch to it.
        const tab = fakeTab(second, guest.user, 6);

        await app.attach(tab.client);
        await until(() => tab.events.some((each) => each.event === "view"), "the session shown");
        hit = unshareAsItOpens(third, guest.user.id, [String(second)]);
        assert.equal(app.switchTo(guest.user, tab.client.connection, third, undefined, 1), true);
        await until(() => tab.last("missing") !== undefined, "missing");
        await new Promise((resolve) => setTimeout(resolve, 300));
        (app as { room: typeof room }).room = room;
        assert.ok(hit(), "its room opened");
        nothingOf(tab, third, "a switch");
        assert.equal(tab.client.conversationId, undefined, "the tab shows nothing");
        app.detach(tab.client);
    } finally {
        (app as { room: typeof room }).room = room;
        app.config.removeUser(guest.user.id);
    }
});

test("a tab does not get the session list again when it did not change", async () => {
    const id = await newSession();
    const tab = fakeTab(id, owner());
    const again = fakeTab(id, owner());
    const lists = () => tab.events.filter((each) => each.event === "sessions").length;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 600));

    await app.attach(tab.client);

    try {
        await pause();
        const before = lists();

        // The same person in the same session again: the list says the same, though it is worked out again.
        await app.attach(again.client);
        await pause();
        assert.equal(lists(), before);
    } finally {
        app.detach(tab.client);
        app.detach(again.client);
    }
});

test("interrupt stops a streaming run and keeps the queue, then Pi answers the new message first", async () => {
    const id = await newSession();
    const started = Date.now();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "i-1" });
    await until(() => app.isBusy(id), "the run to start");
    await app.commands.submit(id, owner(), { text: "queued one", requestId: "i-2" });
    const { submissionId } = await app.commands.submit(id, owner(), {
        text: "never mind",
        mode: "interrupt",
        requestId: "i-3",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const texts = (await modelTexts(app, id)).join("\n");

    assert.match(texts, /echo: never mind/);
    assert.ok(Date.now() - started < 4000, "it did not wait for the long answer");
    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("echo: queued one")),
        "the answer to the kept message",
    );
    const answers = (await modelTexts(app, id)).join("\n");

    assert.ok(answers.indexOf("echo: never mind") < answers.indexOf("echo: queued one"));
});

test("a composer interrupt preserves a previously queued message", async () => {
    const id = await newSession();
    const pending = "keep this queued message after the interrupt";

    await app.commands.submit(id, owner(), {
        text: "stream a long answer",
        requestId: "preserve-interrupt-busy",
    });
    await until(() => app.isBusy(id), "the run to start");
    await app.commands.submit(id, owner(), {
        text: pending,
        mode: "followUp",
        requestId: "preserve-interrupt-queued",
    });
    assert.equal((await app.harness.snapshot(InboxDoc, id, context))?.items.length, 1);

    const { submissionId } = await app.commands.submit(id, owner(), {
        text: "answer this now",
        mode: "interrupt",
        requestId: "preserve-interrupt-now",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    const texts = (await modelTexts(app, id)).join("\n");
    const waiting = (await app.harness.snapshot(InboxDoc, id, context))?.items ?? [];

    assert.match(texts, /echo: answer this now/);
    assert.ok(
        texts.includes(pending) || JSON.stringify(waiting).includes(pending),
        "an interrupt must leave the previous message queued or delivered, not erase it",
    );
});

test("a composer Interrupt delivers several queued messages after its answer, in order", async () => {
    const id = await newSession();
    const messages = ["first waiting", "second waiting", "third waiting"];

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "co-1" });
    await until(() => app.isBusy(id), "the run to start");

    for (const [index, text] of messages.entries()) {
        await app.commands.submit(id, owner(), { text, requestId: `co-queued-${index}` });
    }

    await app.commands.submit(id, owner(), {
        text: "answer first",
        mode: "interrupt",
        requestId: "co-now",
    });
    await until(
        async () =>
            (await modelTexts(app, id)).some((text) => text.includes("echo: third waiting")),
        "all the queued answers",
    );
    const texts = await modelTexts(app, id);
    const delivered = texts.filter(
        (text) =>
            ["answer first", ...messages].some((message) => text.includes(message)) &&
            !text.includes("echo:"),
    );

    assert.equal(delivered.length, 4);
    ["answer first", ...messages].forEach((text, index) => {
        assert.ok(delivered[index]!.includes(text));
    });
    assert.ok(
        texts.findIndex((text) => text.includes("echo: answer first")) <
            texts.findIndex((text) => text.includes(messages[0]!)),
    );
});

test("a composer Interrupt keeps everyone's queued modes, files, images and entries", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Alex", "guest").user;
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
    );
    const path = join(app.workspace.uploadDirectory(id), "kept.png");
    const file = { path, name: "kept.png", mime: "image/png", size: png.length };

    writeFileSync(path, png);
    await issueUpload(app, id, file);

    try {
        await app.commands.configure(id, owner(), {
            model: { provider: "faux", modelId: "faux-vision" },
        });
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "cf-1" });
        await until(() => app.isBusy(id), "the run to start");
        const picture = await app.commands.submit(id, owner(), {
            text: "mine first with a picture",
            attachments: [file],
            requestId: "cf-2",
        });

        await app.commands.submit(id, guest, {
            text: "guest steer",
            mode: "steer",
            requestId: "cf-3",
        });

        await app.commands.submit(id, guest, { text: "guest last", requestId: "cf-4" });
        // An extension may supply an input's application entry. The handoff keeps it as well as the model input.
        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(InboxDoc, id)).items.find(
                (item) => item.id === picture.submissionId,
            )!;

            item.entry = { kind: "test.kept", data: { kept: true } };
        }, context);
        const before = (await app.harness.snapshot(InboxDoc, id, context))!.items;

        assert.ok(
            JSON.stringify(before).includes(png.toString("base64")),
            "an actual model image was queued",
        );
        await app.commands.submit(id, owner(), {
            text: "stream a long answer next",
            mode: "interrupt",
            requestId: "cf-now",
        });
        const after = (await app.harness.snapshot(InboxDoc, id, context))!.items;

        // A steer can already have reached the next step. The durable handoff records all three in order, while
        // the follow-ups (including the image and custom entry) still wait behind the new streaming response.
        const tasks = await app.harness.commit(
            (tx) =>
                tx.scanTasks(
                    { conversationId: id, kind: "pocket.interrupt", order: "descending" },
                    1,
                ),
            context,
        );
        const kept = (tasks.items[0]!.input as Interrupt).others!;

        assert.deepEqual(
            kept.map(({ requestId: _requestId, ...item }) => item),
            before.map(({ id: _id, ...item }) => item),
        );
        assert.deepEqual(
            kept.map((item) => item.mode),
            ["followUp", "steer", "followUp"],
        );
        const by = await Promise.all(
            kept.map(async (item) => {
                const record = await app.harness.commit(
                    (tx) => tx.submissionByRequest(id, item.requestId),
                    context,
                );

                assert.ok(
                    record,
                    JSON.stringify({ missing: item.requestId, tasks: tasks.items, after }),
                );

                return app.attribution.submitter(Number(record.id));
            }),
        );

        assert.deepEqual(by, [owner().id, guest.id, guest.id]);
        assert.deepEqual(
            after.filter((item) => item.mode === "followUp").map(({ id: _id, ...item }) => item),
            before.filter((item) => item.mode === "followUp").map(({ id: _id, ...item }) => item),
        );
        assert.ok(JSON.stringify(after).includes(path), "the file's path stayed attached");
        assert.ok(
            JSON.stringify(after).includes("guest steer") ||
                (await modelTexts(app, id)).some((text) => text.includes("guest steer")),
        );
    } finally {
        await app.commands.abort(id, owner());
        app.config.removeUser(guest.id);
    }
});

test("a composer Interrupt drops an unowned queued input instead of sending it for the person interrupting", async () => {
    const id = await newSession();

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "ua-1" });
        await until(() => app.isBusy(id), "the run to start");
        await (
            await app.conversation(id)
        ).submit({ type: "input", content: "unowned queued input", whenBusy: "followUp" }, context);
        assert.equal((await queued(app, id))[0]!.by, undefined);
        await app.commands.submit(id, owner(), {
            text: "stream a long answer next",
            mode: "interrupt",
            requestId: "ua-now",
        });
        const kept = await queued(app, id);

        assert.deepEqual(kept, []);
    } finally {
        await app.commands.abort(id, owner());
    }
});

test("concurrent composer Interrupt retries share the handoff and keep the queue once", async () => {
    const id = await newSession();

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "ci-1" });
        await until(() => app.isBusy(id), "the run to start");
        await app.commands.submit(id, owner(), { text: "kept once", requestId: "ci-2" });
        const request = {
            text: "stream a long answer again",
            mode: "interrupt" as const,
            requestId: "ci-now",
        };
        const [first, second] = await Promise.all([
            app.commands.submit(id, owner(), request),
            app.commands.submit(id, owner(), request),
        ]);
        const run = (await app.harness.snapshot(LiveDoc, id, context))!.run!.taskId;
        const retry = await app.commands.submit(id, owner(), request);

        assert.equal(second.submissionId, first.submissionId);
        assert.equal(retry.submissionId, first.submissionId);
        assert.equal((await app.harness.snapshot(LiveDoc, id, context))!.run!.taskId, run);
        assert.equal((await queued(app, id)).length, 1);
        assert.ok((await queued(app, id))[0]!.text.includes("kept once"));
        assert.deepEqual((await app.harness.snapshot(InterruptsDoc, id, context))!.pending, {});
    } finally {
        await app.commands.abort(id, owner());
    }
});

test("a composer Interrupt that could not be sent leaves no receipt, so its retry is sent", async () => {
    const id = await newSession();
    const harness = app.harness;
    const abortTask = harness.abortTask;

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "cn-1" });
        await until(() => app.isBusy(id), "the run to start");
        const request = {
            text: "stream a long answer again",
            mode: "interrupt" as const,
            requestId: "cn-now",
        };

        harness.abortTask = () => Promise.reject(new Error("the stop failed"));
        await assert.rejects(app.commands.submit(id, owner(), request), /could not be sent/);
        harness.abortTask = abortTask;
        assert.deepEqual((await harness.snapshot(InterruptsDoc, id, context))!.pending, {});

        const retry = await app.commands.submit(id, owner(), request);

        assert.ok((await harness.submission(retry.submissionId, context)) !== undefined);
    } finally {
        harness.abortTask = abortTask;
        await app.commands.abort(id, owner());
    }
});

test("a restart between an Interrupt's stop and send keeps the handoff and every queued message", async () => {
    const dataDir = join(root, "composer-interrupt-restart");
    let again = await openApp(faux, dataDir);
    const id = await startSession(again);
    const request = { text: "after restart", mode: "interrupt" as const, requestId: "cr-now" };
    let stopped = false;

    try {
        await again.commands.submit(id, ownerOf(again), {
            text: "stream a long answer",
            requestId: "cr-1",
        });
        await until(() => again.isBusy(id), "the run to start");
        await again.commands.submit(id, ownerOf(again), {
            text: "kept follow-up",
            requestId: "cr-2",
        });
        await again.commands.submit(id, ownerOf(again), {
            text: "kept steer",
            mode: "steer",
            requestId: "cr-3",
        });
        const run = (await again.harness.snapshot(LiveDoc, id, context))!.run!.taskId;
        const wait = again.harness.waitForTask.bind(again.harness);
        const held = mock.method(
            again.harness,
            "waitForTask",
            async (task: Parameters<typeof wait>[0], context: Parameters<typeof wait>[1]) => {
                const result = await wait(task, context);

                if (task === run) {
                    stopped = true;
                    // Closing cancels this invocation after the old run ended, before the first submit or requeue.
                    await new Promise<void>((resolve) => {
                        if (context.abortSignal?.aborted === true) {
                            resolve();
                        } else {
                            context.abortSignal?.addEventListener("abort", () => resolve(), {
                                once: true,
                            });
                        }
                    });
                    context.abortSignal?.throwIfAborted();
                }

                return result;
            },
        );
        const sending = again.commands
            .submit(id, ownerOf(again), request)
            .catch((error: unknown) => error);

        await until(() => stopped, "the captured run to stop");
        assert.equal((await again.harness.snapshot(InboxDoc, id, context))!.items.length, 0);
        assert.equal(
            Object.keys((await again.harness.snapshot(InterruptsDoc, id, context))!.pending).length,
            1,
        );
        await again.close();
        await sending;
        held.mock.restore();
        again = await openApp(faux, dataDir);
        const retried = await again.commands.submit(id, ownerOf(again), request);

        await (await again.harness.submission(retried.submissionId, context))!.wait(context);
        await until(
            async () =>
                (await modelTexts(again, id)).some(
                    (text) => text.includes("kept follow-up") && !text.includes("echo:"),
                ),
            "the preserved follow-up to be delivered",
        );
        await until(
            async () =>
                (await modelTexts(again, id)).some(
                    (text) => text.includes("kept steer") && !text.includes("echo:"),
                ),
            "the preserved steer to be delivered",
        );
        const texts = (await modelTexts(again, id)).filter((text) => !text.includes("echo:"));

        assert.equal(texts.filter((text) => text.includes("after restart")).length, 1);
        assert.equal(texts.filter((text) => text.includes("kept follow-up")).length, 1);
        assert.equal(texts.filter((text) => text.includes("kept steer")).length, 1);
        assert.ok(
            texts.findIndex((text) => text.includes("after restart")) <
                texts.findIndex((text) => text.includes("kept steer")),
            "the Interrupt was delivered first",
        );
    } finally {
        await again.close();
    }
});

test("a message sent while Stop still winds the run down is answered once the run stopped", async () => {
    // Each mode against a Stop of its own: one that waited must not let the next one through.
    for (const mode of ["followUp", "steer"] as const) {
        const id = await newSession();

        await app.commands.submit(id, owner(), {
            text: "stream a long answer",
            requestId: `sw-run-${mode}`,
        });
        await until(() => app.isBusy(id), "the run to start");
        // Held at its last step: the abort has gone out, and the run still winds down.
        const told = holdNext(app.collab, "activity");
        const stopping = app.commands.abort(id, owner());

        await told.reached;
        // Sent before the stopped run ends: no Stop holds it, so it must not wait in the queue.
        const sending = app.commands.submit(id, owner(), {
            text: `sent after the stop, ${mode}`,
            mode,
            requestId: `sw-${mode}`,
        });

        told.release();
        await stopping;
        const sent = await sending;

        assert.equal(await answered(sent.submissionId), "done", mode);
        assert.equal(
            (await modelTexts(app, id)).join("\n").match(/echo: sent after the stop/g)?.length,
            1,
            mode,
        );
        assert.equal((await app.harness.snapshot(InboxDoc, id, context))!.items.length, 0);
        assert.deepEqual((await app.harness.snapshot(HeldDoc, id, context))?.items ?? [], []);
    }
});

test("a message sent in the same moment as Stop is answered after it, not withdrawn by it", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "sm-1" });
    await until(() => app.isBusy(id), "the run to start");

    const [, sent] = await Promise.all([
        app.commands.abort(id, owner()),
        app.commands.submit(id, owner(), { text: "sent with the stop", requestId: "sm-2" }),
    ]);
    const record = await (await app.harness.submission(sent.submissionId, context))!.wait(context);

    assert.equal(record.status, "done");
    assert.match((await modelTexts(app, id)).join("\n"), /echo: sent with the stop/);
});

/** A gate on the next call of `object[name]`: `reached` once it is called, and it goes on at `release`. */
function holdNext<T extends object, K extends keyof T>(object: T, name: K) {
    const original = object[name] as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    let reach!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
        reach = resolve;
    });

    (object as Record<K, unknown>)[name] = async (...args: unknown[]) => {
        (object as Record<K, unknown>)[name] = original;
        reach();
        await gate;

        return original.apply(object, args);
    };

    return { reached, release };
}

/** How a message ended, or "stuck" when it has not within 15 s: a message stranded in the queue never ends. */
const answered = async (submissionId: unknown) =>
    Promise.race([
        app.harness
            .submission(submissionId as never, context)
            .then(async (submission) => (await submission!.wait(context)).status as string),
        new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 15_000).unref()),
    ]);

test("a message past its wait for Stop before the Stop began still goes in after the Stop", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gs-1" });
    await until(() => app.isBusy(id), "the run to start");
    // Held after `stopped` and before its admission commit, as a slow turn-note annotator holds it.
    const late = holdNext(app.turnNotes, "submit");
    const sending = app.commands.submit(id, owner(), {
        text: "sent before the stop landed",
        requestId: "gs-2",
    });

    await late.reached;
    await app.commands.abort(id, owner());
    late.release();

    assert.equal(await answered((await sending).submissionId), "done");
    assert.equal((await app.harness.snapshot(InboxDoc, id, context))!.items.length, 0);
});

test("a message sent while a run winds down from an abort that is not a Stop goes in once it ended", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "ga-1" });
    await until(() => app.isBusy(id), "the run to start");
    const late = holdNext(app.turnNotes, "submit");
    const sending = app.commands.submit(id, owner(), {
        text: "sent while the abort winds down",
        requestId: "ga-2",
    });

    await late.reached;
    // As a spend limit stops it: the run has its abort mark, and no Stop of this process knows of it.
    void (await app.conversation(id)).abort(context);
    await app.harness.commit(() => undefined, context);
    late.release();

    assert.equal(await answered((await sending).submissionId), "done");
});

test("held messages sent while a run winds down from an abort go in once it ended", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gh-1" });
    await until(() => app.isBusy(id), "the run to start");
    await app.commands.submit(id, owner(), {
        text: "held through the stop",
        mode: "followUp",
        requestId: "gh-2",
    });
    await app.commands.abort(id, owner());
    await until(() => !app.isBusy(id), "the run to stop");
    assert.equal((await app.harness.snapshot(HeldDoc, id, context))!.items.length, 1);
    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gh-3" });
    await until(() => app.isBusy(id), "the next run to start");
    void (await app.conversation(id)).abort(context);
    await app.harness.commit(() => undefined, context);

    assert.equal(await app.commands.sendHeld(id, owner()), 1);
    await until(
        async () => /echo: held through the stop/.test((await modelTexts(app, id)).join("\n")),
        "the held message to be answered",
    );
});

test("an Interrupt sent while a Stop ends the run waits for it, and the Stop does not stop the Interrupt's run", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gi-1" });
    await until(() => app.isBusy(id), "the run to start");
    const stop = holdNext(app, "noteStop");
    const stopping = app.commands.abort(id, owner());

    await stop.reached;
    const interrupting = app.commands.submit(id, owner(), {
        text: "stream a long answer, interrupted",
        mode: "interrupt",
        requestId: "gi-2",
    });

    // Time for an Interrupt that did not wait to stop the run and start its own.
    await Promise.race([interrupting, new Promise((resolve) => setTimeout(resolve, 1500))]);
    stop.release();
    await stopping;

    assert.equal(await answered((await interrupting).submissionId), "done");
});

test("a message whose caller gives up while a Stop hangs ends, and lets its admission lease go", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gc-1" });
    await until(() => app.isBusy(id), "the run to start");
    const stop = holdNext(app, "noteStop");
    const controller = new AbortController();
    let stopping: Promise<unknown> | undefined;
    let released = false;
    const sending = app.commands.submit(
        id,
        owner(),
        { text: "given up", requestId: "gc-2" },
        undefined,
        {
            // The Stop begins once the message waited for none: its admission commit meets it, and it hangs.
            beforeSubmit: async () => {
                stopping = app.commands.abort(id, owner());
                await stop.reached;

                return { user: owner(), context: withAbortSignal(controller.signal, context) };
            },
            afterSubmit: () => {
                released = true;
            },
        },
    );

    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(released, false, "it waits for the Stop");
    controller.abort();
    const outcome = await Promise.race([
        sending.then(
            () => "sent",
            () => "refused",
        ),
        new Promise((resolve) => setTimeout(() => resolve("parked"), 5000).unref()),
    ]);

    assert.equal(outcome, "refused");
    assert.equal(released, true);
    stop.release();
    await stopping;
    await until(() => !app.isBusy(id), "the run to stop");
});

test("a message sent while an Interrupt stops the run goes in behind the Interrupt's message", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "go-1" });
    await until(() => app.isBusy(id), "the run to start");
    const run = (await app.harness.snapshot(LiveDoc, id, context))!.run!.taskId;
    const harness = app.harness;
    const waitForTask = harness.waitForTask;
    let release!: () => void;
    let reach!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
        reach = resolve;
    });

    // Held where the Interrupt waits for the run it stopped to end.
    harness.waitForTask = (async (task, waiting) => {
        if (Number(task) === Number(run)) {
            harness.waitForTask = waitForTask;
            reach();
            await gate;
        }

        return waitForTask.call(harness, task, waiting);
    }) as typeof waitForTask;

    const interrupting = app.commands.submit(id, owner(), {
        text: "INTERRUPT-MESSAGE",
        mode: "interrupt",
        requestId: "go-2",
    });

    await reached;
    const following = app.commands.submit(id, owner(), {
        text: "FOLLOW-MESSAGE",
        requestId: "go-3",
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const sent = await Promise.all([interrupting, following]);

    for (const each of sent) {
        assert.equal(await answered(each.submissionId), "done");
    }

    const texts = (await modelTexts(app, id)).join("\n");

    assert.ok(
        texts.indexOf("INTERRUPT-MESSAGE") < texts.indexOf("FOLLOW-MESSAGE"),
        "the Interrupt's message is answered first",
    );
});

test("two Stops at once: a message sent after one ended waits for the other too, and is answered", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "gd-1" });
    await until(() => app.isBusy(id), "the run to start");
    const first = holdNext(app, "noteStop");
    const slow = app.commands.abort(id, owner());

    await first.reached;
    await app.commands.abort(id, owner());
    await until(() => !app.isBusy(id), "the second Stop to end the run");
    const sending = app.commands.submit(id, owner(), {
        text: "stream a long answer between the stops",
        requestId: "gd-2",
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    first.release();
    await slow;

    assert.equal(await answered((await sending).submissionId), "done");
});

test("Stop holds queued follow-ups and steers, and sends nothing until someone sends them", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "sc-1" });
    await until(() => app.isBusy(id), "the run to start");
    const followUp = await app.commands.submit(id, owner(), {
        text: "held follow-up",
        requestId: "sc-2",
    });
    const steer = await app.commands.submit(id, owner(), {
        text: "held steer",
        mode: "steer",
        requestId: "sc-3",
    });

    await app.commands.abort(id, owner());
    await until(() => !app.isBusy(id), "the run to stop");
    assert.equal((await app.harness.snapshot(InboxDoc, id, context))!.items.length, 0);

    for (const { submissionId } of [followUp, steer]) {
        const record = await (await app.harness.submission(submissionId, context))!.status(context);

        assert.equal(record.status, "unanswered");
        assert.equal("reason" in record ? record.reason : undefined, "aborted");
    }

    const held = (await app.harness.snapshot(HeldDoc, id, context))!.items;

    assert.deepEqual(
        held.map((item) => [item.mode, item.by]),
        [
            ["followUp", owner().id],
            ["steer", owner().id],
        ],
    );
    assert.doesNotMatch((await modelTexts(app, id)).join("\n"), /held follow-up|held steer/);

    assert.equal(await app.commands.sendHeld(id, owner()), 2);
    await until(
        async () => /held steer/.test((await modelTexts(app, id)).join("\n")),
        "the held ones",
    );
    await until(() => !app.isBusy(id), "their answers");
    const texts = (await modelTexts(app, id)).join("\n");

    assert.ok(texts.indexOf("held follow-up") < texts.indexOf("held steer"), "in their order");
    assert.equal(texts.match(/held follow-up/g)?.length, 2, "sent once, and echoed once");
    assert.deepEqual((await app.harness.snapshot(HeldDoc, id, context))!.items, []);
    assert.equal(await app.commands.sendHeld(id, owner()), 0, "nothing left to send");
});

test("a held message is withdrawn by its sender or the driver, and edited by its sender only", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Held guest", "guest").user;

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "hd-1" });
        await until(() => app.isBusy(id), "the run to start");
        await app.commands.submit(id, owner(), { text: "owner's held", requestId: "hd-2" });
        await app.commands.submit(id, guest, { text: "guest's held", requestId: "hd-3" });
        await app.commands.abort(id, guest);
        await until(() => !app.isBusy(id), "the run to stop");
        const [mine, theirs] = (await app.harness.snapshot(HeldDoc, id, context))!.items;

        assert.equal(theirs!.by, guest.id);
        await assert.rejects(app.commands.editHeld(id, owner(), theirs!.key), /Only its sender/);
        await assert.rejects(app.commands.editHeld(id, guest, mine!.key), /Only its sender/);

        const back = await app.commands.editHeld(id, guest, theirs!.key);

        assert.equal(back.text, "guest's held");
        await assert.rejects(app.commands.editHeld(id, guest, theirs!.key), /no longer held/);
        // The owner drives: they withdraw anyone's.
        await app.commands.dropHeld(id, owner(), mine!.key);
        assert.deepEqual((await app.harness.snapshot(HeldDoc, id, context))!.items, []);
        assert.doesNotMatch((await modelTexts(app, id)).join("\n"), /owner's held|guest's held/);
    } finally {
        app.config.removeUser(guest.id);
    }
});

test("a held message withdrawn while the held ones are sent does not go", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "hw-1" });
    await until(() => app.isBusy(id), "the run to start");
    await app.commands.submit(id, owner(), { text: "sent while held", requestId: "hw-2" });
    await app.commands.submit(id, owner(), { text: "withdrawn while held", requestId: "hw-3" });
    await app.commands.abort(id, owner());
    await until(() => !app.isBusy(id), "the run to stop");
    const [, withdrawn] = (await app.harness.snapshot(HeldDoc, id, context))!.items;
    const snapshot = app.harness.snapshot.bind(app.harness) as (...args: unknown[]) => unknown;

    let release = () => {};

    const paused = new Promise<void>((resolve) => {
        release = resolve;
    });
    let read = false;
    // Send reads the held list, then waits, while someone withdraws the second message.
    const held = mock.method(app.harness, "snapshot", async (...args: unknown[]) => {
        const found = await snapshot(...args);

        if (args[0] === HeldDoc && !read) {
            read = true;
            await paused;
        }

        return found;
    });

    try {
        const sending = app.commands.sendHeld(id, owner());

        await until(() => read, "the held list to be read");
        await app.commands.dropHeld(id, owner(), withdrawn!.key);
        release();
        assert.equal(await sending, 1);
        await until(() => !app.isBusy(id), "its answer");
    } finally {
        release();
        held.mock.restore();
    }

    const texts = (await modelTexts(app, id)).join("\n");

    assert.match(texts, /sent while held/);
    assert.doesNotMatch(texts, /withdrawn while held/);
    assert.deepEqual((await app.harness.snapshot(HeldDoc, id, context))!.items, []);
});

test("the held messages show in the room, with who wrote them", async () => {
    const id = await newSession();
    const tab = fakeTab(id, owner(), 6);
    const held = () => (tab.field("held") ?? []) as { text: string; by?: string }[];

    await app.attach(tab.client);

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "hr-1" });
        await until(() => app.isBusy(id), "the run to start");
        await app.commands.submit(id, owner(), { text: "shown while held", requestId: "hr-2" });
        await app.commands.abort(id, owner());
        await until(() => held().length === 1, "the held message in a view");
        assert.match(held()[0]!.text, /shown while held/);
        assert.equal(held()[0]!.by, owner().id);
        await app.commands.sendHeld(id, owner());
        await until(() => held().length === 0, "an empty held list");
    } finally {
        app.detach(tab.client);
    }
});

test("a queued message moves between Queue and Steer, by its sender only", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Alex", "guest").user;
    const mode = async () => (await app.harness.snapshot(InboxDoc, id, context))?.items[0]?.mode;

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "m-1" });
        await until(() => app.isBusy(id), "the run to start");
        const { submissionId } = await app.commands.submit(id, owner(), {
            text: "later",
            mode: "followUp",
            requestId: "m-2",
        });

        await app.commands.moveQueued(id, owner(), Number(submissionId), "steer");
        assert.equal(await mode(), "steer");
        await app.commands.moveQueued(id, owner(), Number(submissionId), "followUp");
        assert.equal(await mode(), "followUp");
        await assert.rejects(
            app.commands.moveQueued(id, guest, Number(submissionId), "steer"),
            /Only its sender/,
        );
        assert.equal(await mode(), "followUp");
    } finally {
        await app.commands.abort(id, owner());
        app.config.removeUser(guest.id);
    }
});

test("a queued message taken back to edit gives its sender its words and files, and leaves the queue", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Sam", "guest").user;
    const path = join(app.workspace.uploadDirectory(id), "lzx-1234abcd-notes (v2).txt");
    const file = { path, name: "notes (v2).txt", mime: "text/plain", size: 3 };

    writeFileSync(path, "abc");
    await issueUpload(app, id, file);

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "e-1" });
        await until(() => app.isBusy(id), "the run to start");
        const { submissionId } = await app.commands.submit(id, owner(), {
            text: "first line\nsecond line",
            attachments: [file],
            mode: "followUp",
            requestId: "e-2",
        });

        await assert.rejects(
            app.commands.editQueued(id, guest, Number(submissionId)),
            /Only its sender/,
        );
        assert.deepEqual(await app.commands.editQueued(id, owner(), Number(submissionId)), {
            text: "first line\nsecond line",
            attachments: [file],
        });
        assert.equal((await app.harness.snapshot(InboxDoc, id, context))?.items.length, 0);
        await assert.rejects(
            app.commands.editQueued(id, owner(), Number(submissionId)),
            /already gone/,
        );
    } finally {
        await app.commands.abort(id, owner());
        app.config.removeUser(guest.id);
    }
});

test("a queued message moved to Interrupt goes now, as Pi answers it, and the other queued messages stay", async () => {
    const id = await newSession();
    const started = Date.now();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "mi-1" });
    await until(() => app.isBusy(id), "the run to start");
    const { submissionId } = await app.commands.submit(id, owner(), {
        text: "right now",
        mode: "followUp",
        requestId: "mi-2",
    });

    await app.commands.submit(id, owner(), { text: "a steer", mode: "steer", requestId: "mi-3" });
    await app.commands.moveQueued(id, owner(), Number(submissionId), "interrupt");
    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("echo: right now")),
        "the answer to the moved message",
    );
    assert.ok(Date.now() - started < 4000, "it did not wait for the long answer");
    // The steer stayed queued: Pi answers it as well.
    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("echo: a steer")),
        "the answer to the message that stayed",
    );
    await assert.rejects(
        app.commands.moveQueued(id, owner(), Number(submissionId), "steer"),
        /already gone/,
    );
});

/** The queued messages of a conversation: the text each says, its mode, and who sent it. */
async function queued(app: App, id: ConversationId) {
    const items = (await app.harness.snapshot(InboxDoc, id, context))?.items ?? [];

    return Promise.all(
        items.map(async (item) => ({
            text: item.mode === "write" ? "" : JSON.stringify(item.content),
            mode: item.mode,
            by: await app.attribution.submitter(Number(item.id)),
        })),
    );
}

test("an Interrupt of one queued message leaves the 3 others, from 2 people, queued in order", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Alex", "guest").user;
    const by = [owner().id, guest.id, guest.id];

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "st-1" });
        await until(() => app.isBusy(id), "the run to start");
        await app.commands.submit(id, owner(), {
            text: "first of mine",
            mode: "followUp",
            requestId: "st-2",
        });
        await app.commands.submit(id, guest, {
            text: "guest steer",
            mode: "steer",
            requestId: "st-3",
        });
        const { submissionId } = await app.commands.submit(id, owner(), {
            text: "stream a long answer, moved",
            mode: "followUp",
            requestId: "st-4",
        });

        await app.commands.submit(id, guest, {
            text: "guest queue",
            mode: "followUp",
            requestId: "st-5",
        });
        await app.commands.moveQueued(id, owner(), Number(submissionId), "interrupt");
        // The moved message is the new run; the others wait behind it, in their order.
        await until(
            async () => (await queued(app, id)).length === 3,
            "the other messages to be queued again",
        );
        await until(
            async () => (await modelTexts(app, id)).some((text) => text.includes("moved")),
            "the moved message to go",
        );
        const waiting = await queued(app, id);

        assert.deepEqual(
            waiting.map((each) => each.mode),
            ["followUp", "steer", "followUp"],
        );
        assert.ok(waiting[0]!.text.includes("first of mine"));
        assert.ok(waiting[1]!.text.includes("guest steer"));
        assert.ok(waiting[2]!.text.includes("guest queue"));
        assert.deepEqual(
            waiting.map((each) => each.by),
            by,
        );
    } finally {
        await app.commands.abort(id, owner());
        app.config.removeUser(guest.id);
    }
});

test("an Interrupt task run again, or for a run that is gone, stops nothing and queues nothing twice", async () => {
    const id = await newSession();
    const task = (input: Interrupt) =>
        app.harness.commit(
            (tx) =>
                tx.createTask(app.commands.interruptTask, input, {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: id,
                }),
            context,
        );

    const finish = async (created: Awaited<ReturnType<typeof task>>) => {
        await app.harness.waitForTask(created, context);
    };

    const kept = {
        content: "kept",
        mode: "steer" as const,
        requestId: `u:${owner().id}:kept~1`,
    };

    try {
        await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "re-1" });
        await until(() => app.isBusy(id), "the run to start");
        const run = Number((await app.harness.snapshot(LiveDoc, id, context))?.run?.taskId);
        const input = { content: "after", requestId: `u:${owner().id}:int-1`, others: [kept] };

        // Resumed after the stop: the run it meant is gone, and this one (any other) is not its to stop.
        await finish(await task({ ...input, run: run + 1000 }));
        assert.ok(app.isBusy(id), "another run is not stopped");
        assert.equal((await queued(app, id)).length, 2);

        // Resumed after the send: the message and the others are found by their request ids, and nothing is stopped.
        await finish(await task({ ...input, run }));
        assert.ok(app.isBusy(id), "a message that went is not sent again, nor the run stopped");
        assert.equal((await queued(app, id)).length, 2);
        assert.deepEqual(
            (await queued(app, id)).map((each) => each.mode),
            ["followUp", "steer"],
        );
    } finally {
        await app.commands.abort(id, owner());
    }
});

test("after a restart, a person still moves their own queued message; to Steer or Interrupt only while driving", async () => {
    const dataDir = join(root, "move-restart");
    let again = await openApp(faux, dataDir);
    let alex: Awaited<ReturnType<typeof again.config.addUser>>["user"] | undefined;

    try {
        const first = ownerOf(again);

        alex = again.config.addUser("Alex", "guest").user;
        const id = await startSession(again);

        await again.commands.submit(id, first, { text: "stream a long answer", requestId: "rs-1" });
        await until(() => again.isBusy(id), "the run to start");
        const mine = await again.commands.submit(id, first, {
            text: "mine",
            mode: "steer",
            requestId: "rs-2",
        });
        const theirs = await again.commands.submit(id, alex, {
            text: "theirs",
            mode: "followUp",
            requestId: "rs-3",
        });

        await again.close();
        again = await openApp(faux, dataDir);
        alex = again.config.users.find((user) => user.name === "Alex")!;
        // Take turns, and Alex drives: the owner moves their own message to the queue all the same, and not Alex's.
        // Steer and Interrupt act on the run now: Alex's turn.
        await again.harness.commit(async (tx) => {
            const turns = await tx.doc(TurnsDoc, id);

            turns.on = true;
            turns.driver = alex!.id;
        }, context);
        await assert.rejects(
            again.commands.moveQueued(id, ownerOf(again), Number(theirs.submissionId), "steer"),
            /Only its sender/,
        );
        await again.commands.moveQueued(id, ownerOf(again), Number(mine.submissionId), "followUp");
        assert.equal(
            (await again.harness.snapshot(InboxDoc, id, context))?.items.find(
                (item) => Number(item.id) === Number(mine.submissionId),
            )?.mode,
            "followUp",
        );

        for (const mode of ["steer", "interrupt"]) {
            await assert.rejects(
                again.commands.moveQueued(id, ownerOf(again), Number(mine.submissionId), mode),
                /Alex is driving/,
            );
        }

        assert.ok(again.isBusy(id), "the run Alex drives goes on");
        await again.commands.abort(id, ownerOf(again));
    } finally {
        await again.close();
    }
});

test("an interrupt sent again with the same request id does not stop the run that it started", async () => {
    const id = await newSession();

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "r-1" });
    await until(() => app.isBusy(id), "the first run");
    const request = {
        text: "stream a long answer again",
        mode: "interrupt" as const,
        requestId: "r-2",
    };
    const first = await app.commands.submit(id, owner(), request);

    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("long answer again")),
        "the second run",
    );
    await until(() => app.isBusy(id), "the second run to stream");
    // A proxy or a client sends the same POST again, after a network drop.
    const again = await app.commands.submit(id, owner(), request);

    assert.equal(again.submissionId, first.submissionId);
    await (await app.harness.submission(first.submissionId, context))!.wait(context);
    const entries = await app.transcripts.allEntries(id, false);
    const last = entries.findLast((entry) => entry.kind === "assistant") as
        { stopReason?: string } | undefined;

    // The second run answers in full: the retry did not abort it.
    assert.equal(last?.stopReason, "stop");
});

test("requests with the wrong types are refused, and nothing odd is stored", async () => {
    const id = await newSession();

    await assert.rejects(
        app.commands.updateSession(id, owner(), { archived: "yes" as never }),
        /archived must be true or false/,
    );
    await assert.rejects(
        app.commands.configure(id, owner(), { thinkingLevel: "banana" }),
        /thinkingLevel must be one of/,
    );
    assert.equal(app.sessions().find((each) => each.id === Number(id))?.archived, undefined);
});

test("the harness disables the crash-loop guard for long task phases", async () => {
    const { Harness } = await import("@earendil-works/pi-durable");
    const opened = mock.method(Harness, "open");
    let isolated: App | undefined;

    try {
        isolated = await openApp(faux, join(root, "restart-settings"));
        const settings = opened.mock.calls[0]!.arguments[1].settings;

        assert.equal(
            (typeof settings === "function" ? settings() : settings)?.restartLimit,
            Infinity,
        );
    } finally {
        opened.mock.restore();
        await isolated?.close();
    }
});

test("failed harness initialization closes its opened storage before releasing the lock", async () => {
    const { Harness } = await import("@earendil-works/pi-durable");
    const dataDir = join(root, "failed-harness-initialization");
    let storageClosed = false;
    const failed = mock.method(Harness, "open", async (storage: Storage) => {
        const close = storage.close.bind(storage);

        mock.method(storage, "close", async (closeContext: Parameters<Storage["close"]>[0]) => {
            assert.equal(existsSync(join(dataDir, "harness.lock")), true);
            assert.equal(existsSync(join(dataDir, "harness.lock.identity")), true);
            await close(closeContext);
            storageClosed = true;
        });

        throw new Error("scripted harness failure");
    });

    try {
        await assert.rejects(openApp(faux, dataDir), /scripted harness failure/);
    } finally {
        failed.mock.restore();
    }

    assert.equal(storageClosed, true);
    assert.equal(existsSync(join(dataDir, "harness.lock")), false);
    assert.equal(existsSync(join(dataDir, "harness.lock.identity")), false);
    await (await openApp(faux, dataDir)).close();
});

test("a dead holder's lock is taken over; live legacy holders with normal or renamed commands are respected", async () => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const dataDir = join(root, "locks");

    mkdirSync(dataDir, { recursive: true });
    const lock = join(dataDir, "harness.lock");
    const openHere = () => openApp(faux, dataDir);
    // A changed command name is not proof that the old holder stopped.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        argv0: "not-node",
    });
    const node = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);

    try {
        writeFileSync(lock, "999999999\n");
        await (await openHere()).close();

        writeFileSync(lock, `${other.pid}\n`);
        await assert.rejects(
            openHere(),
            new RegExp(`already running on this data directory \\(pid ${other.pid}\\)`),
        );

        writeFileSync(lock, `${node.pid}\n`);
        await assert.rejects(
            openHere(),
            new RegExp(`already running on this data directory \\(pid ${node.pid}\\)`),
        );
    } finally {
        other.kill();
        node.kill();
        await Promise.all([once(other, "exit"), once(node, "exit")]);
    }
});

test("notes refuse a stale edit, and a mention reaches the person in another session", async () => {
    const id = await newSession();
    const other = await newSession();
    const alex = app.config.addUser("Alex", "guest").user;
    const elsewhere = fakeTab(other, alex);

    try {
        await app.attach(elsewhere.client);
        const saved = await app.collab.saveNotes(id, alex, "plan: ship it", 0);

        assert.equal(saved.rev, 1);
        await assert.rejects(
            app.collab.saveNotes(id, owner(), "stale edit", 0),
            /Alex changed the notes/,
        );

        const posted = await app.collab.postChat(id, owner(), {
            text: "@alex look at this, cc @Alexander",
            requestId: "m1",
        });

        assert.deepEqual(posted.mentions, [alex.id]);
        await until(
            () =>
                elsewhere.events.some(
                    (each) =>
                        each.event === "notice" &&
                        String(each.data.message).includes("mentioned you"),
                ),
            "Alex to hear about the mention elsewhere",
        );
    } finally {
        app.detach(elsewhere.client);
        app.config.removeUser(alex.id);
    }
});

test("invites carry a role and a session over HTTP, and viewers get 403 on steering routes", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (token: string, path: string, body?: unknown) =>
        fetch(`${base}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const id = await newSession();
    const joined: string[] = [];

    try {
        const invite = (await (
            await call(app.config.ownerToken, "invite", { role: "viewer", session: Number(id) })
        ).json()) as { code: string; grant: unknown };

        assert.deepEqual(invite.grant, { role: "viewer", session: String(id) });
        const redeemed = await fetch(`${base}/join/${invite.code}`, {
            method: "POST",
            body: "name=Watcher",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            redirect: "manual",
        });
        const token = decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(redeemed.headers.get("set-cookie") ?? "")![1]!,
        );
        const watcher = app.config.users.find((each) => each.name === "Watcher")!;

        joined.push(watcher.id);
        assert.equal(watcher.role, "viewer");
        assert.deepEqual(watcher.sessions, [String(id)]);
        assert.equal(
            (await call(token, `c/${id}/submit`, { text: "hi", requestId: "x" })).status,
            403,
        );
        assert.equal((await call(token, `c/${id}/abort`, {})).status, 403);
        assert.equal((await call(token, "invite", {})).status, 403);
        assert.equal((await call(token, "fs?path=/")).status, 403);
        // A folder the server cannot read is a 403 for the owner too, not a 500 (#265). Mode 0 does not stop
        // reads on Windows or for root: there the folder lists.
        const locked = join(root, "locked-folder");

        mkdirSync(locked, { mode: 0o000 });
        const readable = (() => {
            try {
                return readdirSync(locked) !== undefined;
            } catch {
                return false;
            }
        })();

        assert.equal(
            (await call(app.config.ownerToken, `fs?path=${encodeURIComponent(locked)}`)).status,
            readable ? 200 : 403,
        );
        chmodSync(locked, 0o700);
        assert.equal(
            (await call(token, "fs", { path: join(root, "made-by-watcher") })).status,
            403,
        );
        assert.equal((await call(token, `c/${id}/files`)).status, 403);
        assert.equal((await call(token, `c/${id}/view?path=README.md`)).status, 403);
        assert.equal((await call(token, `c/${id}/shell`, { command: "echo hi" })).status, 403);
        assert.equal((await call(token, `c/${id}/changes/revert`, { path: "a.txt" })).status, 403);
        assert.equal(
            (await call(token, `c/${id}/chat`, { text: "hello", requestId: "y" })).status,
            200,
        );
        assert.equal(
            (await call(token, `c/${Number(id) + 999}/chat`, { text: "hello", requestId: "z" }))
                .status,
            404,
        );
        const sessions = (await (await call(token, "sessions")).json()) as { id: number }[];

        assert.deepEqual(
            sessions.map((each) => each.id),
            [Number(id)],
        );
    } finally {
        for (const userId of joined) {
            app.config.removeUser(userId);
        }

        server.closeAllConnections();
        server.close();
    }
});

test("the owner signs another device in as the owner: owner only, once, no one new, and a new owner token signs it out", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const { Auth } = await import("../src/server/auth.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (token: string, path: string, body?: unknown) =>
        fetch(`${base}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const signIn = (code: string, site: string) =>
        fetch(`${base}/join/${code}`, {
            method: "POST",
            redirect: "manual",
            body: "",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                "sec-fetch-site": site,
            },
        });
    const id = await newSession();
    const guest = app.config.addUser("Gwen", "guest");
    const viewer = app.config.addUser("Vic", "viewer");

    try {
        // Only the owner makes one, and it is never for one session.
        const invite = (await (
            await call(app.config.ownerToken, "invite", { role: "owner" })
        ).json()) as { code: string; grant: unknown };

        assert.deepEqual(invite.grant, { role: "owner" });
        assert.equal((await call(guest.token, "invite", { role: "owner" })).status, 403);
        assert.equal((await call(viewer.token, "invite", { role: "owner" })).status, 403);
        assert.deepEqual(
            (
                (await (
                    await call(app.config.ownerToken, "invite", {
                        role: "owner",
                        session: Number(id),
                    })
                ).json()) as { grant: unknown }
            ).grant,
            { role: "owner" },
        );

        // Another site cannot spend it.
        assert.equal((await signIn(invite.code, "cross-site")).status, 403);
        assert.equal(
            (await fetch(`${base}/join/${invite.code}`)).status,
            200,
            "the invite still works",
        );

        // The device gets the owner's token, and no one new is made.
        const people = app.config.users.length;
        const signed = await signIn(invite.code, "same-origin");

        assert.equal(signed.status, 303);
        const cookie = decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(signed.headers.get("set-cookie") ?? "")![1]!,
        );

        assert.equal(cookie, app.config.ownerToken);
        assert.equal(app.config.users.length, people);
        const me = await fetch(`${base}/api/me`, { headers: { cookie: `pocket_auth=${cookie}` } });

        assert.equal(
            ((await me.json()) as { user: { id: string; role: string } }).user.id,
            owner().id,
        );

        // It works once.
        assert.equal((await signIn(invite.code, "same-origin")).status, 410);

        // An owner invite made by anyone else (past the API's check) signs no one in.
        const auth = new Auth(app.config);
        const forged = auth.createInvite(guest.user, { role: "owner" });

        assert.equal(auth.redeem(forged.code, ""), undefined);
        assert.equal(auth.invite(forged.code), undefined, "and it is spent");

        // A new owner token signs the device out.
        app.config.rotateOwnerToken();
        assert.equal(
            (await fetch(`${base}/api/me`, { headers: { cookie: `pocket_auth=${cookie}` } }))
                .status,
            401,
        );
    } finally {
        app.config.removeUser(guest.user.id);
        app.config.removeUser(viewer.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("an invite lasts as long as asked (an owner's always 15 minutes), outlives a restart, and ends when its maker moves on", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const { Auth } = await import("../src/server/auth.ts");
    const { ConfigStore } = await import("../src/server/config.ts");
    const { copyFileSync, mkdtempSync, readFileSync } = await import("node:fs");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (token: string, path: string, body: unknown) =>
        fetch(`${base}/api/${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });
    const make = async (body: unknown) =>
        (await (await call(app.config.ownerToken, "invite", body)).json()) as {
            code: string;
            expiresAt: number;
            minutes: number;
        };
    const live = async (code: string) => (await fetch(`${base}/join/${code}`)).status === 200;
    const guest = app.config.addUser("Gil", "guest");
    const MINUTE = 60_000;

    try {
        // As long as asked, 15 minutes when not said; an owner invite, 15 whatever is asked.
        for (const [body, minutes] of [
            [{}, 15],
            [{ minutes: 7 * 24 * 60, role: "owner" }, 15],
        ] as const) {
            const before = Date.now();
            const invite = await make(body);

            assert.equal(invite.minutes, minutes, JSON.stringify(body));
            assert.ok(
                invite.expiresAt >= before + minutes * MINUTE &&
                    invite.expiresAt <= Date.now() + minutes * MINUTE,
                JSON.stringify(body),
            );
        }

        // Kept in the data folder, by the code's hash: another start of the server (on a copy, which writes nothing back
        // here) finds it.
        const week = await make({ minutes: 7 * 24 * 60 });
        const copy = mkdtempSync(join(root, "config-"));

        copyFileSync(app.config.file, join(copy, "config.json"));
        const again = new Auth(new ConfigStore(copy));

        assert.deepEqual(again.invite(week.code), { role: "guest" });
        assert.ok(!readFileSync(app.config.file, "utf8").includes(week.code));

        // Only whoever made it ends it.
        assert.equal((await call(guest.token, "invite/cancel", { code: week.code })).status, 200);
        assert.ok(await live(week.code), "someone else cannot end it");
        assert.equal(
            (await call(app.config.ownerToken, "invite/cancel", { code: week.code })).status,
            200,
        );
        assert.ok(!(await live(week.code)), "its maker can");
        const guests = (await (await call(guest.token, "invite", { minutes: 60 })).json()) as {
            code: string;
        };

        await call(app.config.ownerToken, "invite/cancel", { code: guests.code });
        assert.ok(await live(guests.code), "not even the owner ends someone else's");

        // Two devices spending one at once: one gets in.
        const once = await make({ minutes: 60 });
        const both = await Promise.all(
            ["One", "Two"].map((name) =>
                fetch(`${base}/join/${once.code}`, {
                    method: "POST",
                    redirect: "manual",
                    body: `name=${name}`,
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                }),
            ),
        );

        assert.deepEqual(both.map((each) => each.status).sort(), [303, 410]);

        for (const name of ["One", "Two"]) {
            const joined = app.config.users.find((each) => each.name === name);

            if (joined !== undefined) {
                app.config.removeUser(joined.id);
            }
        }

        // It works until its time is up, and not after.
        const auth = new Auth(app.config);

        mock.timers.enable({ apis: ["Date"], now: Date.now() });

        try {
            const hour = auth.createInvite(owner(), { role: "guest" }, 60);
            const late = auth.createInvite(owner(), { role: "guest" }, 60);

            mock.timers.tick(59 * MINUTE);
            const inTime = auth.redeem(hour.code, "In Time");

            assert.equal(inTime?.user.role, "guest");
            app.config.removeUser(inTime!.user.id);
            mock.timers.tick(2 * MINUTE);
            assert.equal(auth.redeem(late.code, "Too Late"), undefined);
        } finally {
            mock.timers.reset();
        }

        // Someone removed takes the invites they made along.
        const leaving = app.config.addUser("Lee", "guest").user;
        const left = auth.createInvite(leaving, { role: "viewer" }, 24 * 60);

        app.config.removeUser(leaving.id);
        assert.equal(auth.invite(left.code), undefined);
        assert.ok(!(await live(left.code)));

        // Someone made view only may no longer invite: the join page no longer offers what they made.
        const demoted = app.config.addUser("Dee", "guest").user;
        const stale = auth.createInvite(demoted, { role: "guest" }, 60);

        app.config.updateUser(demoted.id, { role: "viewer" });
        assert.equal(auth.invite(stale.code), undefined);
        assert.ok(!(await live(stale.code)));
        app.config.removeUser(demoted.id);

        // A new owner token ends owner invites not yet used, which would hand it out; others stay.
        const mine = auth.createInvite(owner(), { role: "owner" });
        const theirs = auth.createInvite(owner(), { role: "guest" }, 24 * 60);

        app.config.rotateOwnerToken();
        assert.equal(auth.invite(mine.code), undefined);
        assert.deepEqual(auth.invite(theirs.code), { role: "guest" });
    } finally {
        app.config.removeUser(guest.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("people who signed in through a Cloudflare quick tunnel are removed once that tunnel is gone", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const owner = {
        authorization: `Bearer ${app.config.ownerToken}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };

    const join = async (name: string, host?: string): Promise<string> => {
        const { code } = (await (
            await fetch(`${base}/api/invite`, { method: "POST", headers: owner, body: "{}" })
        ).json()) as { code: string };
        const headers: Record<string, string> = {
            "content-type": "application/x-www-form-urlencoded",
            ...(host === undefined ? {} : { "x-forwarded-host": host }),
        };
        const joined = await fetch(`${base}/join/${code}`, {
            method: "POST",
            body: `name=${name}`,
            headers,
            redirect: "manual",
        });

        return decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(joined.headers.get("set-cookie") ?? "")![1]!,
        );
    };

    const named = (name: string) => app.config.users.find((each) => each.name === name);
    const before = app.access;

    try {
        await join("Tunnelled", "old-tunnel.trycloudflare.com");
        await join("Wifi");
        const legacy = await join("Legacy");

        assert.equal(named("Tunnelled")?.tunnel, "old-tunnel.trycloudflare.com");
        assert.equal(named("Wifi")?.tunnel, undefined);
        // Someone who joined before tunnels were recorded is tagged when their cookie comes back through one.
        await fetch(`${base}/api/me`, {
            headers: {
                cookie: `pocket_auth=${encodeURIComponent(legacy)}`,
                "x-forwarded-host": "old-tunnel.trycloudflare.com",
            },
        });
        assert.equal(named("Legacy")?.tunnel, "old-tunnel.trycloudflare.com");

        // A server restart keeps the tunnel: nobody is removed.
        app.setReach({
            mode: "cloudflare",
            label: "Cloudflare Tunnel",
            url: "https://old-tunnel.trycloudflare.com",
        });
        assert.ok(named("Tunnelled") && named("Legacy") && named("Wifi"));
        // A new tunnel: its address is new, so the old one's people go. Others and the owner stay.
        app.setReach({
            mode: "cloudflare",
            label: "Cloudflare Tunnel",
            url: "https://new-tunnel.trycloudflare.com",
        });
        assert.equal(named("Tunnelled"), undefined);
        assert.equal(named("Legacy"), undefined);
        assert.ok(named("Wifi"));
        assert.ok(app.config.users.some((each) => each.role === "owner"));
    } finally {
        app.access = before;

        for (const name of ["Tunnelled", "Wifi", "Legacy"]) {
            const user = named(name);

            if (user !== undefined) {
                app.config.removeUser(user.id);
            }
        }

        server.closeAllConnections();
        server.close();
    }
});

test("the web edge: page policy, local redirects, asked account switches, no cross-site sign-ins, clean uploads, scoped people", async () => {
    const { createServer, request: rawRequest } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const { createHash } = await import("node:crypto");
    const { existsSync, readdirSync, readFileSync } = await import("node:fs");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const ownerToken = app.config.ownerToken;
    const id = await newSession();
    const other = await newSession();
    const guest = app.config.addUser("Gus", "guest");
    const scoped = app.config.addUser("Sam", "viewer", [String(id)]);
    const elsewhere = app.config.addUser("Eve", "guest", [String(other)]);
    const cookie = (response: Response) => response.headers.get("set-cookie") ?? "";

    try {
        // The app page allows its own import map by hash and nothing from other sites.
        const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
        const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!;

        for (const path of ["/", `/s/${id}`, "/index.html"]) {
            const policy = (await fetch(base + path)).headers.get("content-security-policy") ?? "";

            assert.ok(
                policy.includes(`'sha256-${createHash("sha256").update(map).digest("base64")}'`),
                `${path} allows the import map`,
            );
            assert.match(policy, /img-src 'self' data: blob:;/);
            assert.match(policy, /connect-src 'self';/);
            assert.match(policy, /frame-ancestors 'self'/);
        }

        // After signing in, only paths on this server.
        const login = (query: string, headers: Record<string, string> = {}) =>
            fetch(`${base}/login?${query}`, { redirect: "manual", headers });

        for (const next of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/"]) {
            assert.equal(
                (await login(`token=${ownerToken}&next=${encodeURIComponent(next)}`)).headers.get(
                    "location",
                ),
                "/",
                next,
            );
        }

        assert.equal(
            (await login(`token=${ownerToken}&next=${encodeURIComponent(`/s/${id}`)}`)).headers.get(
                "location",
            ),
            `/s/${id}`,
        );

        // A link for someone else asks before switching; only a same-site post switches.
        const asked = await login(`token=${guest.token}`, { cookie: `pocket_auth=${ownerToken}` });

        assert.equal(asked.status, 200);
        assert.equal(cookie(asked), "");
        const post = (path: string, body: string, site: string) =>
            fetch(base + path, {
                method: "POST",
                redirect: "manual",
                body,
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    "sec-fetch-site": site,
                },
            });
        const forged = await post("/login", `token=${guest.token}`, "cross-site");

        assert.equal(forged.status, 403);
        assert.equal(cookie(forged), "");
        const switched = await post("/login", `token=${guest.token}`, "same-origin");

        assert.equal(switched.status, 303);
        assert.match(
            cookie(switched),
            new RegExp(`pocket_auth=${encodeURIComponent(guest.token)}`),
        );
        assert.equal(
            cookie(
                await login(`token=${ownerToken}`, { cookie: `pocket_auth=${ownerToken}` }),
            ).includes("pocket_auth="),
            true,
            "the same person signs in without asking",
        );

        // Another site cannot spend an invite on this browser.
        const invite = (await (
            await fetch(`${base}/api/invite`, {
                method: "POST",
                body: "{}",
                headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
            })
        ).json()) as { code: string };

        assert.equal(
            (await post(`/join/${invite.code}`, "name=Mallory", "cross-site")).status,
            403,
        );
        assert.equal(
            (await fetch(`${base}/join/${invite.code}`)).status,
            200,
            "the invite still works",
        );

        // Uploads: none for a conversation that does not exist, and nothing left of one cut off midway.
        const uploads = join(root, "data", "uploads");
        const missing = await fetch(`${base}/api/c/987654/upload?name=x.txt`, {
            method: "POST",
            body: "x",
            headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(missing.status, 404);
        assert.equal(existsSync(join(uploads, "987654")), false);
        const big = await fetch(`${base}/api/c/${id}/upload?name=big.bin`, {
            method: "POST",
            body: "x",
            headers: {
                authorization: `Bearer ${ownerToken}`,
                "x-pocket": "1",
                "content-length": "1",
            },
        });

        assert.equal(big.status, 200);
        const before = readdirSync(join(uploads, String(id))).length;

        await new Promise<void>((resolve) => {
            const cut = rawRequest({
                port,
                method: "POST",
                path: `/api/c/${id}/upload?name=cut.bin`,
                headers: {
                    authorization: `Bearer ${ownerToken}`,
                    "x-pocket": "1",
                    "content-length": "1000000",
                },
            });

            cut.on("error", () => resolve());
            cut.write(Buffer.alloc(1000));
            setTimeout(() => cut.destroy(), 200);
        });
        await until(
            () => readdirSync(join(uploads, String(id))).length === before,
            "the cut-off upload to be removed",
        );
        const declared = await new Promise<number>((resolve) => {
            const huge = rawRequest({
                port,
                method: "POST",
                path: `/api/c/${id}/upload?name=huge.bin`,
                headers: {
                    authorization: `Bearer ${ownerToken}`,
                    "x-pocket": "1",
                    "content-length": String(60 * 1024 * 1024),
                },
            });

            huge.on("response", (response) => resolve(response.statusCode ?? 0));
            huge.on("error", () => resolve(-1));
            huge.write("x");
        });

        assert.equal(declared, 413, "an upload declared too big is refused before it is read");
        // Two pasted images, both image.png, at the same moment: two files.
        const paste = () =>
            fetch(`${base}/api/c/${id}/upload?name=image.png`, {
                method: "POST",
                body: crypto.randomUUID(),
                headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
            }).then((response) => response.json() as Promise<{ path: string }>);
        const [first, second] = await Promise.all([paste(), paste()]);

        assert.notEqual(first.path, second.path);
        assert.notEqual(readFileSync(first.path, "utf8"), readFileSync(second.path, "utf8"));

        // People invited to one session see only the people who share it, without anyone's session limits.
        const seen = (await (
            await fetch(`${base}/api/users`, {
                headers: { authorization: `Bearer ${scoped.token}` },
            })
        ).json()) as { name: string; sessions?: number[] }[];

        assert.ok(
            seen.some((each) => each.name === "Gus") && seen.some((each) => each.name === "Sam"),
        );
        assert.ok(
            !seen.some((each) => each.name === "Eve"),
            "someone limited to another session stays hidden",
        );
        assert.ok(seen.every((each) => each.sessions === undefined));
        const all = (await (
            await fetch(`${base}/api/users`, { headers: { authorization: `Bearer ${ownerToken}` } })
        ).json()) as { name: string; sessions?: number[] }[];

        assert.deepEqual(all.find((each) => each.name === "Eve")?.sessions, [Number(other)]);
    } finally {
        for (const each of [guest, scoped, elsewhere]) {
            app.config.removeUser(each.user.id);
        }

        server.closeAllConnections();
        server.close();
    }
});

test("access holds: a refused tab hears nothing, narrowed access evicts, removal closes tabs, files stay in the session", async () => {
    const id = await newSession();
    const other = await newSession();
    const sam = app.config.addUser("Sam", "guest", [String(id)]).user;
    const vee = app.config.addUser("Vee", "viewer").user;
    const sneaky = fakeTab(other, sam);
    const samTab = fakeTab(id, sam);
    const veeTab = fakeTab(id, vee);
    let closed = 0;

    (veeTab.client as { close?: () => void }).close = () => closed++;

    try {
        // A tab pointed at a session Sam may not see gets "missing", then nothing about that session.
        await app.attach(sneaky.client);
        assert.equal(sneaky.client.conversationId, undefined);
        await app.commands.updateSession(other, owner(), { title: "Secret plans" });
        app.notice("warning", "server-wide detail");
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(
            !sneaky.events.some((each) => each.event === "notice"),
            "no notices from the other session or the server",
        );
        assert.ok(
            !(app.sessions(owner()).find((each) => each.id === Number(other))?.people ?? []).some(
                (each) => each.id === sam.id,
            ),
        );

        // Narrowing Sam's access takes his tab out of the session at once.
        await app.attach(samTab.client);
        app.setAccess(owner(), sam.id, { sessions: [String(other)] });
        assert.match(String(samTab.last("missing")?.message), /no longer shared/);
        await app.collab.postChat(id, owner(), { text: "after the change", requestId: "acc-1" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(
            !samTab.events.some(
                (each) =>
                    each.event === "chat" && JSON.stringify(each.data).includes("after the change"),
            ),
        );

        // Viewers load images only from the session's folder.
        const { writeFileSync } = await import("node:fs");
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAABJRU5ErkJggg==",
            "base64",
        );

        writeFileSync(join(work, "inside.png"), png);
        writeFileSync(join(root, "outside.png"), png);
        assert.equal(
            await app.workspace.conversationFile(vee, id, "inside.png"),
            realpathSync(join(work, "inside.png")),
        );
        await assert.rejects(
            app.workspace.conversationFile(vee, id, join(root, "outside.png")),
            /not found/,
        );
        await assert.rejects(
            app.workspace.conversationFile(vee, id, "../outside.png"),
            /not found/,
        );
        assert.equal(
            await app.workspace.conversationFile(owner(), id, join(root, "outside.png")),
            join(root, "outside.png"),
        );

        // Removing Vee closes her tab.
        await app.attach(veeTab.client);
        app.removeUser(owner(), vee.id);
        assert.equal(closed, 1);
        assert.ok(veeTab.events.some((each) => each.event === "closing"));
    } finally {
        for (const tab of [sneaky, samTab, veeTab]) {
            app.detach(tab.client);
        }

        app.config.removeUser(sam.id);
        app.config.removeUser(vee.id);
    }
});

test("an invite stops working when its creator loses the right to invite", async () => {
    const { Auth } = await import("../src/server/auth.ts");
    const auth = new Auth(app.config);
    const guest = app.config.addUser("Gil", "guest").user;

    try {
        const { code } = auth.createInvite(guest, { role: "guest" });

        app.setAccess(owner(), guest.id, { role: "viewer" });
        assert.equal(auth.redeem(code, "Mallory"), undefined);
        assert.ok(!app.config.users.some((each) => each.name === "Mallory"));
        const fine = auth.createInvite(owner(), { role: "viewer" });
        const joined = auth.redeem(fine.code, "Okay");

        assert.equal(joined?.user.role, "viewer");
        app.config.removeUser(joined!.user.id);
    } finally {
        app.config.removeUser(guest.id);
    }
});

test("sessions and artifacts survive closing and reopening the storage", async () => {
    const id = await newSession();

    await say(id, "make an artifact for the restart test");
    await app.close();
    app = await open();
    assert.ok(app.sessions().some((each) => each.id === Number(id)));
    assert.equal((await app.artifactBody(id, "demo-page", undefined)).content, "<h1>one</h1>");
});

test("an extension reads a session's messages a page at a time, as its person may", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const id = await newSession();
    const other = await newSession();

    for (const text of ["first", "second", "third", "fourth", "fifth"]) {
        await say(id, text);
    }

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const elsewhere = app.config.addUser("Sam", "guest", [String(other)]);
    const call = (token: string, query: string, session = id) =>
        fetch(`http://127.0.0.1:${port}/api/c/${session}/messages${query}`, {
            headers: { authorization: `Bearer ${token}` },
        });

    type Page = { messages: { id: number; kind: string; text: string }[]; before: number | null };
    const page = async (query: string) =>
        (await (await call(app.config.ownerToken, query)).json()) as Page;

    try {
        const newest = await page("?limit=2");

        assert.deepEqual(
            newest.messages.map((each) => [each.kind, each.text]),
            [
                ["user", "fourth"],
                ["user", "fifth"],
            ],
            "only people's messages, oldest first",
        );
        assert.equal(newest.before, newest.messages[0]!.id);

        const older = await page(`?limit=2&before=${newest.before}`);

        assert.deepEqual(
            older.messages.map((each) => each.text),
            ["second", "third"],
        );

        const first = await page(`?limit=2&before=${older.before}`);

        assert.deepEqual(
            first.messages.map((each) => each.text),
            ["first"],
        );
        assert.equal(first.before, null, "the start has no cursor");
        assert.equal((await page("")).messages.length, 5, "50 by default");

        // A cursor that is not a message of the context is stale, not the start.
        assert.equal((await call(app.config.ownerToken, `?before=999999999`)).status, 409);

        for (const bad of ["?limit=0", "?limit=201", "?limit=x", "?before=-3", "?before=abc"]) {
            assert.equal((await call(app.config.ownerToken, bad)).status, 400, bad);
        }

        assert.equal((await call(elsewhere.token, "")).status, 404, "not their session");
        assert.equal((await call(elsewhere.token, "", other)).status, 200, "their own session");
        assert.equal(
            (await fetch(`http://127.0.0.1:${port}/api/c/${id}/messages`)).status,
            401,
            "signed out",
        );
    } finally {
        app.config.removeUser(elsewhere.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("only the owner may show a path in the server's file manager, and only one that is there", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const id = await newSession();
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const guest = app.config.addUser("Gil", "guest");
    const call = (token: string, body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/c/${id}/reveal`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

    try {
        // A real path for the owner would open a window: these stop before any command runs.
        assert.equal((await call(guest.token, { path: "." })).status, 403);
        assert.equal((await call(app.config.ownerToken, { path: "" })).status, 400);
        assert.equal((await call(app.config.ownerToken, { path: "no/such/file.txt" })).status, 404);
    } finally {
        app.config.removeUser(guest.user.id);
        server.closeAllConnections();
        server.close();
    }
});

test("a last-seen time that cannot be saved does not stop the server", async () => {
    const id = await newSession();
    const tab = fakeTab(id, owner());
    const update = mock.method(app.config, "updateUser", () => {
        throw new Error("ENOSPC: no space left on device, write");
    });

    try {
        await app.attach(tab.client);
        app.detach(tab.client);
        assert.ok(update.mock.callCount() >= 1, "it tried to save");
    } finally {
        update.mock.restore();
    }

    // The app goes on as before.
    await say(id, "still here");
    assert.ok((await modelTexts(app, id)).some((text) => text.includes("echo: still here")));
});

test("an Interrupt stops the run it was made for, not one that started after that run ended", async () => {
    const id = await newSession();
    let replacement: Awaited<ReturnType<typeof app.commands.submit>> | undefined;

    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "race-old" });
    await until(() => app.isBusy(id), "the first run");
    const run = Number((await app.harness.snapshot(LiveDoc, id, context))?.run?.taskId);

    // The task's step, with the first run ended and a second one started between its look and its stop.
    await app.commands.interruptTask.definition.phases.send(
        { input: { content: "moved", requestId: `u:${owner().id}:race-interrupt`, run } } as never,
        {
            conversationId: id,
            commit: app.harness.commit.bind(app.harness),
            conversation: async () => {
                // The first run ends (awaited, so the next message starts a run of its own).
                await (await app.harness.conversation(id, context))!.abort(context);
                replacement = await app.commands.submit(id, owner(), {
                    text: "stream a long answer",
                    requestId: "race-new",
                });
                // Going, or already answered: either way, it started.
                await until(
                    async () =>
                        app.isBusy(id) ||
                        (
                            await (await app.harness.submission(
                                replacement!.submissionId!,
                                context,
                            ))!.status(context)
                        ).status !== "queued",
                    "the second run",
                );

                return app.harness.conversation(id, context);
            },
            report: (error: unknown) => assert.fail(String(error)),
        } as never,
        context,
    );
    const status = await (await app.harness.submission(
        replacement!.submissionId!,
        context,
    ))!.status(context);

    assert.notEqual(status.status, "unanswered", "the second run goes on");
    await app.commands.abort(id, owner());
});
