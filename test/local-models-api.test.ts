// `host.installOnnxRuntime`: the pinned runtime, in the model's own folder, for the owner who asks now. A stand-in for
// npm writes the package; nothing is downloaded and no native library is loaded.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { ONNX_RUNTIME_NODE_VERSION } from "../src/server/api/onnx-runtime.ts";
import { installOnnxRuntime } from "../src/server/app/local-models-api.ts";
import type { WebRequest } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

const npm = join(root, "fake-npm.cjs");

writeFileSync(
    npm,
    `const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const folder = join(process.cwd(), "node_modules", "onnxruntime-node");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "onnxruntime-node", main: "index.js" }));
writeFileSync(join(folder, "index.js"), "");
writeFileSync(join(process.cwd(), "ran.json"), JSON.stringify(process.argv.slice(2)));
`,
);

test("only the owner's own request installs, only the pinned runtime, and only in a model's own folder", async (t) => {
    const dataDir = join(root, "installs");
    const dropIns = join(dataDir, "extensions");

    // The module hands its requests to the test, as they are while the route answers, and one after it.
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "my-model.ts"),
        `/** A model. */
import type { Host, Web } from "pi-pocket";

export default (host: Host, web: Web) => {
    const run = (request: unknown) => (globalThis as any).installFor(request);

    web.route("POST", "own", run);
    web.route("POST", "wide", run, { access: "steer" });
};
`,
    );

    const app = await openApp(scriptedModel(), dataDir);
    const http = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    t.after(async () => {
        http.closeAllConnections();
        await new Promise<void>((done) => http.close(() => done()));
        await app.close();
    });

    const { port } = http.address() as { port: number };
    const guest = app.config.addUser("Gale", "guest").token;
    let name = "mine";
    let kept: WebRequest | undefined;
    const signal = new AbortController().signal;
    const install = (request: WebRequest) =>
        installOnnxRuntime(app, request, { name, feature: "My model", signal }, npm);

    Object.assign(globalThis, {
        installFor: async (request: WebRequest) => {
            kept = request;

            return { folder: await install(request) };
        },
    });

    const call = async (route: string, token = app.config.ownerToken) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/x/my-model/${route}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: "{}",
        });

        return { status: response.status, body: JSON.stringify(await response.json()) };
    };

    const models = join(dataDir, "models");

    await app.setExtensionEnabled(owner(app), "my-model.ts", true);

    // A route that is open to more people installs nothing, for the owner either, and neither does a made-up request.
    assert.equal((await call("wide", guest)).status, 403);
    assert.equal((await call("wide")).status, 403);
    await assert.rejects(install({ ...kept! }), /not authorized/);
    assert.equal(existsSync(models), false);

    for (const other of [
        "pulse-nano",
        "pulse-nano-runtime",
        "lancet-guard",
        "../x",
        "a/b",
        "A",
        "",
    ]) {
        name = other;
        assert.equal((await call("own")).status, 500, other);
    }

    assert.equal(existsSync(models), false);

    name = "mine";
    assert.deepEqual(await call("own"), {
        status: 200,
        body: JSON.stringify({ folder: join(models, "mine", "runtime") }),
    });

    const args = JSON.parse(
        readFileSync(join(models, "mine", "runtime", "ran.json"), "utf8"),
    ) as string[];

    assert.deepEqual(
        args.filter((arg) => !arg.startsWith("--")),
        ["install", `onnxruntime-node@${ONNX_RUNTIME_NODE_VERSION}`],
    );
    assert(args.includes("--ignore-scripts"));
    assert.deepEqual(readdirSync(join(models, "mine")), ["runtime"], "no staging folder stays");

    // A link would take the install out of the data folder.
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(models, "linked"), "dir");
    name = "linked";
    assert.equal((await call("own")).status, 500);
    assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
});
