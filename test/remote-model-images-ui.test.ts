// Headless Chromium UI test for M2 model-only image attachments in ssh:// sessions (picker, paste,
// drop, text-only model warning/refusal, non-ssh isolation, and local behavior unchanged).
// Uses a local app and mock workspace providers only — no sshd or credentials.
import { type App, cleanUp, openApp, owner, root, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;

const PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SSH_URI = "ssh://dev/srv/app";
const GONDOLIN_URI = "gondolin://sb-1/workspace";
const VISION_MODEL = { provider: "faux", modelId: "faux-vision" };
const TEXT_MODEL = { provider: "faux", modelId: "faux-text" };

function makeModels(route: FauxResponseStep) {
    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [
            { id: "faux-text", input: ["text"] },
            { id: "faux-vision", input: ["text", "image"] },
        ],
    });

    faux.setResponses(Array.from({ length: 1000 }, () => route));

    return faux;
}

async function startSession(
    appInstance: App,
    cwd: string,
    model = VISION_MODEL,
): Promise<ConversationId> {
    appInstance.config.lastModel ??= { ...model, thinkingLevel: "off" };
    const { id } = await appInstance.commands.createSession(owner(appInstance), { cwd });

    await appInstance.commands.configure(id, owner(appInstance), { model, thinkingLevel: "off" });

    return id;
}

let app: App | undefined;
let server: Server | undefined;
let browsers: Browsers | undefined;
let page: BrowserPage | undefined;
let base = "";
let removeSsh: (() => void) | undefined;
let removeGondolin: (() => void) | undefined;
const capturedRequests: { messages: { role: string; content: unknown }[] }[] = [];
const httpLog: { url: string; status: number }[] = [];

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page!.evaluate(script)) as T;
}

