// What the owner's tabs say of a drop-in's browser module, in `.status.json`: for the agent that writes it, which sees no
// tab. The server's own checks first, then a real Chromium.
import { type App, cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { BrowserFailure, DropInStatus } from "../src/server/dropin-status.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");
/** Words that must never reach the file: a module's error can quote them. */
const SECRET = "what Tanner wrote";

const GOOD = "export default () => {};\n";

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let guest = "";
/** When the browser module was last saved: the file is written a moment later, and until then has what was before. */
let savedAt = 0;

const statusFile = () => readFileSync(join(dropIns, ".status.json"), "utf8");
const browserStatus = (): DropInStatus["browser"] =>
    (JSON.parse(statusFile()) as { extensions: Record<string, DropInStatus> }).extensions[
        "atlas.ts"
    ]?.browser;
const url = () => app.webs.clients(owner(app)).find((each) => each.module === "atlas")!.url;

/** Save the browser module, and wait for its new version. */
async function save(source: string) {
    const old = url();

    savedAt = Date.now();
    writeFileSync(join(dropIns, "atlas", "index.js"), source);
    await until(() => url() !== old, "the new version");
}

/** Wait for what the file says of the browser module. */
async function says(wanted: Omit<BrowserFailure, "message">) {
    await until(
        () => browserStatus()?.failures?.some((each) => each.problem === wanted.problem) === true,
        `${wanted.problem} in the file`,
    );

    const { message, ...failure } = browserStatus()!.failures!.at(-1)!;

    assert.deepEqual(failure, wanted);
    assert.ok(message.length > 10);
    assert.ok(!statusFile().includes(SECRET), "no word of the error");
    assert.ok(!statusFile().includes(root), "no path of this machine");
}

const loads = () =>
    until(() => {
        const said = browserStatus();

        return said?.state === "loaded" && Date.parse(said.reportedAt) >= savedAt;
    }, "the file to say that it loaded");

async function post(token: string, body: unknown, file = "atlas.ts") {
    const response = await fetch(`${base}/api/extensions/${file}/browser`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

    return { status: response.status, body: (await response.json()) as { current?: boolean } };
}

const ofOwner = (body: unknown, file?: string) => post(app.config.ownerToken, body, file);

before(async () => {
    mkdirSync(join(dropIns, "atlas"), { recursive: true });
    writeFileSync(
        join(dropIns, "atlas.ts"),
        '/** Atlas. */\nexport default (_host, web) => { web.client("atlas", { access: "view" }); };\n',
    );
    writeFileSync(join(dropIns, "atlas", "index.js"), GOOD);

    app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText("ok")])));
    await app.setExtensionEnabled(owner(app), "atlas.ts", true);
    app.loader.watch();
    guest = app.config.addUser("Gale", "guest").token;

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("only the owner reports, and only of a drop-in that runs, at its present version", async () => {
    const loaded = { url: url(), problem: "loaded" };

    assert.equal((await post(guest, loaded)).status, 403);
    assert.equal((await post("nobody", loaded)).status, 401);
    assert.equal(browserStatus(), undefined);

    assert.deepEqual((await ofOwner(loaded, "usage.ts")).body, { current: false });
    assert.deepEqual((await ofOwner({ ...loaded, url: "/x/atlas/old/index.js" })).body, {
        current: false,
    });

    assert.deepEqual((await ofOwner(loaded)).body, { current: true });
    await loads();
});

test("a report gives only words that Pi Pocket has, and places in the module's own files", async () => {
    const view = { url: url(), problem: "view" };

    assert.equal((await ofOwner({ url: url(), problem: SECRET })).status, 400);
    assert.equal((await ofOwner({ url: url(), problem: "constructor" })).status, 400);
    assert.equal((await ofOwner({ problem: "view" })).status, 400);
    assert.equal((await ofOwner({ ...view, message: "x".repeat(4000) })).status, 413);

    await ofOwner({
        ...view,
        part: SECRET,
        error: SECRET,
        message: SECRET,
        stack: SECRET,
        file: "../atlas.ts",
        line: 3,
    });
    await says({ problem: "view" });

    // The same again is 1 failure; 5 are kept.
    for (let line = 1; line <= 9; line++) {
        const each = { ...view, part: "home", error: "TypeError", file: "index.js", line };

        assert.equal((await ofOwner(each)).status, 200);
        await ofOwner(each);
    }

    await until(() => browserStatus()?.failures?.length === 5, "5 failures");
    assert.equal(browserStatus()!.failures![4]!.at, "atlas/index.js:4");

    // A tab that never failed says nothing of the others' failures; one that did, and now loads it, takes them back.
    await ofOwner({ url: url(), problem: "loaded" });
    assert.equal(app.loader.browserSays("atlas.ts", { url: url(), problem: "loaded" }), true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(browserStatus()?.state, "failed");
    await ofOwner({ url: url(), problem: "loaded", recovered: true });
    await loads();
});

test("a new version takes the report away, and a late one of the old version changes nothing", async () => {
    const old = url();

    await ofOwner({ url: old, problem: "setup" });
    await until(() => browserStatus()?.state === "failed", "the failure");
    await save(`${GOOD}// Fixed.\n`);
    await until(() => browserStatus() === undefined, "no report of the new version");

    assert.deepEqual((await ofOwner({ url: old, problem: "setup" })).body, { current: false });
    assert.equal(browserStatus(), undefined);
});

test("a tab of the owner's reports what fails in it, and a fix clears it", real, async () => {
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "dropin-browser-status-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1000, height: 800, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await loads();

    // The words of the error look like a frame of the module's: only a real frame counts.
    await save(
        `export default () => {\n\n\tthrow new RangeError("${SECRET}\\n    at x (" + import.meta.url + ":99:1)");\n};\n`,
    );
    await says({ problem: "setup", error: "RangeError", at: "atlas/index.js:3" });

    await save(`export default (pocket) => {\n\tpocket.page({ id: "${SECRET}" });\n};\n`);
    await says({ problem: "registration", part: "page", at: "atlas/index.js:2" });

    await save("export const nothing = 1;\n");
    await says({ problem: "default-export" });

    await save("export default () => {\n");
    await says({ problem: "import", error: "SyntaxError" });

    await save(GOOD);
    await loads();

    // It loads, and its page fails only once it draws.
    await save(`export default (pocket) => {
	pocket.page({ id: "map", title: "Map", component: () => {
		if (!globalThis.mended) throw new TypeError("${SECRET}");
		return "map";
	} });
	globalThis.showMap = () => pocket.openPage("map");
};
`);
    await loads();
    await page.evaluate("globalThis.showMap()");
    await says({ problem: "page", error: "TypeError", at: "atlas/index.js:3" });

    // The same version works after a reload.
    await page.navigate(`${base}/`);
    await loads();

    await save(`export default (pocket) => {
	pocket.view({ id: "board", title: "Board", slot: "home", component: () => {
		throw new Error("${SECRET}");
	} });
};
`);
    await loads();
    await page.evaluate(
        `(await import("/view-choices.js")).setViewChoices({ home: "ext:atlas:board" });`,
    );
    await says({ problem: "view", part: "home", at: "atlas/index.js:3" });
});
