import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { tar } from "./npm-tar.ts";

type Place = {
    compareVersions: (a: string, b: string) => number;
    versionIn: (prefix: string) => string | undefined;
    placeApp: (here: string, version: string, log: (line: string) => void) => number;
};
type Bundle = {
    checkApp: (prefix: string, version: string, platform?: string) => string[];
    untar: (tgz: Buffer) => Map<string, { bytes: Buffer; mode: number }>;
};

const place = (await import(
    new URL("../packaging/macos/place-app.mjs", import.meta.url).href
)) as Place;
const bundle = (await import(
    new URL("../packaging/bundle-app.mjs", import.meta.url).href
)) as Bundle;
const root = mkdtempSync(join(realpathSync(tmpdir()), "pp-packaging-"));

after(() => rmSync(root, { recursive: true, force: true }));

function prefix(path: string, version: string, packages: Record<string, object> = {}) {
    const folder = join(path, "lib", "node_modules", "pi-pocket");

    mkdirSync(join(folder, "bin"), { recursive: true });
    mkdirSync(join(path, "bin"), { recursive: true });
    writeFileSync(join(folder, "bin", "pi-pocket.js"), "");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "pi-pocket", version }));
    writeFileSync(
        join(folder, "npm-shrinkwrap.json"),
        JSON.stringify({ packages: { "": { version }, ...packages } }),
    );
    symlinkSync("../lib/node_modules/pi-pocket/bin/pi-pocket.js", join(path, "bin", "pi-pocket"));

    return path;
}

test("versions sort as SemVer, with a pre-release before its release", () => {
    assert.equal(place.compareVersions("0.30.0-beta.2", "0.30.0-beta.10"), -1);
    assert.equal(place.compareVersions("0.30.0", "0.30.0-beta.10"), 1);
    assert.equal(place.compareVersions("0.30.0", "0.30.0"), 0);
});

test("the macOS install puts the bundled package in place of an older one, and keeps a newer one", () => {
    const here = join(root, "place");

    prefix(join(here, "app"), "0.30.0-beta.1");
    prefix(join(here, "app.new"), "0.30.0-beta.3");
    assert.equal(
        place.placeApp(here, "0.30.0-beta.3", () => {}),
        0,
    );
    assert.equal(place.versionIn(join(here, "app")), "0.30.0-beta.3");
    assert.ok(!existsSync(join(here, "app.new")) && !existsSync(join(here, "app.old")));

    prefix(join(here, "app.new"), "0.30.0-beta.3");
    writeFileSync(
        join(here, "app", "lib", "node_modules", "pi-pocket", "package.json"),
        JSON.stringify({ version: "0.31.0" }),
    );
    assert.equal(
        place.placeApp(here, "0.30.0-beta.3", () => {}),
        0,
    );
    assert.equal(place.versionIn(join(here, "app")), "0.31.0");
    assert.ok(!existsSync(join(here, "app.new")));
});

test("the macOS install fails, and leaves no newer-looking package, when the payload has the wrong one", () => {
    const here = join(root, "wrong");

    prefix(join(here, "app"), "0.30.0-beta.1");
    prefix(join(here, "app.new"), "0.30.0-beta.2");
    assert.equal(
        place.placeApp(here, "0.30.0-beta.3", () => {}),
        1,
    );
    assert.equal(place.versionIn(join(here, "app")), "0.30.0-beta.1");
});

test("the build refuses an app folder of another version, without a shrinkwrap, or with a package for one platform", () => {
    const good = prefix(join(root, "good"), "1.2.3", { "node_modules/a": { version: "1.0.0" } });

    assert.deepEqual(bundle.checkApp(good, "1.2.3", "darwin"), []);
    assert.match(bundle.checkApp(good, "1.2.4", "darwin").join("\n"), /1\.2\.3.*1\.2\.4/);

    const native = prefix(join(root, "native"), "1.2.3", {
        "node_modules/@x/darwin-arm64": {
            version: "1.0.0",
            os: ["darwin"],
            cpu: ["arm64"],
            optional: true,
        },
        "node_modules/@x/tool": { version: "1.0.0", os: ["linux"], dev: true },
    });

    const problems = bundle.checkApp(native, "1.2.3", "darwin");

    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /@x\/darwin-arm64/);

    rmSync(join(good, "lib", "node_modules", "pi-pocket", "npm-shrinkwrap.json"));
    assert.match(bundle.checkApp(good, "1.2.3", "darwin").join("\n"), /no npm-shrinkwrap\.json/);
});

