// M3 slice 1: explicit Ed25519 identity storage (confinement, private modes, no-follow,
// non-replacing creation), fingerprints, endpoint DNS normalization, route/header hygiene,
// and untrusted text checks (rules 34, 37, 43, 52).
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { inspect } from "node:util";
import {
    assertNoForbiddenPeerHeaders,
    assertNoTransportDowngrade,
    createPeerIdentity,
    detectTlsTerminatingTunnel,
    ensurePeerIdentity,
    fingerprintsEqual,
    formatFingerprintDisplay,
    generateEphemeralPeerIdentity,
    loadPeerIdentity,
    MAX_URL_LENGTH,
    normalizePeerEndpoint,
    normalizePeerRoute,
    parsePeerRequestTarget,
    peerIdFromPublicKey,
    peerIdentityPath,
    PeerProtocolError,
    validatePeerDisplayName,
    validatePeerModelId,
    verifyEd25519Signature,
} from "../src/server/peers/index.ts";

const POSIX = process.platform !== "win32";
const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-peer-s1-"));

    tempDirs.push(dir);

    return dir;
}

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("peer identity and private storage (rules 34 and 52)", () => {
    test("loadPeerIdentity never creates directories or keys when absent", () => {
        const dataDir = makeTempDir();
        const missingDir = join(dataDir, "not-created-yet");

        assert.equal(loadPeerIdentity(dataDir), undefined);
        assert.equal(loadPeerIdentity(missingDir), undefined);
        assert.equal(existsSync(join(dataDir, "x.pocket-peers")), false);
        assert.equal(existsSync(missingDir), false);
    });

    test("createPeerIdentity writes 0700 dir / 0600 file, preserves first identity, and reloads identically", () => {
        const dataDir = makeTempDir();
        const fakeClock = { now: () => 1_700_000_000_000 };
        const created = createPeerIdentity(dataDir, { clock: fakeClock });
        const identityFile = peerIdentityPath(dataDir);

        assert.equal(existsSync(identityFile), true);

        const initialStat = statSync(identityFile);
        const initialBytes = readFileSync(identityFile);

        if (POSIX) {
            assert.equal(statSync(join(dataDir, "x.pocket-peers")).mode & 0o777, 0o700);
            assert.equal(initialStat.mode & 0o777, 0o600);
        }

        // Self-certifying id and fingerprint
        assert.equal(created.id, peerIdFromPublicKey(created.publicKey));
        assert.equal(created.fingerprint, `sha256:${created.id}`);
        assert.equal(fingerprintsEqual(created.fingerprint, `sha256:${created.id}`), true);
        assert.equal(formatFingerprintDisplay(created.fingerprint).split(" ").length, 16);

        // Reload matches and signs compatibly
        const reloaded = loadPeerIdentity(dataDir);

        assert.ok(reloaded !== undefined);
        assert.equal(reloaded.id, created.id);
        assert.equal(reloaded.publicKey, created.publicKey);

        const msg = Buffer.from("hello-peer", "utf8");
        const sig = reloaded.sign(msg);

        assert.equal(verifyEd25519Signature(created.publicKey, msg, sig), true);
        assert.equal(
            verifyEd25519Signature(created.publicKey, Buffer.from("tampered"), sig),
            false,
        );

        // Non-replacing creation refuses overwrite and preserves original inode + bytes untouched
        assert.throws(
            () => createPeerIdentity(dataDir),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "IDENTITY_ALREADY_EXISTS",
        );
        assert.equal(statSync(identityFile).ino, initialStat.ino);
        assert.deepEqual(readFileSync(identityFile), initialBytes);

        // ensurePeerIdentity returns existing key without rotating
        assert.equal(ensurePeerIdentity(dataDir).id, created.id);
    });

    test("identity object never leaks private key via Object.keys, JSON.stringify, or util.inspect", () => {
        const dataDir = makeTempDir();
        const identity = createPeerIdentity(dataDir);
        const stored = JSON.parse(readFileSync(peerIdentityPath(dataDir), "utf8")) as {
            privateKeyPkcs8: string;
        };

        assert.equal(JSON.stringify(identity).includes(stored.privateKeyPkcs8), false);
        assert.equal(
            inspect(identity, { depth: 5, showHidden: true }).includes(stored.privateKeyPkcs8),
            false,
        );
        assert.equal(Object.keys(identity).includes("privateKeyPkcs8"), false);
    });

    test("enforces directory confinement, symlink rejection, and never alters outside permissions", () => {
        // Symlinked x.pocket-peers pointing to an outside directory must fail closed without chmodding it
        const dataDir = makeTempDir();
        const outsideDir = makeTempDir();

        if (POSIX) {
            chmodSync(outsideDir, 0o755);
        }

        symlinkSync(outsideDir, join(dataDir, "x.pocket-peers"));

        assert.throws(
            () => loadPeerIdentity(dataDir),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );
        assert.throws(
            () => createPeerIdentity(dataDir),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );

        if (POSIX) {
            // Outside directory mode MUST remain 0755 (never chmodded through the symlink)
            assert.equal(statSync(outsideDir).mode & 0o777, 0o755);
        }

        assert.equal(existsSync(join(outsideDir, "identity.json")), false);

        // Symlinked dataDir itself fails closed without modifying target
        const symlinkParent = makeTempDir();
        const linkedDataDir = join(symlinkParent, "data-link");

        symlinkSync(outsideDir, linkedDataDir);
        assert.throws(
            () => createPeerIdentity(linkedDataDir),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );

        // Dangling symlink at identity.json fails closed and never creates the target file
        const dirDangling = makeTempDir();
        const outsideTarget = join(outsideDir, "should-not-be-created.json");

        mkdirSync(join(dirDangling, "x.pocket-peers"), { mode: 0o700 });
        symlinkSync(outsideTarget, peerIdentityPath(dirDangling));
        assert.throws(
            () => createPeerIdentity(dirDangling),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );
        assert.equal(existsSync(outsideTarget), false);
    });

    test("fails closed on insecure POSIX modes, damaged JSON, key mismatch, oversized file, or file symlink", () => {
        // Insecure file mode (0644) and directory mode (0755) fail closed on POSIX
        if (POSIX) {
            const dirPerm = makeTempDir();

            createPeerIdentity(dirPerm);
            chmodSync(peerIdentityPath(dirPerm), 0o644);
            assert.throws(
                () => loadPeerIdentity(dirPerm),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
            );
            assert.throws(
                () => ensurePeerIdentity(dirPerm),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
            );

            // Restore file mode, widen directory mode to 0755 -> must also fail closed without chmodding
            chmodSync(peerIdentityPath(dirPerm), 0o600);
            chmodSync(join(dirPerm, "x.pocket-peers"), 0o755);
            assert.throws(
                () => loadPeerIdentity(dirPerm),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
            );
            assert.equal(statSync(join(dirPerm, "x.pocket-peers")).mode & 0o777, 0o755);
        }

        // Damaged JSON
        const dir1 = makeTempDir();

        mkdirSync(join(dir1, "x.pocket-peers"), { mode: 0o700 });
        writeFileSync(peerIdentityPath(dir1), "{not-json", { mode: 0o600 });
        assert.throws(
            () => loadPeerIdentity(dir1),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );
        assert.throws(
            () => ensurePeerIdentity(dir1),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );

        // Mismatched public/private keypair
        const dir2 = makeTempDir();

        createPeerIdentity(dir2);
        const raw = JSON.parse(readFileSync(peerIdentityPath(dir2), "utf8")) as Record<
            string,
            unknown
        >;
        const other = generateEphemeralPeerIdentity();

        raw.id = other.id;
        raw.publicKey = other.publicKey;
        writeFileSync(peerIdentityPath(dir2), JSON.stringify(raw), { mode: 0o600 });
        assert.throws(
            () => loadPeerIdentity(dir2),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );

        // Symlinked identity.json refused
        const dir3 = makeTempDir();
        const dir3Real = makeTempDir();

        createPeerIdentity(dir3Real);
        mkdirSync(join(dir3, "x.pocket-peers"), { mode: 0o700 });
        symlinkSync(peerIdentityPath(dir3Real), peerIdentityPath(dir3));
        assert.throws(
            () => loadPeerIdentity(dir3),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );

        // Oversized file refused
        const dir4 = makeTempDir();

        mkdirSync(join(dir4, "x.pocket-peers"), { mode: 0o700 });
        writeFileSync(peerIdentityPath(dir4), "x".repeat(16_384), { mode: 0o600 });
        assert.throws(
            () => loadPeerIdentity(dir4),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "IDENTITY_DAMAGED",
        );
    });
});

