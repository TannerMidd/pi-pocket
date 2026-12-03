import assert from "node:assert/strict";
import { test } from "node:test";
import {
    markdownToSpeechText,
    setSpeeches,
    speechAvailable,
    speechProvider,
    unlockSpeech,
} from "../web/speech.js";

test("speech registry returns the first registered provider and delegates unlockSpeech", () => {
    setSpeeches(() => []);
    assert.equal(speechAvailable(), false);
    assert.equal(speechProvider(), undefined);
    unlockSpeech();

    let unlocked = 0;
    const first = {
        label: "Pocket TTS",
        speak: async () => {},
        unlock: () => {
            unlocked++;
        },
    };
    const second = { label: "Other TTS", speak: async () => {} };

    setSpeeches(() => [first, second]);
    assert.equal(speechAvailable(), true);
    assert.equal(speechProvider(), first);
    unlockSpeech();
    assert.equal(unlocked, 1);

    setSpeeches(() => []);
    assert.equal(speechAvailable(), false);
});

test("markdownToSpeechText strips Markdown, replaces code blocks and links, and caps length", () => {
    const sample = [
        "# Status update",
        "",
        "Everything looks **good** in [the dashboard](https://example.com/dash) and `web/app.js`.",
        "",
        "```ts",
        "const answer = 42;",
        "console.log(answer);",
        "```",
        "",
        "- Check *build_status* for errors",
        "- See ![chart](chart.png) details",
    ].join("\n");

    const plain = markdownToSpeechText(sample);

    assert.ok(!plain.includes("#"));
    assert.ok(!plain.includes("**"));
    assert.ok(!plain.includes("https://example.com/dash"));
    assert.ok(!plain.includes("console.log"));
    assert.ok(plain.includes("Status update"));
    assert.ok(plain.includes("Everything looks good in the dashboard and web/app.js."));
    assert.ok(plain.includes("(code)"));
    assert.ok(plain.includes("build_status"));
    assert.ok(plain.includes("chart"));

    // Cap at 2000 characters by default (and respects custom caps).
    const long = "word ".repeat(600);
    const capped = markdownToSpeechText(long);

    assert.ok(capped.length <= 2000);
    assert.ok(capped.endsWith("…"));
});

test("markdownToSpeechText reads an unfinished streamed link in linear time, and finished links as their text", () => {
    const unfinished = [
        `See [the docs](https://example.com/${"a".repeat(10_000)}`,
        `[x](${"(".repeat(5_000)}${"a".repeat(5_000)}`,
        `[x](${"a(b)".repeat(2_500)} `,
    ];

    for (const text of unfinished) {
        const started = performance.now();

        markdownToSpeechText(text, 20_000);

        const took = performance.now() - started;

        assert.ok(took < 50, `an unfinished link took ${took.toFixed(1)} ms`);
    }

    assert.equal(
        markdownToSpeechText(
            'Read [the guide](https://x.dev/a_(b)) and [this](http://y "Title") now.',
        ),
        "Read the guide and this now.",
    );
});
