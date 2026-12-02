// Hush, the local dictation module: who may use its routes, and a dictation through its real engine process, with a
// stand-in for `onnxruntime-node` and `@huggingface/tokenizers` (a Silero VAD stand-in that hears any loud sample,
// and a Moonshine stand-in that counts what it got), so the test downloads nothing. Before setup, dictation says so;
// set up, words come back as phrases settle.
import { type App, cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHash } from "node:crypto";
import { createHandler } from "../src/server/http.ts";
import { swapIn } from "../src/server/extensions/hush.ts";
import { fakeEngine, fakeRuntime } from "./hush-fake.ts";

const dataDir = join(root, "data");
const hush = join(dataDir, "models", "hush");
let app: App;
let server: Server;
let base = "";
const people: Record<string, { token: string }> = {};
/** A stand-in for the models' release: a manifest and its files, which a test can spoil. */
const release: Record<string, Buffer> = {};
const files = [
    "encoder_model_quantized.onnx",
    "decoder_model_merged_quantized.onnx",
    "tokenizer.json",
    "silero_vad.onnx",
];
const host = createServer((request, response) => {
    const body = release[(request.url ?? "").split("/").at(-1) ?? ""];

    response.writeHead(body === undefined ? 404 : 200).end(body);
});

for (const name of files) {
    release[name] = Buffer.from(`model file ${name}`);
}

release["manifest.json"] = Buffer.from(
    JSON.stringify({
        schemaVersion: 1,
        version: "0.0.1",
        files: Object.fromEntries(
            files.map((name) => [
                name,
                {
                    bytes: release[name]!.length,
                    sha256: createHash("sha256").update(release[name]!).digest("hex"),
                },
            ]),
        ),
    }),
);

/** 16 kHz 16-bit PCM in base64: \`seconds\` of a loud square wave, or of silence. */
function pcm(seconds: number, loud: boolean): string {
    const samples = new Int16Array(Math.round(16_000 * seconds));

    if (loud) {
        samples.forEach((_, index) => (samples[index] = index % 40 < 20 ? 16_000 : -16_000));
    }

    return Buffer.from(samples.buffer).toString("base64");
}

