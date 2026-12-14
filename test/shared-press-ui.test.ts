import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";

const browser = findBrowser();

after(cleanUp);

test(
    "a press keeps the button edge clickable and grants no tap before touch release",
    { skip: browser === undefined ? "no Chromium-based browser" : false },
    async () => {
        const chrome = await Chromium.launch(browser!, join(root, "profile"), []);

        try {
            const cdp = chrome.connection;
            const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
            const { sessionId } = await cdp.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });

            const run = async (expression: string) => {
                const { result, exceptionDetails } = await cdp.send(
                    "Runtime.evaluate",
                    { expression, returnByValue: true, awaitPromise: true },
                    sessionId,
                );

                assert.equal(exceptionDetails, undefined);

                return result.value;
            };

            const web = join(import.meta.dirname, "..", "web");
            const css = readFileSync(join(web, "style.css"), "utf8");
            const taps = readFileSync(join(web, "taps.js")).toString("base64");

            const [first, second, ...controls] = await run(`(async () => {
                document.head.appendChild(document.createElement('style')).textContent = ${JSON.stringify(css)};
                document.body.innerHTML = '<button class="icon-button"><span>+</span></button>' +
                    '<button class="send-button" disabled>Send</button>' +
                    '<button class="send-button ready">Send</button>' +
                    '<button class="model-chip"><span class="model-name">Model</span></button>' +
                    '<div class="answer-actions"><button class="answer-tool">Pin</button></div>' +
                    '<button class="rail-button rail-place">Tools</button>';
                window.buttons = document.querySelectorAll('button');
                window.taps = await import('data:text/javascript;base64,${taps}');
                window.clicks = 0;
                buttons.forEach((button) => {
                    button.onclick = () => clicks++;
                });
                return Array.from(buttons, button => {
                    const { left, right, top, bottom } = button.getBoundingClientRect();
                    return { x: (left + right) / 2, y: (top + bottom) / 2, right };
                });
            })()`);
            const edge = { x: first.right - 1, y: first.y, button: "left", clickCount: 1 };

            // Passive touch listeners let Chromium acknowledge Input.dispatchTouchEvent before the
            // main thread delivers the pointer/touch event, so wait for the matching DOM event.
            const touch = async (type: string, point?: { x: number; y: number }) => {
                await run(
                    `window.touchDone = new Promise(resolve => addEventListener(${JSON.stringify(type.toLowerCase())}, () => resolve(true), { once: true, passive: true })); null`,
                );
                await cdp.send(
                    "Input.dispatchTouchEvent",
                    { type, touchPoints: point ? [{ x: point.x, y: point.y }] : [] },
                    sessionId,
                );
                await run("window.touchDone");
            };

            await cdp.send(
                "Input.dispatchMouseEvent",
                { ...edge, type: "mousePressed" },
                sessionId,
            );
            await run("buttons[0].getAnimations().forEach(a => a.finish())");
            await cdp.send(
                "Input.dispatchMouseEvent",
                { ...edge, type: "mouseReleased" },
                sessionId,
            );
            assert.equal(await run("clicks"), 1);
            assert.equal(await run("taps.spendTap()"), true);
            await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
            await touch("touchStart", first);
            assert.equal(await run("buttons[0].hasAttribute('data-touch-press')"), true);
            assert.notEqual(await run("getComputedStyle(buttons[0]).boxShadow"), "none");
            assert.equal(await run("taps.spendTap()"), false);
            await touch("touchMove", second);
            assert.equal(await run("document.querySelector('[data-touch-press]')"), null);
            await touch("touchCancel");
            assert.equal(await run("taps.spendTap()"), false);
            await touch("touchStart", second);
            assert.equal(await run("getComputedStyle(buttons[1]).boxShadow"), "none");
            await touch("touchCancel");

            for (const [index, point] of controls.entries()) {
                await touch("touchStart", point);
                assert.notEqual(
                    await run(`getComputedStyle(buttons[${index + 2}]).boxShadow`),
                    "none",
                );
                await touch("touchCancel");
                assert.equal(await run("document.querySelector('[data-touch-press]')"), null);
                assert.equal(await run("taps.spendTap()"), false);
            }

            assert.equal(await run("clicks"), 1);

            await touch("touchStart", first);
            await touch("touchEnd");
            assert.equal(await run("document.querySelector('[data-touch-press]')"), null);
            assert.deepEqual(await run("[taps.spendTap(), taps.spendTap()]"), [true, false]);
        } finally {
            chrome.kill();
            await chrome.exited;
        }
    },
);
