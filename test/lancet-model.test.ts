import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";

after(cleanUp);

test("the guard reports a missing model, downloads it once on request, and then reports it ready", async () => {
    const pkg = join(root, "fake-lancet");
    const marker = join(root, "fake-model");

    mkdirSync(join(pkg, "src"), { recursive: true });
    writeFileSync(join(pkg, "src", "gate.ts"), "");
    // The package's downloader, reduced to its two calls: the model is "installed" once a marker file exists.
    writeFileSync(
        join(pkg, "src", "model-store.mjs"),
        `import fs from "node:fs";
export const modelState = () => fs.existsSync(${JSON.stringify(marker)}) ? { installed: true } : { installed: false, problem: "not downloaded" };
export async function installModel({ onProgress }) {
    onProgress("download");
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(${JSON.stringify(marker)}, "x");
    return { installed: true, reason: "downloaded" };
}
`,
    );
    process.env.PI_POCKET_LANCET_DIR = pkg;

    const { LancetGuard } = await import("../src/server/lancet.ts");
    const guard = new LancetGuard();

    assert.equal((await guard.model())?.state, "missing");

    let steps = 0;
    const first = guard.setupModel(() => steps++);

    assert.equal((await guard.model())?.state, "downloading");
    // A second request joins the download in progress.
    assert.equal(guard.setupModel(), first);
    await first;
    assert.ok(steps > 0);
    assert.equal((await guard.model())?.state, "ready");
});

test("the guard installs specpi-lancet-guard and its model on demand in one click, and respects existing settings", async () => {
    const previous = process.env.PI_POCKET_LANCET_DIR;
    const previousGuard = process.env.PI_POCKET_GUARD;

    delete process.env.PI_POCKET_LANCET_DIR;
    delete process.env.PI_POCKET_GUARD;

    try {
        const dataDir = join(root, "on-demand-data");
        const marker = join(root, "on-demand-model");
        const settingsFile = join(root, "on-demand-settings.json");
        let installed = 0;

        const { LancetGuard, lancetPlatformUnsupportedReason } =
            await import("../src/server/lancet.ts");
        const guard = new LancetGuard(dataDir, {
            settingsFile,
            platform: "linux",
            arch: "x64",
            installPackage: async (installDir) => {
                installed += 1;
                // Nothing checks a call until it is there.
                const { detail, model } = await guard.status();

                assert.match(detail, /not set up yet, so tools run unguarded/);
                assert.match(model?.detail ?? "", /^Installing/);
                const pkg = join(installDir, "node_modules", "specpi-lancet-guard");

                mkdirSync(join(pkg, "src"), { recursive: true });
                writeFileSync(join(pkg, "src", "gate.ts"), "");
                writeFileSync(
                    join(pkg, "src", "model-store.mjs"),
                    `import fs from "node:fs";
export const modelState = () => fs.existsSync(${JSON.stringify(marker)}) ? { installed: true } : { installed: false, problem: "not downloaded" };
export async function installModel({ onProgress }) {
    onProgress("download");
    fs.writeFileSync(${JSON.stringify(marker)}, "ok");
    return { installed: true, reason: "downloaded" };
}
`,
                );
            },
        });

        assert.equal(guard.directory, undefined);
        const before = await guard.model();

        assert.equal(before?.state, "missing");
        assert.match(before?.detail ?? "", /^Installs specpi-lancet-guard/);

        const seenSteps: string[] = [];

        await guard.setupModel(() => {
            void guard.model().then((m) => {
                if (m !== undefined) {
                    seenSteps.push(m.detail);
                }
            });
        });

        assert.equal(installed, 1);
        assert.match(String(guard.directory), /specpi-lancet-guard$/);
        assert.equal((await guard.model())?.state, "ready");
        assert.equal(existsSync(settingsFile), true);
        assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), { enabled: true });

        // Unsupported platforms report unavailable cleanly before touching network or disk.
        assert.match(lancetPlatformUnsupportedReason("darwin", "x64") ?? "", /darwin\/x64/);
        const unsupported = new LancetGuard(join(root, "intel-mac"), {
            settingsFile: join(root, "intel-settings.json"),
            platform: "darwin",
            arch: "x64",
            installPackage: async () => {
                throw new Error("should not install on unsupported platform");
            },
        });

        assert.equal((await unsupported.model())?.state, "unavailable");
        assert.match((await unsupported.status()).detail, /tools run unguarded/);
        await assert.rejects(unsupported.setupModel(), /darwin\/x64/);
    } finally {
        if (previous !== undefined) {
            process.env.PI_POCKET_LANCET_DIR = previous;
        }

        if (previousGuard !== undefined) {
            process.env.PI_POCKET_GUARD = previousGuard;
        }
    }
});

