// Stand-ins for the releases Hush and Pippen voice download their models from, for Pocket Models' tests: one local HTTP
// server with both, whose biggest file a test can hold halfway (so the sheet shows the download's progress) or fail
// once (so Retry has something to do). The ONNX runtimes are the stand-ins of `hush-fake.ts` and
// `pippen-voice-fake.ts`, put where each setup looks first, so a setup only downloads.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { fakeRuntime as fakeHushRuntime } from "./hush-fake.ts";
import { fakeReleaseBuffers, fakeRuntime as fakePippenRuntime } from "./pippen-voice-fake.ts";
import { PINNED_MANIFEST } from "../src/server/extensions/pippen-voice.ts";

type Model = "hush" | "pippen";

/** The file of each model that is big enough to show progress: 6 MB of Hush's, 4 MB of Pippen voice's. */
const BIG: Record<Model, { name: string; bytes: number }> = {
    hush: { name: "encoder_model_quantized.onnx", bytes: 6_000_000 },
    pippen: { name: "lm_main_fp16.onnx", bytes: 4_000_000 },
};

function withManifest(
    files: Record<string, Buffer>,
    fields: Record<string, unknown>,
): Record<string, Buffer> {
    const release = { ...files };

    release["manifest.json"] = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            ...fields,
            files: Object.fromEntries(
                Object.entries(files).map(([name, body]) => [
                    name,
                    { bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") },
                ]),
            ),
        }),
    );

    return release;
}

function hushRelease(): Record<string, Buffer> {
    return withManifest(
        {
            [BIG.hush.name]: Buffer.alloc(BIG.hush.bytes, 1),
            "decoder_model_merged_quantized.onnx": Buffer.from("fake decoder"),
            "vocab.json": Buffer.from(
                JSON.stringify({ version: 1, byteStart: 3, specialIds: [0, 1, 2], pieces: [] }),
            ),
            "silero_vad.onnx": Buffer.from("fake vad"),
        },
        { version: "0.3.1", preoptimized: true, slimGraph: true },
    );
}

function pippenRelease(): Record<string, Buffer> {
    const files = fakeReleaseBuffers(PINNED_MANIFEST.version);

    delete files["manifest.json"];
    files[BIG.pippen.name] = Buffer.alloc(BIG.pippen.bytes, 2);

    return withManifest(files, {
        name: "pippen-voice",
        version: PINNED_MANIFEST.version,
        model: "pocket-tts-18m-drifting-fp16",
        sampleRate: 24_000,
    });
}

export interface FakeReleases {
    /** For `PI_POCKET_HUSH_URL` and `PI_POCKET_PIPPEN_VOICE_URL`. */
    hushUrl: string;
    pippenUrl: string;
    /** The next download of this model's big file stops after half of it, until `release`. */
    hold(model: Model): void;
    release(model: Model): void;
    /** The next download of this model's big file answers 503. */
    failOnce(model: Model): void;
    /** How many files were asked for so far, the manifests too. */
    downloads(): number;
    close(): Promise<void>;
}

/** Put the runtimes in place under `dataDir`, and serve both releases. */
export async function fakeReleases(dataDir: string): Promise<FakeReleases> {
    fakeHushRuntime(join(dataDir, "models", "hush", "runtime"));
    fakePippenRuntime(join(dataDir, "models", "pippen-voice", "runtime"));

    const releases: Record<Model, Record<string, Buffer>> = {
        hush: hushRelease(),
        pippen: pippenRelease(),
    };
    const held: Partial<Record<Model, { gate: Promise<void>; open: () => void }>> = {};
    const failing = new Set<Model>();
    let asked = 0;

    const server = createServer((request, response) => {
        const [, model, name] = (request.url ?? "").split("/") as [string, Model, string];
        const body = releases[model]?.[name];

        asked++;

        if (body === undefined) {
            response.writeHead(404).end();

            return;
        }

        if (name !== BIG[model].name) {
            response.writeHead(200, { "content-length": body.length }).end(body);

            return;
        }

        if (failing.delete(model)) {
            response.writeHead(503).end("the release is down");

            return;
        }

        const hold = held[model];

        response.writeHead(200, { "content-length": body.length });

        if (hold === undefined) {
            response.end(body);

            return;
        }

        // Half, then a little more a second later, so the setup's once-a-second progress line has the half to say.
        const half = Math.floor(body.length / 2);

        response.write(body.subarray(0, half));
        setTimeout(() => {
            response.write(body.subarray(half, half + 1024));
            void hold.gate.then(() => response.end(body.subarray(half + 1024)));
        }, 1200);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    return {
        hushUrl: `${base}/hush`,
        pippenUrl: `${base}/pippen`,
        hold(model) {
            let open = () => {};

            const gate = new Promise<void>((resolve) => (open = resolve));

            held[model] = { gate, open };
        },
        release(model) {
            held[model]?.open();
            delete held[model];
        },
        failOnce(model) {
            failing.add(model);
        },
        downloads: () => asked,
        async close() {
            for (const model of Object.keys(held) as Model[]) {
                held[model]?.open();
            }

            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}
