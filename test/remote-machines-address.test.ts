import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../src/server/errors.ts";
import {
    displayPath,
    formatAddress,
    MAX_REMOTE_PATH_LENGTH,
    parseAddress,
    RemoteAddressError,
} from "../src/server/extensions/remote-machines/address.ts";

delete process.env.SSH_AUTH_SOCK;

test("rule 9: parseAddress rejects malformed, uppercase, raw-host, empty-path, control-char, and oversized addresses with status 400", () => {
    const rejected: string[] = [
        "ssh://evil.example/x",
        "ssh://-oProxyCommand=x/y",
        "ssh://a b/x",
        "ssh://user@host/x",
        "ssh://dev:22/x",
        "SSH://dev/x",
        "ssh://dev",
        "ssh://dev/",
        "ssh://Dev/x",
        "ssh://dev/srv/a\nb",
        "ssh://dev/srv/a\rb",
        "ssh://dev/srv/a\x00b",
        "ssh://dev/srv/a\u2028b",
        "ssh://dev%h/x",
        "ssh://-dev/x",
        `ssh://${"a".repeat(33)}/x`,
        "http://dev/x",
        "/local/path",
        "",
        `ssh://dev/${"a".repeat(MAX_REMOTE_PATH_LENGTH)}`,
    ];

    for (const bad of rejected) {
        assert.throws(
            () => parseAddress(bad),
            (error: unknown) =>
                error instanceof RemoteAddressError &&
                error instanceof HttpError &&
                error.status === 400,
            `parseAddress must reject ${JSON.stringify(bad)} with status 400`,
        );
    }

    // Exactly MAX_REMOTE_PATH_LENGTH (leading `/` + 4095 chars = 4096) is accepted.
    const maxPosix = `ssh://dev/${"a".repeat(MAX_REMOTE_PATH_LENGTH - 1)}`;
    const parsedMax = parseAddress(maxPosix);

    assert.equal(parsedMax.id, "dev");
    assert.equal(parsedMax.path.length, MAX_REMOTE_PATH_LENGTH);
});

test("parseAddress keeps paths verbatim without percent decoding", () => {
    const parsed = parseAddress("ssh://dev/srv/my%20app/%2e%2e/#1?x=2");

    assert.deepEqual(parsed, {
        id: "dev",
        path: "/srv/my%20app/%2e%2e/#1?x=2",
    });
});

test("formatAddress, parseAddress, and displayPath round-trip POSIX, root, and Windows paths", () => {
    assert.equal(formatAddress("dev", "/srv/app"), "ssh://dev/srv/app");
    assert.deepEqual(parseAddress("ssh://dev/srv/app"), { id: "dev", path: "/srv/app" });
    assert.equal(displayPath("/srv/app", "linux"), "/srv/app");
    assert.equal(displayPath("/srv/app", "darwin"), "/srv/app");
    assert.equal(displayPath("/srv/app"), "/srv/app");

    // Spaces, `#`, and `?` stay verbatim across round trip.
    const special = "/srv/my app/#1?x";
    const specialAddr = formatAddress("dev-1", special);

    assert.equal(specialAddr, "ssh://dev-1/srv/my app/#1?x");
    assert.deepEqual(parseAddress(specialAddr), { id: "dev-1", path: special });
    assert.equal(displayPath(parseAddress(specialAddr).path, "linux"), special);

    // POSIX root `/` round-trips without colliding with empty-path `ssh://dev/`.
    const rootAddr = formatAddress("dev", "/");

    assert.equal(rootAddr, "ssh://dev//");
    assert.deepEqual(parseAddress(rootAddr), { id: "dev", path: "/" });
    assert.equal(displayPath(parseAddress(rootAddr).path, "linux"), "/");

    // Windows drive path uses `/` in canonical URI and `\` in displayPath.
    const winAddr = formatAddress("win", "C:\\repo");

    assert.equal(winAddr, "ssh://win/C:/repo");
    assert.deepEqual(parseAddress(winAddr), { id: "win", path: "C:/repo" });
    assert.equal(displayPath(parseAddress(winAddr).path, "win32"), "C:\\repo");
    assert.equal(displayPath(parseAddress(winAddr).path, "windows"), "C:\\repo");

    const winNested = formatAddress("win", "D:\\src\\my app");

    assert.equal(winNested, "ssh://win/D:/src/my app");
    assert.deepEqual(parseAddress(winNested), { id: "win", path: "D:/src/my app" });
    assert.equal(displayPath(parseAddress(winNested).path, "win32"), "D:\\src\\my app");
});

test("formatAddress rejects invalid ids, relative paths, control chars, and oversized paths with 400", () => {
    for (const [id, remotePath] of [
        ["Dev", "/srv/app"],
        ["-dev", "/srv/app"],
        ["dev", ""],
        ["dev", "relative/path"],
        ["dev", "C:relative"],
        ["dev", "/srv/a\nb"],
        ["dev", `/${"x".repeat(MAX_REMOTE_PATH_LENGTH)}`],
    ] as const) {
        assert.throws(
            () => formatAddress(id, remotePath),
            (error: unknown) => error instanceof RemoteAddressError && error.status === 400,
            `formatAddress(${JSON.stringify(id)}, ${JSON.stringify(remotePath)}) should fail with 400`,
        );
    }
});
