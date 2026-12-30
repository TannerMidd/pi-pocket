// Offline discovery with a supplied snapshot. The snapshot can contain arbitrary text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { builtInStatus } from "../src/server/dropin-status.ts";

const command = fileURLToPath(new URL("../docs/extensions/discover.mjs", import.meta.url));
const packageVersion = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const file = "session-tags.ts";
const revision = "b".repeat(32);
const triedAt = "2026-09-01T00:00:01.000Z";
const reportedAt = "2026-09-01T00:00:02.000Z";
const privateText = "must-not-appear";
const running = { state: "loaded", triedAt, edit: "running", revision };
const browser = { state: "loaded", reportedAt, revision };

function discover(input: string | object, query = "Edit tags") {
    const output = execFileSync(process.execPath, [command, "--status", query], {
        input: typeof input === "string" ? input : JSON.stringify({ packageVersion, ...input }),
        encoding: "utf8",
    });

    assert.ok(!output.includes(privateText));

    return JSON.parse(output).liveState;
}

test("only matching evidence from this version counts; text cannot introduce a target or a grant", () => {
    const builtIns = { [file]: { ...running, browser } };

    assert.equal(discover(`{${privateText}`), "unknown");
    assert.equal(discover({ packageVersion: "another", builtIns }), "unknown");
    assert.equal(discover({ builtIns: {}, extensions: builtIns }), "unknown");
    assert.equal(discover({ builtIns }, "screen:core:sheet:trust"), "unknown");
    assert.deepEqual(discover({ builtIns }), {
        modules: {
            [file]: {
                server: "loaded",
                triedAt,
                edit: "running",
                revision,
                browser: "loaded",
                reportedAt,
            },
        },
        registered: "unknown",
        selected: "unknown",
        drawn: "unknown",
    });
});

test("a held edit, a trial and a stale report never confirm the new browser code", () => {
    const report = (row: object) =>
        discover({ builtIns: { [file]: { ...running, browser, ...row } } }).modules[file];

    assert.deepEqual(report({ edit: "held" }), {
        server: "loaded",
        triedAt,
        edit: "held",
        browser: "unknown",
    });
    assert.equal(report({ trial: true }).browser, "unknown");
    assert.equal(report({ browser: { ...browser, revision: "a".repeat(32) } }).browser, "unknown");
    assert.deepEqual(report({ edit: "failed" }), {
        server: "loaded",
        triedAt,
        edit: "failed",
        revision,
        browser: "loaded",
        reportedAt,
    });
});

test("no built-in error, edit summary, path or client-supplied part enters the status file", () => {
    const row = builtInStatus(
        {
            state: "kept",
            triedAt,
            error: privateText,
            browser: {
                state: "failed",
                reportedAt,
                failures: [
                    { problem: "view", part: privateText, message: privateText, at: privateText },
                ],
            },
        },
        { state: "running", revision, files: [privateText], summary: privateText, undo: true },
        revision,
    );

    assert.ok(!JSON.stringify(row).includes(privateText));
    assert.deepEqual(row.browser, { revision, state: "failed", reportedAt, viewFailed: true });
    assert.deepEqual(discover({ builtIns: { [file]: row } }).modules[file], {
        server: "kept",
        triedAt,
        edit: "running",
        revision,
        browser: "failed",
        reportedAt,
        viewFailed: true,
    });
});

test("a drop-in needs its exact file; a view failure is evidence only of a failure", () => {
    const extensions = {
        "desk.ts": {
            state: "loaded",
            triedAt,
            error: privateText,
            browser: {
                state: "failed",
                reportedAt,
                failures: [{ problem: "view", message: privateText, part: privateText }],
            },
        },
        [privateText]: { state: "off" },
    };

    assert.equal(discover({ extensions }, "desk"), "unknown");
    assert.deepEqual(discover({ extensions }, "desk.ts").modules, {
        "desk.ts": { server: "loaded", triedAt, browser: "failed", reportedAt, viewFailed: true },
    });
});
