// Hush, the local dictation module: who may use its routes, and a dictation through its real engine process, with a
// stand-in for `onnxruntime-node` (a Silero VAD stand-in that hears any loud sample, and a Moonshine stand-in that
// counts what it got), so the test downloads nothing. Before setup, dictation says so; set up, words come back as
// phrases settle.
import { type App, cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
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
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHash } from "node:crypto";
import { createHandler } from "../src/server/http.ts";
import { TIERS } from "../src/server/extensions/hush.ts";
import {
    fetchKeepingHttps,
    readModelManifest,
    swapIn,
} from "../src/server/extensions/local-models/local-model.ts";
import { FAKE_TDT_VOCAB, fakeEngine, fakeRuntime } from "./hush-fake.ts";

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
    "vocab.json",
    "silero_vad.onnx",
];
/** The Accurate tier's release, under `/acc/`: its own manifest, with `arch: "nemo-tdt"`. */
const accurate: Record<string, Buffer> = {};
const accurateFiles = [
    "encoder-model.int4.onnx",
    "decoder_joint-model.int8.onnx",
    "vocab.txt",
    "silero_vad.onnx",
];
/**
 * The Multilingual tier's release, under `/multi/`: `encoder-model.int8.onnx` and no `preoptimized` flag, matching the
 * upstream Parakeet TDT 0.6B v3 INT8 ONNX export.
 */
const multilingual: Record<string, Buffer> = {};
const multilingualFiles = [
    "encoder-model.int8.onnx",
    "decoder_joint-model.int8.onnx",
    "vocab.txt",
    "silero_vad.onnx",
];
const fetched: string[] = [];
const host = createServer((request, response) => {
    const url = request.url ?? "";
    const bucket = url.startsWith("/acc/")
        ? accurate
        : url.startsWith("/multi/")
          ? multilingual
          : release;
    const body = bucket[url.split("/").at(-1) ?? ""];

    fetched.push(url);
    response.writeHead(body === undefined ? 404 : 200).end(body);
});

for (const name of accurateFiles) {
    accurate[name] = Buffer.from(name === "vocab.txt" ? FAKE_TDT_VOCAB : `model file ${name}`);
}

accurate["manifest.json"] = Buffer.from(
    JSON.stringify({
        schemaVersion: 1,
        version: "1.0.0",
        tier: "accurate",
        arch: "nemo-tdt",
        featuresSize: 128,
        preoptimized: true,
        files: Object.fromEntries(
            accurateFiles.map((name) => [
                name,
                {
                    bytes: accurate[name]!.length,
                    sha256: createHash("sha256").update(accurate[name]!).digest("hex"),
                },
            ]),
        ),
    }),
);

for (const name of multilingualFiles) {
    multilingual[name] = Buffer.from(name === "vocab.txt" ? FAKE_TDT_VOCAB : `model file ${name}`);
}

multilingual["manifest.json"] = Buffer.from(
    JSON.stringify({
        schemaVersion: 1,
        version: "1.0.0",
        tier: "multilingual",
        arch: "nemo-tdt",
        featuresSize: 128,
        files: Object.fromEntries(
            multilingualFiles.map((name) => [
                name,
                {
                    bytes: multilingual[name]!.length,
                    sha256: createHash("sha256").update(multilingual[name]!).digest("hex"),
                },
            ]),
        ),
    }),
);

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
    process.env.PI_POCKET_HUSH_ACCURATE_URL = `http://127.0.0.1:${(host.address() as { port: number }).port}/acc`;
    process.env.PI_POCKET_HUSH_MULTILINGUAL_URL = `http://127.0.0.1:${(host.address() as { port: number }).port}/multi`;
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
    assert.match(
        String(early.data.error),
        /not set up\. The owner sets it up in Menu → Pocket Models/,
    );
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

    const good = release["vocab.json"]!;

    release["vocab.json"] = Buffer.from(`model file vocab.jsoz`);
    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const spoiled = await settled();

    assert.equal(spoiled.state, "failed");
    assert.match(String(spoiled.detail), /vocab\.json does not match its checksum/);
    assert.ok(!existsSync(join(hush, "moonshine-base-int8")), "nothing half done is left");

    release["vocab.json"] = good;
    await call("owner", "setup", "POST", {});
    assert.equal((await settled()).state, "ready");
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "vocab.json"), "utf8"),
        "model file vocab.json",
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
    const updatedVocab = Buffer.from(`model file vocab.json v${latestVersion}`);

    release["vocab.json"] = Buffer.from(`spoiled vocab bytes v${latestVersion}`);
    release["manifest.json"] = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            version: latestVersion,
            preoptimized: true,
            slimGraph: true,
            optLevel: "extended",
            files: Object.fromEntries(
                files.map((name) => {
                    const bytes = name === "vocab.json" ? updatedVocab : release[name]!;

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
    assert.match(String(failedUpdate.updateError), /vocab\.json does not match its checksum/);
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "vocab.json"), "utf8"),
        "model file vocab.json",
    );

    // Fix the served file and retry: model updates atomically in place and clears updateAvailable.
    release["vocab.json"] = updatedVocab;
    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const updated = await settled();

    assert.equal(updated.state, "ready");
    assert.equal(updated.version, latestVersion);
    assert.equal(updated.updateAvailable, undefined);
    assert.equal(updated.updateError, undefined);
    assert.equal(
        readFileSync(join(hush, "moonshine-base-int8", "vocab.json"), "utf8"),
        `model file vocab.json v${latestVersion}`,
    );
});

