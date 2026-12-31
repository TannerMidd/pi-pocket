/** Author trials take explicit inputs only, never an extension or account from a running app. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

const source = join(import.meta.dirname, "..");
const cli = join(source, "bin", "pi-pocket.js");
const root = mkdtempSync(join(tmpdir(), "npm-trial-"));
const temp = join(root, "tmp");
const home = join(root, "home");
const untouched = join(root, "not-the-trial");

mkdirSync(temp);
mkdirSync(home);
after(() => rmSync(root, { recursive: true, force: true }));

function run(exit: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "plugin", ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: join(source, "node_modules", ".bin") + delimiter + process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            TMPDIR: temp,
            TEMP: temp,
            TMP: temp,
            PI_POCKET_DIR: untouched,
        },
        timeout: 90000,
    });
    const output = result.stdout + result.stderr;

    assert.ifError(result.error);
    assert.equal(result.status, exit, output);
    assert.doesNotMatch(output, /\/login|token=|Bearer /);
    assert.deepEqual(readdirSync(temp), [], "no trial state or compiler inputs left");
    assert.deepEqual(readdirSync(home), []);
    assert.ok(!existsSync(untouched));

    return output;
}

test("mix an archive with a local peer, using only the packed contract and the supplied code", () => {
    const table = join(root, "table");
    const chart = join(root, "chart");
    const archive = join(root, "table.tgz");
    const local = join(root, "node_modules", "local-peer");
    const manifest = join(chart, "package.json");

    cpSync(join(source, "docs/extensions/npm"), root, { recursive: true });
    writeFileSync(join(table, "plugin.test.mjs"), "export default () => {};");
    run(0, "test", "table", "--pack", "table.tgz");
    rmSync(table, { recursive: true });
    mkdirSync(local, { recursive: true });
    writeFileSync(
        join(local, "package.json"),
        JSON.stringify({
            name: "local-peer",
            version: "1.0.0",
            type: "module",
            files: ["local-peer.ts"],
            scripts: { prepare: "exit 1", install: "exit 1" },
            piPocket: { module: "local-peer", api: 2, requires: { "@orchard/table": "1.x" } },
        }),
    );
    writeFileSync(
        join(local, "local-peer.ts"),
        `import type { Host, Web } from "pi-pocket";
        export const pocketApi = 2;
        export default function setup(_: Host, web: Web) {
            web.route("GET", "ping", () => ({ local: true }));
        }`,
    );
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));

    pkg.piPocket.requires = { "local-peer": "1.x", ...pkg.piPocket.requires };
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(
        join(chart, "plugin.test.mjs"),
        `import assert from "node:assert/strict";
        export default async function test({ peer, request, sessionId }) {
            assert.deepEqual(await peer("local-peer").request("ping"), { status: 200, data: { local: true } });
            const table = peer("@orchard/table");
            const path = "rows/" + sessionId;
            if (!(await table.request(path)).data.rows.length) {
                const result = await table.request(path, { method: "POST", body: { fruit: "plum" } });
                assert.equal(result.status, 200);
            }
            assert.deepEqual(await request("chart/" + sessionId), { status: 200, data: { bars: ["plum ▇"] } });
        }`,
    );
    assert.match(
        run(0, "test", chart, local, archive, "--pack", "chart.tgz"),
        /current: plugin.test.mjs passed/,
    );
    pkg.version = "1.1.0";
    writeFileSync(manifest, JSON.stringify(pkg));
    assert.match(
        run(0, "test", chart, local, archive, "--from", "chart.tgz"),
        /restored: plugin.test.mjs passed/,
    );
    assert.ok(!existsSync(join(chart, "node_modules")));
    assert.ok(!existsSync(join(local, "node_modules")));
    const file = join(chart, "fruit-chart.ts");

    writeFileSync(file, readFileSync(file, "utf8") + `\ndeclare const bad: Table; bad.counts(42);`);
    assert.match(run(1, "check", chart, archive, local), /TS2345.*WebRequest/);
    pkg.piPocket.requires["@orchard/table"].contract.version = "2.x";
    writeFileSync(manifest, JSON.stringify(pkg));
    assert.match(
        run(1, "test", chart, archive, local),
        /compatible required extension.*contract 2.x/,
    );
    assert.match(run(1, "check", chart, archive, archive), /distinct package and module/);
});

test("reject unsupported archive records, oversized input and links as peers or previous versions", () => {
    const project = join(root, "unsafe");
    const header = Buffer.alloc(512);

    run(0, "new", "unsafe", "--npm", "unsafe-test");
    header.write("package/unsafe.ts");
    header.write("00000000000", 124);
    header.fill(32, 148, 156);
    header.write("2", 156);
    header.write("../outside", 157);
    header.write("ustar\0", 257);
    const sum = header.reduce((n, byte) => n + byte, 0);

    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    writeFileSync(join(root, "link.tgz"), gzipSync(Buffer.concat([header, Buffer.alloc(1024)])));
    assert.match(run(1, "check", project, "link.tgz"), /not a supported npm archive/i);
    assert.match(run(1, "test", project, "--from", "link.tgz"), /not a supported npm archive/i);
    writeFileSync(join(root, "big.tgz"), Buffer.alloc(4 * 1024 * 1024 + 1));
    assert.match(run(1, "check", project, "big.tgz"), /size limit/);

    if (process.platform !== "win32") {
        symlinkSync("link.tgz", join(root, "alias.tgz"));
        assert.match(run(1, "test", project, "--from", "alias.tgz"), /regular .tgz/);
    }
});

test("npm updates and staged Undo keep records; failures never create a pack", () => {
    const folder = join(root, "trip");
    const module = join(folder, "trip.ts");
    const manifest = join(folder, "package.json");
    const script = join(folder, "plugin.test.mjs");
    const v1 = readFileSync(join(import.meta.dirname, "records/checklist-v1.ts"), "utf8");
    const v2 = readFileSync(join(import.meta.dirname, "records/checklist-v2.ts"), "utf8");
    const pkg = {
        name: "@trips/list",
        version: "1.0.0",
        type: "module",
        files: ["trip.ts"],
        piPocket: { module: "trip", api: 2 },
    };
    const trial = (exit: number, output: string) =>
        run(exit, "test", folder, "--from", "prior.tgz", "--pack", output);

    mkdirSync(folder);
    writeFileSync(module, v1);
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(script, "export default () => {};");
    run(0, "test", folder, "--pack", "prior.tgz");
    assert.match(trial(1, "same.tgz"), /older release/);
    pkg.version = "2.0.0";
    writeFileSync(manifest, JSON.stringify({ ...pkg, name: "another-package" }));
    assert.match(trial(1, "other.tgz"), /older release of another-package/);
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(module, v2);
    const checks = (interrupt = false) => `import assert from "node:assert/strict";
        let updated = false;
        export default async function test({ request, sessionId, phase }) {
            const path = "list/" + sessionId;
            const { status, data: { revision, rows } } = await request(path);
            assert.equal(status, 200);
            if (phase === "restored") {
                const expected = [{ title: "Map", packed: false }];
                if (updated) expected.push({ title: "Water", packed: true });
                assert.deepEqual(rows.map(row => row.fields), expected);
                return;
            }
            const current = phase === "current";
            assert.deepEqual(rows.map(row => row.fields), current ? [{ title: "Map", packed: false, carrier: "" }] : []);
            const body = current ? { revision, title: "Water", packed: true, carrier: "Meg" } : { revision, title: "Map", packed: false };
            assert.equal((await request(path, { method: "POST", body })).status, 200);
            updated = current;
            if (updated && ${interrupt}) throw new Error("test failed");
        }`;

    writeFileSync(script, checks());
    const output = trial(0, "next.tgz");

    assert.match(
        output,
        /before: plugin.test.mjs passed[\s\S]*current: plugin.test.mjs passed[\s\S]*npm receipt, not data[\s\S]*restored: plugin.test.mjs passed/,
    );
    const next = gunzipSync(readFileSync(join(root, "next.tgz"))).toString();

    assert.ok(next.includes(v2) && !next.includes(v1));
    writeFileSync(script, checks(true));
    const interrupted = trial(1, "interrupted.tgz");

    assert.match(interrupted, /test failed/);
    assert.match(interrupted, /restored: plugin.test.mjs passed/);
    writeFileSync(script, checks());
    writeFileSync(module, v2.replace('earlier: "project"', 'earlier: "refuse"'));
    const refused = trial(1, "refused.tgz");

    assert.match(refused, /current: plugin.test.mjs passed/);
    assert.match(refused, /version 2 needs newer code/);
    assert.doesNotMatch(refused, /restored: plugin.test.mjs passed/);
    writeFileSync(
        module,
        `export const pocketApi = 2; export default function setup() { throw new Error("bad setup"); }`,
    );
    const failed = trial(1, "broken.tgz");

    assert.match(failed, /bad setup/);
    assert.match(failed, /restored: plugin.test.mjs passed/);
    assert.deepEqual(
        readdirSync(root).filter((file) =>
            /^(same|other|refused|broken|interrupted)\.tgz$/.test(file),
        ),
        [],
    );
});
