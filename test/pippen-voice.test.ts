// Pippen voice: manifest pinning, HTTPS redirect rules, server-side text normalization, access control, streaming
// PCM16 synthesis with abort/preemption using the fake ONNX runtime, and a real-model synthesis check that runs when
// the model is already downloaded in a default location (or `PIPPEN_VOICE_TEST_MODELS`) and skips otherwise.
import { type App, cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createHandler } from "../src/server/http.ts";
import {
    DEFAULT_MODELS_URL,
    fetchKeepingHttps,
    MODEL_FILES,
    normalizeSpeechText,
    PINNED_MANIFEST,
    readManifest,
    swapIn,
} from "../src/server/extensions/pippen-voice.ts";
import { fakeEngine, fakeReleaseBuffers, fakeRuntime, setFakeConfig } from "./pippen-voice-fake.ts";

const dataDir = join(root, "data");
const pippenDir = join(dataDir, "models", "pippen-voice");
let app: App;
let server: Server;
let base = "";
const people: Record<string, { token: string }> = {};

/** A mock release HTTP server serving `release` buffers, which tests can tamper with. */
let release: Record<string, Buffer> = fakeReleaseBuffers("0.0.1");
const releaseHost = createServer((request, response) => {
    const file = (request.url ?? "").split("/").at(-1) ?? "";
    const body = release[file];

    response.writeHead(body === undefined ? 404 : 200).end(body);
});

