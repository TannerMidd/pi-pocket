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
    assert.equal(speechText("```\nunclosed fence\nmore"), "a code block");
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
    assert.equal(speechText("```html\n<script>\n```\nDone."), "a code block\n\nDone.");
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

/** The best of 3 timings of `speechText` on `text`, in ms. */
function bestOf3(text: string): number {
    let best = Infinity;

    for (let run = 0; run < 3; run++) {
        const started = performance.now();

        speechText(text, 1_000_000);
        best = Math.min(best, performance.now() - started);
    }

    return best;
}

/**
 * Inputs that a careless rule reads in quadratic time, each made at about `size` characters. The test times each at
 * N and 4N: a linear cost grows about 4 times, a quadratic one about 16 times; the limit, 10, leaves room for a busy
 * CI runner's pauses. No fixed time limit, since CI runners are slower and noisier than a desk machine; a 5 s ceiling
 * only stops a hang.
 */
const HARD: [name: string, make: (size: number) => string][] = [
    ["unclosed link", (size) => `See [the docs](https://example.com/${"a".repeat(size)}`],
    ["link of parentheses", (size) => `[x](${"(".repeat(size / 2)}${"a".repeat(size / 2)}`],
    ["link of pairs", (size) => `[x](${"a(b)".repeat(size / 4)} `],
    ["angle brackets", (size) => "<".repeat(size)],
    ["unclosed script", (size) => `<script>${"x".repeat(size)}`],
    ["script-like tags", (size) => `<p>${"<scriptx ".repeat(size / 9)}<style>`],
    ["mentioned script tags", (size) => "`<script>` ".repeat(size / 11)],
    ["open tags", (size) => "<a ".repeat(size / 3)],
    ["brackets", (size) => "[".repeat(size)],
    ["closing parentheses", (size) => `${")".repeat(size)}x`],
    ["one long dotted word", (size) => `${"a.".repeat(size / 2)}ts:1`],
    ["one long code path", (size) => `\`${"a/".repeat(size / 2)}\``],
    ["long path and dashes", (size) => `${"a/".repeat(size / 4)}b.ts ${"-".repeat(size / 2)}`],
    // Many short technical words: each looks back at a short tail, not at all the words before it.
    ["code folders", (size) => "`a/b/` ".repeat(size / 7)],
    ["prose folders", (size) => "a/b/ ".repeat(size / 5)],
    ["hashes", (size) => "555c51d9 ".repeat(size / 9)],
    ["bold commits", (size) => "**commit** 555c51d9 ".repeat(size / 20)],
    ["Windows starts", (size) => "C:\\A B ".repeat(size / 7)],
    ["escapes", (size) => "a\\_b ".repeat(size / 5)],
    ["escaped punctuation", (size) => "Wait\\! 1\\. ".repeat(size / 11)],
    ["long Windows path", (size) => `"C:\\${"Ab ".repeat(size / 3)}x.txt"`],
    ["code paths with spaces", (size) => "`~/My Documents` ".repeat(size / 17)],
    // An arrow later in the reply: each space of the gap must not be read up to it again.
    ["a long gap before an arrow", (size) => `a${" ".repeat(size)}b → c`],
    ["a file link of capitals", (size) => `<file:///${"A".repeat(size)}>`],
    ["a long gap of entities before an arrow", (size) => `a${"&nbsp;".repeat(size / 6)}b ← c`],
];

