/** Only the public author command. The browser test and the server test share real trial accounts. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";

const source = join(import.meta.dirname, "..");
const browser = findBrowser();
const real = { skip: !browser && "no Chromium-based browser on this machine" };
const root = mkdtempSync(join(tmpdir(), "ui-"));
const temp = join(root, "t");
const home = join(root, "home");
const untouched = join(root, "not-the-trial");

mkdirSync(temp);
mkdirSync(home);
after(() => rmSync(root, { recursive: true, force: true }));

function run(folder: string, exit = 0, ...args: string[]) {
    const result = spawnSync(
        process.execPath,
        [join(source, "bin/pi-pocket.js"), "plugin", "test", folder, "--browser", ...args],
        {
            cwd: root,
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: join(source, "node_modules/.bin") + delimiter + process.env.PATH,
                HOME: home,
                USERPROFILE: home,
                TMPDIR: temp,
                TEMP: temp,
                TMP: temp,
                PI_POCKET_DIR: untouched,
                PI_POCKET_BROWSER: browser,
            },
            timeout: 90000,
        },
    );
    const output = result.stdout + result.stderr;

    assert.ifError(result.error);
    assert.equal(result.status, exit, output);
    assert.doesNotMatch(output, /\/login|token=|Bearer |private detail/);
    assert.deepEqual(readdirSync(temp), [], "no trial data or Chromium profile left");
    assert.deepEqual(readdirSync(home), []);
    assert.ok(!existsSync(untouched));

    return output;
}

test("the owner shares a book with only the first guest, then revokes it", real, () => {
    const output = run(join(source, "docs/examples/plugin-sharing"));

    assert.match(output, /current: plugin.test.mjs passed[\s\S]*Browser actions passed/);
});

test("the paired table and chart follow a grant and revoke in the open session", real, () => {
    const folder = join(source, "docs/extensions/npm");
    const output = run(join(folder, "chart"), 0, join(folder, "table"), "--pack", "chart.tgz");

    assert.match(
        output,
        /TypeScript passed[\s\S]*current: plugin.test.mjs passed[\s\S]*Browser actions passed/,
    );
    assert.ok(existsSync(join(root, "chart.tgz")));
});

test(
    "trial tabs keep their own identity and storage, without loading a denied client",
    real,
    () => {
        const folder = join(root, "who");

        mkdirSync(folder);
        writeFileSync(
            join(folder, "who.ts"),
            `/** Show the signed-in account. */
        export default (_, web) => {
            web.client("who.js", { access: "steer" });
            web.route("GET", "me", ({ user }) => user.id, { access: "steer" });
            web.route("GET", "actor", ({ user: { id, role } }) => ({ id, role }), { access: "view" });
        };`,
        );
        writeFileSync(
            join(folder, "who.js"),
            `export default (pocket) => {
            const key = "x.who.visits";
            pocket.launcher({ id: "who", label: "Who", keys: "Alt+Shift+J", async run() {
                const id = await pocket.api("me");
                const visits = Number(localStorage.getItem(key)) + 1;
                localStorage.setItem(key, visits);
                pocket.notify("info", id + " visit " + visits);
            }});
        };`,
        );
        writeFileSync(
            join(folder, "plugin.test.mjs"),
            `import assert from "node:assert/strict";
        let ids;
        export default async ({ userIds, request }) => {
            ids = userIds;
            const roles = { owner: "owner", guest: "guest", guest2: "guest", viewer: "viewer" };
            assert.deepEqual(Object.keys(ids).sort(), Object.keys(roles).sort());
            assert.equal(new Set(Object.values(ids)).size, 4);
            for (const [as, role] of Object.entries(roles)) {
                const id = ids[as];
                assert.equal(typeof id, "string");
                assert.deepEqual(await request("actor", { as }), { status: 200, data: { id, role } });
            }
            assert.equal((await request("actor")).data.id, ids.owner);
            await assert.rejects(request("actor", { as: ids.guest }), /this trial/);
        };
        export async function browser({ as, press, waitFor, request, userIds }) {
            assert.deepEqual(userIds, ids);
            await assert.rejects(as(userIds.guest), /this trial/);
            await assert.rejects(as("constructor"), /this trial/);
            const [a, again, b] = await Promise.all([as("guest"), as("guest"), as("guest2")]);
            assert.equal(a, again);
            assert.equal(a.available, true);
            assert.equal((await as("viewer")).available, false);
            assert.equal((await request("me", { as: "viewer" })).status, 404);
            const visit = async (tab, name, n) => {
                await tab.press("Alt+Shift+J");
                assert.ok(await tab.waitFor({ text: ids[name] + " visit " + n }), name + " visit " + n);
            };
            await visit({ press, waitFor }, "owner", 1);
            await visit(a, "guest", 1);
            await visit(b, "guest2", 1);
            await visit(await as("guest"), "guest", 2);
            await visit(await as("owner"), "owner", 2);
        }`,
        );
        assert.match(run(folder), /Browser actions passed/);
    },
);

test("a guest console error names the actor, not the error, and stops packing", real, () => {
    const folder = join(root, "broken");

    mkdirSync(folder);
    writeFileSync(
        join(folder, "broken.ts"),
        `/** A failing guest action. */
        export default (_, web) => web.client("broken.js", { access: "view" });`,
    );
    writeFileSync(
        join(folder, "broken.js"),
        `export default (pocket) => {
            pocket.launcher({ id: "fail", label: "Fail", keys: "Alt+Shift+J", run() {
                console.error("private detail");
                pocket.notify("info", "Action finished");
            }});
        };`,
    );
    writeFileSync(
        join(folder, "plugin.test.mjs"),
        `import assert from "node:assert/strict";
        export default () => {};
        export async function browser({ as }) {
            const tab = await as("guest2");
            await tab.press("Alt+Shift+J");
            assert.ok(await tab.waitFor({ text: "Action finished" }));
        }`,
    );
    assert.match(run(folder, 1, "--pack", "failed"), /guest2: console errors/);
    assert.ok(!existsSync(join(root, "failed")));
});