async function api(
    who: string,
    path: string,
    options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
) {
    return fetch(`${base}/api/x/pippen-voice/${path}`, {
        method: options.method ?? (options.body === undefined ? "GET" : "POST"),
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
}

async function settledStatus(): Promise<{
    state: string;
    detail: string;
    version?: string;
    latestVersion: string;
    updateAvailable?: boolean;
    updateError?: string;
}> {
    let latest: {
        state: string;
        detail: string;
        version?: string;
        latestVersion: string;
        updateAvailable?: boolean;
        updateError?: string;
    } = { state: "installing", detail: "", latestVersion: PINNED_MANIFEST.version };

    await until(
        async () => {
            const response = await api("owner", "status");

            latest = (await response.json()) as typeof latest;

            return latest.state !== "installing";
        },
        "Pippen voice setup settles",
        10_000,
    );

    return latest;
}

before(async () => {
    await new Promise<void>((resolve) => releaseHost.listen(0, "127.0.0.1", resolve));

    const releasePort = (releaseHost.address() as { port: number }).port;

    process.env.PI_POCKET_PIPPEN_VOICE_URL = `http://127.0.0.1:${releasePort}`;

    app = await openApp(scriptedModel(), dataDir);
    people.owner = { token: app.config.ownerToken };
    people.guest = app.config.addUser("Guest", "guest");
    people.viewer = app.config.addUser("Viewer", "viewer");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    delete process.env.PI_POCKET_PIPPEN_VOICE_URL;
    delete process.env.PIPPEN_FAKE_STEP_MS;
    delete process.env.PIPPEN_FAKE_FRAMES;
    delete process.env.PIPPEN_VOICE_IDLE_MS;
    server.closeAllConnections();
    server.close();
    releaseHost.closeAllConnections();
    releaseHost.close();
    await app.close();
    cleanUp();
});

// ─── Pure unit tests ─────────────────────────────────────────────────────────

test("normalizeSpeechText handles real PiP replies across times, decades, years, ranges, PRs, dates, operators, units, and length cap", () => {
    const cases: readonly [string, string][] = [
        ["Checking the release branch now.", "Checking the release branch now."],
        [
            "Good evening, sir. All systems are quiet and ready.",
            "Good evening, sir. All systems are quiet and ready.",
        ],
        [
            "PR #463 merged at 10:30, and tests pass: 2,645 of 2,648.",
            "PR number four hundred sixty-three merged at ten thirty, and tests pass: two thousand six hundred forty-five of two thousand six hundred forty-eight.",
        ],
        [
            "The 1990s called; they want their build system back.",
            "The nineteen nineties called; they want their build system back.",
        ],
        [
            "Standup starts at 9:05 AM and wraps at 10:00 AM.",
            "Standup starts at nine oh five AM and wraps at ten AM.",
        ],
        [
            "Deploy window runs from 14:00 to 16:45.",
            "Deploy window runs from fourteen hundred to sixteen forty-five.",
        ],
        [
            "The cron fired at 10:00 and finished by 10:02.",
            "The cron fired at ten o'clock and finished by ten oh two.",
        ],
        [
            "That design dates back to 1990, and we are still shipping it in 2026.",
            "That design dates back to nineteen ninety, and we are still shipping it in twenty twenty-six.",
        ],
        [
            "Back in 1900 and 1905 nobody worried about 2005 web sockets.",
            "Back in nineteen hundred and nineteen oh five nobody worried about two thousand five web sockets.",
        ],
        [
            "The 1980s, 2000s, and 2020s each reshaped developer tools.",
            "The nineteen eighties, two thousands, and twenty twenties each reshaped developer tools.",
        ],
        ["Remember the '90s and the 80s?", "Remember the nineties and the eighties?"],
        [
            "Check lines 10-20 in src/server/http.ts.",
            "Check lines ten to twenty in src server http dot ts.",
        ],
        [
            "Latency stayed between 10–20 ms across 100-200 requests.",
            "Latency stayed between ten to twenty milliseconds across one hundred to two hundred requests.",
        ],
        [
            "Keep 10-20% memory headroom and budget $10-$20 for the run.",
            "Keep ten to twenty percent memory headroom and budget ten to twenty dollars for the run.",
        ],
        [
            "Archive covers 1990-1995 releases.",
            "Archive covers nineteen ninety to nineteen ninety-five releases.",
        ],
        [
            "Issue #12 and PR #463 are both ready for review.",
            "Issue number twelve and PR number four hundred sixty-three are both ready for review.",
        ],
        [
            "The cut-off date is 2026-05-01, and the follow-up is 2026-12-03.",
            "The cut-off date is May first, twenty twenty-six, and the follow-up is December third, twenty twenty-six.",
        ],
        [
            "Set x = 5 and retries = 3 before running.",
            "Set x equals five and retries equals three before running.",
        ],
        [
            "Guard check: a => b && x !== y, with limit >= 10 and depth <= 4.",
            "Guard check: a to b && x not equal to y, with limit greater than or equal to ten and depth less than or equal to four.",
        ],
        [
            "CPU is at 42% and memory is 36.32 MiB.",
            "CPU is at forty-two percent and memory is thirty-six point three two megabytes.",
        ],
        [
            "Latency was 35 ms at 24 kHz, running 7.9x real time.",
            "Latency was thirty-five milliseconds at twenty-four kilohertz, running seven point nine times real time.",
        ],
        [
            "Thought for 1.5 s — build finished in 2.4 s (0.5s warm, 1 s cold).",
            "Thought for one point five seconds, build finished in two point four seconds (zero point five seconds warm, one second cold).",
        ],
        [
            "Release v0.1.0 is 1,424 bytes ($12.50).",
            "Release version zero point one point zero is one thousand four hundred twenty-four bytes (twelve dollars and fifty cents).",
        ],
        [
            "Today's spend is $1.00, down from $2.01 yesterday.",
            "Today's spend is one dollar, down from two dollars and one cent yesterday.",
        ],
        [
            "Check src/server/extensions/hush.ts, max_frames, and modelDir.",
            "Check src server extensions hush dot ts, max frames, and model dir.",
        ],
        [
            "Read manifest.json and engine.cjs before restarting.",
            "Read manifest dot json and engine dot cjs before restarting.",
        ],
        [
            "See https://github.com/TannerMidd/pippen-voice for details.",
            "See github dot com for details.",
        ],
        [
            "I checked the 1st, 2nd, 3rd, and 21st items at -5°C (23°F).",
            "I checked the first, second, third, and twenty-first items at minus five degrees Celsius (twenty-three degrees Fahrenheit).",
        ],
        [
            "Buffer size is 2048 bytes across 1920 samples.",
            "Buffer size is two thousand forty-eight bytes across one thousand nine hundred twenty samples.",
        ],
        [
            "Error code 007 on port 8080.",
            "Error code zero zero seven on port eight thousand eighty.",
        ],
        [
            "Compare v0.32.0 against 1.31.1 on 60 secs timeout.",
            "Compare version zero point thirty-two point zero against one point thirty-one point one on sixty seconds timeout.",
        ],
        ["Here is the fix: ```js\nx();\n``` Done.", "Here is the fix: a code block Done."],
        ["   \u0000\u0007  ", ""],
    ];

    assert.ok(cases.length >= 30, `expected at least 30 rows, got ${cases.length}`);

    for (const [input, expected] of cases) {
        assert.equal(normalizeSpeechText(input), expected, `input: ${JSON.stringify(input)}`);
    }

    const long = "word ".repeat(600);
    const capped = normalizeSpeechText(long, 2000);

    assert.ok(capped.length <= 2000, `expected <= 2000 chars, got ${capped.length}`);
});

test("readManifest pins byte size and SHA-256 for the default release URL", async () => {
    const validObj = {
        schemaVersion: 1,
        version: "0.1.0",
        files: Object.fromEntries(
            MODEL_FILES.map((name) => [name, { bytes: 123, sha256: "a".repeat(64) }]),
        ),
    };
    const validRaw = Buffer.from(`${JSON.stringify(validObj, null, 2)}\n`);
    const validPin = {
        version: "0.1.0",
        bytes: validRaw.length,
        sha256: createHash("sha256").update(validRaw).digest("hex"),
    };

    const serveBuffer =
        (buf: Buffer): typeof fetch =>
        async () =>
            new Response(new Uint8Array(buf), { status: 200 });

    // Exact match passes.
    const parsed = await readManifest(DEFAULT_MODELS_URL, AbortSignal.timeout(2000), {
        fetchImpl: serveBuffer(validRaw),
        pin: validPin,
    });

    assert.equal(parsed.version, "0.1.0");

    // Wrong byte size refused.
    const longer = Buffer.concat([validRaw, Buffer.from(" ")]);

    await assert.rejects(
        () =>
            readManifest(DEFAULT_MODELS_URL, AbortSignal.timeout(2000), {
                fetchImpl: serveBuffer(longer),
                pin: validPin,
            }),
        /pinned checksum/,
    );

    // Same byte size, different SHA-256 refused.
    const tampered = Buffer.from(validRaw);
    const idx = tampered.indexOf("a".repeat(64));

    tampered[idx] = "b".charCodeAt(0);
    assert.equal(tampered.length, validRaw.length);

    await assert.rejects(
        () =>
            readManifest(DEFAULT_MODELS_URL, AbortSignal.timeout(2000), {
                fetchImpl: serveBuffer(tampered),
                pin: validPin,
            }),
        /pinned checksum/,
    );

    // Missing required file entry refused even on a mirror URL.
    const incomplete = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            version: "0.1.0",
            files: { "bundle.json": { bytes: 10, sha256: "a".repeat(64) } },
        }),
    );

    await assert.rejects(
        () =>
            readManifest("https://mirror.example/v0.1.0", AbortSignal.timeout(2000), {
                fetchImpl: serveBuffer(incomplete),
            }),
        /no valid entry/,
    );
});