for (const [name, make] of HARD) {
    test(`speechText reads ${name} in linear time`, () => {
        const small = make(25_000);
        const large = make(100_000);

        speechText(small, 1_000_000);

        const n = bestOf3(small);
        const n4 = bestOf3(large);
        // Below 5 ms, timer noise is larger than the cost.
        const ratio = n4 / Math.max(n, 5);

        assert.ok(n4 < 5_000, `${name}: 4N took ${n4.toFixed(1)} ms`);
        assert.ok(
            ratio < 10,
            `${name}: 4N took ${ratio.toFixed(1)} times as long as N (${n.toFixed(1)} ms, ${n4.toFixed(1)} ms)`,
        );
    });
}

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
    ["one slash is not a path", "It is in `src/server`.", "It is in src slash server."],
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
    ["acronyms", "Use `XMLHttpRequest`.", "Use XML HTTP request."],
    ["dotted name", "Register `pocket.speech` there.", "Register pocket dot speech there."],
    ["call", "Then `normalizeSpeechText()` runs.", "Then normalize speech text runs."],
    ["environment variable", "Set `$PI_POCKET_DATA` first.", "Set pi pocket data first."],
    ["HTML tag", "Wrap it in `<details>`.", "Wrap it in details."],
    ["glob", "It checks `*.ts` only.", "It checks T S files only."],
    ["short command", "Run `npm test` now.", "Run N P M test now."],
    ["command with a flag", "Never run `npm ci --no-audit`.", "Never run N P M C I no audit flag."],
    ["short flag", "Use `git commit -m`.", "Use git commit dash M."],
    ["flag in prose", "Pass --no-audit to npm.", "Pass no audit flag to N P M."],
    ["code with symbols", "Write `const x = foo(1);` there.", "Write some code there."],
    ["long code", `Run \`${"word ".repeat(10).trim()}\` once.`, "Run some code once."],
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
    ["slash command in code", "Run `/compact` to shorten it.", "Run slash compact to shorten it."],
    ["ratio in code", "Use `1/2` of it.", "Use 1 slash 2 of it."],
    ["and/or in code", "Pick `and/or` here.", "Pick and or here."],
    ["branch", "Branch `fix/speech-paths` is ready.", "Branch fix slash speech paths is ready."],
    [
        "branch with a version",
        "It is from `origin/release/0.32.0`.",
        "It is from origin slash release slash 0.32.0.",
    ],
    ["MIME type", "Send `application/json` back.", "Send application slash JSON back."],
    ["protocol", "It uses `HTTP/1.1`.", "It uses HTTP slash 1.1."],
    ["line range in code", "See `src/server/app.ts:42-60`.", "See app dot T S lines 42 to 60."],
    [
        "line range in prose",
        "See src/server/app.ts:42-60 now.",
        "See app dot T S lines 42 to 60 now.",
    ],
    ["URL with a port", "Fetch `https://example.com:8080`.", "Fetch a link to example dot com."],
    [
        "host and port in prose",
        "Connect to example.com:8080 now.",
        "Connect to example dot com port 8080 now.",
    ],
    ["localhost and port", "Open `localhost:3000` now.", "Open localhost port 3000 now."],
    ["IPv6 URL", "It serves http://[::1]:3000/app.", "It serves a local link."],
    ["file URL", "Open `file:///tmp/a.txt`.", "Open a dot text."],
    [
        "GitHub issue",
        "See https://github.com/x/y/issues/12.",
        "See a link to issue 12 on github dot com.",
    ],
    ["mail link", "Mail [me](mailto:a@b.co).", "Mail me."],
    ["code path with spaces", "Open `~/My Folder/report.pdf` now.", "Open report dot P D F now."],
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
        "Unix path with spaces",
        "Open /Users/me/My Documents/notes.txt now.",
        "Open notes dot text now.",
    ],
    [
        "no merge across lowercase",
        "Saved to /tmp/x and docs/a.md.",
        "Saved to the x folder and a dot M D.",
    ],
    ["Windows forward slashes", "Open C:/Users/me/notes.txt now.", "Open notes dot text now."],
    ["UNC path", "Open \\\\server\\share\\notes.txt now.", "Open notes dot text now."],
    ["escape in a path", "Open C:\\Users\\me\\.env now.", "Open dot env now."],
    [
        "underscore escape in a path",
        "Open C:\\Users\\me\\_notes.txt now.",
        "Open notes dot text now.",
    ],
    [
        "home dot folder",
        "Models live in `~/.pi-pocket`.",
        "Models live in the dot pi pocket folder.",
    ],
    ["rooted dot folder", "Look in `/home/tanner/.config`.", "Look in the dot config folder."],
    ["prose dot words", "Check .foo-bar and .environment.", "Check .foo-bar and .environment."],
    [
        "prose dotfiles",
        "Copy .env and .env.local first.",
        "Copy dot env and dot env dot local first.",
    ],
    [
        "flag value",
        "Start with --port=3000 and --model=opus.",
        "Start with port equals 3000 and model equals opus.",
    ],
    ["combined short flags", "Run `rm -rf build`.", "Run R M dash R F build."],
    ["flag then flag", "Pass the --no-audit flag.", "Pass the no audit flag."],
    ["code flag then flag", "Pass the `--no-audit` flag.", "Pass the no audit flag."],
    ["options end", "Run `npm start -- --port=3000`.", "Run N P M start port equals 3000."],
    ["folder then folder", "Open the `~/.pi-pocket/` folder.", "Open the dot pi pocket folder."],
    ["bold commit", "See **commit** 555c51d9.", "See commit 5 5 5 C."],
    ["bold article", "Saved in **your** /tmp/data.", "Saved in your data folder."],
    ["bold code hash", "See commit **`73fcd8f6e2a1`**.", "See commit 7 3 F C."],
    ["App.js is a file", "Edit App.js now.", "Edit app dot J S now."],
    ["dollar call", "Call `$fn()` now.", "Call fn now."],
    ["left arrow", "New ← old", "New from old"],
    ["entities around a path", "He changed &quot;src/app.ts&quot;.", 'He changed "app dot T S".'],
    [
        "screaming case",
        "Set `MAX_TEXT_CHARS` and `DATABASE_URL`.",
        "Set max text chars and database URL.",
    ],
    ["two-letter acronym", "Read `userId` first.", "Read user I D first."],
    ["readme", "Read `README.md`.", "Read read me dot M D."],
    ["not hashes", "12345678 and deadbeef stay.", "12345678 and deadbeef stay."],
    [
        "punctuation around paths",
        'See (app.ts), "docs/features.md", and app.ts: done.',
        'See (app dot T S), "features dot M D", and app dot T S: done.',
    ],
    ["pipe rule line", "Done\n\n|---|:--:|\n\nNext", "Done\n\nNext"],
    ["code block", "Here:\n\n```js\nx();\n```", "Here:\n\na code block"],
    ["escaped list number", "1\\. First item", "1. First item"],
    ["escaped sentence ends", "Wait\\! Really\\? Yes\\.", "Wait! Really? Yes."],
    [
        "escaped brackets and quotes",
        'See \\(note\\) and \\[ref\\] and \\"hi\\".',
        'See (note) and [ref] and "hi".',
    ],
    ["escape in a Unix path", "Edit src/my\\_file.ts now.", "Edit my file dot T S now."],
    [
        "short acronyms in code",
        "Use `LLM`, `SDK`, `MCP`, `DNS`, `JWT`.",
        "Use LLM, SDK, MCP, DNS, JWT.",
    ],
    ["long capital word in code", "See `CHANGES` first.", "See changes first."],
    [
        "quoted Windows path with spaces",
        'Open "C:\\Program Files\\My App\\notes.txt" now.',
        'Open "notes dot text" now.',
    ],
    [
        "one-folder path with spaces",
        "Open `C:\\Program Files` now.",
        "Open the program files folder now.",
    ],
    ["home folder with spaces", "Open `~/My Documents` now.", "Open the my documents folder now."],
    ["file with spaces", "Run `./my script.sh` now.", "Run my script dot S H now."],
    ["command after a path", "Run `./run.sh arg` now.", "Run run dot S H arg now."],
    ["branch with 2 slashes", "Use `feature/a/b` now.", "Use feature slash a slash b now."],
    [
        "remote branch",
        "Rebase on `origin/fix/gallery-text-breaks`.",
        "Rebase on origin slash fix slash gallery text breaks.",
    ],
    [
        "prerelease branch",
        "It is from `origin/release/0.32.0-beta.5`.",
        "It is from origin slash release slash 0.32.0-beta.5.",
    ],
    [
        "folder with 2 slashes",
        "Edit `src/server/extensions` now.",
        "Edit the extensions folder now.",
    ],
    [
        "prerelease version last",
        "It is in `vendor/marked/18.1.1-beta.2`.",
        "It is in vendor slash marked slash 18.1.1-beta.2.",
    ],
    [
        "inherited names in code",
        "Call `constructor()` and `toString` now.",
        "Call constructor and to string now.",
    ],
    ["inherited entity names", "Keep &toString; and &amp; here.", "Keep &toString; and & here."],
    [
        "command with a file argument",
        "Run `./deploy.sh config/prod.yaml` now.",
        "Run deploy dot S H prod dot yaml now.",
    ],
    [
        "command with a capital argument",
        "Run `./Deploy.sh Config/prod.yaml` now.",
        "Run deploy dot S H prod dot yaml now.",
    ],
    [
        "path with a lowercase name after a space",
        "Open `/Users/me/Library/Application support/app/config.json` now.",
        "Open config dot JSON now.",
    ],
    [
        "lowercase folders with spaces",
        "Open `~/projects/my app/main.py` now.",
        "Open main dot P Y now.",
    ],
    [
        "command in a bin folder",
        "Run `/usr/local/bin/node app/server.js` now.",
        "Run node server dot J S now.",
    ],
    [
        "script with a file argument",
        "Run `~/scripts/deploy.sh config/prod.yaml` now.",
        "Run deploy dot S H prod dot yaml now.",
    ],
    ["lowercase words without a file", "Open `~/my docs` now.", "Open my docs now."],
    [
        "command path with an argument",
        "Run `./deploy config/prod.yaml` now.",
        "Run deploy prod dot yaml now.",
    ],
    ["command path with a flag", "Run `~/bin/tool --verbose` now.", "Run tool verbose flag now."],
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
    assert.equal(
        plainText("See [the guide](https://x.dev) and **bold** &amp; more."),
        "See the guide and bold & more.",
    );
    assert.equal(plainText("Open C:\\Users\\me\\.env now."), "Open C:\\Users\\me.env now.");
    assert.equal(plainText("word ".repeat(10), 12), "word word…");
});
