// Markdown diff/patch fences through the editable default-on built-in `pocket-diff-fences`:
// existing-profile default, realistic multi-file diff & patch rendering, Diff/Code tabs, Copy,
// streaming, malformed diffs, XSS escaping, independent drop-in replacement & precedence, broken
// drop-in Guard fallback & recovery, safe mode, real editability, and single-session guest boundary.
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1280, height: 860, scale: 1, mobile: false };

const MULTI_FILE_DIFF = [
    "diff --git a/src/alpha.ts b/src/alpha.ts",
    "--- a/src/alpha.ts",
    "+++ b/src/alpha.ts",
    "@@ -1,3 +1,4 @@",
    " const greeting = 'hello';",
    "-console.log(greeting);",
    "+console.log(greeting + ' world');",
    '+const payload = "<img src=x onerror=\\"window.__diffPwned=1\\"><script>window.__diffPwned=1</script>";',
    " export default greeting;",
    "diff --git a/src/beta.ts b/src/beta.ts",
    "--- a/src/beta.ts",
    "+++ b/src/beta.ts",
    "@@ -1,2 +1,2 @@",
    "-export const count = 1;",
    "+export const count = 2;",
    " export const ready = true;",
].join("\n");

const PATCH_DIFF = [
    "--- a/src/gamma.ts",
    "+++ b/src/gamma.ts",
    "@@ -1,2 +1,2 @@",
    "-export const mode = 'old';",
    "+export const mode = 'new';",
    " export const ok = true;",
].join("\n");

const MALFORMED_DIFF = [
    "handwritten notes without hunks",
    "-old line",
    '+new line <img src=x onerror="window.__diffPwned=1">',
].join("\n");

const REPLY = [
    "Here are the changes:",
    "",
    "```diff",
    MULTI_FILE_DIFF,
    "```",
    "",
    "```patch",
    PATCH_DIFF,
    "```",
    "",
    "```diff",
    MALFORMED_DIFF,
    "```",
    "",
    "```html",
    "<p>html preview preserved</p>",
    "```",
    "",
    "```svg",
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>',
    "```",
    "",
    "Trailing reply prose stays visible.",
].join("\n");

const ALT_DIFF_SERVER = `/** Independent drop-in diff fence replacement. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function (_host: Host, web: Web): void {
    web.route("GET", "ping", () => ({ ok: true }), { access: "view" });
    web.client("alt-diff", { access: "view" });
}
`;

const ALT_DIFF_CLIENT = `export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useMemo } = pocket;

    function AltDiff({ source, lang, streaming }) {
        const text = typeof source === "string" ? source : "";
        const diff = pocket.use("core:diff");
        const files = useMemo(() => {
            if (streaming || typeof diff?.parse !== "function" || typeof diff?.File !== "function") {
                return [];
            }

            return diff.parse(text).files.filter((file) => file.hunks.length > 0 || file.binary);
        }, [diff, streaming, text]);
        const highlighted = useMemo(
            () => (files.length === 0 ? pocket.highlight(text.split("\\n"), "diff") : null),
            [files.length, text],
        );

        return html\`<div class="alt-diff-custom" data-lang=\${lang} data-files=\${String(files.length)}>
            <div class="alt-diff-banner">Independent replacement (\${lang})</div>
            \${
                files.length > 0
                    ? html\`<div class="dv-block">
                          \${files.map((file, index) => html\`<\${diff.File} key=\${index} file=\${file} />\`)}
                      </div>\`
                    : html\`<pre class="diff">\${highlighted}</pre>\`
            }
        </div>\`;
    }

    const handle = pocket.fence({
        id: "alt-diff",
        langs: ["diff", "patch"],
        component: AltDiff,
    });
    const mermaid = pocket.fence({
        id: "alt-mermaid",
        langs: ["mermaid"],
        component: () => html\`<div class="alt-mermaid">alt</div>\`,
    });

    return () => {
        mermaid.remove();
        handle.remove();
    };
}
`;

const BROKEN_DIFF_SERVER = `/** Broken drop-in diff fence replacement for recovery tests. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function (_host: Host, web: Web): void {
    web.client("broken-diff", { access: "view" });
}
`;

const BROKEN_DIFF_CLIENT = `export const pocketApi = 2;

export default function setup(pocket) {
    const handle = pocket.fence({
        id: "broken-diff",
        langs: ["diff", "patch"],
        component() {
            throw new Error("broken diff renderer");
        },
    });

    return () => handle.remove();
}
`;

