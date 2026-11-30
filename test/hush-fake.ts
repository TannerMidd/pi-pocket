// A stand-in for Hush's engine package and model, for tests: nothing to download. Its voice detector hears any sample
// louder than 0.02, a phrase ends after half a second of quiet, and its recognizer says "zyzzyva" for each second of
// sound it got.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** sherpa-onnx as the engine uses it: speech is any sample above 0.02, and a phrase ends after half a second of quiet. */
const FAKE_SHERPA = `
class Vad {
    constructor() { this.queue = []; this.speech = null; this.quiet = 0; this.seen = 0; this.loud = false; }
    acceptWaveform(samples) {
        for (const sample of samples) {
            const loud = Math.abs(sample) > 0.02;
            if (loud) { if (!this.speech) this.speech = { start: this.seen, samples: [] }; this.quiet = 0; }
            if (this.speech) {
                this.speech.samples.push(sample);
                if (!loud && ++this.quiet >= 8000) this.flush();
            }
            this.seen++;
            this.loud = loud;
        }
    }
    isEmpty() { return this.queue.length === 0; }
    isDetected() { return this.speech !== null; }
    front() { return this.queue[0]; }
    pop() { this.queue.shift(); }
    flush() {
        if (this.speech) { this.queue.push({ start: this.speech.start, samples: Float32Array.from(this.speech.samples) }); }
        this.speech = null; this.quiet = 0;
    }
}
class OfflineRecognizer {
    createStream() { return { acceptWaveform(wave) { this.samples = wave.samples; } }; }
    decode() {}
    getResult(stream) {
        const loud = stream.samples.filter((sample) => Math.abs(sample) > 0.02).length;
        return { text: "zyzzyva ".repeat(Math.round(loud / 16000)).trim() };
    }
}
module.exports = { Vad, OfflineRecognizer };
`;

/** Put the stand-in where Hush's setup would put the real ones, in `hush` (`<dataDir>/models/hush`). */
export function fakeEngine(hush: string, { model: withModel = true } = {}): void {
    const runtime = join(hush, "runtime", "node_modules", "sherpa-onnx-node");
    const model = join(hush, "parakeet-tdt-0.6b-v3-int8");

    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(hush, "runtime", "package.json"), "{}");
    writeFileSync(join(runtime, "package.json"), '{"name":"sherpa-onnx-node","main":"index.js"}');
    writeFileSync(join(runtime, "index.js"), FAKE_SHERPA);

    // Where npm puts the prebuilt binary, which Hush looks for: the stand-in needs none.
    const binary = join(
        hush,
        "runtime",
        "node_modules",
        `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`,
    );

    mkdirSync(binary, { recursive: true });
    writeFileSync(join(binary, "sherpa-onnx.node"), "");

    if (!withModel) {
        return;
    }

    mkdirSync(model, { recursive: true });

    for (const name of [
        "encoder.int8.onnx",
        "decoder.int8.onnx",
        "joiner.int8.onnx",
        "tokens.txt",
        "silero_vad.onnx",
    ]) {
        writeFileSync(join(model, name), "");
    }
}
