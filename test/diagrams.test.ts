import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { render as renderPele } from "pele";
import { renderToString } from "katex";
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";

after(cleanUp);

test("diagrams is on by default and its browser files leave with the module", async () => {
    const app = await openApp(scriptedModel(), join(root, "diagrams"));

    try {
        const client = () =>
            app.webs.clients(owner(app)).find((module) => module.module === "diagrams");
        const files = () => client() !== undefined;

        assert.match(client()?.url ?? "", /^\/x\/diagrams\/[^/]+\/index\.js$/);
        assert.equal(
            app.webs.file("diagrams", ["index.js"], owner(app))?.type,
            "text/javascript; charset=utf-8",
        );
        assert.equal(
            app.webs.file("diagrams", ["style.css"], owner(app))?.type,
            "text/css; charset=utf-8",
        );

        await app.setExtensionEnabled(owner(app), "diagrams.ts", false);
        assert.equal(files(), false);
        assert.equal(app.webs.file("diagrams", ["index.js"], owner(app)), undefined);

        await app.setExtensionEnabled(owner(app), "diagrams.ts", true);
        assert.equal(files(), true);
        assert.ok(app.webs.file("diagrams", ["index.js"], owner(app)));
    } finally {
        await app.close();
    }
});

test("local renderers bound input and disable Pele links and images", () => {
    const options = {
        links: false,
        images: false,
        limit: 50_000,
        outputLimit: 1_000_000,
        maxEdges: 2_000,
    };
    const { svg, links } = renderPele(
        `flowchart LR
        A["<script>alert(1)</script><img src=x onerror=alert(1)>"] --> B
        click A "https://attacker.example" "external"`,
        options,
    );
    const math = renderToString(String.raw`\href{javascript:alert(1)}{x}`, {
        trust: false,
        throwOnError: false,
    });

    assert.equal(links.length, 0);
    assert.doesNotMatch(svg, /<script\b|<img\b|<a\b|<image\b|\sonerror=|href=/i);
    assert.throws(
        () => renderPele(`flowchart LR\n${" ".repeat(50_001)}`, options),
        /longer than the limit/,
    );
    assert.doesNotMatch(math, /href=["']javascript:/i);
    assert.match(renderToString("x^2"), /class="katex"/);
});