test("existing cleanSlate profile enables pocket-diff-fences without turning on unrelated modules", async () => {
    const dataDir = join(root, "existing-profile");
    const seeded = new ConfigStore(dataDir);

    // Simulate an existing 0.37.0+ profile created before pocket-diff-fences existed.
    assert.deepEqual(JSON.parse(readFileSync(seeded.file, "utf8")).enabledExtensions, [
        "updates.ts",
    ]);

    const app = await openApp(scriptedModel(), dataDir);

    try {
        const listed = new Map(app.loader.list().map((module) => [module.file, module]));

        assert.equal(listed.get("pocket-diff-fences.ts")?.enabled, true);
        assert.equal(listed.get("pocket-diff-fences.ts")?.error, undefined);
        assert.equal(listed.get("diagrams.ts")?.enabled, false);
        assert.equal(listed.get("goals.ts")?.enabled, false);
        assert.equal(listed.get("agent-teams.ts")?.enabled, false);

        // An explicit owner choice against it is respected across reopen.
        await app.setExtensionEnabled(owner(app), "pocket-diff-fences.ts", false);
    } finally {
        await app.close();
    }

    const reopened = await openApp(scriptedModel(), dataDir);

    try {
        const listed = new Map(reopened.loader.list().map((module) => [module.file, module]));

        assert.equal(listed.get("pocket-diff-fences.ts")?.enabled, false);
        assert.equal(listed.get("diagrams.ts")?.enabled, false);
    } finally {
        await reopened.close();
    }
});

