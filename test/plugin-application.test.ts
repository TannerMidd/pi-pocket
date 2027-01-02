/** Real, local packages only. No downloaded tools, npm installs or lifecycle scripts. */
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { applyNpm, prepareNpm } from "../src/server/npm-extensions.ts";
import { tar } from "./npm-tar.ts";

const repo = join(import.meta.dirname, "..");
const esbuild = process.env.PI_POCKET_TEST_ESBUILD || join(repo, "node_modules/esbuild");
const skip =
    !process.env.PI_POCKET_TEST_ESBUILD &&
    !existsSync(esbuild) &&
    "set PI_POCKET_TEST_ESBUILD to a local esbuild package";

after(cleanUp);

test(
    "a locked app can replace a service, and removal falls back without reloading its reader",
    { skip },
    async (t) => {
        const folder = join(root, "poster");
        const file = (name: string) => join(folder, name);
        const read = (name: string) => readFileSync(file(name));

        const build = (option: string, status = 0) => {
            const result = spawnSync(
                process.execPath,
                [join(repo, "bin/pi-pocket.js"), "plugin", "build", folder, option],
                { encoding: "utf8", timeout: 30000 },
            );

            assert.ifError(result.error);
            assert.equal(result.status, status, result.stdout + result.stderr);
        };

        cpSync(join(repo, "docs/extensions/npm/poster"), folder, { recursive: true });
        mkdirSync(file("node_modules/@silvia-odwyer"), { recursive: true });

        for (const pkg of [
            "esbuild",
            "@silvia-odwyer/photon",
            "get-east-asian-width",
            "marked",
            "isexe",
        ]) {
            symlinkSync(
                realpathSync(pkg === "esbuild" ? esbuild : join(repo, "node_modules", pkg)),
                file("node_modules/" + pkg),
                "junction",
            );
        }

        const manifest = JSON.parse(read("package.json").toString());

        for (const dep of ["marked", "isexe"]) {
            manifest.piPocket.bundled[dep] = JSON.parse(
                read(`node_modules/${dep}/package.json`).toString(),
            ).version;
        }

        // isexe is a real CommonJS package with literal require('fs') calls in both platform branches.
        writeFileSync(
            file("src/server.ts"),
            read("src/server.ts") +
                `
            import isexe from 'isexe';
            import {resolve} from 'path';
            if (!isexe.sync(resolve(process.execPath), {pathExt: '.EXE'})) throw new Error('Expected a Node executable');
        `,
        );
        writeFileSync(file("package.json"), JSON.stringify(manifest));
        writeFileSync(
            file("src/worker-parse.ts"),
            `import {marked} from 'marked'; self.onmessage = ({data}) => self.postMessage(marked.parse(data));`,
        );
        build("--lock");
        assert.doesNotMatch(read("poster/worker-parse.js").toString(), /from ["']marked["']/);
        const helper = read("poster.mjs");
        const lock = read("pocket-build.lock");

        assert.match(lock.toString(), /get-east-asian-width\/lookup.js/);
        assert.match(lock.toString(), /isexe\/index.js/);
        assert.match(helper.toString(), /["']node:fs["']/);
        assert.match(helper.toString(), /["']node:path["']/);
        writeFileSync(file("pocket-build.lock"), "{}");
        writeFileSync(
            file("src/server.ts"),
            read("src/server.ts") + "\nexport const edited = true;",
        );
        build("--locked", 1);
        assert.deepEqual(
            read("poster.mjs"),
            helper,
            "reject lock drift before replacing the server helper",
        );
        writeFileSync(file("pocket-build.lock"), lock);
        build("--locked");
        assert.notDeepEqual(read("poster.mjs"), helper);
        const files = Object.fromEntries(
            [
                "package.json",
                "contract.d.ts",
                "poster.ts",
                "poster.mjs",
                ...readdirSync(file("poster")).map((name) => `poster/${name}`),
            ].map((name) => [name, read(name)]),
        );
        const app = await openApp(scriptedModel());
        const user = owner(app);

        t.after(() => app.close());

        const publish = (bytes: Buffer) => {
            const { name, version, piPocket } = manifest;
            const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
            const tarball = `https://registry.npmjs.org/${name}/-/poster-${version}.tgz`;

            app.gallery.fetch = async (url) =>
                new Response(
                    url === tarball
                        ? new Uint8Array(bytes)
                        : JSON.stringify({ name, version, piPocket, dist: { integrity, tarball } }),
                );
        };

        const preview = () => prepareNpm(app, "install", "@example/poster");

        const setup = read("poster.ts").toString();
        const declare = (options: string) =>
            setup.replace(
                'web.client("poster", { access: "owner" });',
                `web.client("poster", ${options});`,
            );

        publish(tar({ ...files, "poster.ts": declare("{ transcript: true, editor: true }") }));
        assert.match((await preview()).preview.summary, /transcript history[\s\S]*unsent drafts/);

        for (const [code, problem] of [
            [declare("{ ...{ transcript: true } }"), /access outside its preview/],
            [
                setup.replace(
                    'web.client("poster", { access: "owner" });',
                    `if (false) web.client("poster"); const client = web.client; client("poster.mjs");`,
                ),
                /not a browser module/,
            ],
        ] as const) {
            publish(tar({ ...files, "poster.ts": code }));
            const hidden = await preview();

            await assert.rejects(applyNpm(app, user, hidden, hidden.preview.digest), problem);
        }

        publish(tar(files));
        const reviewed = await preview();

        assert.match(
            reviewed.preview.summary,
            /Server ESM bundle[\s\S]*web workers[\s\S]*get-east-asian-width/,
        );
        publish(tar({ ...files, "poster.mjs": helper }));
        await assert.rejects(
            applyNpm(app, user, await preview(), reviewed.preview.digest),
            /Review a new preview/,
        );
        await applyNpm(app, user, reviewed, reviewed.preview.digest);

        const folderOf = (name: string) => join(app.dataDir, "extensions", name);
        const measure = () => (app.webs.serviceOf("reader") as { measure(): number }).measure();

        writeFileSync(
            folderOf("reader.ts"),
            `export default (_,web)=>web.provide({measure:()=>web.use('cap:poster-width')?.columns('東京') ?? 0});`,
        );
        writeFileSync(
            folderOf("alternative.ts"),
            `export default (_,web)=>web.provide({columns:s=>[...s].length},{capability:'poster-width'});`,
        );
        await app.setExtensionEnabled(user, "reader.ts", true);
        await app.setExtensionEnabled(user, "alternative.ts", true);
        const revision = app.loader.runningVersion("reader.ts");

        assert.equal(measure(), 4);
        const removal = await prepareNpm(app, "remove", "@example/poster");

        await applyNpm(app, user, removal, removal.preview.digest);
        assert.ok(!existsSync(folderOf("poster.mjs")) && !existsSync(folderOf("poster.npm.json")));
        assert.equal(measure(), 2);
        await app.setExtensionEnabled(user, "alternative.ts", false);
        assert.equal(measure(), 0);
        assert.equal(app.loader.runningVersion("reader.ts"), revision);
    },
);
