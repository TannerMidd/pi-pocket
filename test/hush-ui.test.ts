// Hush in a real Chromium, through the whole path: the mic in the session's message box records Chromium's fake
// microphone (a WAV file), the browser module streams it to the server, the engine process hears it, and the words go
// into the box, which never sends by itself. The engine is the stand-in of `hush-fake.ts` unless HUSH_TEST_MODELS
// names a folder set up by Hush (`<dataDir>/models/hush`), with HUSH_TEST_WAV and HUSH_TEST_EXPECT (a regular
// expression): then it runs the real model, as a check by hand, for example with no network (`unshare -rn`).
import {
    type App,
    cleanUp,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { fakeEngine } from "./hush-fake.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dataDir = join(root, "data");
const models = process.env.HUSH_TEST_MODELS;
const expect = new RegExp(process.env.HUSH_TEST_EXPECT ?? "^Zyzzyva zyzzyva", "i");

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let session: ConversationId;

/** A mono 16 kHz WAV: 2 seconds of a loud tone, then 2 of silence (Chromium plays it again and again). */
function toneWav(file: string): void {
    const samples = new Int16Array(16_000 * 4);

    for (let index = 0; index < 32_000; index++) {
        samples[index] = Math.round(12_000 * Math.sin((2 * Math.PI * 440 * index) / 16_000));
    }

    const header = Buffer.alloc(44);

    header.write("RIFF", 0);
    header.writeUInt32LE(36 + samples.byteLength, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16_000, 24);
    header.writeUInt32LE(32_000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(samples.byteLength, 40);
    writeFileSync(file, Buffer.concat([header, Buffer.from(samples.buffer)]));
}

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const boxText = () =>
    inPage<string>(
        `return JSON.stringify(document.querySelector(".composer textarea")?.value ?? "")`,
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    const hush = join(dataDir, "models", "hush");

    if (models === undefined) {
        fakeEngine(hush);
    } else {
        cpSync(models, hush, { recursive: true });
    }

    const wav = process.env.HUSH_TEST_WAV ?? join(root, "tone.wav");

    if (process.env.HUSH_TEST_WAV === undefined) {
        toneWav(wav);
    }

    app = await openApp(scriptedModel(), dataDir);
    session = await newSession(app);
    await app.setExtensionEnabled(owner(app), "hush.ts", true);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "hush-ui-")),
        load: async () => undefined,
        save: () => {},
        args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${wav}`,
            "--autoplay-policy=no-user-gesture-required",
        ],
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${session}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the mic dictates through Hush: words show in the box, and nothing is sent",
    real,
    async (t) => {
        // The mic is Hush's once its browser module found the engine set up.
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".composer .mic-button")?.title?.includes("Hush") === true)`,
                ),
            "the mic, given to Hush",
        );
        await inPage(`document.querySelector(".composer .mic-button").click(); return "null"`);
        await until(async () => expect.test(await boxText()), "words from Hush in the box", 60_000);
        await inPage(`document.querySelector(".composer .mic-button").click(); return "null"`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".composer .mic-button")?.getAttribute("aria-pressed") === "false")`,
                ),
            "the mic stopped",
        );
        assert.match(await boxText(), expect);
        t.diagnostic(`heard: ${await boxText()}`);

        assert.deepEqual(await modelTexts(app, session), [], "dictation never sends");
    },
);

test(
    "a microphone that iOS ended gives a clear notice instead of listening to nothing",
    real,
    async (t) => {
        await inPage(`
        window.realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async () => {
            const context = new AudioContext();
            const stream = context.createMediaStreamDestination().stream;

            for (const track of stream.getAudioTracks()) {
                track.stop();
            }

            return stream;
        };
        return "null";
    `);

        try {
            await inPage(`document.querySelector(".composer .mic-button").click(); return "null"`);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".composer .mic-button")?.getAttribute("aria-pressed") === "true")`,
                    ),
                "the mic listening",
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".composer .mic-button")?.getAttribute("aria-pressed") === "false")`,
                    ),
                "the mic stopped by itself",
                10_000,
            );

            const notices = await inPage<string>(
                `return JSON.stringify(document.querySelector(".notices")?.textContent ?? "")`,
            );

            t.diagnostic(`notice: ${notices}`);
            assert.match(notices, /microphone was turned off/);
        } finally {
            await inPage(
                `navigator.mediaDevices.getUserMedia = window.realGetUserMedia; return "null"`,
            );
        }
    },
);
