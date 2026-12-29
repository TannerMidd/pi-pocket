/** Use real plugin sources under an owner's drop-in, without assuming the identity or reserved tool names of the defaults. */
import {
    cleanUp,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../src/server/http.ts";
import { VIEWPORTS } from "pi-pocket/api/design-render";
import { VIEWPORT_SIZES } from "../web/viewport-sizes.js";

// The extension imports the shipped factories from its own helper folder. There is no private package or link.
const portfolio = `/** Portfolio: a different choice of creation tools, and a conversation route. */
import pages from "./portfolio/pages.ts";
import widgets from "./portfolio/widgets.ts";
import canvas from "./portfolio/canvas.ts";
import {label} from "./portfolio/label.ts";
export default async (host, web) => {
    const page = pages(host, web).tools[0];
    const widget = widgets(host).tools[0];
    const save = (await canvas(host)).tools.find(tool => tool.name === "design_export");
    const pick = (tool,name) => ({...tool,name});
    web.conversationRoute("GET", "list/:id", async req=>{
        const store = host.artifacts.route(req);
        const index = await store.list();
        const summary = index.sample;
        const service = web.use("cap:artifacts");
        const basic = service.withoutInline(page);
        const denied = async fn=>{try{await fn();return false;}catch(error){return error.status === 403;}};
        return {
            label, summary,
            noCards: !("inline" in basic.parameters.properties),
            copied: await denied(()=>host.artifacts.route({...req}).list()),
            writeDenied: await denied(()=>store.tweak("sample", {size: 14})),
            exportDenied: await denied(()=>host.design.route(req).export("exports/unwanted.zip", Buffer.from("x"))),
            stored: await store.notes("sample"),
        };
    },{conversation:"id",access:"view"});
    return {name:"portfolio", tools:[pick(page,"portfolio_page"),pick(widget,"portfolio_widget"),pick(save,"portfolio_save")]};
};`;

test("an owner's creation plugin uses the same tools, scoped reads and service across reload and recovery", async (t) => {
    assert.deepEqual(VIEWPORTS, VIEWPORT_SIZES);
    const dataDir = join(root, "profile");
    const dropIns = join(dataDir, "extensions");
    const local = join(dropIns, "portfolio");
    const builtIns = new URL("../src/server/extensions/", import.meta.url);

    mkdirSync(join(local, "design"), { recursive: true });

    for (const [file, copy] of [
        ["artifacts.ts", "pages.ts"],
        ["things.ts", "widgets.ts"],
        ["design.ts", "canvas.ts"],
    ] as const) {
        copyFileSync(new URL(file, builtIns), join(local, copy));
    }

    for (const file of readdirSync(new URL("design/", builtIns))) {
        if (file.endsWith(".ts") || file === "color.js") {
            copyFileSync(new URL(`design/${file}`, builtIns), join(local, "design", file));
        }
    }

    const label = (source: string) => writeFileSync(join(local, "label.ts"), source);

    label('export const label = "Showcase";');
    writeFileSync(join(dropIns, "portfolio.ts"), portfolio);
    const app = await openApp(
        scriptedModel((context) => {
            const { role, text } = lastText(context as never);

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText(text)]);
            }

            const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
                fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

            if (text.includes("save a zip")) {
                return call("portfolio_save", { id: "sample", format: "html" });
            }

            if (text.includes("save a widget")) {
                return call("portfolio_widget", {
                    action: "make",
                    name: "Counter",
                    html: "<p>Count</p>",
                });
            }

            return call("portfolio_page", {
                id: "sample",
                title: "Sample",
                content: text.includes("follow up") ? "<p>Second</p>" : "<p>First</p>",
            });
        }),
        dataDir,
    );
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const person = owner(app);

    await app.setExtensionEnabled(person, "artifacts.ts", false);
    await app.setExtensionEnabled(person, "portfolio.ts", true);
    assert.equal(app.webs.provider("cap:artifacts"), "portfolio");
    const id = await newSession(app);

    await loadTools(app, id, "portfolio_page", "portfolio_save", "portfolio_widget");

    const read = async () => {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/portfolio/list/${id}`;
        const response = await fetch(url, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });
        const result = (await response.json()) as {
            label: string;
            summary: { versions: Array<{ version: number }> };
            noCards: boolean;
            copied: boolean;
            writeDenied: boolean;
            exportDenied: boolean;
            stored: { tweaks: unknown };
        };

        assert.equal(response.status, 200, JSON.stringify(result));

        return result;
    };

    await say(app, id, "make a page");
    const first = await read();

    assert.equal(first.label, "Showcase");
    assert.ok(first.copied && first.writeDenied && first.exportDenied && first.noCards);
    assert.equal(first.stored.tweaks, null);
    assert.deepEqual(Object.keys(first.summary.versions[0]!).sort(), [
        "createdAt",
        "size",
        "version",
    ]);
    await say(app, id, "save a widget");
    assert.equal((await app.things.list(person, { q: "Counter" })).items.length, 1);
    await say(app, id, "save a zip");
    const exports = readdirSync(join(app.cwdOf(id), "exports"));

    assert.deepEqual(exports, ["sample-v1.zip"]);
    label('export const label = "Studies";');
    await app.loader.reload("portfolio.ts");
    await say(app, id, "follow up with a change");
    assert.equal((await read()).label, "Studies");
    label('throw new Error("bad edit"); export const label = "Broken";');
    await assert.rejects(app.loader.reload("portfolio.ts"), /bad edit/);
    assert.equal((await read()).label, "Studies");
    await app.setExtensionEnabled(person, "portfolio.ts", false);
    assert.equal(app.webs.provider("cap:artifacts"), undefined);
    await app.setExtensionEnabled(person, "artifacts.ts", true);
    assert.equal(app.webs.provider("cap:artifacts"), "artifacts");
    assert.equal((await app.artifactBody(id, "sample", 1)).content, "<p>First</p>");
    assert.equal((await app.artifactBody(id, "sample", 2)).content, "<p>Second</p>");
});