describe("peer endpoint normalization and transport policy (rule 37)", () => {
    test("normalizes DNS case and trailing FQDN dot before loopback and tunnel consent checks", () => {
        const https = normalizePeerEndpoint("  https://Peer.Example.COM.:8443/  ");

        assert.equal(https.origin, "https://peer.example.com:8443");
        assert.equal(https.hostname, "peer.example.com");
        assert.equal(https.isLoopback, false);

        for (const loopback of [
            "http://localhost:3131",
            "http://LOCALHOST.:3131/",
            "http://127.0.0.1:3131/",
            "http://127.42.0.1:9000",
            "http://[::1]:3131",
        ]) {
            const parsed = normalizePeerEndpoint(loopback);

            assert.equal(parsed.protocol, "http:");
            assert.equal(parsed.isLoopback, true);
        }

        // Trailing-dot and uppercase tunnel host MUST NOT bypass TLS-terminating tunnel opt-in
        assert.equal(
            detectTlsTerminatingTunnel("BRIGHT-FOX.trycloudflare.com."),
            "Cloudflare quick tunnel",
        );
        assert.throws(
            () => normalizePeerEndpoint("https://BRIGHT-FOX.trycloudflare.com./"),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "TLS_TUNNEL_OPT_IN_REQUIRED",
        );

        const optedIn = normalizePeerEndpoint("https://BRIGHT-FOX.trycloudflare.com./", {
            allowTlsTerminatingTunnel: true,
        });

        assert.equal(optedIn.origin, "https://bright-fox.trycloudflare.com");
        assert.equal(optedIn.tlsTerminatingTunnel, "Cloudflare quick tunnel");

        // Loopback http can also be explicitly disabled
        assert.throws(
            () => normalizePeerEndpoint("http://127.0.0.1:3131", { allowLoopbackHttp: false }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "HTTP_FORBIDDEN",
        );
    });

    test("refuses plain http for non-loopback including tailnet/CGNAT and IPv4-mapped IPv6 (OPEN-10)", () => {
        for (const bad of [
            "http://peer.example.com",
            "http://100.64.0.1:3131",
            "http://100.100.100.100:3131",
            "http://192.168.1.50:3131",
            "http://10.0.0.5:3131",
            "http://0.0.0.0:3131",
            "http://[::ffff:127.0.0.1]:3131",
            "http://macbook.tailnet.ts.net",
        ]) {
            assert.throws(
                () => normalizePeerEndpoint(bad),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "HTTP_FORBIDDEN",
                `Expected HTTP_FORBIDDEN for ${bad}`,
            );
        }
    });

    test("rejects credentials, query strings, fragments, subpaths, bad schemes, repeated dots, and downgrade", () => {
        for (const url of [
            "https://user:pass@peer.example.com",
            "https://token@peer.example.com",
            "https://@peer.example.com",
        ]) {
            assert.throws(
                () => normalizePeerEndpoint(url),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
            );
        }

        for (const url of [
            "ws://localhost:3131",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://peer.example.com?token=abc",
            "https://peer.example.com/#frag",
            "https://peer.example.com/subpath",
            "https://peer.example.com//",
            "https://peer.example.com..",
            "https://peer.example.com\\foo",
            "https://peer.example.com/\u202e",
            `https://${"a".repeat(MAX_URL_LENGTH)}.example.com`,
        ]) {
            assert.throws(
                () => normalizePeerEndpoint(url),
                (err: unknown) => err instanceof PeerProtocolError,
                `Expected failure for ${url}`,
            );
        }

        const initial = normalizePeerEndpoint("https://peer.example.com");
        const loopbackHttp = normalizePeerEndpoint("http://127.0.0.1:3131");

        assert.throws(
            () => assertNoTransportDowngrade(initial, loopbackHttp),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "DOWNGRADE_FORBIDDEN",
        );
        assert.throws(
            () => normalizePeerEndpoint("http://127.0.0.1:3131", { previousEndpoint: initial }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "DOWNGRADE_FORBIDDEN",
        );
    });
});

describe("canonical route, header hygiene, and text validation", () => {
    test("validates /peer/v1/* routes, sorts query canonically, and rejects traversal or credentials", () => {
        const route = parsePeerRequestTarget(
            "GET",
            "/peer/v1/sessions/42/entries?limit=50&after=10",
        );

        assert.deepEqual(route, {
            method: "GET",
            path: "/peer/v1/sessions/42/entries",
            query: "after=10&limit=50",
        });

        for (const [method, target] of [
            ["DELETE", "/peer/v1/sessions"],
            ["GET", "/api/sessions"],
            ["GET", "/peer/v1/"],
            ["GET", "/peer/v1/sessions/"],
            ["GET", "/peer/v1/sessions/../settings"],
            ["GET", "/peer/v1/sessions/%2e%2e/settings"],
            ["GET", "/peer/v1/sessions/a%2fb"],
            ["GET", "/peer/v1/sessions//entries"],
            ["GET", "/peer/v1/sessions#frag"],
            ["GET", "/peer/v1/sessions?token=secret"],
            ["GET", "/peer/v1/sessions?owner_token=secret"],
            ["GET", "/peer/v1/sessions?cookie=abc"],
        ] as const) {
            assert.throws(
                () => parsePeerRequestTarget(method, target),
                (err: unknown) => err instanceof PeerProtocolError,
                `Expected failure for ${method} ${target}`,
            );
        }

        assert.throws(
            () => normalizePeerRoute("GET", "/peer/v1/sessions", "?after=1"),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_ROUTE",
        );
    });

    test("rejects credential-bearing headers case-insensitively (rule 34)", () => {
        for (const headerName of [
            "Authorization",
            "cookie",
            "Set-Cookie",
            "X-API-Key",
            "X-Owner-Token",
            "Proxy-Authorization",
        ]) {
            assert.throws(
                () => assertNoForbiddenPeerHeaders({ [headerName]: "anything" }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
            );
        }

        assert.doesNotThrow(() =>
            assertNoForbiddenPeerHeaders({
                "content-type": "application/json",
                "x-peer-version": "1",
            }),
        );
    });

    test("rejects invisible, direction, control, and multiline characters in names and model ids (rule 43)", () => {
        assert.equal(validatePeerDisplayName("  MacBook Pro  "), "MacBook Pro");
        assert.equal(
            validatePeerModelId("anthropic/claude-sonnet-4-5"),
            "anthropic/claude-sonnet-4-5",
        );

        for (const badName of [
            "",
            "   ",
            "line1\nline2",
            "rtl\u202eoverride",
            "zero\u200bwidth",
            "bom\ufeffname",
            "a".repeat(61),
        ]) {
            assert.throws(
                () => validatePeerDisplayName(badName),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
        }

        for (const badModel of [
            "no-slash",
            "/missing-provider",
            "provider/",
            "a/b c",
            "a/b\u200b",
        ]) {
            assert.throws(
                () => validatePeerModelId(badModel),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
        }
    });
});