test("loadSharedOnnxRuntime caches the first loaded module across paths and resets after load failure", async () => {
    const { loadSharedOnnxRuntime, resetSharedOnnxRuntimeForTest, sharedOnnxRuntimePath } =
        await import("../src/server/onnx-runtime.ts");

    resetSharedOnnxRuntimeForTest();

    try {
        const modA = join(root, "ort-a.mjs");
        const modB = join(root, "ort-b.mjs");

        writeFileSync(modA, 'export const tag = "a";\n');
        writeFileSync(modB, 'export const tag = "b";\n');

        await assert.rejects(loadSharedOnnxRuntime(join(root, "missing-ort.mjs")));
        assert.equal(sharedOnnxRuntimePath(), undefined);

        const first = (await loadSharedOnnxRuntime(modA)) as { tag: string };
        const second = (await loadSharedOnnxRuntime(modB)) as { tag: string };

        assert.equal(first.tag, "a");
        assert.equal(second, first);
        assert.equal(sharedOnnxRuntimePath(), modA);
    } finally {
        resetSharedOnnxRuntimeForTest();
    }
});

test("LancetGuard status reports unavailable when enabled but its classifier fails to load", async () => {
    const previous = process.env.PI_POCKET_LANCET_DIR;
    const previousGuard = process.env.PI_POCKET_GUARD;
    const pkg = join(root, "broken-classifier-lancet");
    const settingsFile = join(root, "broken-classifier-settings.json");

    mkdirSync(join(pkg, "src"), { recursive: true });
    mkdirSync(join(pkg, "node_modules", "onnxruntime-node"), { recursive: true });
    writeFileSync(
        join(pkg, "node_modules", "onnxruntime-node", "package.json"),
        JSON.stringify({ name: "onnxruntime-node", main: "index.js" }),
    );
    writeFileSync(
        join(pkg, "node_modules", "onnxruntime-node", "index.js"),
        "module.exports = {};\n",
    );
    writeFileSync(join(pkg, "src", "index.ts"), "");
    writeFileSync(
        join(pkg, "src", "gate.ts"),
        "export const judgeCommand = async () => ({ action: 'allow', source: 'rules', reason: 'ok', audited: false });\nexport const judgePath = () => undefined;\n",
    );
    writeFileSync(
        join(pkg, "src", "settings.ts"),
        "export const loadSettings = () => ({ enabled: true });\n",
    );
    writeFileSync(
        join(pkg, "src", "model-store.mjs"),
        "export const modelState = () => ({ installed: true });\n",
    );
    writeFileSync(
        join(pkg, "src", "runtime.mjs"),
        'export function useRuntimeImporter() {}\nexport async function classifier() { throw new Error("onnx init exploded"); }\n',
    );
    writeFileSync(settingsFile, '{"enabled":true}\n');
    process.env.PI_POCKET_LANCET_DIR = pkg;
    delete process.env.PI_POCKET_GUARD;

    try {
        const { LancetGuard } = await import("../src/server/lancet.ts");
        const guard = new LancetGuard(undefined, { settingsFile });

        // With verifyClassifier: false (when guard extension is off in Pi Pocket), status does not load the classifier.
        const skipped = await guard.status({ verifyClassifier: false });

        assert.equal(skipped.available, true);
        assert.equal(skipped.enabled, true);

        // With verifyClassifier enabled (default / guard extension on), classifier load failure is reported honestly.
        const status = await guard.status();

        assert.equal(status.available, false);
        assert.equal(status.enabled, true);
        assert.match(status.detail, /classifier failed to load.*onnx init exploded/i);
    } finally {
        if (previous !== undefined) {
            process.env.PI_POCKET_LANCET_DIR = previous;
        } else {
            delete process.env.PI_POCKET_LANCET_DIR;
        }

        if (previousGuard !== undefined) {
            process.env.PI_POCKET_GUARD = previousGuard;
        }
    }
});