before(async () => {
    if (skipReason !== false) {
        return;
    }

    const remoteDir = join(root, "ui-ssh-remote");

    mkdirSync(remoteDir, { recursive: true });
    app = await openApp(
        makeModels((request) => {
            capturedRequests.push(
                structuredClone(request as { messages: { role: string; content: unknown }[] }),
            );

            return fauxAssistantMessage([fauxText("Seen in UI.")]);
        }),
        mkdtempSync(join(root, "ui-m2-data-")),
    );
    removeSsh = app.registerWorkspaceProvider("ssh", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
        maySteer: (_cwd, user) => user.role === "owner",
        describe: () => ({ platform: "linux", displayPath: "/srv/app" }),
    });
    removeGondolin = app.registerWorkspaceProvider("gondolin", {
        env: () => new NodeExecutionEnv({ cwd: remoteDir }),
        resolveCwd: async (cwd) => cwd,
    });

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((req, res) => {
        res.on("finish", () => {
            if (req.url?.startsWith("/api/c/")) {
                httpLog.push({ url: req.url, status: res.statusCode });
            }
        });
        handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "ui-m2-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    removeSsh?.();
    removeGondolin?.();
    await app?.close();
    cleanUp();
});

test(
    "composer picker, paste, drop, model switch, non-ssh hiding, and local behavior work cleanly",
    { skip: skipReason },
    async () => {
        const user = owner(app!);
        const sshId = await startSession(app!, SSH_URI, VISION_MODEL);
        const gondolinId = await startSession(app!, GONDOLIN_URI, VISION_MODEL);
        const localId = await startSession(app!, work, VISION_MODEL);

        await page!.navigate(
            `${base}/login?token=${encodeURIComponent(app!.config.ownerToken)}&next=${encodeURIComponent(`/s/${sshId}`)}`,
        );

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".attach-button") !== null && document.querySelector('input[type="file"]') !== null)`,
                ),
            "ssh composer attach button to load",
            20_000,
        );

        await page!.evaluate(`
            window.__m2Errors = [];
            window.addEventListener("error", (e) => window.__m2Errors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__m2Errors.push(String(e.reason)));
        `);

        // 1. Verify ssh:// attach button has image-only label and file input has image-only accept filter.
        const sshPicker = await inPage<{
            label: string | null;
            ariaDisabled: string | null;
            accept: string | null;
        }>(`
            const btn = document.querySelector(".attach-button");
            const input = document.querySelector('.composer input[type="file"]');
            return JSON.stringify({
                label: btn?.getAttribute("aria-label"),
                ariaDisabled: btn?.getAttribute("aria-disabled"),
                accept: input?.getAttribute("accept"),
            });
        `);

        assert.match(sshPicker.label ?? "", /Attach images/i);
        assert.equal(sshPicker.ariaDisabled, null);
        assert.ok(sshPicker.accept?.includes("image/png"));
        assert.ok(sshPicker.accept?.includes("image/heic"));

        // 2. Paste a PNG image into the textarea, type text, and send.
        await page!.evaluate(`
            const bin = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0));
            const file = new File([bin], "pasted.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const box = document.querySelector(".composer textarea");
            const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
            box.dispatchEvent(event);
        `);

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".files .chip-name")?.textContent === "pasted.png" && document.querySelector(".files .spinner") === null)`,
                ),
            "pasted.png upload chip to finish",
            10_000,
        );

        await page!.evaluate(`
            const box = document.querySelector(".composer textarea");
            box.value = "Check pasted image";
            box.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await page!.click({ selector: '[data-part="send-button"]' });

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('img[src*="/api/c/${sshId}/image/"]') !== null)`,
                ),
            "transcript image thumbnail to render from /image/",
            15_000,
        );

        // Verify the model received the image and no server path in the user message, and no /file requests were issued.
        const reqAfterPaste = capturedRequests.at(-1)!;
        const userAfterPaste = reqAfterPaste.messages.findLast((m) => m.role === "user")!;

        assert.ok(!JSON.stringify(userAfterPaste).includes(app!.dataDir));
        assert.ok(!JSON.stringify(reqAfterPaste).includes(join("uploads", String(sshId))));
        assert.ok(!JSON.stringify(reqAfterPaste).includes("saved on the server"));
        assert.ok(!httpLog.some((entry) => entry.url.includes(`/api/c/${sshId}/file`)));

        // 3. Pick a PNG via the file input and send image-only.
        await page!.evaluate(`
            const bin = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0));
            const file = new File([bin], "picked.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const input = document.querySelector('.composer input[type="file"]');
            input.files = dt.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
        `);

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".files .chip-name")?.textContent === "picked.png" && document.querySelector(".files .spinner") === null)`,
                ),
            "picked.png upload chip to finish",
            10_000,
        );
        await page!.click({ selector: '[data-part="send-button"]' });
        await until(() => capturedRequests.length >= 2, "image-only model request", 10_000);

        // 4. Drop a non-image text file -> refused client-side with clear toast and NO /upload call.
        const uploadsBefore = httpLog.filter((entry) => entry.url.includes("/upload")).length;

        await page!.evaluate(`
            const file = new File(["plain text"], "notes.txt", { type: "text/plain" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const composer = document.querySelector(".composer");
            composer.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        `);

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.body.textContent.includes("PNG, JPEG, GIF, WebP, or HEIC"))`,
                ),
            "non-image error toast",
            5_000,
        );
        assert.equal(
            httpLog.filter((entry) => entry.url.includes("/upload")).length,
            uploadsBefore,
            "non-image drop must not hit /upload",
        );

        // 5. Attach an image, then switch session to text-only model -> warning banner appears, attach button shows aria-disabled="true".
        await page!.evaluate(`
            const bin = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0));
            const file = new File([bin], "before-switch.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const box = document.querySelector(".composer textarea");
            box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".files .chip-name")?.textContent === "before-switch.png" && document.querySelector(".files .spinner") === null)`,
                ),
            "before-switch.png chip",
            10_000,
        );

        await app!.commands.configure(sshId, user, { model: TEXT_MODEL });
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="model-image-warning"]') !== null && document.querySelector(".attach-button")?.getAttribute("aria-disabled") === "true")`,
                ),
            "text-only warning banner and disabled attach button",
            10_000,
        );

        // Clicking the disabled attach button shows a clear error toast without opening a picker.
        await page!.click({ selector: ".attach-button" });
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.body.textContent.includes("The current model does not accept images"))`,
                ),
            "disabled attach button toast",
            5_000,
        );

        // Sending while on a text-only model is refused by the server (409) and keeps the chip intact.
        const countBeforeRefusedSend = capturedRequests.length;

        await page!.click({ selector: '[data-part="send-button"]' });
        await until(
            () =>
                httpLog.some(
                    (entry) => entry.url === `/api/c/${sshId}/submit` && entry.status === 409,
                ),
            "409 refusal on submit with image under text-only model",
            10_000,
        );
        assert.equal(capturedRequests.length, countBeforeRefusedSend);
        const chipStillPresent = await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".files .chip-name")?.textContent === "before-switch.png")`,
        );

        assert.equal(chipStillPresent, true, "refused send should preserve attached image chip");

        // 6. Navigate to gondolin:// session -> attach button is NOT rendered, and pasting an image is refused with zero /upload calls.
        const gondolinUploadsBefore = httpLog.filter((entry) =>
            entry.url.startsWith(`/api/c/${gondolinId}/upload`),
        ).length;

        await page!.navigate(`${base}/s/${gondolinId}`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".composer textarea") !== null && document.querySelector(".attach-button") === null)`,
                ),
            "gondolin composer without attach button",
            15_000,
        );
        await page!.evaluate(`
            const bin = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0));
            const file = new File([bin], "gondolin.png", { type: "image/png" });
            const dt = new DataTransfer();
            dt.items.add(file);
            const box = document.querySelector(".composer textarea");
            box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.body.textContent.includes("Attachments are not available in this remote workspace."))`,
                ),
            "gondolin paste refusal toast",
            5_000,
        );
        assert.equal(
            httpLog.filter((entry) => entry.url.startsWith(`/api/c/${gondolinId}/upload`)).length,
            gondolinUploadsBefore,
            "gondolin paste must not call /upload",
        );

        // 7. Navigate to local session -> attach button has "Attach files" and no accept restriction.
        await page!.navigate(`${base}/s/${localId}`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".attach-button")?.getAttribute("aria-label") === "Attach files")`,
                ),
            "local composer Attach files button",
            15_000,
        );
        const localAccept = await inPage<string | null>(
            `return JSON.stringify(document.querySelector('.composer input[type="file"]')?.getAttribute("accept"))`,
        );

        assert.equal(localAccept, null);

        const pageErrors = await inPage<string[]>(`return JSON.stringify(window.__m2Errors ?? [])`);

        assert.deepEqual(pageErrors, []);
    },
);
