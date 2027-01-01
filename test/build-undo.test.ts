// A machine-build update that Pi asks for: 1 card where an OS network sandbox exists, 2 in env-only-fallback (design
// §2.4 rule 3). F bug 1: the tab that asked shows the same Undo notice as for an npm update, and its Undo puts the earlier
// build back, offline, with no rebuild. Public npm is never contacted.
import { cleanUp, fakeTab, lastText, newSession, owner, scriptedModel, until } from "./helpers.ts";
import { DEP_BUILDER_SEAM, type DepBuilderSeam, openWorld, seamOf } from "./fixtures/depth-kit.ts";
import { tar } from "./npm-tar.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { BuildArtifactPreview, BuildLockfilePreview } from "../src/server/api/dep-builder.ts";
import { liveReceipt, removeFolder } from "../src/server/dep-receipt.ts";

after(cleanUp);

const NAME = "@depth/undone";
const MODULE = "undone";
const FILE = `${MODULE}.ts`;
const REGISTRY = "https://registry.npmjs.org";

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" && /^build (\{.*\})$/.exec(text)?.[1];

    return args
        ? fauxAssistantMessage(
              [fauxToolCall("apply_customization", { kind: "build", ...JSON.parse(args) })],
              { stopReason: "toolUse" },
          )
        : fauxAssistantMessage([fauxText(text)]);
});

test("a machine-build update takes 1 card with a sandbox and 2 without, and its Undo notice works offline", async (t) => {
    const world = await openWorld(["depBuilder"], model);
    const files = new Map<string, Buffer>();
    let offline = false;

    const publish = (version: string) => {
        const bytes = tar({
            "package.json": JSON.stringify({
                name: NAME,
                version,
                piPocket: { module: MODULE, api: 2, build: { serverEntry: "server.ts" } },
            }),
            "server.ts": `export default (_host: any, web: any) => web.route("GET", "v", () => ({ v: "${version}" }));\n`,
        });
        const tarball = `${REGISTRY}/${NAME}/-/undone-${version}.tgz`;
        const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        const metadata = Buffer.from(
            JSON.stringify({ name: NAME, version, dist: { tarball, integrity } }),
        );

        files.set(`${REGISTRY}/${NAME.replace("/", "%2f")}/${version}`, metadata);
        files.set(`${REGISTRY}/${NAME.replace("/", "%2f")}/latest`, metadata);
        files.set(tarball, bytes);
    };

    try {
        const seam = seamOf<DepBuilderSeam>(world.app.depth.depBuilder, DEP_BUILDER_SEAM);

        if (seam === undefined || world.app.depth.depBuilder?.status().bundler === undefined) {
            t.skip("machine builds need the pinned esbuild");

            return;
        }

        seam.fetch = async (url: string) => {
            assert.equal(offline, false, `fetched ${url} while offline`);
            const bytes = files.get(url);

            return bytes === undefined
                ? new Response("not found", { status: 404 })
                : new Response(new Uint8Array(bytes));
        };

        // Version 1, by hand.
        const step = async <T>(path: string, body: object): Promise<T> => {
            const reply = await world.call<T>(`extensions/build/${path}`, { body });

            assert.equal(reply.status, 200, reply.text);

            return reply.body;
        };

        // The 2-card routes of beta 4.
        world.app.depth.depBuilder!.noSandbox = true;
        publish("1.0.0");
        const locked = await step<BuildLockfilePreview>("preview-lockfile", { spec: NAME });
        const first = await step<BuildArtifactPreview>("run", {
            module: MODULE,
            digest: locked.digest,
        });

        await step("activate", { module: MODULE, digest: first.digest });

        // Versions 2 and 3, as Pi asks for them from the owner's tab: 1 card where an OS network sandbox exists, 2 in
        // env-only-fallback (design §2.4 rule 3).
        const { app } = world;
        const id = await newSession(app);
        const { client, last } = fakeTab(id, owner(app));

        const update = async (version: string) => {
            publish(version);

            const submitted = await world.call(`c/${id}/submit`, {
                body: {
                    text: `build ${JSON.stringify({ package: NAME, action: "update" })}`,
                    requestId: crypto.randomUUID(),
                    tab: client.id,
                    connection: client.connection,
                },
            });
            const phases: string[] = [];

            assert.equal(submitted.status, 200, submitted.text);

            while (true) {
                await until(
                    () => app.approvals.forConversation(id).length > 0 || !app.isBusy(id),
                    "a card or the reply",
                );
                const card = app.approvals.forConversation(id)[0];
                const build = card?.customization?.build;

                if (card === undefined) {
                    break;
                }

                phases.push(build!.phase);

                const tapped = await world.call(`approvals/${encodeURIComponent(card.id)}`, {
                    body: {
                        source: "app",
                        customization: true,
                        allow: true,
                        connection: client.connection,
                        group: { schema: "build", digest: build!.digest },
                    },
                });

                assert.equal(tapped.status, 200, tapped.text);
                await until(() => app.approvals.forConversation(id)[0] !== card, "the card to go");
            }

            assert.deepEqual((await world.call(`x/${MODULE}/v`)).body, { v: version });

            return phases;
        };

        await app.attach(client);
        world.app.depth.depBuilder!.noSandbox = false;

        const sandboxed = world.app.depth.depBuilder!.status().sandboxMode !== "env-only-fallback";

        assert.deepEqual(
            await update("1.1.0"),
            sandboxed ? ["combined"] : ["lockfile", "artifacts"],
        );
        const second = liveReceipt(world.folder, MODULE)?.buildDigest;

        world.app.depth.depBuilder!.noSandbox = true;
        assert.deepEqual(await update("1.2.0"), ["lockfile", "artifacts"]);
        assert.notEqual(liveReceipt(world.folder, MODULE)?.buildDigest, second);

        const hint = last("customization");

        assert.equal(hint?.kind, "extension_update", JSON.stringify(hint));
        assert.equal(hint?.file, FILE);
        assert.equal(typeof hint?.npmUndo, "string");

        // The notice's Undo: offline, the earlier build's kept files, and no card.
        offline = true;
        const undone = await world.call(`extensions/${FILE}`, {
            body: { npmUndo: hint!.npmUndo },
        });

        assert.equal(undone.status, 200, undone.text);
        assert.equal(liveReceipt(world.folder, MODULE)?.buildDigest, second);
        assert.deepEqual((await world.call(`x/${MODULE}/v`)).body, { v: "1.1.0" });
        app.detach(client);
    } finally {
        await world.close();
        // Kept artifacts are read-only: remove them before cleanUp.
        removeFolder(join(world.folder, ".artifacts"));
    }
});
