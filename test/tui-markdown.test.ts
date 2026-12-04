import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderMarkdown, wrapCodeLine } from "../src/tui/markdown.ts";
import { adaptHighlightForLightAndDark, createTheme } from "../src/tui/theme.ts";
import { createScreenHarness, makeViewEvent, stripAnsi } from "./tui-e2e-harness.ts";
import { buildIsolatedTmuxArgs } from "./tui-shots.ts";

const richTheme = createTheme("truecolor");

test("Part B: headings render without raw # marks and use distinct level styles", () => {
    const md = "# Top Heading\n\n## Section Heading\n\n### Subsection Heading\n\n#### Minor";
    const lines = renderMarkdown(md, 60, richTheme);
    const plain = lines.map(stripAnsi);

    for (const line of plain) {
        assert.ok(!line.includes("#"), `raw # heading mark leaked: ${line}`);
    }

    assert.ok(plain.some((line) => line.includes("Top Heading")));
    assert.ok(plain.some((line) => line.includes("Section Heading")));
    assert.ok(plain.some((line) => line.includes("Subsection Heading")));

    // H1, H2, H3 must carry distinct SGR styling.
    const h1 = lines.find((line) => stripAnsi(line).includes("Top Heading"))!;
    const h2 = lines.find((line) => stripAnsi(line).includes("Section Heading"))!;
    const h3 = lines.find((line) => stripAnsi(line).includes("Subsection Heading"))!;

    assert.notEqual(h1.replace("Top Heading", ""), h2.replace("Section Heading", ""));
    assert.notEqual(h2.replace("Section Heading", ""), h3.replace("Subsection Heading", ""));
});

test("Part B: fenced code blocks render without ``` lines, with language label, left rule, and preserved wrap indentation", () => {
    const md = [
        "```typescript",
        "export function safeRedirect(next: string | undefined): string {",
        '    if (next !== undefined && next.startsWith("/") && !next.startsWith("//")) {',
        "        return next;",
        "    }",
        "}",
        "```",
    ].join("\n");

    const lines44 = renderMarkdown(md, 44, richTheme);
    const plain44 = lines44.map(stripAnsi);

    for (let i = 0; i < lines44.length; i++) {
        assert.ok(visibleWidth(lines44[i]!) <= 44, `code block overflowed 44 cols: ${plain44[i]}`);
        assert.ok(!plain44[i]!.includes("```"), `raw code fence leaked: ${plain44[i]}`);
    }

    assert.ok(
        plain44.some((line) => line.includes("typescript")),
        "code block should show language label",
    );
    assert.ok(
        plain44.some((line) => line.includes("│")),
        "code block should draw subtle left rule",
    );

    // Wrapped continuation of the 4-space-indented `if (...)` line must keep its 4-space indent!
    const wrappedCont = plain44.find((line) => line.includes("↪") && line.includes("startsWith"));

    assert.ok(
        wrappedCont !== undefined,
        `expected wrapped continuation line at 44 cols:\n${plain44.join("\n")}`,
    );
    assert.match(
        wrappedCont!,
        /│     ↪ /,
        `wrapped code continuation lost 4-space indentation: ${wrappedCont}`,
    );

    // Direct unit check on wrapCodeLine preserving indentation.
    const wrappedDirect = wrapCodeLine(
        "        const total = alpha + beta + gamma + delta;",
        "        const total = alpha + beta + gamma + delta;",
        26,
        richTheme,
    ).map(stripAnsi);

    assert.ok(wrappedDirect.length >= 2);
    assert.match(wrappedDirect[1]!, /^ {8}↪ /);
});

test("Part B: wide tables switch to stacked column: value blocks at 44 cols and render box tables at 100 cols", () => {
    const md = [
        "| Endpoint | p50 | p99 | Error Budget | Status |",
        "| --- | ---: | ---: | ---: | --- |",
        "| `POST /api/cart` | 18ms | 64ms | 99.95% | Ready |",
        "| `POST /api/orders` | 42ms | 148ms | 99.99% | Ready |",
    ].join("\n");

    // At 44 cols, 5 columns cannot fit in a box table -> must render stacked `column: value` blocks!
    const narrow = renderMarkdown(md, 44, richTheme);
    const narrowPlain = narrow.map(stripAnsi);

    for (const line of narrow) {
        assert.ok(visibleWidth(line) <= 44, `narrow table overflowed 44 cols: ${stripAnsi(line)}`);
    }

    assert.ok(
        narrowPlain.some((line) => line.includes("POST /api/cart")),
        "narrow table must show full row header without crushing",
    );
    assert.ok(
        narrowPlain.some((line) => line.includes("Error Budget:") && line.includes("99.95%")),
        `narrow table must render column: value pairs:\n${narrowPlain.join("\n")}`,
    );
    assert.ok(
        !narrowPlain.some((line) => line.includes("┌")),
        "narrow 5-col table should not crush into box-drawing columns at 44 cols",
    );

    // At 100 cols, the same table fits cleanly as a box table!
    const wide = renderMarkdown(md, 100, richTheme);
    const widePlain = wide.map(stripAnsi);

    for (const line of wide) {
        assert.ok(visibleWidth(line) <= 100);
    }

    assert.ok(
        widePlain.some((line) => line.includes("┌") && line.includes("┬")),
        "wide table should render Unicode box borders",
    );
    assert.ok(
        widePlain.some((line) => line.includes("POST /api/orders") && line.includes("148ms")),
    );
});