test("fetchKeepingHttps follows HTTPS redirects and refuses downgrades, non-HTTP schemes, and loops", async () => {
    // HTTPS -> HTTPS succeeds.
    let hops = 0;
    const ok = await fetchKeepingHttps(
        "https://github.com/TannerMidd/pippen-voice/releases/download/v0.1.0/manifest.json",
        AbortSignal.timeout(2000),
        async (url) => {
            hops++;

            if (hops === 1) {
                return new Response(null, {
                    status: 302,
                    headers: { location: "https://objects.githubusercontent.com/file" },
                });
            }

            assert.equal(String(url), "https://objects.githubusercontent.com/file");

            return new Response("ok", { status: 200 });
        },
    );

    assert.equal(await ok.text(), "ok");
    assert.equal(hops, 2);

    // HTTPS -> HTTP downgrade refused.
    await assert.rejects(
        () =>
            fetchKeepingHttps(
                "https://github.com/release/manifest.json",
                AbortSignal.timeout(2000),
                async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: "http://insecure.example/manifest.json" },
                    }),
            ),
        /redirected off HTTPS/,
    );

    // Non-HTTP(S) scheme refused.
    await assert.rejects(
        () =>
            fetchKeepingHttps(
                "https://github.com/release/manifest.json",
                AbortSignal.timeout(2000),
                async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: "file:///etc/passwd" },
                    }),
            ),
        /redirected off HTTPS/,
    );

    // Too many redirects refused.
    await assert.rejects(
        () =>
            fetchKeepingHttps(
                "https://github.com/loop",
                AbortSignal.timeout(2000),
                async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: "https://github.com/loop" },
                    }),
            ),
        /more than 5 redirects/,
    );
});

