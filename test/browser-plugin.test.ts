// Run the shipped presentation under another name without a DOM, a store or an extension loader.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { ContributionSpec } from "pi-pocket";

const folder = new URL("../src/server/extensions/browser/", import.meta.url);
const setup = (await import(new URL("index.js", folder).href)).default;
const { browserService } = await import(new URL("../web/browser-service.js", import.meta.url).href);

test("Browser presentation uses only public contracts and its own files", () => {
    const js = readdirSync(folder).filter((file) => file.endsWith(".js"));

    assert.ok(js.includes("index.js"));

    for (const file of js) {
        const code = readFileSync(new URL(file, folder), "utf8");

        assert.doesNotMatch(
            code,
            /\b(?:fetch|import)\s*\(|\/api\/|\bstore\.|\bcore:browser\b(?=\s*:)/,
            file,
        );

        for (const [, path] of code.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
            assert.ok(
                js.some((local) => path === `./${local}`),
                `${file}: ${path}`,
            );
        }
    }
});

test("Browser owns the panel, launcher, key and slash command, and publishes open only while active", async () => {
    type Service = { open(url?: string): unknown };
    let current: Service | undefined;
    let opened = false;
    let page = "about:blank";
    let id: number | null = 5;
    const events: unknown[][] = [];
    let panel!: { id: string; frame: string; news(): boolean; button: unknown; place: unknown };
    let watch!: ContributionSpec;
    let launcher!: {
        id: string;
        keys: string;
        available(): boolean;
        getLabel(): string;
        run(): void;
        slash: { name: string; run(arg: string): unknown };
    };
    let menu!: { available(): boolean; getHint(): string; run(): void };
    const module = "my-page";
    const services = {
        "core:sessions": { get: () => ({ id }) },
        "core:browser": {
            get: () => ({ open: true, url: page }),
            control: (...args: unknown[]) => events.push(args),
        },
    };

    setup({
        module,
        use: (name: keyof typeof services | typeof module) =>
            name === module ? current : services[name],
        style: (file: string) => assert.equal(file, "style.css"),
        provide: (service: Service) => (current = service),
        definePoint: (name: string, spec: { mode: string }) => {
            assert.equal(name, "start");
            assert.equal(spec.mode, "slot");
        },
        panel: (spec: typeof panel) => (panel = spec),
        contribute: (point: string, spec: ContributionSpec) => {
            assert.equal(point, "pocket-transcript.step-extra");
            watch = spec;
        },
        launcher: (spec: typeof launcher) => (launcher = spec),
        menu: (spec: typeof menu) => (menu = spec),
        isPanelOpen: () => opened,
        openPanel: (id: string) => {
            assert.equal(id, "browser");
            opened = true;
        },
        closePanel: () => (opened = false),
    });
    assert.equal(panel.id, "browser");
    assert.equal(panel.frame, "own");
    assert.equal(typeof panel.button, "function");
    assert.equal(typeof panel.place, "function");
    assert.equal(panel.news(), false);
    assert.equal(watch.id, "watch");
    assert.equal(watch.key, "browser");
    assert.deepEqual(watch.data, { panel: panel.id });
    assert.equal(typeof watch.component, "function");
    assert.equal(launcher.id, panel.id);
    assert.equal(launcher.keys, "Alt+B");
    assert.equal(launcher.slash.name, "browser");
    assert.equal(launcher.getLabel(), "Open the browser");
    assert.equal(menu.available(), false);
    launcher.run();
    assert.equal(launcher.getLabel(), "Close the browser");
    assert.equal(menu.available(), true);
    page = "http://localhost:5173/";
    assert.equal(menu.getHint(), "localhost:5173");
    assert.equal(panel.news(), true);
    menu.run();
    assert.equal(opened, false);
    await launcher.slash.run(page);
    assert.equal(opened, true);
    launcher.slash.run("");
    assert.equal(opened, false);
    const stale = current!;

    await stale.open("file:///demo.html");
    assert.equal(opened, true);
    menu.run();
    id = null;
    assert.equal(launcher.available(), false);
    await stale.open(page);
    id = 6;
    current = undefined;
    await stale.open(page);
    assert.equal(opened, false);
    assert.deepEqual(events, [
        [5, "navigate", { url: page }],
        [5, "navigate", { url: "file:///demo.html" }],
    ]);
});

test("the transport binds a request to the current session and excludes protected tool actions", async (t) => {
    const state = {
        me: { role: "guest" },
        conversationId: 7,
        browser: {
            conversationId: 7,
            title: "Example",
            viewport: { width: 360, height: 640 },
            privateField: true,
        },
    };
    const service = browserService(() => state);
    const snapshot = service.get(7);

    assert.equal(service.get(7), snapshot);
    assert.equal(snapshot.title, "Example");
    assert.ok(!("privateField" in snapshot));
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.viewport));
    assert.ok(!Object.isFrozen(state.browser.viewport));
    const paths: string[] = [];

    t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => {
        paths.push(path);

        if (path.endsWith("/frame?after=2")) {
            return new Response("jpeg", { headers: { "x-seq": "3", "x-width": "123" } });
        }

        assert.equal(options.method, "POST");
        assert.equal(options.body, JSON.stringify({ url: "localhost:5173" }));

        return new Response("{}");
    });
    await service.control(7, "navigate", { url: "localhost:5173" });
    const frame = await service.frame(7, 2);

    assert.equal(frame.seq, 3);
    assert.equal(frame.width, 123);
    assert.equal(await frame.blob.text(), "jpeg");

    for (const action of ["evaluate", "screenshot", "../files", "constructor"]) {
        await assert.rejects(service.control(7, action), /Unknown browser control/);
    }

    await assert.rejects(service.frame(7, "0&x=1"), /Invalid frame/);
    state.conversationId = 8;
    assert.equal(service.get(7), null);
    assert.equal(service.get(8), null);
    await assert.rejects(service.control(7, "open"), /no longer open/);
    await assert.rejects(service.console(7), /no longer open/);
    await assert.rejects(service.servers(7), /no longer open/);
    assert.deepEqual(paths, ["/api/c/7/browser/navigate", "/api/c/7/browser/frame?after=2"]);
});