test("a v0.3.0 install with tokenizer.json stays installed, offers the update, and updates cleanly", async () => {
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

    rmSync(join(hush, "moonshine-base-int8"), { recursive: true, force: true });
    fakeEngine(hush, { legacy: true });

    const legacyStatus = (await call("owner", "status")).data;

    assert.equal(legacyStatus.state, "ready", "v0.3.0 with tokenizer.json reads as installed");
    assert.equal(legacyStatus.version, "0.3.0");
    assert.equal(legacyStatus.latestVersion, "0.3.1");
    assert.equal(legacyStatus.updateAvailable, true);
    assert.match(String(legacyStatus.detail), /Update to v0\.3\.1 available/);

    // Updating swaps in the v0.3.1 vocab.json layout.
    assert.equal((await call("owner", "setup", "POST", {})).status, 200);

    const updated = await settled();

    assert.equal(updated.state, "ready");
    assert.equal(updated.version, "0.3.1");
    assert.equal(updated.updateAvailable, undefined);
    assert.ok(existsSync(join(hush, "moonshine-base-int8", "vocab.json")));
    assert.ok(!existsSync(join(hush, "moonshine-base-int8", "tokenizer.json")));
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

test("the engine skips caching pre-optimized slim models, and caches un-optimized legacy models once", async () => {
    // The dictation above ran the pre-optimized v0.3.1 slim model, so no cache folder was needed.
    assert.ok(!existsSync(join(hush, "cache")), "pre-optimized v0.3.1 writes no cache files");

    const legacyHush = mkdtempSync(join(root, "hush-legacy-"));

    fakeEngine(legacyHush, { legacy: true });

    const runtimeDir = join(legacyHush, "runtime");
    const model = join(legacyHush, "moonshine-base-int8");
    const cache = join(legacyHush, "cache");
    const optimized = () =>
        readdirSync(cache)
            .filter((name) => name.endsWith(".onnx"))
            .sort();

    /** Start the engine, dictate one loud second, and give what it heard. */
    const dictate = async (cacheDir: string) => {
        const child = spawn(
            process.execPath,
            [
                join("src", "server", "extensions", "hush", "engine.cjs"),
                runtimeDir,
                model,
                cacheDir,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
        );
        const lines = createInterface({ input: child.stdout });
        const answers: Record<string, unknown>[] = [];
        const next = () =>
            new Promise<Record<string, unknown>>((resolve) => {
                lines.once("line", (line) => resolve(JSON.parse(line) as Record<string, unknown>));
            });

        assert.deepEqual(await next(), { ready: true });

        for (const request of [
            { id: 1, op: "open", stream: "s" },
            { id: 2, op: "audio", stream: "s", pcm: pcm(1, true) },
            { id: 3, op: "close", stream: "s" },
        ]) {
            child.stdin.write(`${JSON.stringify(request)}\n`);
            answers.push(await next());
        }

        child.stdin.end();
        await once(child, "exit");

        return answers.at(-1)?.final;
    };

    // First start on an un-optimized legacy v0.3.0 bundle builds the cache once.
    assert.deepEqual(await dictate(cache), ["zyzzyva"]);
    assert.equal(optimized().length, 3, readdirSync(cache).join(", "));
    assert.ok(readdirSync(cache).some((name) => /^tokenizer\.[0-9a-f]{16}\.json$/.test(name)));
    assert.ok(
        !readdirSync(cache).some((name) => name.includes(".tmp-")),
        "no temporary file is left",
    );

    // A start that finds the cache uses it, and makes nothing again.
    const before = optimized().map((name) => statSync(join(cache, name)).mtimeMs);

    assert.deepEqual(await dictate(cache), ["zyzzyva"]);
    assert.deepEqual(
        optimized().map((name) => statSync(join(cache, name)).mtimeMs),
        before,
    );

    // A damaged cached file is removed: the model loads as before, and the next start makes it again.
    const decoder = join(cache, optimized()[0]!);

    assert.match(decoder, /decoder_model_merged_quantized\.[0-9a-f]{16}\.onnx$/);
    writeFileSync(decoder, "damaged");
    assert.deepEqual(await dictate(cache), ["zyzzyva"]);
    assert.ok(!existsSync(decoder));
    assert.deepEqual(await dictate(cache), ["zyzzyva"]);
    assert.equal(readFileSync(decoder, "utf8"), "optimized decoder_model_merged_quantized.onnx");

    // A cache folder that cannot be made: each model loads as before.
    const blocked = join(root, "hush-cache-file");

    writeFileSync(blocked, "");
    assert.deepEqual(await dictate(blocked), ["zyzzyva"]);
});

test("in-house terms are boosted by default, and the owner's setting turns that off from the next dictation", async () => {
    // A fresh engine on a model whose vocabulary holds the term "Neon", with "Neon" close behind "zyzzyva".
    assert.equal((await call("owner", "setup", "DELETE")).status, 200);
    fakeEngine(hush, { terms: true });
    process.env.HUSH_FAKE_TERM = "near";

    try {
        const heard = async () =>
            (await call("Gale", "listen", "POST", { pcm: pcm(1, true), end: true })).data.final;

        assert.deepEqual(await heard(), ["Neon"]);
        await app.setExtensionSettings(owner(app), "hush", { termBias: false });
        assert.deepEqual(await heard(), ["zyzzyva"]);
        await app.setExtensionSettings(owner(app), "hush", { termBias: true });
        assert.deepEqual(await heard(), ["Neon"]);
    } finally {
        delete process.env.HUSH_FAKE_TERM;
        await app.setExtensionSettings(owner(app), "hush", { termBias: true });
        await call("owner", "setup", "DELETE");
        fakeEngine(hush);
    }
});

test("settled phrases are searched with the beam by default, and the owner's setting turns that off from the next dictation", async () => {
    // A fresh engine on a model where greedy decoding says "zyzzyva" and the beam search "b".
    assert.equal((await call("owner", "setup", "DELETE")).status, 200);
    fakeEngine(hush);
    process.env.HUSH_FAKE_BEAM = "1";

    try {
        const heard = async () =>
            (await call("Gale", "listen", "POST", { pcm: pcm(1, true), end: true })).data.final;

        assert.deepEqual(await heard(), ["b"]);
        await app.setExtensionSettings(owner(app), "hush", { finalBeam: false });
        assert.deepEqual(await heard(), ["zyzzyva"]);
        await app.setExtensionSettings(owner(app), "hush", { finalBeam: true });
        assert.deepEqual(await heard(), ["b"]);
    } finally {
        delete process.env.HUSH_FAKE_BEAM;
        await app.setExtensionSettings(owner(app), "hush", { finalBeam: true });
        await call("owner", "setup", "DELETE");
        fakeEngine(hush);
    }
});

test("the Accurate tier downloads beside Lite, and dictation then runs on Parakeet TDT with its own term bias", async () => {
    const settled = async () => {
        for (let tries = 0; tries < 400; tries++) {
            const { data } = await call("owner", "status");

            if (data.state !== "installing") {
                return data;
            }

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error("setup did not end");
    };

    const heard = async (seconds = 2) =>
        (await call("Gale", "listen", "POST", { pcm: pcm(seconds, true), end: true })).data.final;
    const accurateDir = join(hush, "parakeet-tdt-0.6b-v2-int4");

    fakeEngine(hush);
    assert.deepEqual(await heard(), ["zyzzyva zyzzyva"], "Lite first");

    const lite = (await call("owner", "status")).data;

    assert.equal(lite.tier, "lite");
    assert.deepEqual(
        (lite.tiers as { id: string; installed: boolean }[]).map(({ id, installed }) => [
            id,
            installed,
        ]),
        [
            ["lite", true],
            ["accurate", false],
            ["multilingual", false],
        ],
    );
    assert.deepEqual(
        (
            lite.tiers as {
                id: string;
                label: string;
                engine: string;
                sizeMb: number;
                ramMb: number;
                installed: boolean;
            }[]
        ).find((entry) => entry.id === "multilingual"),
        {
            id: "multilingual",
            label: "Multilingual",
            engine: "Parakeet v3",
            sizeMb: 671,
            ramMb: 1900,
            installed: false,
        },
    );

    try {
        // Choosing Accurate downloads its model, as Hush was set up before. The engine starts again on it, so it reads
        // the stand-in's term mode from here on: "Neon" close behind.
        process.env.HUSH_FAKE_TERM = "near";
        await app.setExtensionSettings(owner(app), "hush", { tier: "accurate" });

        const ready = await settled();

        assert.equal(ready.state, "ready", JSON.stringify(ready));
        assert.equal(ready.tier, "accurate");
        assert.equal(ready.version, "1.0.0");
        assert.equal(ready.sizeMb, 344);
        assert.ok(fetched.some((url) => url === "/acc/encoder-model.int4.onnx"));
        assert.equal(readFileSync(join(accurateDir, "vocab.txt"), "utf8"), FAKE_TDT_VOCAB);
        assert.ok(existsSync(join(hush, "moonshine-base-int8", "vocab.json")), "Lite stays");

        // The engine now runs the Parakeet TDT model, with the terms in its own vocabulary.
        assert.deepEqual(await heard(1), ["Neon"]);
        await app.setExtensionSettings(owner(app), "hush", { termBias: false });
        assert.deepEqual(await heard(), ["zyzzyva zyzzyva"]);
        await app.setExtensionSettings(owner(app), "hush", { termBias: true });

        // Back to Lite: its model is on disk, so nothing downloads.
        fetched.length = 0;
        await app.setExtensionSettings(owner(app), "hush", { tier: "lite" });

        const back = await settled();

        assert.equal(back.state, "ready");
        assert.equal(back.tier, "lite");
        assert.deepEqual(fetched, []);
        await app.setExtensionSettings(owner(app), "hush", { termBias: false });
        assert.deepEqual(await heard(), ["zyzzyva zyzzyva"]);
    } finally {
        delete process.env.HUSH_FAKE_TERM;
        await app.setExtensionSettings(owner(app), "hush", { tier: "lite", termBias: true });
        rmSync(accurateDir, { recursive: true, force: true });
    }
});

test("a dictation open when the owner switches tiers goes on to its end; a failed download says so", async () => {
    const settled = async () => {
        for (let tries = 0; tries < 400; tries++) {
            const { data } = await call("owner", "status");

            if (data.state !== "installing") {
                return data;
            }

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error("setup did not end");
    };

    const encoder = accurate["encoder-model.int4.onnx"]!;

    fakeEngine(hush);
    delete accurate["encoder-model.int4.onnx"];

    try {
        const first = await call("Gale", "listen", "POST", { pcm: pcm(1, true) });
        const stream = first.data.stream as string;

        assert.equal(first.status, 200);
        await app.setExtensionSettings(owner(app), "hush", { tier: "accurate" });

        const failed = await settled();

        assert.equal(failed.state, "failed");
        assert.equal(failed.tier, "accurate");
        assert.match(String(failed.detail), /encoder-model\.int4\.onnx: the download answered 404/);

        const rest = await call("Gale", "listen", "POST", {
            stream,
            pcm: pcm(1, false),
            end: true,
        });

        assert.equal(rest.status, 200, JSON.stringify(rest.data));
        assert.deepEqual(rest.data.final, ["zyzzyva"], "the open dictation ends on Lite");
        assert.equal(
            (await call("Gale", "listen", "POST", { pcm: pcm(0.5, true) })).status,
            409,
            "a new one waits for the Accurate model",
        );
    } finally {
        accurate["encoder-model.int4.onnx"] = encoder;
        await app.setExtensionSettings(owner(app), "hush", { tier: "lite" });
    }

    assert.equal((await settled()).state, "ready");
});

test("the Multilingual tier downloads int8 Parakeet v3, builds its cache on first start, and skips English-only term bias", async () => {
    const settled = async () => {
        for (let tries = 0; tries < 400; tries++) {
            const { data } = await call("owner", "status");

            if (data.state !== "installing") {
                return data;
            }

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error("setup did not end");
    };

    const heard = async (seconds = 1) =>
        (await call("Gale", "listen", "POST", { pcm: pcm(seconds, true), end: true })).data.final;
    const multiDir = join(hush, "parakeet-tdt-0.6b-v3-int8");
    const cacheDir = join(hush, "cache");

    fakeEngine(hush);
    rmSync(cacheDir, { recursive: true, force: true });
    fetched.length = 0;

    try {
        process.env.HUSH_FAKE_TERM = "near";
        await app.setExtensionSettings(owner(app), "hush", { tier: "multilingual" });

        const ready = await settled();

        assert.equal(ready.state, "ready", JSON.stringify(ready));
        assert.equal(ready.tier, "multilingual");
        assert.equal(ready.model, "parakeet-tdt-0.6b-v3-int8");
        assert.equal(ready.version, "1.0.0");
        assert.equal(ready.sizeMb, 671);
        assert.ok(fetched.includes("/multi/encoder-model.int8.onnx"));
        assert.ok(existsSync(join(multiDir, "encoder-model.int8.onnx")));
        assert.equal(readFileSync(join(multiDir, "vocab.txt"), "utf8"), FAKE_TDT_VOCAB);
        assert.equal(
            JSON.parse(readFileSync(join(multiDir, "manifest.json"), "utf8")).preoptimized,
            undefined,
            "the Multilingual manifest omits preoptimized",
        );

        // Even with termBias enabled and "Neon" close behind, Multilingual does not apply English-only term bias.
        assert.deepEqual(await heard(1), ["zyzzyva"]);
        assert.ok(
            readdirSync(cacheDir).some((name) => name.startsWith("encoder-model.int8.")),
            "first start optimizes and caches encoder-model.int8.onnx",
        );

        // Switching back to Lite and back to Multilingual reuses what is on disk without downloading again.
        fetched.length = 0;
        await app.setExtensionSettings(owner(app), "hush", { tier: "lite" });
        assert.equal((await settled()).tier, "lite");
        await app.setExtensionSettings(owner(app), "hush", { tier: "multilingual" });
        assert.equal((await settled()).tier, "multilingual");
        assert.deepEqual(fetched, []);
    } finally {
        delete process.env.HUSH_FAKE_TERM;
        await app.setExtensionSettings(owner(app), "hush", { tier: "lite" });
        rmSync(multiDir, { recursive: true, force: true });
        rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("Multilingual manifest pin accepts the pinned 652 MB un-preoptimized release and rejects tampering or tighter size bounds", async () => {
    const tier = TIERS.multilingual;
    const pinnedBody = `${JSON.stringify(
        {
            schemaVersion: 1,
            name: "hush-models",
            version: "1.0.0",
            model: "parakeet-tdt-0.6b-v3-int8",
            vad: "silero-vad",
            tier: "multilingual",
            arch: "nemo-tdt",
            featuresSize: 128,
            licence: "CC-BY-4.0",
            files: {
                "encoder-model.int8.onnx": {
                    bytes: 652183999,
                    sha256: "6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09",
                },
                "decoder_joint-model.int8.onnx": {
                    bytes: 18202004,
                    sha256: "eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70",
                },
                "vocab.txt": {
                    bytes: 93939,
                    sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
                },
                "silero_vad.onnx": {
                    bytes: 637350,
                    sha256: "9201026504638db1bb141a098cd359e5961bb310be1e0f2a30b909d19fa1cdb8",
                },
            },
        },
        null,
        2,
    )}\n`;
    const manifestUrl = `${tier.url}/manifest.json`;
    const signal = new AbortController().signal;
    const good = fakeFetch({ [manifestUrl]: { body: pinnedBody } });
    const parsed = await readModelManifest(tier.url, signal, {
        feature: "Hush",
        files: tier.files,
        maxFileBytes: tier.maxFileBytes,
        pin: tier.pin,
        defaultUrl: tier.url,
        fetchImpl: good.fetchImpl,
    });

    assert.equal(parsed.version, "1.0.0");
    assert.equal(parsed.files["encoder-model.int8.onnx"]?.bytes, 652183999);
    assert.equal((parsed as Record<string, unknown>).preoptimized, undefined);
    assert.deepEqual(good.asked, [manifestUrl]);

    const tampered = fakeFetch({
        [manifestUrl]: { body: pinnedBody.replace('"1.0.0"', '"1.0.1"') },
    });

    await assert.rejects(
        readModelManifest(tier.url, signal, {
            feature: "Hush",
            files: tier.files,
            maxFileBytes: tier.maxFileBytes,
            pin: tier.pin,
            defaultUrl: tier.url,
            fetchImpl: tampered.fetchImpl,
        }),
        /pinned checksum/,
    );

    // Under the 512 MiB limit used by Lite/Accurate, the 652 MB INT8 encoder would be rejected.
    await assert.rejects(
        readModelManifest(tier.url, signal, {
            feature: "Hush",
            files: tier.files,
            maxFileBytes: TIERS.accurate.maxFileBytes,
            pin: tier.pin,
            defaultUrl: tier.url,
            fetchImpl: good.fetchImpl,
        }),
        /no valid entry for encoder-model\.int8\.onnx/,
    );
});

test("a stream stays alive while engine startup runs past the idle limit, and closes once idle after settling", async () => {
    // Reset the running engine so the next listen request triggers a slow cold engine.start().
    assert.equal((await call("owner", "setup", "DELETE")).status, 200);
    fakeEngine(hush);
    process.env.HUSH_STREAM_IDLE_MS = "150";
    process.env.HUSH_FAKE_START_DELAY_MS = "350";

    try {
        const first = await call("Gale", "listen", "POST", { pcm: pcm(1, true) });

        assert.equal(first.status, 200, JSON.stringify(first.data));

        const stream = first.data.stream as string;
        const second = await call("Gale", "listen", "POST", {
            stream,
            pcm: pcm(1, false),
            end: true,
        });

        assert.equal(second.status, 200, JSON.stringify(second.data));
        assert.deepEqual(second.data.final, ["zyzzyva"]);

        // Once settled with no further requests, the stream still closes after HUSH_STREAM_IDLE_MS.
        delete process.env.HUSH_FAKE_START_DELAY_MS;

        const idleStream = await call("Gale", "listen", "POST", { pcm: pcm(0.5, true) });

        assert.equal(idleStream.status, 200, JSON.stringify(idleStream.data));
        await new Promise((resolve) => setTimeout(resolve, 250));

        const expired = await call("Gale", "listen", "POST", {
            stream: idleStream.data.stream,
            pcm: pcm(0.5, false),
            end: true,
        });

        assert.equal(expired.status, 404);
        assert.match(String(expired.data.error), /That dictation has ended/);
    } finally {
        delete process.env.HUSH_STREAM_IDLE_MS;
        delete process.env.HUSH_FAKE_START_DELAY_MS;
        await call("owner", "setup", "DELETE");
        fakeEngine(hush);
    }
});

test("vocab.json tokenizer decoding handles empty, special tokens, multi-byte UTF-8, and leading spaces", () => {
    const req = createRequire(import.meta.url);
    const { createTokenizer, vocabTable } = req("../src/server/extensions/hush/engine.cjs") as {
        createTokenizer: (table: unknown) => { decode: (ids: number[]) => string };
        vocabTable: (path: string) => unknown;
    };
    const dir = mkdtempSync(join(tmpdir(), "hush-vocab-"));
    const vocabPath = join(dir, "vocab.json");

    try {
        const pieces = [
            "<unk>", // 0 (special)
            "<s>", // 1 (special)
            "</s>", // 2 (special)
            "<0xC3>", // 3: UTF-8 é byte 1
            "<0xA9>", // 4: UTF-8 é byte 2
            "<0xE2>", // 5: UTF-8 — byte 1
            "<0x80>", // 6: UTF-8 — byte 2
            "<0x94>", // 7: UTF-8 — byte 3
            "<0xF0>", // 8: UTF-8 😀 byte 1
            "<0x9F>", // 9: UTF-8 😀 byte 2
            "<0x98>", // 10: UTF-8 😀 byte 3
            "<0x80>", // 11: UTF-8 😀 byte 4
            "<0xFF>", // 12: lone invalid UTF-8 byte
            "▁hello", // 13
            "▁world", // 14
            "▁▁indented", // 15
            "hello", // 16
            "▁caf", // 17
            "▁do", // 18
            "▁n't", // 19
            "▁.", // 20
        ];

        writeFileSync(
            vocabPath,
            JSON.stringify({ version: 1, byteStart: 3, specialIds: [0, 1, 2], pieces }),
        );

        const tok = createTokenizer(vocabTable(vocabPath));
        const cases: Array<{ name: string; ids: number[]; expected: string }> = [
            { name: "empty sequence", ids: [], expected: "" },
            { name: "only special tokens", ids: [0, 1, 2], expected: "" },
            {
                name: "special and out-of-range ids dropped",
                ids: [-1, 1, 13, 0, 14, 2, 999],
                expected: "hello world",
            },
            { name: "single leading space stripped", ids: [13], expected: "hello" },
            { name: "double leading space strips only one", ids: [15], expected: " indented" },
            { name: "no leading space preserved", ids: [16, 14], expected: "hello world" },
            { name: "2-byte UTF-8 (café)", ids: [17, 3, 4], expected: "café" },
            {
                name: "3-byte UTF-8 (em-dash between words)",
                ids: [13, 5, 6, 7, 14],
                expected: "hello— world",
            },
            { name: "4-byte UTF-8 (emoji)", ids: [13, 8, 9, 10, 11], expected: "hello😀" },
            { name: "invalid UTF-8 byte becomes U+FFFD", ids: [12], expected: "\uFFFD" },
            {
                name: "contraction and punctuation clean-up",
                ids: [18, 19, 20],
                expected: "don't.",
            },
        ];

        for (const entry of cases) {
            assert.equal(tok.decode(entry.ids), entry.expected, entry.name);
        }

        const badPath = join(dir, "bad-vocab.json");

        writeFileSync(badPath, JSON.stringify({ version: 2, pieces: [] }));
        assert.throws(() => vocabTable(badPath), /format Hush does not know/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("vocab.json with all 256 byte pieces in order decodes through the contiguous byte range", () => {
    const req = createRequire(import.meta.url);
    const { createTokenizer, vocabTable } = req("../src/server/extensions/hush/engine.cjs") as {
        createTokenizer: (table: unknown) => { decode: (ids: number[]) => string };
        vocabTable: (path: string) => { byteStart?: number; bytes?: unknown };
    };
    const dir = mkdtempSync(join(tmpdir(), "hush-vocab-bytes-"));
    const vocabPath = join(dir, "vocab.json");
    const byteStart = 3;
    const bytePieces = Array.from(
        { length: 256 },
        (_, value) => `<0x${value.toString(16).toUpperCase().padStart(2, "0")}>`,
    );
    const pieces = ["<unk>", "<s>", "</s>", ...bytePieces, "▁caf", "▁hello"];
    const byte = (value: number) => byteStart + value;
    const caf = byteStart + 256;
    const hello = byteStart + 257;

    try {
        writeFileSync(
            vocabPath,
            JSON.stringify({ version: 1, byteStart, specialIds: [0, 1, 2], pieces }),
        );

        const table = vocabTable(vocabPath);

        assert.equal(table.byteStart, byteStart, "the contiguous byte range is used");
        assert.equal(table.bytes, undefined, "no explicit byte list");

        const tok = createTokenizer(table);
        const cases: Array<{ name: string; ids: number[]; expected: string }> = [
            { name: "lowest byte (0x00)", ids: [hello, byte(0x00)], expected: "hello\u0000" },
            { name: "ASCII byte (0x41)", ids: [byte(0x41)], expected: "A" },
            { name: "highest byte (0xFF) alone", ids: [byte(0xff)], expected: "\uFFFD" },
            { name: "2-byte UTF-8 (café)", ids: [caf, byte(0xc3), byte(0xa9)], expected: "café" },
            {
                name: "4-byte UTF-8 (emoji)",
                ids: [hello, byte(0xf0), byte(0x9f), byte(0x98), byte(0x80)],
                expected: "hello😀",
            },
            { name: "id just past the byte range is a piece", ids: [caf], expected: "caf" },
        ];

        for (const entry of cases) {
            assert.equal(tok.decode(entry.ids), entry.expected, entry.name);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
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

/** A stand-in `fetch` that answers from a table of URLs: a string is a redirect's `Location`, else a body. */
function fakeFetch(routes: Record<string, string | { body: string }>) {
    const asked: string[] = [];
    const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
        const url = String(input);

        assert.equal(init?.redirect, "manual");
        asked.push(url);

        const route = routes[url];

        if (route === undefined) {
            return new Response("missing", { status: 404 });
        }

        return typeof route === "string"
            ? new Response(null, { status: 302, headers: { location: route } })
            : new Response(route.body, { status: 200 });
    }) as typeof fetch;

    return { asked, fetchImpl };
}

test("a download from HTTPS never passes through plain HTTP, even when it ends on HTTPS", async () => {
    const signal = new AbortController().signal;
    const downgrade = fakeFetch({
        "https://mirror.example/manifest.json": "http://mirror.example/manifest.json",
        "http://mirror.example/manifest.json": "https://cdn.example/manifest.json",
        "https://cdn.example/manifest.json": { body: "{}" },
    });

    await assert.rejects(
        fetchKeepingHttps("https://mirror.example/manifest.json", signal, downgrade.fetchImpl),
        /redirected off HTTPS/,
    );
    assert.deepEqual(downgrade.asked, ["https://mirror.example/manifest.json"]);

    const relative = fakeFetch({
        "https://mirror.example/v1/file": "../v2/file",
        "https://mirror.example/v2/file": "https://cdn.example/file",
        "https://cdn.example/file": { body: "ok" },
    });
    const answer = await fetchKeepingHttps(
        "https://mirror.example/v1/file",
        signal,
        relative.fetchImpl,
    );

    assert.equal(await answer.text(), "ok");
    assert.equal(relative.asked.length, 3);

    const other = fakeFetch({ "http://mirror.example/file": "file:///etc/passwd" });

    await assert.rejects(
        fetchKeepingHttps("http://mirror.example/file", signal, other.fetchImpl),
        /redirected off HTTPS/,
    );

    const loop = fakeFetch({ "https://mirror.example/file": "https://mirror.example/file" });

    await assert.rejects(
        fetchKeepingHttps("https://mirror.example/file", signal, loop.fetchImpl),
        /more than 5 redirects/,
    );
    assert.equal(loop.asked.length, 6);
});

test("a download follows a plain HTTP mirror's redirects with the real fetch", async () => {
    const server = createServer((request, response) => {
        if (request.url === "/old/file") {
            response.writeHead(301, { location: "/new/file" });
            response.end();
        } else if (request.url === "/new/file") {
            response.end("moved");
        } else {
            response.writeHead(404);
            response.end();
        }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const { port } = server.address() as { port: number };
        const answer = await fetchKeepingHttps(
            `http://127.0.0.1:${port}/old/file`,
            new AbortController().signal,
        );

        assert.equal(answer.status, 200);
        assert.equal(await answer.text(), "moved");
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test(
    "killing a stalled Hush engine mid-write fails the request cleanly without EPIPE crash and recovers on the next dictation",
    { skip: process.platform === "win32" },
    async () => {
        fakeEngine(hush);

        const first = await call("Gale", "listen", "POST", { pcm: pcm(0.25, true) });

        assert.equal(first.status, 200, JSON.stringify(first.data));

        const stream = first.data.stream as string;
        const pids = execFileSync("pgrep", ["-P", String(process.pid), "-f", "hush/engine.cjs"], {
            encoding: "utf8",
        })
            .trim()
            .split("\n")
            .map(Number)
            .filter((pid) => Number.isInteger(pid) && pid > 0);

        assert.ok(pids.length >= 1, "expected a running Hush engine child process");

        const pid = pids[0]!;

        // Stall the engine, queue a 4-second write larger than the pipe buffer, then kill it to trigger EPIPE on stdin.
        process.kill(pid, "SIGSTOP");

        const failed = call("Gale", "listen", "POST", { stream, pcm: pcm(4, true) });

        await new Promise((resolve) => setTimeout(resolve, 150));
        process.kill(pid, "SIGKILL");

        const result = await failed;

        assert.equal(result.status, 503);
        assert.match(String(result.data.error), /The speech engine failed:/);

        // Next dictation spawns a fresh engine and succeeds.
        const recovered = await call("Gale", "listen", "POST", { pcm: pcm(1, true), end: true });

        assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
        assert.deepEqual(recovered.data.final, ["zyzzyva"]);
    },
);