test("swapIn restores the previous folder on failure and refuses symlinks", async () => {
    const parent = mkdtempSync(join(tmpdir(), "pippen-swap-"));

    try {
        const target = join(parent, "model");

        mkdirSync(target);
        writeFileSync(join(target, "keep.txt"), "original");

        await assert.rejects(
            () =>
                swapIn(target, async (folder) => {
                    writeFileSync(join(folder, "partial.txt"), "bad");

                    throw new Error("boom");
                }),
            /boom/,
        );

        assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "original");
        assert.ok(!existsSync(join(target, "partial.txt")));

        const realDir = join(parent, "real");
        const link = join(parent, "link");

        mkdirSync(realDir);
        symlinkSync(realDir, link);

        await assert.rejects(() => swapIn(link, async () => {}), /symbolic link/);
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});

// ─── Route, setup, streaming, abort, and preemption tests ────────────────────

test("Pippen voice is off by default, enforces access control, verifies checksums on setup, and reuses Hush runtime", async () => {
    const listed = (await app.extensions(owner(app))).modules.find(
        (mod) => mod.file === "pippen-voice.ts",
    );

    assert.ok(listed !== undefined, "pippen-voice.ts is a built-in extension");
    assert.equal(listed.enabled, false, "off by default");
    assert.ok(!existsSync(pippenDir), "nothing downloaded while off");

    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);

    // Viewer cannot reach any route; guest can reach status/prepare/speak but not setup.
    assert.equal((await api("viewer", "status")).status, 404);
    assert.equal((await api("viewer", "speak", { body: { text: "hi" } })).status, 404);
    assert.equal((await api("guest", "status")).status, 200);
    assert.equal((await api("guest", "setup", { method: "POST", body: {} })).status, 404);
    assert.equal((await api("guest", "setup", { method: "DELETE" })).status, 404);

    // Before setup: prepare and speak answer 409, and say where the owner sets it up.
    for (const [path, body] of [
        ["prepare", {}],
        ["speak", { text: "hello" }],
    ] as const) {
        const early = await api("owner", path, { body });

        assert.equal(early.status, 409);
        assert.match(
            String(((await early.json()) as { error?: string }).error),
            /Menu → Pocket Models/,
        );
    }

    // Pre-place a fake runtime in Hush's runtime folder to verify zero-extra-download reuse.
    fakeRuntime(join(dataDir, "models", "hush", "runtime"));

    const beforeStatus = (await (await api("owner", "status")).json()) as {
        state: string;
        detail: string;
    };

    assert.equal(beforeStatus.state, "missing");
    assert.match(beforeStatus.detail, /reuses the local ONNX runtime/);

    // Tamper with one file in the mock release: setup must fail and leave no half-done model folder.
    release = fakeReleaseBuffers("0.0.1");
    const goodBundle = release["bundle.json"]!;

    release["bundle.json"] = Buffer.from(`${goodBundle.toString("utf8").slice(0, -1)}X`);
    await api("owner", "setup", { method: "POST", body: {} });

    const badHash = await settledStatus();

    assert.equal(badHash.state, "failed");
    assert.match(badHash.detail, /checksum/);
    assert.ok(!existsSync(join(pippenDir, PINNED_MANIFEST.version)), "nothing half-done left");

    // Oversized file also refused cleanly.
    release["bundle.json"] = Buffer.concat([goodBundle, Buffer.from("extra bytes")]);
    await api("owner", "setup", { method: "POST", body: {} });

    const tooLarge = await settledStatus();

    assert.equal(tooLarge.state, "failed");
    assert.match(tooLarge.detail, /larger than it should be/);
    assert.ok(!existsSync(join(pippenDir, PINNED_MANIFEST.version)));

    // Fix release and set up: succeeds, reports updateAvailable because mock version is 0.0.1 vs pinned 0.1.0.
    release["bundle.json"] = goodBundle;
    await api("owner", "setup", { method: "POST", body: {} });

    const readyOld = await settledStatus();

    assert.equal(readyOld.state, "ready");
    assert.equal(readyOld.version, "0.0.1");
    assert.equal(readyOld.updateAvailable, true);

    // Update to pinned version 0.1.0.
    release = fakeReleaseBuffers(PINNED_MANIFEST.version);
    await api("owner", "setup", { method: "POST", body: {} });

    const readyLatest = await settledStatus();

    assert.equal(readyLatest.state, "ready");
    assert.equal(readyLatest.version, PINNED_MANIFEST.version);
    assert.equal(readyLatest.updateAvailable, undefined);
});