test("the app folder brings the pinned esbuild for each kind of machine of its OS, and no other one-platform package", () => {
    const esbuild = (target: string, version = "0.28.2") => ({
        [`node_modules/@esbuild/${target}`]: {
            version,
            os: [target.split("-")[0]],
            cpu: [target.split("-")[1]],
            optional: true,
        },
    });
    const lock = {
        "node_modules/esbuild": { version: "0.28.2", optional: true },
        ...esbuild("darwin-arm64"),
        ...esbuild("darwin-x64"),
        ...esbuild("linux-x64"),
        ...esbuild("win32-x64"),
    };

    const make = (name: string, packages: Record<string, object>, installed: string[]) => {
        const path = prefix(join(root, name), "1.2.3", packages);
        const folder = join(path, "lib", "node_modules", "pi-pocket");

        writeFileSync(
            join(folder, "package.json"),
            JSON.stringify({
                name: "pi-pocket",
                version: "1.2.3",
                optionalDependencies: { esbuild: "0.28.2" },
            }),
        );

        for (const each of ["esbuild", ...installed.map((target) => `@esbuild/${target}`)]) {
            mkdirSync(join(folder, "node_modules", each), { recursive: true });
            writeFileSync(
                join(folder, "node_modules", each, "package.json"),
                JSON.stringify({ name: each, version: "0.28.2" }),
            );
        }

        return path;
    };

    assert.deepEqual(
        bundle.checkApp(
            make("esbuild-mac", lock, ["darwin-arm64", "darwin-x64"]),
            "1.2.3",
            "darwin",
        ),
        [],
    );

    // One kind of Mac only: the other finds no binary.
    assert.match(
        bundle.checkApp(make("esbuild-arm", lock, ["darwin-arm64"]), "1.2.3", "darwin").join("\n"),
        /@esbuild\/darwin-x64 is missing/,
    );

    // A binary for another OS is not for this installer.
    assert.match(
        bundle
            .checkApp(
                make("esbuild-extra", lock, ["darwin-arm64", "darwin-x64", "linux-x64"]),
                "1.2.3",
                "darwin",
            )
            .join("\n"),
        /@esbuild\/linux-x64 is for another platform/,
    );

    // Another version is not the pinned one, even for this OS.
    const other = { ...lock, ...esbuild("darwin-x64", "0.28.1") };

    assert.match(
        bundle
            .checkApp(
                make("esbuild-version", other, ["darwin-arm64", "darwin-x64"]),
                "1.2.3",
                "darwin",
            )
            .join("\n"),
        /@esbuild\/darwin-x64 is for one platform only/,
    );

    // Any other one-platform package is still refused.
    const more = {
        ...lock,
        "node_modules/@x/darwin-arm64": { version: "1.0.0", os: ["darwin"], optional: true },
    };

    assert.match(
        bundle
            .checkApp(make("esbuild-more", more, ["darwin-arm64", "darwin-x64"]), "1.2.3", "darwin")
            .join("\n"),
        /@x\/darwin-arm64 is for one platform only/,
    );
});

test("an esbuild tarball gives its plain files, and one with a link or a path that leaves it is refused", () => {
    const files = bundle.untar(tar({ "package.json": "{}", "bin/esbuild": "binary" }));

    assert.deepEqual(
        [...files].map(([path, { bytes }]) => [path, bytes.toString()]),
        [
            ["package.json", "{}"],
            ["bin/esbuild", "binary"],
        ],
    );
    assert.throws(
        () => bundle.untar(tar({ "bin/esbuild": "/etc/hosts" }, "2")),
        /not a plain file/,
    );
    assert.throws(() => bundle.untar(tar({ "../escape": "x" })), /not a plain file/);
});
