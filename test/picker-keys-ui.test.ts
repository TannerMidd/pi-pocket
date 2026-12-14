import { cleanUp, newSession, openApp, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

test("Find and Model expose the visible arrow choice without moving focus", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "picker-keys-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        for (let i = 1; i <= 4; i++) {
            await say(app, id, `match ${i}`);
        }

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const ready = (condition: string) =>
            until(
                async () => (await page.evaluate(`return String(${condition})`)) === "true",
                condition,
            );

        await page.setViewport({ width: 720, height: 450, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await ready(
            `document.body.textContent.includes("match 4") && !!document.querySelector(".model-chip")`,
        );
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "find", query: "match" })`,
        );
        await ready(`document.activeElement.matches(".find-input")`);
        await page.press("ArrowUp");
        await ready(`document.querySelector(".find-result:last-child")?.classList.contains("on")`);
        const visible = await page.evaluate(`
            const input = document.activeElement;
            const row = document.getElementById(input.getAttribute("aria-activedescendant"));
            const rect = row?.getBoundingClientRect();
            const field = input.getBoundingClientRect();
            const body = input.closest(".sheet-body").getBoundingClientRect();

            return String(row?.matches(".find-result.on") && field.top >= body.top &&
                rect.top >= field.bottom && rect.bottom <= body.bottom);
        `);

        assert.equal(visible, "true");
        const jumpedMatch = await page.evaluate(
            `return document.querySelector(".find-result.on")?.id ?? ""`,
        );

        // Jumping preserves the active match across reopen, and the single Clear control keeps focus.
        await page.press("Enter");
        await ready(`!document.querySelector(".find-input")`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "find" })`);
        await ready(`document.activeElement.matches(".find-input")`);
        const restored = await page.evaluate(`
            const input = document.querySelector(".find-input");
            const active = document.querySelector(".find-result.on");
            const clears = document.querySelectorAll('.sheet[data-sheet="find"] button[aria-label="Clear search"]');
            const steps = document.querySelectorAll(".find-step");

            return JSON.stringify({
                query: input?.value ?? "",
                activeId: active?.id ?? "",
                clears: clears.length,
                steps: steps.length,
            });
        `);

        assert.deepEqual(JSON.parse(restored), {
            query: "match",
            activeId: jumpedMatch,
            clears: 1,
            steps: 0,
        });
        await page.evaluate(`document.querySelector(".find-clear")?.click()`);
        await ready(
            `document.querySelector(".find-input")?.value === "" && document.activeElement.matches(".find-input")`,
        );
        await page.press("Escape");
        await ready(`!document.querySelector(".find-input")`);

        // Reduced-motion jumps show a static temporary target cue, clean up on repeated jumps, and leave no residue.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "reduced" })`);
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "find", query: "match" })`,
        );
        await ready(
            `document.activeElement.matches(".find-input") && document.querySelectorAll(".find-result").length >= 2`,
        );
        await page.press("Enter");
        await ready(`!document.querySelector(".find-input") && !!document.querySelector(".flash")`);
        const reducedCue = JSON.parse(
            await page.evaluate(`
                const el = document.querySelector(".flash");
                const cs = getComputedStyle(el);

                return JSON.stringify({
                    id: el.id,
                    bg: cs.backgroundColor,
                    outline: cs.outlineStyle,
                    timing: cs.animationTimingFunction,
                });
            `),
        );

        assert.notEqual(reducedCue.bg, "rgba(0, 0, 0, 0)");
        assert.equal(reducedCue.outline, "solid");
        assert.ok(reducedCue.timing.startsWith("steps(1"));

        // A repeated jump to a different match moves the single .flash cue to the new target.
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "find", query: "match" })`,
        );
        await ready(
            `document.activeElement.matches(".find-input") && document.querySelectorAll(".find-result").length >= 2`,
        );
        const beforeStep = await page.evaluate(
            `return document.querySelector(".find-result.on")?.id ?? ""`,
        );

        await page.press("ArrowDown");
        await ready(
            `document.querySelector(".find-result.on")?.id !== ${JSON.stringify(beforeStep)}`,
        );
        await page.press("Enter");
        await ready(
            `!document.querySelector(".find-input") && document.querySelector(".flash")?.id !== ${JSON.stringify(reducedCue.id)}`,
        );
        assert.equal(
            await page.evaluate(`return String(document.querySelectorAll(".flash").length)`),
            "1",
        );
        await until(
            async () =>
                (await page.evaluate(`
                    const el = document.querySelector(".flash");
                    const cs = el ? getComputedStyle(el) : null;

                    return String(cs?.backgroundColor === "rgba(0, 0, 0, 0)" && cs?.outlineStyle === "none");
                `)) === "true",
            "reduced-motion flash clears with no residue",
        );
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "full" })`);

        for (const query of ["", "faux"]) {
            await page.evaluate(`
                document.querySelector(".model-chip").focus();
                (await import("/store.js")).openSheet({ type: "model", query: "${query}" });
            `);
            await ready(
                `document.activeElement.matches("${query ? ".pop-menu-search input" : ".model-menu [role=listbox]"}")`,
            );
            await page.press("ArrowDown");
            await ready(
                `document.querySelector(".model-menu .on[role=option]")?.getAttribute("aria-selected") === "false"`,
            );
            assert.equal(
                await page.evaluate(`
                    const id = document.activeElement.getAttribute("aria-activedescendant");

                    return String(document.getElementById(id)?.matches(".pop-menu-row.on"));
                `),
                "true",
            );
            await page.press("Escape");
            await ready(`document.activeElement.matches(".model-chip")`);
        }
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