test("Pippen voice keeps its own copy of a shared runtime, and an older install heals on start", async () => {
    const hushRuntime = join(dataDir, "models", "hush", "runtime");
    const ownRuntime = join(pippenDir, "runtime");

    // The setup above found Hush's runtime: it linked a copy into Pippen voice's own folder.
    assert.ok(existsSync(join(ownRuntime, "node_modules", "onnxruntime-node", "index.js")));

    // Removing Hush deletes its runtime: Pippen voice still reads as set up, and its engine starts.
    rmSync(hushRuntime, { recursive: true, force: true });
    assert.equal((await settledStatus()).state, "ready");
    assert.equal((await api("owner", "prepare", { body: {} })).status, 200);

    // An install from before this change has no runtime of its own: the next start links the shared one in.
    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", false);
    rmSync(ownRuntime, { recursive: true, force: true });
    fakeRuntime(hushRuntime);
    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);
    assert.ok(existsSync(join(ownRuntime, "node_modules", "onnxruntime-node", "index.js")));
    rmSync(hushRuntime, { recursive: true, force: true });
    assert.equal((await settledStatus()).state, "ready");
    assert.equal((await api("owner", "prepare", { body: {} })).status, 200);

    // With no runtime anywhere, the status asks to set up again.
    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", false);
    rmSync(ownRuntime, { recursive: true, force: true });
    await app.setExtensionEnabled(owner(app), "pippen-voice.ts", true);
    assert.equal((await settledStatus()).state, "missing");
    fakeRuntime(ownRuntime);
});