async function call(who: string, path: string, method = "GET", body?: unknown) {
    const response = await fetch(`${base}/api/x/hush/${path}`, {
        method,
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

before(async () => {
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    process.env.PI_POCKET_HUSH_URL = `http://127.0.0.1:${(host.address() as { port: number }).port}/v0`;
    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    people.owner = { token: app.config.ownerToken };
    people.Gale = { token: app.config.addUser("Gale", "guest").token };
    people.Vic = { token: app.config.addUser("Vic", "viewer").token };
});

after(async () => {
    host.closeAllConnections();
    host.close();
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("Hush is off until the owner turns it on, and then waits for setup", async () => {
    assert.equal((await call("owner", "status")).status, 404, "off by default");
    await app.setExtensionEnabled(owner(app), "hush.ts", true);

    const status = await call("owner", "status");

    assert.equal(status.status, 200);
    assert.match(String(status.data.state), /^(missing|unavailable)$/);
    assert.equal((await call("Gale", "status")).status, 200, "a guest who steers uses the mic");
    assert.equal((await call("Vic", "status")).status, 404, "a viewer types nothing");
    assert.equal(
        (await call("Gale", "setup", "POST", {})).status,
        404,
        "only the owner sets it up",
    );

    const early = await call("Gale", "listen", "POST", { pcm: pcm(0.2, true) });

    assert.equal(early.status, 409);
    assert.match(String(early.data.error), /not set up/);
});

test("Set up downloads each file the manifest lists, and refuses one that does not match", async () => {
    // The engine is there already: setup only downloads the model.
    fakeEngine(hush, { model: false });

    const settled = async () => {
        for (let tries = 0; tries < 200; tries++) {
            const { data } = await call("owner", "status");

            if (data.state !== "installing") {
                return data;
            }

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error("setup did not end");
    };

    const good = release["tokenizer.json"]!;

    release["tokenizer.json"] = Buffer.from(`model file tokenizer.jsoz`);
    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const spoiled = await settled();

    assert.equal(spoiled.state, "failed");
    assert.match(String(spoiled.detail), /tokenizer\.json does not match its checksum/);
    assert.ok(!existsSync(join(hush, "moonshine-base-int8")), "nothing half done is left");

    release["tokenizer.json"] = good;
    await call("owner", "setup", "POST", {});
    assert.equal((await settled()).state, "ready");
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "tokenizer.json"), "utf8"),
        "model file tokenizer.json",
    );
});

test("Hush advertises an in-place model update, keeps the old model on failure, and swaps atomically on success", async () => {
    const settled = async () => {
        for (let tries = 0; tries < 200; tries++) {
            const { data } = await call("owner", "status");

            if (data.state !== "installing") {
                return data;
            }

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error("update did not end");
    };

    // Previous test installed version "0.0.1" from the mock release, while hush.ts pins a newer version.
    const beforeUpdate = (await call("owner", "status")).data;
    const latestVersion = String(beforeUpdate.latestVersion);

    assert.equal(beforeUpdate.state, "ready");
    assert.equal(beforeUpdate.version, "0.0.1");
    assert.equal(beforeUpdate.updateAvailable, true);
    assert.match(String(beforeUpdate.detail), new RegExp(`Update to v${latestVersion} available`));

    // Serve the pinned version, first with a spoiled checksum: old model must remain ready and intact.
    const updatedTokenizer = Buffer.from(`model file tokenizer.json v${latestVersion}`);

    release["tokenizer.json"] = Buffer.from(`spoiled tokenizer bytes v${latestVersion}`);
    release["manifest.json"] = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            version: latestVersion,
            files: Object.fromEntries(
                files.map((name) => {
                    const bytes = name === "tokenizer.json" ? updatedTokenizer : release[name]!;

                    return [
                        name,
                        {
                            bytes: bytes.length,
                            sha256: createHash("sha256").update(bytes).digest("hex"),
                        },
                    ];
                }),
            ),
        }),
    );

    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const failedUpdate = await settled();

    assert.equal(failedUpdate.state, "ready", "existing model stays ready when update fails");
    assert.equal(failedUpdate.version, "0.0.1");
    assert.equal(failedUpdate.updateAvailable, true);
    assert.match(String(failedUpdate.updateError), /tokenizer\.json does not match its checksum/);
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "tokenizer.json"), "utf8"),
        "model file tokenizer.json",
    );

    // Fix the served file and retry: model updates atomically in place and clears updateAvailable.
    release["tokenizer.json"] = updatedTokenizer;
    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const updated = await settled();

    assert.equal(updated.state, "ready");
    assert.equal(updated.version, latestVersion);
    assert.equal(updated.updateAvailable, undefined);
    assert.equal(updated.updateError, undefined);
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "tokenizer.json"), "utf8"),
        `model file tokenizer.json v${latestVersion}`,
    );
});

test("Hush reuses Pulse Nano's ONNX runtime when present, and Remove leaves it intact", async () => {
    const sharedRuntime = join(dataDir, "models", "pulse-nano-runtime");

    rmSync(join(hush, "runtime"), { recursive: true, force: true });
    fakeRuntime(sharedRuntime);

    assert.equal((await call("owner", "status")).data.state, "ready");
    assert.equal((await call("owner", "setup", "DELETE")).status, 200);
    assert.equal((await call("owner", "status")).data.state, "missing");
    assert.match(
        String((await call("owner", "status")).data.detail),
        /reuses the local ONNX runtime/,
    );
    assert.ok(existsSync(join(sharedRuntime, "package.json")), "shared runtime is not deleted");
    rmSync(sharedRuntime, { recursive: true, force: true });
});

