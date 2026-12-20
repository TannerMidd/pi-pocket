import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function help(version: string) {
    return spawnSync(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
             await import("./bin/pi-pocket.js");`,
            "--",
            "pi-pocket",
            "--help",
        ],
        { cwd: new URL("../", import.meta.url), encoding: "utf8" },
    );
}

test("the launcher warns below each Node security floor without raising the minimum", () => {
    const unsupported = help("22.18.0");

    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /needs Node.js 22.19/);

    for (const [older, fixed] of [
        ["22.19.0", "22.24.0"],
        ["22.23.4", "22.24.0"],
        ["24.23.1", "24.24.0"],
        ["26.15.0", "26.15.1"],
    ] as const) {
        const result = help(older);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(
            result.stderr.includes(
                `Node.js ${older} lacks security fixes: update to ${fixed} or newer.`,
            ),
        );
    }

    for (const version of ["22.24.0", "24.24.0", "26.15.1", "26.16.0"]) {
        const result = help(version);

        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stderr, /lacks security fixes/);
    }
});

test("the desktop installers pin the same patched Node release and its official archive checksums", () => {
    const mac = readFileSync(new URL("../packaging/macos/build.sh", import.meta.url), "utf8");
    const win = readFileSync(new URL("../packaging/windows/build.ps1", import.meta.url), "utf8");

    // https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
    assert.ok(mac.includes('NODE_VERSION="26.15.1"'));
    assert.ok(
        mac.includes(
            'NODE_SHA256_ARM64="6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20"',
        ),
    );
    assert.ok(
        mac.includes(
            'NODE_SHA256_X64="ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9"',
        ),
    );
    assert.ok(win.includes('$NodeVersion = "26.15.1"'));
    assert.ok(
        win.includes(
            '$NodeSha256 = "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"',
        ),
    );
});
