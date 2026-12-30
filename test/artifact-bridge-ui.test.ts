/**
 * Benign first-party iframe lifecycle regression tests for `web/artifact-bridge.js` and
 * `src/server/http/artifacts.ts` in isolated headless Chromium: fast bridged startup, pre-ready
 * queued delivery, ignored empty placeholder, first unbridged load closing queue eligibility,
 * and normal ArtifactViewer mount + reload/remount with clean canonical links.
 */
import {
    cleanUp,
    context,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { creationHost } from "./creation-host.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import createArtifacts from "../src/server/extensions/artifacts.ts";

const real = { skip: !findBrowser() && "no Chromium-based browser" } as const;

const DECK_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="pocket-kind" content="deck"></head><body>
<section class="slide"><h1>One</h1></section>
<section class="slide"><h1>Two</h1></section>
<section class="slide"><h1>Three</h1></section>
<script>
window.addEventListener("message", (event) => {
    if (event.data?.type === "pocket-state" && event.data.requestId === "probe-1") {
        parent.postMessage({ type: "viewer-probe", ok: event.data.ok, search: location.search, scripts: document.scripts.length }, "*");
    }
});
parent.postMessage({ type: "pocket-state-get", requestId: "probe-1" }, "*");
</script>
</body></html>`;

const SANDBOX =
    "allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads";

after(cleanUp);

test(
    "artifact bridge preserves bound fast handshakes, queues, placeholders, unbridged closure, and viewer reload",
    real,
    async (t) => {
        const app = await openApp(scriptedModel(), undefined, undefined, undefined, {
            newProfile: true,
        });
        const listen = { host: loopback, port: 0 };
        const server = createServer(createHandler({ app, listen, restart: () => {} }));
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "bridge-life-")),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });

        await app.setOnboarding(owner(app), "done");
        await app.setExtensionEnabled(owner(app), "artifacts.ts", true);
        const session = await newSession(app);
        const tool = createArtifacts(creationHost()).tools![0]!;
        let taskId = 9200;

        const saveArtifact = (
            id: string,
            title: string,
            type: "html" | "markdown",
            content: string,
        ) =>
            tool.execute(
                { id, title, type, content } as never,
                {
                    conversationId: session,
                    taskId: (taskId += 1),
                    callId: `save-${id}`,
                    agent: async () => ({ cwd: work }),
                    snapshot: app.harness.snapshot.bind(app.harness),
                    commit: app.harness.commit.bind(app.harness),
                } as never,
                context,
            );

        await saveArtifact("deck", "Deck", "html", DECK_HTML);
        await saveArtifact("notes", "Notes", "markdown", "# Plain notes");

        await new Promise<void>((resolve) => server.listen(listen, resolve));
        const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1, { restore: false });
        const deckUrl = `/a/${session}/deck/1`;
        const markdownUrl = `/a/${session}/notes/1`;

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${session}`,
        );
        await until(
            async () =>
                (await page.evaluate(
                    `(await import('/store.js')).store.state.conversationId === ${JSON.stringify(session)}`,
                )) === "true",
            "session ready in browser",
        );

        const raw = await page.evaluate(`
            const { attachBridge, bindFrame, prepareBoundSource, sendToFrame } = await import('/artifact-bridge.js');
            const { closeSheet, openSheet } = await import('/store.js');
            const sandbox = ${JSON.stringify(SANDBOX)};
            const deckUrl = ${JSON.stringify(deckUrl)};
            const markdownUrl = ${JSON.stringify(markdownUrl)};

            const waitFor = (check, label, timeoutMs = 8000) =>
                new Promise((resolve, reject) => {
                    const started = performance.now();
                    const step = () => {
                        if (check()) return resolve();
                        if (performance.now() - started > timeoutMs) return reject(new Error('timed out: ' + label));
                        setTimeout(step, 10);
                    };
                    step();
                });

            const mountBound = async (beforeAttach) => {
                const prepared = await prepareBoundSource(deckUrl);
                const frame = document.createElement('iframe');
                const ref = { current: frame };
                const slides = [];
                let readyCount = 0;

                frame.sandbox = sandbox;
                frame.style.cssText = 'width:320px;height:200px';
                const bridge = attachBridge(ref, {
                    artifact: 'deck',
                    source: 'deck',
                    onReady: () => { readyCount += 1; },
                    onMessage: (message) => {
                        if (message.type === 'pocket-deck') slides.push(message.current);
                    },
                });
                const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));

                beforeAttach?.(frame, bridge, prepared);
                bindFrame(frame, prepared.binding);
                frame.src = prepared.src;
                document.body.appendChild(frame);

                return {
                    frame,
                    bridge,
                    slides,
                    loaded,
                    prepared,
                    readyCount: () => readyCount,
                    dispose: () => { bridge.detach(); frame.remove(); },
                };
            };

            // 1. Normal fast bridged page startup + window(0) vs document(1) capture + post-load port use.
            let windowLoads = 0;
            let docLoads = 0;
            let probe = null;
            const onProbe = (event) => {
                if (event.data?.type === 'viewer-probe') probe = event.data;
            };

            addEventListener('message', onProbe);
            const fast = await mountBound((frame) => {
                const countWin = (event) => { if (event.target === frame) windowLoads += 1; };
                const countDoc = (event) => { if (event.target === frame) docLoads += 1; };

                window.addEventListener('load', countWin, true);
                document.addEventListener('load', countDoc, true);
                frame.addEventListener('load', () => {
                    window.removeEventListener('load', countWin, true);
                    document.removeEventListener('load', countDoc, true);
                }, { once: true });
            });

            await fast.loaded;
            await waitFor(() => fast.readyCount() === 1 && fast.slides.includes(0) && probe !== null, 'fast startup');
            const fastSecretLeaked =
                probe.search.includes(fast.prepared.binding) || probe.scripts !== 1;
            const sentAfterLoad = fast.bridge.send({ type: 'pocket-goto', slide: 2 });

            await waitFor(() => fast.slides.at(-1) === 2, 'post-load goto');
            fast.dispose();

            // 2. Pre-ready queued delivery (queued before load and before ready).
            let queuedBeforeReady = false;
            const queued = await mountBound((_frame, bridge) => {
                queuedBeforeReady = bridge.send({ type: 'pocket-goto', slide: 2 });
            });

            await waitFor(() => queued.readyCount() === 1 && queued.slides.at(-1) === 2, 'pre-ready goto');
            queued.dispose();

            // 3. Ignored empty initial placeholder before real source.
            const placeholder = document.createElement('iframe');
            const placeholderRef = { current: placeholder };
            const placeholderSlides = [];
            let placeholderReady = 0;

            placeholder.sandbox = sandbox;
            document.body.appendChild(placeholder);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const placeholderBridge = attachBridge(placeholderRef, {
                artifact: 'deck',
                source: 'deck',
                onReady: () => { placeholderReady += 1; },
                onMessage: (message) => {
                    if (message.type === 'pocket-deck') placeholderSlides.push(message.current);
                },
            });
            const queuedAfterPlaceholder = placeholderBridge.send({ type: 'pocket-goto', slide: 1 });
            const placeholderPrepared = await prepareBoundSource(deckUrl);

            bindFrame(placeholder, placeholderPrepared.binding);
            placeholder.src = placeholderPrepared.src;
            await waitFor(() => placeholderReady === 1 && placeholderSlides.at(-1) === 1, 'placeholder ready');
            const placeholderAfterLoad = placeholderBridge.send({ type: 'pocket-goto', slide: 2 });

            await waitFor(() => placeholderSlides.at(-1) === 2, 'placeholder post-load');
            placeholderBridge.detach();
            placeholder.remove();

            // 4. First unbridged normal load closes sendToFrame queue eligibility and stays not ready.
            const unbridged = document.createElement('iframe');
            const unbridgedRef = { current: unbridged };
            const unbridgedBridge = attachBridge(unbridgedRef, { artifact: 'notes', source: 'notes' });
            const unbridgedLoaded = new Promise((resolve) =>
                unbridged.addEventListener('load', resolve, { once: true }),
            );

            unbridged.sandbox = sandbox;
            unbridged.src = markdownUrl;
            document.body.appendChild(unbridged);
            const unbridgedBeforeLoad = sendToFrame(unbridged, { type: 'pocket-goto', slide: 1 });

            await unbridgedLoaded;
            const unbridgedAfterLoad = sendToFrame(unbridged, { type: 'pocket-goto', slide: 2 });
            const unbridgedReady = unbridgedBridge.ready();

            unbridgedBridge.detach();
            unbridged.remove();

            // 5. Normal ArtifactViewer mount and remount: clean Open tab link + working state bridge both times.
            probe = null;
            openSheet({ type: 'viewer', id: 'deck', version: 1 });
            await waitFor(() => probe?.ok === true, 'viewer first mount');
            const firstHref = document.querySelector('.viewer a[target="_blank"]')?.getAttribute('href');
            const firstFrameSrc = document.querySelector('.viewer iframe')?.getAttribute('src');

            closeSheet();
            await waitFor(() => !document.querySelector('.viewer iframe'), 'viewer closed');
            probe = null;
            openSheet({ type: 'viewer', id: 'deck', version: 1 });
            await waitFor(() => probe?.ok === true, 'viewer remount');
            const secondFrameSrc = document.querySelector('.viewer iframe')?.getAttribute('src');

            closeSheet();
            removeEventListener('message', onProbe);

            return JSON.stringify({
                windowLoads,
                docLoads,
                fastSecretLeaked,
                sentAfterLoad,
                queuedBeforeReady,
                queuedAfterPlaceholder,
                placeholderAfterLoad,
                unbridgedBeforeLoad,
                unbridgedAfterLoad,
                unbridgedReady,
                openTabCanonical: firstHref === deckUrl,
                freshHandlesOnRemount:
                    Boolean(firstFrameSrc?.includes('_pb=')) &&
                    Boolean(secondFrameSrc?.includes('_pb=')) &&
                    firstFrameSrc !== secondFrameSrc,
            });
        `);

        assert.deepEqual(JSON.parse(raw), {
            windowLoads: 0,
            docLoads: 1,
            fastSecretLeaked: false,
            sentAfterLoad: true,
            queuedBeforeReady: true,
            queuedAfterPlaceholder: true,
            placeholderAfterLoad: true,
            unbridgedBeforeLoad: true,
            unbridgedAfterLoad: false,
            unbridgedReady: false,
            openTabCanonical: true,
            freshHandlesOnRemount: true,
        });
    },
);