test("Part B: scrolled-up Latest indicator renders in status strip without covering last transcript line", async () => {
    const h = createScreenHarness({ cols: 60, rows: 16 });

    try {
        const entries = Array.from({ length: 20 }, (_, i) => ({
            id: i + 1,
            kind: "user" as const,
            text: `UNIQUE-ROW-${i + 1}-ENDMARKER`,
            images: 0,
        }));

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Scroll Marker",
                order: entries.map((e) => e.id),
                entries,
            }),
        );
        await h.flush();

        // Scroll up with PgUp so we are no longer following end.
        h.feed("\x1b[5~");
        const scrolled = await h.flush();
        const statusLine = scrolled.plainLines.find((line) => line.includes("● ready"));

        assert.ok(statusLine !== undefined, "expected status strip line");
        assert.match(
            statusLine!,
            /↓ Latest · Ctrl\+End/,
            `Latest indicator should appear in status strip, got: ${statusLine}`,
        );

        // No transcript line containing UNIQUE-ROW- should be overwritten by `↓ Latest`.
        for (const line of scrolled.plainLines) {
            if (line.includes("UNIQUE-ROW-")) {
                assert.ok(
                    !line.includes("Latest"),
                    `Latest marker covered transcript text: ${line}`,
                );
            }
        }
    } finally {
        h.stop();
    }
});

test("Part B: focused ask card footer matches ask actions and never shows y/n allow/deny", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Ask Footer",
                approvals: [
                    {
                        id: "ask-card-1",
                        tool: "ask",
                        subject: "Rollout",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Choose rollout strategy",
                            submit: "Send",
                            fields: [
                                {
                                    name: "strategy",
                                    label: "Strategy",
                                    choices: [{ label: "Canary" }, { label: "Full" }],
                                },
                            ],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        // Focus the ask card via Tab.
        h.feed("\t");
        const askFocused = await h.flush();
        const askFooter = askFocused.plainLines.at(-1) ?? "";

        assert.ok(
            !askFooter.includes("y/n") && !askFooter.includes("allow/deny"),
            `ask card footer must NOT show y/n allow/deny: ${askFooter}`,
        );
        assert.match(
            askFooter,
            /pick|Enter send/,
            `ask card footer should show ask hints: ${askFooter}`,
        );

        // Now emit a regular tool approval and focus it -> MUST show y/n allow/deny!
        h.emitView(
            makeViewEvent(1, {
                title: "Tool Approval Footer",
                approvals: [
                    {
                        id: "apr-1",
                        tool: "bash",
                        subject: "npm test",
                        reason: "Run tests",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();
        h.feed("\t");
        await h.flush();
        const aprFooter = h.frame().plainLines.at(-1) ?? "";

        assert.match(
            aprFooter,
            /y\/n allow\/deny/,
            `approval card footer should show y/n: ${aprFooter}`,
        );
    } finally {
        h.stop();
    }
});

test("finding 46: gallery harness isolates tmux on a private -L socket with /dev/null config", () => {
    const argv = buildIsolatedTmuxArgs("pt-shots-123-abcd", ["new-session", "-d", "-s", "s1"]);

    assert.deepEqual(argv.slice(0, 4), ["-L", "pt-shots-123-abcd", "-f", "/dev/null"]);
    assert.deepEqual(argv.slice(4), ["new-session", "-d", "-s", "s1"]);
});

test("Part B: code syntax highlighting maintains >=3.0:1 contrast on both dark and light terminals", () => {
    const adapted = adaptHighlightForLightAndDark("\x1b[38;2;222;224;225mident\x1b[39m");

    assert.equal(
        adapted,
        "\x1b[39mident\x1b[39m",
        "bright neutral gray resets to terminal default fg",
    );

    const md = "```typescript\nexport function f(x: number) { return 'hi'; }\n```";
    const lines = renderMarkdown(md, 80, richTheme);

    const toLin = (c: number) => {
        const n = c / 255;

        return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    };

    const lum = (r: number, g: number, b: number) =>
        0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
    const cr = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const darkBg = lum(0x1a, 0x1b, 0x26);
    const lightBg = lum(0xf5, 0xf5, 0xf7);

    for (const line of lines) {
        for (const match of line.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)) {
            const l = lum(Number(match[1]), Number(match[2]), Number(match[3]));

            assert.ok(
                cr(l, darkBg) >= 3.0,
                `low dark contrast for rgb(${match[1]},${match[2]},${match[3]})`,
            );
            assert.ok(
                cr(l, lightBg) >= 3.0,
                `low light contrast for rgb(${match[1]},${match[2]},${match[3]})`,
            );
        }
    }
});
