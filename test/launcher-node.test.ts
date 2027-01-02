import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
        ["24.23.1", "24.24.0"],
        ["26.15.0", "26.15.1"],
    ] as const) {
        const result = help(older);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stderr.includes(older) && result.stderr.includes(fixed));
    }

    for (const version of ["22.24.0", "24.24.0", "26.15.1"]) {
        const result = help(version);

        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stderr, /lacks security fixes/);
    }
});
