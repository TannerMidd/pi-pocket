import assert from "node:assert/strict";
import { test } from "node:test";
import {
    plainText,
    setSpeeches,
    speechAvailable,
    speechProvider,
    speechText,
    unlockSpeech,
} from "../web/speech.js";

test("speech registry returns the first registered provider and delegates unlockSpeech", () => {
    setSpeeches(() => []);
    assert.equal(speechAvailable(), false);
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
            "Everything looks good in the dashboard and app dot J S.",
            "a code block",
            "Check build status for errors\nSee chart details\nDone not item",
            "Quoted words",
            "Name, State\nCI, green",
        ].join("\n\n"),
    );

    const capped = speechText("word ".repeat(600));

    assert.ok(capped.length <= 2000);
    assert.ok(capped.endsWith("…"));
    assert.equal(speechText("word ".repeat(10), 12), "word word…");
});

test("speechText reads link labels as words, including nested URLs and references", () => {
    assert.equal(
        speechText('Read [the guide](https://x.dev/a_(b)) and [this](http://y "Title") now.'),
        "Read the guide and this now.",
    );
    assert.equal(speechText("Use [the docs][d].\n\n[d]: https://x.dev"), "Use the docs.");
});

test("speechText decodes entities, drops HTML and session fences, and keeps escaped characters", () => {
    assert.equal(
        speechText("Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;x&#39; &#x41; &copy;&nbsp;me"),
        "Tom & Jerry <3 \"hi\" 'x' A © me",
    );
    assert.equal(speechText("<session-output>\nhello there\n</session-output>"), "hello there");
    assert.equal(speechText("one<br>two <span>three</span>"), "one\ntwo three");
    assert.equal(speechText("before <script>alert(1)</script> after"), "before after");
    assert.equal(speechText("\\*not emphasis\\* and a < b > c"), "*not emphasis* and a < b > c");
    assert.equal(speechText("```\nunclosed fence\nmore"), "a code block");
});

test("speechText says what follows a script tag that is only mentioned", () => {
    assert.equal(
        speechText("The `<script>` tag loads JS. Next sentence."),
        "The script tag loads JS. Next sentence.",
    );
    assert.equal(speechText("```html\n<script>\n```\nDone."), "a code block\n\nDone.");
    assert.equal(
        speechText("an open <script>hidden\n\nNext paragraph."),
        "an open\n\nNext paragraph.",
    );
});

// Representative speech boundaries: omit paths and URL secrets without losing meaning.
const TECHNICAL: [rule: string, markdown: string, spoken: string][] = [
    [
        "path with line and column",
        "Look at `web/speech.js:120:5`.",
        "Look at speech dot J S line 120.",
    ],
    [
        "home folder",
        "Models live in `~/.pi-pocket/models/hush`.",
        "Models live in the hush folder.",
    ],
    ["double extension", "Types are in `web/speech.d.ts`.", "Types are in speech dot D T S."],
    ["dotfile", "Copy `.env` and `.prettierrc.json`.", "Copy dot env and dot prettierrc dot JSON."],
    [
        "autolink URL",
        "See https://example.com/docs/a?b=1 for it.",
        "See a link to example dot com for it.",
    ],
    [
        "pull request URL",
        "Merged in https://github.com/TannerMidd/pi-pocket/pull/472.",
        "Merged in a link to pull request 472 on github dot com.",
    ],
    ["local URL", "It serves http://localhost:3000/app.", "It serves a local link."],
    ["commit hash", "Fixed in 555c51d9.", "Fixed in commit 5 5 5 C."],
    ["acronyms", "Use `XMLHttpRequest`.", "Use XML HTTP request."],
    ["call", "Then `normalizeSpeechText()` runs.", "Then normalize speech text runs."],
    ["command with a flag", "Never run `npm ci --no-audit`.", "Never run N P M C I no audit flag."],
    ["code with symbols", "Write `const x = foo(1);` there.", "Write some code there."],
    ["emoji", "✅ Tests pass 🎉", "Tests pass"],
    [
        "prose left alone",
        "Use and/or at 12:30, e.g. 1/2 or /compact.",
        "Use and/or at 12:30, e.g. 1/2 or /compact.",
    ],
    [
        "branch with a version",
        "It is from `origin/release/0.32.0`.",
        "It is from origin slash release slash 0.32.0.",
    ],
    ["line range in code", "See `src/server/app.ts:42-60`.", "See app dot T S lines 42 to 60."],
    ["IPv6 URL", "It serves http://[::1]:3000/app.", "It serves a local link."],
    [
        "long code path with spaces",
        "Open `/Users/tanner/Library/Application Support/app/config.json` now.",
        "Open config dot JSON now.",
    ],
    [
        "Windows path with spaces",
        "Open C:\\Program Files\\My App\\notes.txt now.",
        "Open notes dot text now.",
    ],
    [
        "no merge across lowercase",
        "Saved to /tmp/x and docs/a.md.",
        "Saved to the x folder and a dot M D.",
    ],
    ["UNC path", "Open \\\\server\\share\\notes.txt now.", "Open notes dot text now."],
    [
        "flag value",
        "Start with --port=3000 and --model=opus.",
        "Start with port equals 3000 and model equals opus.",
    ],
    ["not hashes", "12345678 and deadbeef stay.", "12345678 and deadbeef stay."],
    [
        "inherited names in code",
        "Call `constructor()` and `toString` now.",
        "Call constructor and to string now.",
    ],
    [
        "command in a bin folder",
        "Run `/usr/local/bin/node app/server.js` now.",
        "Run node server dot J S now.",
    ],
    [
        "link label with more words",
        "See [https://old.example.com — do not use](https://new.example.com).",
        "See a link to old dot example dot com — do not use.",
    ],
    [
        "link label that is an address",
        "See [https://x.dev](https://y.dev).",
        "See a link to y dot dev.",
    ],
    [
        "versions left for the server",
        "Version v0.32.0 needs 1.5 GB and #463.",
        "Version v0.32.0 needs 1.5 GB and #463.",
    ],
];

for (const [rule, markdown, spoken] of TECHNICAL) {
    test(`speechText says technical words aloud: ${rule}`, () => {
        assert.equal(speechText(markdown), spoken);
    });
}

test("plainText keeps technical words as written, for a screen reader", () => {
    assert.equal(
        plainText("Edit `src/server/app.ts` at 555c51d9 with `--port=3000` ✅\n\n```js\nx();\n```"),
        "Edit src/server/app.ts at 555c51d9 with --port=3000 ✅\n\n(code)",
    );
});