test("a dictation goes through the engine: phrases settle as they end, the rest when it stops", async () => {
    fakeEngine(hush);

    assert.equal((await call("owner", "status")).data.state, "ready");

    // Two seconds of speech, then quiet: the phrase settles.
    let answer = await call("Gale", "listen", "POST", { pcm: pcm(2, true) });

    assert.equal(answer.status, 200, JSON.stringify(answer.data));

    const stream = answer.data.stream as string;

    assert.deepEqual(answer.data.final, []);
    assert.equal(answer.data.partial, "zyzzyva zyzzyva", "words still coming show");
    answer = await call("Gale", "listen", "POST", { stream, pcm: pcm(1, false) });
    assert.deepEqual(answer.data.final, ["zyzzyva zyzzyva"]);
    assert.equal(answer.data.partial, "");

    // Someone else cannot add to it.
    assert.equal(
        (await call("owner", "listen", "POST", { stream, pcm: pcm(0.1, false) })).status,
        404,
    );

    // A phrase cut off by the stop settles at once, and the dictation is gone.
    answer = await call("Gale", "listen", "POST", { stream, pcm: pcm(1, true), end: true });
    assert.deepEqual(answer.data.final, ["zyzzyva"]);
    assert.equal((await call("Gale", "listen", "POST", { stream, pcm: "" })).status, 404);

    // Four seconds in one piece is the most a piece may hold; more is refused.
    const four = await call("Gale", "listen", "POST", { pcm: pcm(4, false), end: true });

    assert.equal(four.status, 200, JSON.stringify(four.data));

    // Too much audio in one piece is refused.
    assert.equal((await call("Gale", "listen", "POST", { pcm: pcm(5, false) })).status, 400);
});

test("nothing heard is written to the data folder", () => {
    const files: string[] = [];

    const walk = (folder: string) => {
        for (const name of readdirSync(folder)) {
            const path = join(folder, name);

            if (lstatSync(path).isSymbolicLink()) {
                continue;
            }

            if (statSync(path).isDirectory()) {
                walk(path);
            } else {
                files.push(path);
            }
        }
    };

    walk(dataDir);

    for (const file of files) {
        if (statSync(file).size < 50_000_000) {
            assert.ok(
                !readFileSync(file).includes("zyzzyva zyzzyva"),
                `${file} holds a transcript`,
            );
        }
    }
});

test("a replacement folder swaps in whole, and the working one is kept when the swap fails", async () => {
    const parent = mkdtempSync(join(tmpdir(), "hush-swap-"));
    const target = join(parent, "model");

    try {
        mkdirSync(target);
        writeFileSync(join(target, "file"), "old");

        await swapIn(target, async (folder) => {
            writeFileSync(join(folder, "file"), "new");
        });
        assert.equal(readFileSync(join(target, "file"), "utf8"), "new");
        assert.deepEqual(readdirSync(parent), ["model"], "no backup or staging folder is left");

        // The replacement is lost before it can be renamed in: the working model stays, and nothing else is left.
        await assert.rejects(
            swapIn(target, async (folder) => {
                rmSync(folder, { recursive: true });
            }),
        );
        assert.equal(readFileSync(join(target, "file"), "utf8"), "new");
        assert.deepEqual(readdirSync(parent), ["model"]);

        // A replacement that fails to download leaves the working model alone.
        await assert.rejects(
            swapIn(target, async () => {
                throw new Error("offline");
            }),
            /offline/,
        );
        assert.equal(readFileSync(join(target, "file"), "utf8"), "new");
        assert.deepEqual(readdirSync(parent), ["model"]);
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});

test("a folder that is a symbolic link is never replaced", async () => {
    const parent = mkdtempSync(join(tmpdir(), "hush-swap-link-"));
    const real = join(parent, "real");
    const target = join(parent, "model");

    try {
        mkdirSync(real);
        writeFileSync(join(real, "file"), "old");
        symlinkSync(real, target, "dir");

        await assert.rejects(
            swapIn(target, async (folder) => {
                writeFileSync(join(folder, "file"), "new");
            }),
            /symbolic link/,
        );
        assert.ok(lstatSync(target).isSymbolicLink());
        assert.equal(readFileSync(join(real, "file"), "utf8"), "old");
        assert.deepEqual(readdirSync(parent).sort(), ["model", "real"]);
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});
