/**
 * Hush's speech engine: a child process of the server, so that sherpa-onnx's own ONNX Runtime never meets the one
 * Pulse Nano and Lancet Guard load in the server. It reads one JSON request a line on stdin and answers each with one
 * line on stdout. Audio and text stay in memory: nothing is written to disk, and nothing heard goes to a log.
 *
 * Requests: `{ id, op: "open", stream }`, `{ id, op: "audio", stream, pcm }` (16 kHz mono signed 16-bit PCM, base64),
 * `{ id, op: "close", stream }`. Answers: `{ id, final: string[], partial: string }`, or `{ id, error }`. The first
 * line out is `{ ready: true }` once the model is loaded, or `{ fatal }`.
 *
 * Usage: node engine.ts <runtime folder> <model folder>
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";

const RATE = 16_000;
/** Words still coming are recognised again after this much new audio, or a sixth of the phrase when that is more. */
const PARTIAL_EVERY = RATE * 0.4;
/** The most audio a phrase still coming holds: the voice detector settles it before then. */
const MAX_PHRASE_SECONDS = 20;
/** The voice detector's window, in samples. */
const WINDOW = 512;

type Segment = { start: number; samples: Float32Array };
type Vad = {
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
    front(external?: boolean): Segment;
    pop(): void;
    flush(): void;
};
type Recognizer = {
    createStream(): { acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void };
    decode(stream: unknown): void;
    getResult(stream: unknown): { text: string };
};
type Sherpa = {
    OfflineRecognizer: new (config: object) => Recognizer;
    Vad: new (config: object, bufferSeconds: number) => Vad;
};

const [runtime, model] = process.argv.slice(2) as [string, string];
const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
let sherpa: Sherpa;
let recognizer: Recognizer;

try {
    sherpa = createRequire(join(runtime, "package.json"))("sherpa-onnx-node") as Sherpa;
    recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: RATE, featureDim: 128 },
        modelConfig: {
            transducer: {
                encoder: join(model, "encoder.int8.onnx"),
                decoder: join(model, "decoder.int8.onnx"),
                joiner: join(model, "joiner.int8.onnx"),
            },
            tokens: join(model, "tokens.txt"),
            modelType: "nemo_transducer",
            numThreads: Number(process.env.HUSH_THREADS) || 4,
            provider: "cpu",
            debug: 0,
        },
        decodingMethod: "greedy_search",
    });
} catch (error) {
    send({ fatal: error instanceof Error ? error.message : String(error) });
    process.exit(1);
}

function recognise(samples: Float32Array): string {
    if (samples.length < RATE / 10) {
        return "";
    }

    const stream = recognizer.createStream();

    stream.acceptWaveform({ samples, sampleRate: RATE });
    recognizer.decode(stream);

    return recognizer.getResult(stream).text.trim();
}

/** One dictation: the voice detector, and the audio of the phrase still coming, from sample `offset` of the stream. */
class Listening {
    vad = new sherpa.Vad(
        {
            sileroVad: {
                model: join(model, "silero_vad.onnx"),
                threshold: 0.5,
                minSilenceDuration: 0.5,
                minSpeechDuration: 0.25,
                maxSpeechDuration: MAX_PHRASE_SECONDS,
                windowSize: WINDOW,
            },
            sampleRate: RATE,
            numThreads: 1,
            provider: "cpu",
            debug: 0,
        },
        MAX_PHRASE_SECONDS + 10,
    );
    phrase = new Float32Array(0);
    offset = 0;
    speaking = false;
    partial = "";
    sinceRecognised = 0;

    hear(samples: Float32Array): { final: string[]; partial: string } {
        const phrase = new Float32Array(this.phrase.length + samples.length);

        phrase.set(this.phrase);
        phrase.set(samples, this.phrase.length);
        this.phrase = phrase;
        this.sinceRecognised += samples.length;

        // One window at a time: given more at once, the detector puts the start of a phrase too late.
        const final: string[] = [];

        for (let at = 0; at < samples.length; at += WINDOW) {
            this.vad.acceptWaveform(samples.subarray(at, at + WINDOW));
            final.push(...this.settled());
        }

        if (this.vad.isDetected()) {
            this.speaking = true;
        }

        if (
            this.speaking &&
            this.sinceRecognised >= Math.max(PARTIAL_EVERY, this.phrase.length / 6)
        ) {
            this.partial = recognise(this.phrase);
            this.sinceRecognised = 0;
        }

        // A second of silence before speech is enough for the detector; older audio goes.
        if (!this.speaking && this.phrase.length > RATE) {
            this.drop(this.phrase.length - RATE);
        }

        return { final, partial: this.partial };
    }

    /** The phrases the detector settled: each recognised once, as a whole. */
    settled(): string[] {
        const final: string[] = [];

        while (!this.vad.isEmpty()) {
            const segment = this.vad.front(false);

            this.vad.pop();

            const text = recognise(segment.samples);

            if (text !== "") {
                final.push(text);
            }

            this.drop(segment.start + segment.samples.length - this.offset);
            this.speaking = false;
            this.partial = "";
            this.sinceRecognised = 0;
        }

        return final;
    }

    drop(count: number) {
        const cut = Math.max(0, Math.min(count, this.phrase.length));

        this.phrase = this.phrase.slice(cut);
        this.offset += cut;
    }

    end(): { final: string[]; partial: string } {
        this.vad.flush();

        return { final: this.settled(), partial: "" };
    }
}

const streams = new Map<string, Listening>();

function pcm(base64: unknown): Float32Array {
    if (typeof base64 !== "string") {
        throw new Error("pcm is base64 text");
    }

    const bytes = Buffer.from(base64, "base64");
    const samples = new Float32Array(bytes.length >> 1);

    for (let index = 0; index < samples.length; index++) {
        samples[index] = bytes.readInt16LE(index * 2) / 32768;
    }

    return samples;
}

send({ ready: true });

createInterface({ input: process.stdin }).on("line", (line) => {
    let id: unknown;

    try {
        const request = JSON.parse(line) as {
            id: unknown;
            op: string;
            stream: string;
            pcm?: string;
        };

        id = request.id;

        if (request.op === "open") {
            streams.set(request.stream, new Listening());
            send({ id, final: [], partial: "" });
        } else if (request.op === "audio") {
            const listening = streams.get(request.stream);

            if (listening === undefined) {
                throw new Error("no such stream");
            }

            send({ id, ...listening.hear(pcm(request.pcm)) });
        } else if (request.op === "close") {
            const listening = streams.get(request.stream);

            streams.delete(request.stream);
            send({ id, ...(listening?.end() ?? { final: [], partial: "" }) });
        } else {
            throw new Error("unknown op");
        }
    } catch (error) {
        send({ id, error: error instanceof Error ? error.message : String(error) });
    }
});

process.stdin.on("end", () => process.exit(0));