test("POST speak streams PCM16LE chunks progressively, stops on abort, and preempts same-user requests", async () => {
    // Ensure fake runtime + model are installed cleanly.
    fakeEngine(pippenDir);

    // Invalid input -> 400.
    assert.equal((await api("owner", "speak", { body: { text: 123 } })).status, 400);

    // Empty/whitespace text -> 200 empty stream.
    const emptyRes = await api("owner", "speak", { body: { text: "   " } });

    assert.equal(emptyRes.status, 200);
    assert.equal((await emptyRes.arrayBuffer()).byteLength, 0);

    // Warm the engine via prepare.
    const prepRes = await api("owner", "prepare", { body: {} });

    assert.equal(prepRes.status, 200);
    assert.deepEqual(await prepRes.json(), { ready: true, sampleRate: 24_000 });

    // Stream progressively with a small per-step delay so we observe multiple chunks arriving over time.
    setFakeConfig(pippenDir, { stepMs: 15, frames: 14 });

    const t0 = performance.now();
    const res = await api("guest", "speak", {
        body: { text: "Good evening, sir. All systems are quiet." },
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.equal(res.headers.get("x-sample-rate"), "24000");
    assert.equal(res.headers.get("x-channels"), "1");
    assert.equal(res.headers.get("x-sample-format"), "pcm-s16le");
    assert.ok(res.body !== null);

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let firstChunkAt = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        if (value && value.byteLength > 0) {
            if (firstChunkAt === 0) {
                firstChunkAt = performance.now() - t0;
            }

            chunks.push(value);
        }
    }

    const totalMs = performance.now() - t0;
    const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);

    assert.ok(chunks.length >= 2, `expected streamed chunks, got ${chunks.length}`);
    assert.ok(
        firstChunkAt < totalMs - 40,
        `first chunk (${firstChunkAt.toFixed(0)}ms) should arrive well before end (${totalMs.toFixed(0)}ms)`,
    );
    // 14 frames * 1920 samples/frame * 2 bytes/sample = 53,760 bytes.
    assert.equal(totalBytes, 14 * 1920 * 2);

    // Abort mid-stream: a very long synthesis (100 frames * 30ms = 3s) must stop promptly on client abort.
    setFakeConfig(pippenDir, { stepMs: 30, frames: 100 });

    const abortController = new AbortController();
    const slowRes = await api("owner", "speak", {
        body: { text: "This synthesis should be aborted right after its first chunk." },
        signal: abortController.signal,
    });

    assert.equal(slowRes.status, 200);
    const slowReader = slowRes.body!.getReader();
    const first = await slowReader.read();

    assert.equal(first.done, false);
    assert.ok((first.value?.byteLength ?? 0) > 0);

    const tAbort = performance.now();

    abortController.abort();
    await slowReader.cancel().catch(() => {});

    // Immediately fire a quick synthesis: if the aborted job did NOT stop, this would wait ~3 seconds.
    setFakeConfig(pippenDir, { stepMs: 5, frames: 6 });

    const afterAbort = await api("owner", "speak", { body: { text: "Quick follow up." } });

    assert.equal(afterAbort.status, 200);
    const afterBuf = await afterAbort.arrayBuffer();
    const elapsedAfterAbort = performance.now() - tAbort;

    assert.equal(afterBuf.byteLength, 6 * 1920 * 2);
    assert.ok(
        elapsedAfterAbort < 1500,
        `expected aborted synthesis to stop promptly, took ${elapsedAfterAbort.toFixed(0)}ms`,
    );

    // Same-user preemption: starting a second request for the same person aborts their first one.
    setFakeConfig(pippenDir, { stepMs: 25, frames: 80 });

    const firstReq = await api("owner", "speak", {
        body: { text: "First long message that will be preempted." },
    });
    const firstReader = firstReq.body!.getReader();
    const firstChunk = await firstReader.read();

    assert.equal(firstChunk.done, false);

    setFakeConfig(pippenDir, { stepMs: 5, frames: 6 });

    const secondReq = await api("owner", "speak", {
        body: { text: "Second message takes over." },
    });

    // First stream must close early (fewer bytes than 80 frames).
    let firstBytes = firstChunk.value?.byteLength ?? 0;

    for (;;) {
        const next = await firstReader.read();

        if (next.done) {
            break;
        }

        firstBytes += next.value?.byteLength ?? 0;
    }

    const secondBytes = (await secondReq.arrayBuffer()).byteLength;

    assert.ok(firstBytes < 80 * 1920 * 2, `first stream should end early, got ${firstBytes} bytes`);
    assert.equal(secondBytes, 6 * 1920 * 2);

    // Queued pre-fetch (`queue: true`): does NOT cut off the same user's in-flight stream and runs right after.
    setFakeConfig(pippenDir, { stepMs: 10, frames: 8 });

    const ackReq = await api("owner", "speak", {
        body: { text: "Checking the release branch now." },
    });
    const ackReader = ackReq.body!.getReader();
    const ackFirst = await ackReader.read();

    assert.equal(ackFirst.done, false);

    const restReqPromise = api("owner", "speak", {
        body: { text: "Everything looks ready.", queue: true },
    });

    let ackBytes = ackFirst.value?.byteLength ?? 0;

    for (;;) {
        const next = await ackReader.read();

        if (next.done) {
            break;
        }

        ackBytes += next.value?.byteLength ?? 0;
    }

    const restBytes = (await (await restReqPromise).arrayBuffer()).byteLength;

    assert.equal(
        ackBytes,
        8 * 1920 * 2,
        "in-flight part 1 must finish completely when part 2 queues",
    );
    assert.equal(restBytes, 8 * 1920 * 2, "queued part 2 must stream right after part 1");

    // DELETE setup removes the model folder cleanly.
    const removed = await api("owner", "setup", { method: "DELETE" });

    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { state: string }).state, "missing");
    assert.ok(!existsSync(pippenDir));
});

