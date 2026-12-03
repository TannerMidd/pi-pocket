import assert from "node:assert/strict";
import { test } from "node:test";
import {
    setSpeeches,
    speechAvailable,
    speechProvider,
    speechText,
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

test("speechText reads Markdown as words: code blocks, links, images, lists, tables, and the cap", () => {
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
        "- [x] Done ~~not~~ item",
        "",
        "> Quoted **words**",
        "",
        "| Name | State |",
        "| --- | --- |",
        "| CI | **green** |",
        "",
        "---",
        "",
        "[ref]: https://example.com/ref",
    ].join("\n");

    assert.equal(
        speechText(sample),
        [
            "Status update",
            "Everything looks good in the dashboard and web/app.js.",
            "(code)",
            "Check build_status for errors\nSee chart details\nDone not item",
            "Quoted words",
            "Name, State\nCI, green",
        ].join("\n\n"),
    );

    const capped = speechText("word ".repeat(600));

    assert.ok(capped.length <= 2000);
    assert.ok(capped.endsWith("…"));
    assert.equal(speechText("word ".repeat(10), 12), "word word…");
    assert.equal(speechText(""), "");
    assert.equal(speechText(undefined as unknown as string), "");
});

test("speechText reads link labels as words, also wrapped, formatted, or by reference", () => {
    assert.equal(
        speechText('Read [the guide](https://x.dev/a_(b)) and [this](http://y "Title") now.'),
        "Read the guide and this now.",
    );
    assert.equal(
        speechText("See [the\nrelease notes](https://x.dev/notes)."),
        "See the release notes.",
    );
    assert.equal(speechText("A [**bold** `code` link](https://x.dev)."), "A bold code link.");
    assert.equal(speechText("Use [the docs][d].\n\n[d]: https://x.dev"), "Use the docs.");
    assert.equal(speechText("![a diagram](d.png)"), "a diagram");
});

test("speechText decodes entities, drops HTML and session fences, and keeps escaped characters", () => {
    assert.equal(
        speechText("Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;x&#39; &#x41; &copy;&nbsp;me"),
        "Tom & Jerry <3 \"hi\" 'x' A © me",
    );
    assert.equal(speechText("<session-output>\nhello there\n</session-output>"), "hello there");
    assert.equal(speechText("one<br>two <span>three</span>"), "one\ntwo three");
    assert.equal(
        speechText("<details>\n<summary>More</summary>\nInside text\n</details>"),
        "More\nInside text",
    );
    assert.equal(speechText("before <script>alert(1)</script> after"), "before after");
    assert.equal(speechText("before <style>p { color: red }</style> after"), "before after");
    assert.equal(speechText("\\*not emphasis\\* and a < b > c"), "*not emphasis* and a < b > c");
    assert.equal(speechText("Inline `code` stays"), "Inline code stays");
    assert.equal(speechText("```\nunclosed fence\nmore"), "(code)");
});

test("speechText says what follows a script or style tag that is only mentioned", () => {
    assert.equal(
        speechText("The `<script>` tag loads JS. Next sentence."),
        "The <script> tag loads JS. Next sentence.",
    );
    assert.equal(
        speechText("Read the `<style>` block carefully. Then run tests."),
        "Read the <style> block carefully. Then run tests.",
    );
    assert.equal(
        speechText("The <scripture> passage is short. Another sentence."),
        "The passage is short. Another sentence.",
    );
    assert.equal(speechText("```html\n<script>\n```\nDone."), "(code)\n\nDone.");
    assert.equal(
        speechText("an open <script>hidden\n\nNext paragraph."),
        "an open\n\nNext paragraph.",
    );
    assert.equal(
        speechText("<style>p { color: red }</style>\n\nAfter the block."),
        "After the block.",
    );
});

test("speechText reads tight list items with formatting and links", () => {
    assert.equal(
        speechText(
            "- **Bold** [the link](https://x.dev) item\n- `code` and *more*\n- [ ] open task",
        ),
        "Bold the link item\ncode and more\nopen task",
    );
});

test("speechText reads unfinished links and HTML in linear time", () => {
    const hard = [
        `See [the docs](https://example.com/${"a".repeat(10_000)}`,
        `[x](${"(".repeat(5_000)}${"a".repeat(5_000)}`,
        `[x](${"a(b)".repeat(2_500)} `,
        "<".repeat(50_000),
        `<script>${"x".repeat(50_000)}`,
        `<p>${"<scriptx ".repeat(10_000)}<style>`,
        `${"`<script>` ".repeat(10_000)}`,
        `${"<a ".repeat(20_000)}`,
        `${"[".repeat(50_000)}`,
    ];

    for (const text of hard) {
        const started = performance.now();

        speechText(text, 200_000);

        const took = performance.now() - started;

        assert.ok(took < 500, `${text.slice(0, 12)}… took ${took.toFixed(1)} ms`);
    }
});
