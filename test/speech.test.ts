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
            "Everything looks good in the dashboard and app dot J S.",
            "(code)",
            "Check build status for errors\nSee chart details\nDone not item",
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
        "The script tag loads JS. Next sentence.",
    );
    assert.equal(
        speechText("Read the `<style>` block carefully. Then run tests."),
        "Read the style block carefully. Then run tests.",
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
        `${")".repeat(50_000)}x`,
        `${"a.".repeat(25_000)}ts:1`,
        `\`${"a/".repeat(25_000)}\``,
        `${"a/".repeat(25_000)}b.ts ${"-".repeat(50_000)}`,
    ];

    for (const text of hard) {
        const started = performance.now();

        speechText(text, 200_000);

        const took = performance.now() - started;

        assert.ok(took < 500, `${text.slice(0, 12)}… took ${took.toFixed(1)} ms`);
    }
});

// Each row is a sentence as PiP writes it and what a person would say aloud; every rule has a row that fails without it.
const TECHNICAL: [rule: string, markdown: string, spoken: string][] = [
    ["path in code", "I changed `src/server/app.ts`.", "I changed app dot T S."],
    ["path in prose", "See docs/features.md for more.", "See features dot M D for more."],
    ["path with a line", "It throws at src/server/app.ts:42.", "It throws at app dot T S line 42."],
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
    [
        "rooted folder in prose",
        "Saved to /tmp/pippen-voice-eval/data.",
        "Saved to the data folder.",
    ],
    [
        "trailing-slash folder",
        "Edit files in your `src/server/extensions/`.",
        "Edit files in your extensions folder.",
    ],
    ["short path in code", "It is in `src/server`.", "It is in server."],
    ["double extension", "Types are in `web/speech.d.ts`.", "Types are in speech dot D T S."],
    ["inner dots", "Run `test/speech.test.ts`.", "Run speech test dot T S."],
    ["dotfile", "Copy `.env` and `.prettierrc.json`.", "Copy dot env and dot prettierrc dot JSON."],
    ["windows path", "Open C:\\Users\\me\\notes.txt now.", "Open notes dot text now."],
    [
        "word extensions",
        "Check `package.json` and `out.wav`.",
        "Check package dot JSON and out dot wave.",
    ],
    [
        "bare file in prose",
        "The engine.cjs file starts it.",
        "The engine dot C J S file starts it.",
    ],
    ["package name", "Import `@earendil-works/pi-coding-agent`.", "Import pi coding agent."],
    [
        "autolink URL",
        "See https://example.com/docs/a?b=1 for it.",
        "See a link to example dot com for it.",
    ],
    ["angle URL", "Open <https://www.example.com/x>.", "Open a link to example dot com."],
    [
        "pull request URL",
        "Merged in https://github.com/TannerMidd/pi-pocket/pull/472.",
        "Merged in a link to pull request 472 on github dot com.",
    ],
    ["local URL", "It serves http://localhost:3000/app.", "It serves a local link."],
    ["URL in code", "Fetch `https://pi.dev/install.sh`.", "Fetch a link to pi dot dev."],
    ["Markdown link", "Read [the release notes](https://x.dev/notes).", "Read the release notes."],
    ["bare domain", "It is on github.com today.", "It is on github dot com today."],
    ["commit hash", "Fixed in 555c51d9.", "Fixed in commit 5 5 5 C."],
    ["no second commit", "See commit `73fcd8f6e2a1`.", "See commit 7 3 F C."],
    ["camelCase", "Call `assistantSpeak` first.", "Call assistant speak first."],
    ["snake_case in code", "Set `pip_rules` here.", "Set pip rules here."],
    ["snake_case in prose", "The pip_rules table is empty.", "The pip rules table is empty."],
    ["kebab-case", "Branch is `speech-paths`.", "Branch is speech paths."],
    ["acronyms", "Use `XMLHttpRequest`.", "Use XML http request."],
    ["dotted name", "Register `pocket.speech` there.", "Register pocket dot speech there."],
    ["call", "Then `normalizeSpeechText()` runs.", "Then normalize speech text runs."],
    ["environment variable", "Set `$PI_POCKET_DATA` first.", "Set PI POCKET DATA first."],
    ["HTML tag", "Wrap it in `<details>`.", "Wrap it in details."],
    ["glob", "It checks `*.ts` only.", "It checks T S files only."],
    ["short command", "Run `npm test` now.", "Run N P M test now."],
    ["command with a flag", "Never run `npm ci --no-audit`.", "Never run N P M C I no audit flag."],
    ["short flag", "Use `git commit -m`.", "Use git commit dash m."],
    ["flag in prose", "Pass --no-audit to npm.", "Pass no audit flag to N P M."],
    ["code with symbols", "Write `const x = foo(1);` there.", "Write (code) there."],
    ["long code", `Run \`${"word ".repeat(10).trim()}\` once.`, "Run (code) once."],
    ["emoji", "✅ Tests pass 🎉", "Tests pass"],
    ["arrow", "Old → new", "Old to new"],
    ["box drawing", "Done\n\n────────\n\nNext", "Done\n\nNext"],
    ["ASCII rule", "Done\n\n+--------+--------+\n\nNext", "Done\n\nNext"],
    ["names with .js", "Node.js is fine.", "Node J S is fine."],
    [
        "prose left alone",
        "Use and/or at 12:30, e.g. 1/2 or /compact.",
        "Use and/or at 12:30, e.g. 1/2 or /compact.",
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
