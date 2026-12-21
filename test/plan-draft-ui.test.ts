import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};

after(cleanUp);

test("review, revise and approve one plan revision on a phone", real, async () => {
    const small = [
        "# Steps",
        "- [x] Finished\n- [ ] Pending",
        "![blocked](https://example.invalid/probe)",
        '<img src="/probe" onerror="window.planRan=true">',
        "[bad](javascript:alert(1))",
    ].join("\n\n");
    const large = "a".repeat(15_999) + "🙂 Last step";
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && (text === "first" || text === "second")) {
            const args =
                text === "first"
                    ? { text: small, expectedRev: 0 }
                    : { text: large, expectedRev: 1 };

            return fauxAssistantMessage([fauxToolCall("write_plan", args)], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage("Done.");
    });
    const app = await openApp(model);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "plan-draft-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await say(app, id, "first");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const read = (expression: string) => page.evaluate(`return String(${expression})`);
        const see = (expression: string) =>
            until(async () => (await read(expression)) === "true", expression, 10_000);
        const click = (selector: string) =>
            page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const closed = () => see('!document.querySelector("[data-sheet=plan-draft]")');

        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await see('document.querySelector(".plan-review")?.textContent.includes("Plan · v1")');
        await page.type({ selector: ".composer textarea" }, "Keep these notes.");
        await click(".plan-review");
        await see('document.querySelector(".plan-preview h1")?.textContent === "Steps"');
        assert.equal(
            await read(
                'Array.from(document.querySelectorAll(".plan-preview li"), item => item.textContent).join("|")',
            ),
            "☑ Finished|☐ Pending",
        );
        await see(
            '!document.querySelector(".plan-preview :is(img, a, script, input)") && !window.planRan',
        );
        await see('!document.querySelector(".plan-actions .primary")');
        await click(".plan-actions .button");
        await closed();
        assert.equal(
            (await read('document.querySelector(".composer textarea").value')).trim(),
            "Keep these notes.\n\nPlease revise plan v1:",
        );

        await app.commands.setPlan(id, owner(app), true);
        await see('!!document.querySelector(".plan-bar .plan-review")');
        await click(".plan-review");
        await see('!!document.querySelector(".plan-actions .primary:disabled")');
        await say(app, id, "second");
        await see('document.querySelector(".plan-review")?.textContent.includes("Plan · v2")');
        await see('!document.querySelector(".plan-actions, .plan-bar .primary")');
        await click('[data-sheet="plan-draft"] [aria-label="Close"]');
        await closed();
        await click(".plan-review");
        await see('document.querySelector(".plan-plain")?.textContent.length === 15999');
        await click(".plan-pages button:last-child");
        await see('document.querySelector(".plan-plain")?.textContent === "🙂 Last step"');
        await page.evaluate(`
            Object.defineProperty(navigator, "clipboard", {
                value: { writeText: async text => { window.copied = text; } }
            });
        `);
        await click('[data-sheet="plan-draft"] .sheet-head .button');
        await see('window.copied === "a".repeat(15999) + "🙂 Last step"');
        await see('!!document.querySelector(".plan-actions .primary:enabled")');
        await click(".plan-actions .primary");
        await closed();
        await see(
            '!document.querySelector(".plan-bar") && !!document.querySelector(".plan-review")',
        );
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