test(
    "killing a stalled Pippen voice engine mid-write survives EPIPE and recovers on the next speak",
    { skip: process.platform === "win32" },
    async () => {
        fakeEngine(pippenDir);
        setFakeConfig(pippenDir, { stepMs: 20, frames: 20 });

        const warm = await api("owner", "prepare", { body: {} });

        assert.equal(warm.status, 200);

        const pids = execFileSync(
            "pgrep",
            ["-P", String(process.pid), "-f", "pippen-voice/engine.cjs"],
            { encoding: "utf8" },
        )
            .trim()
            .split("\n")
            .map(Number)
            .filter((pid) => Number.isInteger(pid) && pid > 0);

        assert.ok(pids.length >= 1, "expected a running Pippen voice engine child process");

        const pid = pids[0]!;

        // Kill the engine, then immediately write a speak request before exit settles to exercise stdin EPIPE handling.
        process.kill(pid, "SIGSTOP");

        const doomed = api("owner", "speak", { body: { text: "Hello ".repeat(100) } });

        await new Promise((resolve) => setTimeout(resolve, 100));
        process.kill(pid, "SIGKILL");

        try {
            const response = await doomed;

            await response.arrayBuffer();
        } catch {
            // Expected: the stream errors cleanly when the child dies.
        }

        await new Promise((resolve) => setTimeout(resolve, 100));

        // Next synthesis spawns a fresh engine and completes.
        setFakeConfig(pippenDir, { stepMs: 5, frames: 6 });

        const recovered = await api("owner", "speak", { body: { text: "Recovered." } });

        assert.equal(recovered.status, 200);
        assert.equal((await recovered.arrayBuffer()).byteLength, 6 * 1920 * 2);

        const removed = await api("owner", "setup", { method: "DELETE" });

        assert.equal(removed.status, 200);
    },
);

test(
    "a voice engine that stops reading fails the speech waiting for it, and the next speech starts a new engine",
    {
        skip:
            process.platform === "win32" &&
            "the fake engine closes its stdin by POSIX file descriptor",
        timeout: 15_000,
    },
    async () => {
        fakeEngine(pippenDir);
        setFakeConfig(pippenDir, { stepMs: 40, frames: 10, closeStdin: true });

        // The engine closes its request pipe while it speaks: a write to that pipe fails, and the speech ends in an error.
        const first = await api("owner", "speak", {
            body: { text: "The engine stops reading now." },
        });
        const queued = await api("owner", "speak", {
            body: { text: "This text waits.", queue: true },
        });

        assert.equal(first.status, 200);
        assert.equal(queued.status, 200);
        await first.arrayBuffer().catch(() => {});
        await assert.rejects(queued.arrayBuffer(), "the queued speech ends with an error");

        // The server is still here, and the next speech starts a new engine.
        setFakeConfig(pippenDir, { stepMs: 5, frames: 6 });

        const next = await api("owner", "speak", { body: { text: "A new engine speaks." } });

        assert.equal(next.status, 200);
        assert.equal((await next.arrayBuffer()).byteLength, 6 * 1920 * 2);
    },
);

// ─── Optional real-model test (runs when model is present in default location or PIPPEN_VOICE_TEST_MODELS) ───

function findRealRuntime(modelsRoot: string, pippenHome: string): string | undefined {
    for (const candidate of [
        join(pippenHome, "runtime"),
        join(modelsRoot, "hush", "runtime"),
        join(modelsRoot, "pulse-nano-runtime"),
    ]) {
        if (existsSync(join(candidate, "package.json"))) {
            return candidate;
        }
    }

    return undefined;
}

function resolveRealModelPaths(
    candidates: readonly string[],
): { modelDir: string; runtimeDir: string } | undefined {
    for (const pippenHome of candidates) {
        if (!pippenHome) {
            continue;
        }

        const modelDir = join(pippenHome, PINNED_MANIFEST.version);

        if (!MODEL_FILES.every((name) => existsSync(join(modelDir, name)))) {
            continue;
        }

        const runtimeDir = findRealRuntime(dirname(pippenHome), pippenHome);

        if (runtimeDir !== undefined) {
            return { modelDir, runtimeDir };
        }
    }

    return undefined;
}