test(
    "pocket-diff-fences default, independent replacement, broken fallback, safe mode, editability, and single-session guest",
    real,
    async (t) => {
        const dataDir = join(root, "diff-fences-ui-data");
        const dropIns = join(dataDir, "extensions");

        mkdirSync(join(dropIns, "alt-diff"), { recursive: true });
        writeFileSync(join(dropIns, "alt-diff.ts"), ALT_DIFF_SERVER);
        writeFileSync(join(dropIns, "alt-diff", "index.js"), ALT_DIFF_CLIENT);
        mkdirSync(join(dropIns, "broken-diff"), { recursive: true });
        writeFileSync(join(dropIns, "broken-diff.ts"), BROKEN_DIFF_SERVER);
        writeFileSync(join(dropIns, "broken-diff", "index.js"), BROKEN_DIFF_CLIENT);

        const app = await openApp(
            scriptedModel(() => fauxAssistantMessage(REPLY)),
            dataDir,
            undefined,
            undefined,
            {
                newProfile: true,
            },
        );
        const listen = { host: loopback, port: 0 };
        const server = createServer(createHandler({ app, listen, restart: () => {} }));
        const browsers = new Browsers({
            dataDir: join(root, "diff-fences-browser"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            await new Promise<void>((done) => server.close(() => done()));
            await app.close();
        });

        await app.setOnboarding(owner(app), "done");
        await new Promise<void>((done) => server.listen(listen, done));
        const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
        const session = await newSession(app);

        await say(app, session, "Show me the changes");

        const page = await browsers.open(1, { viewport: DESKTOP });
        const inPage = async <T>(body: string): Promise<T> =>
            JSON.parse(await page.evaluate(body)) as T;
        const see = (condition: string, label = condition) =>
            until(
                async () => (await page.evaluate(`Boolean(${condition})`)) === "true",
                label,
                15_000,
            ).catch(async (error) => {
                t.diagnostic(await page.evaluate("document.body.innerText.slice(-1200)"));
                t.diagnostic(JSON.stringify(page.logs().slice(-10)));

                throw error;
            });

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${session}`,
        );
        await waitForModules(page, "pocket-diff-fences");
        await see(
            `document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "default pocket-diff-fences renders all three diff/patch blocks",
        );

        // 1. Default rendering: multi-file diff, patch, malformed diff, XSS escaping, HTML/SVG preserved.
        const initial = await inPage<{
            files: string[];
            patchLang: string | null;
            patchFiles: string[];
            malformedHasPre: boolean;
            malformedHasHighlight: boolean;
            htmlPreview: boolean;
            svgImage: boolean;
            pwned: boolean;
            injected: number;
        }>(`
            const blocks = [...document.querySelectorAll('.reply .code.rich.diff')];
            const firstFiles = [...blocks[0].querySelectorAll('.dv-path')].map((el) => el.getAttribute('title'));
            const patchLang = blocks[1].querySelector('.code-lang')?.textContent ?? null;
            const patchFiles = [...blocks[1].querySelectorAll('.dv-path')].map((el) => el.getAttribute('title'));
            const malformedPre = blocks[2].querySelector('pre.diff');

            return JSON.stringify({
                files: firstFiles,
                patchLang,
                patchFiles,
                malformedHasPre: malformedPre !== null,
                malformedHasHighlight: Boolean(malformedPre?.querySelector('.hl-str, .hl-tag')),
                htmlPreview: document.querySelector('.reply iframe.html-preview') !== null,
                svgImage: document.querySelector('.reply img.rich-svg') !== null,
                pwned: Boolean(window.__diffPwned),
                injected: document.querySelectorAll('.reply img[src="x"], .reply script').length,
            });
        `);

        assert.deepEqual(initial, {
            files: ["src/alpha.ts", "src/beta.ts"],
            patchLang: "patch",
            patchFiles: ["src/gamma.ts"],
            malformedHasPre: true,
            malformedHasHighlight: true,
            htmlPreview: true,
            svgImage: true,
            pwned: false,
            injected: 0,
        });

        // 2. Diff/Code tabs, syntax colors, and Copy on both tabs.
        const interaction = await inPage<{
            copiedFromDiff: string | null;
            codeVisible: boolean;
            codeHasColors: boolean;
            codeTextMatches: boolean;
            copiedFromCode: string | null;
            backToDiff: boolean;
        }>(`
            const copied = [];
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                    writeText: async (value) => {
                        copied.push(value);
                    },
                },
            });
            const block = document.querySelector('.reply .code.rich.diff');
            block.querySelector('button.copy').click();
            await new Promise((r) => setTimeout(r, 30));
            const copiedFromDiff = copied.at(-1) ?? null;

            const tabs = [...block.querySelectorAll('.rich-tabs button[role="tab"]')];
            tabs[1].click();
            await new Promise((r) => setTimeout(r, 30));
            const pre = block.querySelector('pre code');
            const codeVisible = pre !== null && block.querySelector('.dv-block') === null;
            const codeHasColors = Boolean(pre?.querySelector('.hl-meta') && pre?.querySelector('.hl-str') && pre?.querySelector('.hl-tag'));
            const codeTextMatches = (pre?.textContent ?? '').includes('src/alpha.ts') && (pre?.textContent ?? '').includes('src/beta.ts');

            block.querySelector('button.copy').click();
            await new Promise((r) => setTimeout(r, 30));
            const copiedFromCode = copied.at(-1) ?? null;

            tabs[0].click();
            await new Promise((r) => setTimeout(r, 30));
            const backToDiff = block.querySelector('.dv-block') !== null;

            return JSON.stringify({
                copiedFromDiff,
                codeVisible,
                codeHasColors,
                codeTextMatches,
                copiedFromCode,
                backToDiff,
            });
        `);

        assert.equal(interaction.copiedFromDiff, MULTI_FILE_DIFF);
        assert.equal(interaction.codeVisible, true);
        assert.equal(interaction.codeHasColors, true);
        assert.equal(interaction.codeTextMatches, true);
        assert.equal(interaction.copiedFromCode, MULTI_FILE_DIFF);
        assert.equal(interaction.backToDiff, true);

        // 3. Streaming shows code without tabs and switches to Diff when complete.
        const streamingCheck = await inPage<{
            duringHasCode: boolean;
            duringHasTabs: boolean;
            duringHasDiff: boolean;
            afterHasTabs: boolean;
            afterHasDiff: boolean;
        }>(`
            const { h, render } = await import('preact');
            const { Markdown } = await import('/ui.js');
            const host = document.createElement('div');
            const text = ${JSON.stringify(`\`\`\`diff\n${PATCH_DIFF}\n\`\`\``)};
            document.body.append(host);
            render(h(Markdown, { text, cache: false }), host);
            await new Promise((r) => setTimeout(r, 30));
            const duringHasCode = host.querySelector('.code.rich.diff pre code') !== null;
            const duringHasTabs = host.querySelector('.code.rich.diff .rich-tabs') !== null;
            const duringHasDiff = host.querySelector('.code.rich.diff .dv-block') !== null;

            render(h(Markdown, { text, cache: true }), host);
            await new Promise((r) => setTimeout(r, 30));
            const afterHasTabs = host.querySelector('.code.rich.diff .rich-tabs') !== null;
            const afterHasDiff = host.querySelector('.code.rich.diff .dv-block') !== null;

            render(null, host);
            host.remove();
            return JSON.stringify({ duringHasCode, duringHasTabs, duringHasDiff, afterHasTabs, afterHasDiff });
        `);

        assert.deepEqual(streamingCheck, {
            duringHasCode: true,
            duringHasTabs: false,
            duringHasDiff: false,
            afterHasTabs: true,
            afterHasDiff: true,
        });

        // 4. Independent drop-in replaces (not wraps) diff/patch and takes precedence over shipped default,
        // without reordering unrelated shipped fences such as `diagrams` for Mermaid.
        await app.setExtensionEnabled(owner(app), "diagrams.ts", true);
        await app.setExtensionEnabled(owner(app), "alt-diff.ts", true);
        await waitForModules(page, "pocket-diff-fences", "diagrams", "alt-diff");
        await see(
            `document.querySelectorAll('.reply .alt-diff-custom').length === 3 && document.querySelectorAll('.reply .code.rich.diff').length === 0`,
            "independent drop-in takes precedence over shipped pocket-diff-fences",
        );

        const fenceOrder = await inPage<{
            diffId: string | null;
            patchId: string | null;
            mermaidId: string | null;
        }>(`
            const { fenceFor } = await import('/markdown-ext.js');
            return JSON.stringify({
                diffId: fenceFor('diff')?.id ?? null,
                patchId: fenceFor('patch')?.id ?? null,
                mermaidId: fenceFor('mermaid')?.id ?? null,
            });
        `);

        assert.deepEqual(fenceOrder, {
            diffId: "alt-diff",
            patchId: "alt-diff",
            mermaidId: "diagrams-mermaid",
        });
        await app.setExtensionEnabled(owner(app), "diagrams.ts", false);

        const altState = await inPage<{ langs: string[]; fileCounts: string[] }>(`
            const nodes = [...document.querySelectorAll('.reply .alt-diff-custom')];
            return JSON.stringify({
                langs: nodes.map((el) => el.dataset.lang),
                fileCounts: nodes.map((el) => el.dataset.files),
            });
        `);

        assert.deepEqual(altState, {
            langs: ["diff", "patch", "diff"],
            fileCounts: ["2", "1", "0"],
        });

        // Unloading the drop-in recovers to shipped pocket-diff-fences.
        await app.setExtensionEnabled(owner(app), "alt-diff.ts", false);
        await see(
            `document.querySelectorAll('.reply .alt-diff-custom').length === 0 && document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "disabling alt-diff restores shipped pocket-diff-fences",
        );

        // 5. Broken replacement throws inside Guard, safely escapes malicious diff source, and recovers on disable.
        await app.setExtensionEnabled(owner(app), "broken-diff.ts", true);
        await waitForModules(page, "pocket-diff-fences", "broken-diff");
        await see(
            `document.querySelectorAll('.reply .error-box').length === 3`,
            "broken drop-in renders Guard error boxes and escaped source fallbacks",
        );

        const brokenState = await inPage<{
            errors: number;
            sourcePreserved: boolean;
            prosePreserved: boolean;
            pwned: boolean;
            injected: number;
        }>(`
            const errors = [...document.querySelectorAll('.reply .error-box')].filter((el) =>
                el.textContent.includes('broken diff renderer'),
            ).length;
            const fallbackCode = document.querySelector('.reply pre[data-lang="diff"] code')?.textContent ?? '';
            return JSON.stringify({
                errors,
                sourcePreserved: fallbackCode.includes('<img src=x onerror=') && fallbackCode.includes('<script>'),
                prosePreserved: document.querySelector('.reply')?.textContent.includes('Trailing reply prose stays visible.') ?? false,
                pwned: Boolean(window.__diffPwned),
                injected: document.querySelectorAll('.reply img[src="x"], .reply script').length,
            });
        `);

        assert.deepEqual(brokenState, {
            errors: 3,
            sourcePreserved: true,
            prosePreserved: true,
            pwned: false,
            injected: 0,
        });

        await app.setExtensionEnabled(owner(app), "broken-diff.ts", false);
        await see(
            `document.querySelectorAll('.reply .error-box').length === 0 && document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "disabling broken-diff restores shipped pocket-diff-fences",
        );

        // 6. Safe mode (?noext=1) falls back cleanly to generic host escaped code blocks while preserving HTML/SVG.
        await page.navigate(`${base}/s/${session}?noext=1`);
        await see(
            `document.querySelectorAll('.reply .code pre[data-lang="diff"] code').length === 2 && document.querySelectorAll('.reply .code pre[data-lang="patch"] code').length === 1`,
            "safe mode renders generic host code blocks for diff and patch",
        );

        const safeState = await inPage<{
            richDiff: number;
            dvBlocks: number;
            escapedPayload: boolean;
            htmlPreview: boolean;
            svgImage: boolean;
            pwned: boolean;
            injected: number;
        }>(`
            const code = document.querySelector('.reply .code pre[data-lang="diff"] code')?.textContent ?? '';
            return JSON.stringify({
                richDiff: document.querySelectorAll('.reply .code.rich.diff').length,
                dvBlocks: document.querySelectorAll('.reply .dv-block').length,
                escapedPayload: code.includes('<img src=x onerror=') && code.includes('<script>'),
                htmlPreview: document.querySelector('.reply iframe.html-preview') !== null,
                svgImage: document.querySelector('.reply img.rich-svg') !== null,
                pwned: Boolean(window.__diffPwned),
                injected: document.querySelectorAll('.reply img[src="x"], .reply script').length,
            });
        `);

        assert.deepEqual(safeState, {
            richDiff: 0,
            dvBlocks: 0,
            escapedPayload: true,
            htmlPreview: true,
            svgImage: true,
            pwned: false,
            injected: 0,
        });

        await page.navigate(`${base}/s/${session}?noext=0`);
        await waitForModules(page, "pocket-diff-fences");
        await see(
            `document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "leaving safe mode restores pocket-diff-fences",
        );

        // Turning off pocket-diff-fences also gives the generic host escaped fallback.
        await app.setExtensionEnabled(owner(app), "pocket-diff-fences.ts", false);
        await see(
            `document.querySelectorAll('.reply .code.rich.diff').length === 0 && document.querySelectorAll('.reply .code pre[data-lang="diff"] code').length === 2`,
            "turning off pocket-diff-fences falls back to host code blocks",
        );
        await app.setExtensionEnabled(owner(app), "pocket-diff-fences.ts", true);
        await waitForModules(page, "pocket-diff-fences");
        await see(
            `document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "re-enabling pocket-diff-fences restores diff rendering",
        );

        // 7. Single-session guest boundary + real in-place editability via ModuleEdits.
        const { user: sid, token: sidToken } = app.config.addUser("Sid", "guest", [
            String(session),
        ]);

        // Re-enable alt-diff temporarily to verify Sid never sees drop-ins or module routes.
        await app.setExtensionEnabled(owner(app), "alt-diff.ts", true);

        const ownerUi = (
            (await app.hello(owner(app))).server as unknown as {
                ui: { module: string; url: string }[];
            }
        ).ui;
        const sidUiBefore = (
            (await app.hello(sid)).server as unknown as {
                ui: { module: string; url: string }[];
            }
        ).ui;
        const stockUrl = ownerUi.find((each) => each.module === "pocket-diff-fences")!.url;
        const altUrl = ownerUi.find((each) => each.module === "alt-diff")!.url;

        assert.equal(
            sidUiBefore.find((each) => each.module === "pocket-diff-fences")?.url,
            stockUrl,
        );
        assert.equal(
            sidUiBefore.some((each) => each.module === "alt-diff"),
            false,
        );

        const asSid = (path: string) =>
            fetch(`${base}${path}`, {
                headers: { authorization: `Bearer ${sidToken}`, "x-pocket": "1" },
            });

        assert.equal((await asSid(stockUrl)).status, 200);
        assert.equal((await asSid(altUrl)).status, 404);
        assert.equal((await asSid("/api/x/alt-diff/ping")).status, 404);

        // Verify Sid renders stock pocket-diff-fences in an isolated session context (never alt-diff).
        const sidPage = await browsers.open(2, { viewport: DESKTOP });
        const seeSid = (condition: string, label = condition) =>
            until(
                async () => (await sidPage.evaluate(`Boolean(${condition})`)) === "true",
                label,
                15_000,
            ).catch(async (error) => {
                t.diagnostic(await sidPage.evaluate("document.body.innerText.slice(-1200)"));
                t.diagnostic(JSON.stringify(sidPage.logs().slice(-10)));

                throw error;
            });

        await sidPage.navigate(
            `${base}/login?token=${encodeURIComponent(sidToken)}&next=/s/${session}`,
        );
        await seeSid(`location.pathname === '/s/${session}'`, "Sid reached session");
        await waitForModules(sidPage, "pocket-diff-fences");
        await seeSid(
            `document.querySelectorAll('.reply .code.rich.diff').length === 3 && document.querySelectorAll('.reply .alt-diff-custom').length === 0`,
            "single-session guest renders stock pocket-diff-fences, not drop-in",
        );

        // Turn off alt-diff and perform a real in-place edit of pocket-diff-fences.
        await app.setExtensionEnabled(owner(app), "alt-diff.ts", false);

        const file = "pocket-diff-fences.ts";
        const installedIndex = readFileSync(
            new URL("../src/server/extensions/pocket-diff-fences/index.js", import.meta.url),
            "utf8",
        );
        const editedIndex = installedIndex.replace(
            'class="code rich diff"',
            'class="code rich diff" data-edited="yes"',
        );

        assert.notEqual(editedIndex, installedIndex);

        const draftDir = join(app.moduleEdits.draft(file), "pocket-diff-fences");

        mkdirSync(draftDir, { recursive: true });
        writeFileSync(join(draftDir, "index.js"), editedIndex);

        const allowed = app.moduleEdits.allowed(file);

        assert.ok(allowed !== undefined, "installed pocket-diff-fences has measured reach");
        const next = app.moduleEdits.prepare(file, "Mark edited diff fence blocks.");

        app.moduleEdits.allow(file, allowed, owner(app).id);
        await app.loader.edit(file, next, {
            expected: undefined,
            allowed,
            choose: () => app.moduleEdits.select(file, next, allowed, owner(app).id),
        });
        await app.moduleChanged();

        const editedUrl = (
            (await app.hello(owner(app))).server as unknown as {
                ui: { module: string; url: string }[];
            }
        ).ui.find((each) => each.module === "pocket-diff-fences")!.url;
        const sidUiEdited = (
            (await app.hello(sid)).server as unknown as {
                ui: { module: string; url: string }[];
            }
        ).ui;

        assert.notEqual(editedUrl, stockUrl);
        assert.equal(
            sidUiEdited.some((each) => each.module === "pocket-diff-fences"),
            false,
            "single-session guest does not receive edited pocket-diff-fences",
        );
        assert.equal((await asSid(editedUrl)).status, 404);

        // Sid's live tab drops edited pocket-diff-fences and renders safe generic host fallback.
        await seeSid(
            `document.querySelectorAll('.reply .code.rich.diff').length === 0 && document.querySelectorAll('.reply .code pre[data-lang="diff"] code').length === 2`,
            "single-session guest falls back safely to host code blocks when pocket-diff-fences is edited",
        );

        // Owner's live tab runs the real in-place edited pocket-diff-fences.
        await see(
            `document.querySelectorAll('.reply .code.rich.diff[data-edited="yes"]').length === 3`,
            "owner tab renders real in-place edited pocket-diff-fences",
        );

        // Revert to original installed module and confirm recovery on both owner and single-session guest.
        await app.customizations.back(owner(app), file, "original", next.revision);
        await see(
            `document.querySelectorAll('.reply .code.rich.diff[data-edited="yes"]').length === 0 && document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "reverting edit restores stock pocket-diff-fences for owner",
        );
        await seeSid(
            `document.querySelectorAll('.reply .code.rich.diff').length === 3`,
            "reverting edit restores stock pocket-diff-fences for single-session guest",
        );

        const sidUiReverted = (
            (await app.hello(sid)).server as unknown as {
                ui: { module: string; url: string }[];
            }
        ).ui;

        assert.equal(
            sidUiReverted.some((each) => each.module === "pocket-diff-fences"),
            true,
            "single-session guest receives stock pocket-diff-fences again after revert",
        );
    },
);
