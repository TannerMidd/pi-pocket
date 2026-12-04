// Hush's audio worklet: the microphone's samples, averaged down to 16 kHz mono and sent to the page as 16-bit PCM,
// a tenth of a second at a time, and what is left when the page asks. Nothing is kept.
const RATE = 16_000;
const BLOCK = RATE / 10;

class HushCapture extends AudioWorkletProcessor {
    constructor() {
        super();
        this.step = sampleRate / RATE;
        this.position = 0;
        this.sum = 0;
        this.count = 0;
        this.block = new Int16Array(BLOCK);
        this.filled = 0;

        // When the dictation stops: what is left of the last block, then nothing more.
        this.port.onmessage = () => {
            this.port.postMessage({ last: this.block.slice(0, this.filled) });
            this.filled = 0;
        };
    }

    process(inputs) {
        const channel = inputs[0]?.[0];

        if (channel === undefined) {
            return true;
        }

        for (const sample of channel) {
            this.sum += sample;
            this.count++;
            this.position++;

            if (this.position >= this.step) {
                const value = Math.max(-1, Math.min(1, this.sum / this.count));

                this.block[this.filled++] = value < 0 ? value * 0x8000 : value * 0x7fff;
                this.position -= this.step;
                this.sum = 0;
                this.count = 0;

                if (this.filled === BLOCK) {
                    this.port.postMessage(this.block, [this.block.buffer]);
                    this.block = new Int16Array(BLOCK);
                    this.filled = 0;
                }
            }
        }

        return true;
    }
}

registerProcessor("hush-capture", HushCapture);