test("resolveRealModelPaths detects downloaded models with own or shared runtime and returns undefined when absent", () => {
    const scratch = mkdtempSync(join(tmpdir(), "pippen-locate-"));

    try {
        const modelsRoot = join(scratch, "models");
        const pippenHome = join(modelsRoot, "pippen-voice");
        const modelDir = join(pippenHome, PINNED_MANIFEST.version);

        assert.equal(
            resolveRealModelPaths([pippenHome]),
            undefined,
            "absent model returns undefined",
        );

        mkdirSync(modelDir, { recursive: true });

        for (const name of MODEL_FILES) {
            writeFileSync(join(modelDir, name), "x");
        }

        assert.equal(
            resolveRealModelPaths([pippenHome]),
            undefined,
            "model without any runtime returns undefined",
        );

        // Shared Hush runtime beside pippen-voice is detected.
        const hushRuntime = join(modelsRoot, "hush", "runtime");

        mkdirSync(hushRuntime, { recursive: true });
        writeFileSync(join(hushRuntime, "package.json"), "{}");

        assert.deepEqual(resolveRealModelPaths([join(scratch, "missing"), pippenHome]), {
            modelDir,
            runtimeDir: hushRuntime,
        });

        // Own runtime takes precedence over sibling runtime.
        const ownRuntime = join(pippenHome, "runtime");

        mkdirSync(ownRuntime, { recursive: true });
        writeFileSync(join(ownRuntime, "package.json"), "{}");

        assert.deepEqual(resolveRealModelPaths([pippenHome]), {
            modelDir,
            runtimeDir: ownRuntime,
        });
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});

const realModelCandidates =
    process.env.PIPPEN_VOICE_TEST_MODELS !== undefined
        ? [process.env.PIPPEN_VOICE_TEST_MODELS]
        : [
              join(
                  process.env.PI_POCKET_DIR ?? join(homedir(), ".pi-pocket"),
                  "models",
                  "pippen-voice",
              ),
              join(tmpdir(), "pippen-voice-eval", "data", "models", "pippen-voice"),
          ];
const realModel = resolveRealModelPaths(realModelCandidates);

test(
    "real Pippen model synthesizes non-silent audio of expected length",
    {
        skip:
            realModel !== undefined
                ? false
                : "real Pippen model not downloaded (install in ~/.pi-pocket/models/pippen-voice or set PIPPEN_VOICE_TEST_MODELS)",
    },
    async () => {
        const sentence = "Good evening, sir. All systems are quiet and ready.";
        const child = spawn(
            process.execPath,
            [
                join("src", "server", "extensions", "pippen-voice", "engine.cjs"),
                realModel!.runtimeDir,
                realModel!.modelDir,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
        );

        const pcmChunks: Buffer[] = [];
        let sampleRate = 24_000;

        try {
            await new Promise<void>((resolve, reject) => {
                const rl = createInterface({ input: child.stdout });

                child.once("error", reject);
                child.once("exit", (code) => {
                    if (code !== 0) {
                        reject(new Error(`engine exited with ${code}`));
                    }
                });

                rl.on("line", (line) => {
                    let msg: {
                        ready?: boolean;
                        sampleRate?: number;
                        fatal?: string;
                        id?: number;
                        chunk?: string;
                        done?: boolean;
                        error?: string;
                    };

                    try {
                        msg = JSON.parse(line) as typeof msg;
                    } catch {
                        return;
                    }

                    if (msg.ready) {
                        sampleRate = msg.sampleRate ?? 24_000;
                        child.stdin.write(
                            `${JSON.stringify({ id: 1, op: "speak", text: normalizeSpeechText(sentence) })}\n`,
                        );
                    } else if (msg.fatal) {
                        reject(new Error(msg.fatal));
                    } else if (msg.id === 1 && typeof msg.chunk === "string") {
                        pcmChunks.push(Buffer.from(msg.chunk, "base64"));
                    } else if (msg.id === 1 && msg.done) {
                        resolve();
                    } else if (msg.id === 1 && msg.error) {
                        reject(new Error(msg.error));
                    }
                });
            });
        } finally {
            child.kill();
        }

        const raw = Buffer.concat(pcmChunks);
        const sampleCount = raw.byteLength / 2;
        const durationSec = sampleCount / sampleRate;

        assert.equal(sampleRate, 24_000);
        assert.ok(pcmChunks.length >= 2, `expected multiple chunks, got ${pcmChunks.length}`);
        assert.ok(
            durationSec >= 1.5 && durationSec <= 6.5,
            `expected ~2-5s duration for 9-word sentence, got ${durationSec.toFixed(2)}s`,
        );

        let sumSq = 0;
        let peak = 0;

        for (let i = 0; i < sampleCount; i++) {
            const s = raw.readInt16LE(i * 2) / 32768;

            sumSq += s * s;
            peak = Math.max(peak, Math.abs(s));
        }

        const rms = Math.sqrt(sumSq / sampleCount);

        assert.ok(rms > 0.015, `audio appears silent (RMS ${rms.toFixed(4)})`);
        assert.ok(peak > 0.1, `audio peak too low (${peak.toFixed(4)})`);
    },
);
