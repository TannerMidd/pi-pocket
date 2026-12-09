/**
 * Independent defensive invariant and end-to-end lifecycle tests for the zero-preconfiguration
 * same-tailnet direct peer transport (`tailnet-pin`).
 *
 * Fixture disclosure:
 * - Controlled disposable fixture: uses isolated loopback `PocketApp` servers (`127.0.0.1:0`),
 *   synthetic `os.networkInterfaces()` tables, controlled MagicDNS resolver doubles, a real
 *   `PeerDirectListenerManager` (`bindHostOverride: "127.0.0.1"`), a real `NodePeerTransport`
 *   (`allowLoopbackPeerPin: true`) speaking genuine TLS 1.3 over loopback sockets (never mocking a
 *   successful probe), ephemeral OpenSSL certificates inside a temp dir, and scripted faux models.
 * - Distinct from physical OS Tailscale acceptance: does NOT touch live OS/Tailscale config, real
 *   Tailscale overlay interfaces, physical Tailscale ACLs, live profiles, or external endpoints.
 */
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    request as httpRequest,
    type IncomingHttpHeaders,
    type Server as HttpServer,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    assertNoTransportDowngrade,
    buildPeerOpenOnMachine,
    buildPeerSelfSignedCertPem,
    ceilingFromPreset,
    createNodePeerTransport,
    createPeerIdentity,
    createPeerTlsServer,
    ED25519_SPKI_PREFIX,
    type ExternalServeDiscoveryOptions,
    formatPeerOperationKey,
    normalizePeerEndpoint,
    PAIRING_STRING_PREFIX,
    parseEd25519PublicKey,
    parsePairingString,
    PEER_DIRECT_LISTENER_FILE,
    PEER_STORAGE_DIR,
    PeerDirectListenerManager,
    type PeerFingerprint,
    PeerProtocolError,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    reviewOutgoingEndpointChange,
    selectLocalTailscaleBindAddress,
    verifyPeerPinnedX509Certificate,
} from "../src/server/peers/index.ts";

const ALLOWED_MODEL = "faux/faux-1";
const SENTINEL_REPLY = "Direct tailnet disposable worker reply.";

interface Deferred<T = void> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function makeDeferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

function makeOpKey(): string {
    return formatPeerOperationKey(Date.now(), randomBytes(8).toString("hex"));
}

function ifaceV4(address: string, internal = false): NetworkInterfaceInfo {
    return {
        address,
        netmask: "255.255.255.255",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/32`,
    };
}

function ifaceV6(address: string, internal = false): NetworkInterfaceInfo {
    return {
        address,
        netmask: "ffff:ffff:ffff::",
        family: "IPv6",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/48`,
        scopeid: 0,
    };
}

interface DisposablePocket {
    readonly dir: string;
    readonly cwd: string;
    readonly base: string;
    readonly port: number;
    readonly app: PocketApp;
    readonly server: HttpServer;
    readonly activeOwnerListeners: () => number;
    close(): Promise<void>;
}

const activePockets = new Set<DisposablePocket>();
const activeServers = new Set<HttpServer | HttpsServer>();
const activeDirectManagers = new Set<PeerDirectListenerManager>();
const extraDirs: string[] = [];

after(async () => {
    for (const manager of [...activeDirectManagers].reverse()) {
        await manager.stop().catch(() => {});
    }

    activeDirectManagers.clear();

    for (const pocket of [...activePockets].reverse()) {
        await pocket.close().catch(() => {});
    }

    activePockets.clear();

    for (const server of [...activeServers].reverse()) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => {
            try {
                server.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }

    activeServers.clear();

    for (const dir of extraDirs.splice(0).reverse()) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

async function startDisposablePocket(
    label: string,
    options: {
        readonly dataDir?: string;
        readonly cwd?: string;
        readonly displayName?: string;
        readonly replyText?: string;
        readonly extra?: Partial<OpenOptions>;
    } = {},
): Promise<DisposablePocket> {
    const dir = options.dataDir ?? mkdtempSync(join(root, `peer-direct-${label}-`));
    const cwd = options.cwd ?? join(dir, "workspace");

    if (options.dataDir === undefined) {
        extraDirs.push(dir);
    }

    mkdirSync(cwd, { recursive: true });

    const model = scriptedModel(() =>
        fauxAssistantMessage([fauxText(options.replyText ?? SENTINEL_REPLY)]),
    );
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName ?? label,
        peerAllowLoopbackPeerPin: true,
        peerExternalServeDiscoveryOptions: {
            networkInterfaces: () => ({}),
        },
        ...options.extra,
    });

    const origOnOwnerChange = app.config.onOwnerChange.bind(app.config);
    let listenerCount = 0;

    app.config.onOwnerChange = (listener) => {
        listenerCount += 1;

        const unsub = origOnOwnerChange(listener);
        let removed = false;

        return () => {
            if (!removed) {
                removed = true;
                listenerCount -= 1;
            }

            unsub();
        };
    };

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createHttpServer((req, res) => {
        handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    let closed = false;
    const pocket: DisposablePocket = {
        dir,
        cwd,
        base: `http://127.0.0.1:${port}`,
        port,
        app,
        server,
        activeOwnerListeners: () => listenerCount,
        async close() {
            if (closed) {
                return;
            }

            closed = true;
            activePockets.delete(pocket);
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => {
                try {
                    server.close(() => resolve());
                } catch {
                    resolve();
                }
            });

            try {
                await app.close();
            } catch {
                // Already closed.
            }
        },
    };

    activePockets.add(pocket);

    return pocket;
}

async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
): Promise<{ readonly status: number; readonly rawText: string; readonly data: T }> {
    const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        "x-pocket": "1",
    };

    if (body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const rawText = await res.text();
    let data: T;

    try {
        data = JSON.parse(rawText) as T;
    } catch {
        data = {} as T;
    }

    return { status: res.status, rawText, data };
}

/** Perform a direct TLS 1.3 HTTP request to a peer direct listener, verifying the pinned Ed25519 cert. */
async function pinnedDirectRawRequest(
    port: number,
    expectedFingerprint: PeerFingerprint,
    path: string,
): Promise<{
    readonly status: number;
    readonly headers: IncomingHttpHeaders;
    readonly body: string;
    readonly tlsProtocol: string | null;
}> {
    const socket = await new Promise<ReturnType<typeof tlsConnect>>((resolve, reject) => {
        const sock = tlsConnect({
            host: "127.0.0.1",
            port,
            rejectUnauthorized: false,
            minVersion: "TLSv1.3",
        });

        sock.once("error", reject);
        sock.once("secureConnect", () => {
            const check = verifyPeerPinnedX509Certificate(
                sock.getPeerX509Certificate(),
                expectedFingerprint,
                Date.now(),
            );

            if (!check.ok) {
                sock.destroy();
                reject(new Error(`Pinned cert check failed: ${check.reason}`));

                return;
            }

            resolve(sock);
        });
    });

    const tlsProtocol = socket.getProtocol();

    return await new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method: "GET",
                path,
                createConnection: () => socket,
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString("utf8"),
                        tlsProtocol,
                    });
                });
                res.on("error", reject);
            },
        );

        req.once("error", reject);
        req.end();
    });
}

function generateEcdsaP256SelfSignedCertPem(label: string): string {
    const dir = mkdtempSync(join(root, `peer-ecdsa-${label}-`));

    extraDirs.push(dir);

    const keyPath = join(dir, "ecdsa.key.pem");
    const certPath = join(dir, "ecdsa.cert.pem");

    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "1",
            "-subj",
            "/CN=non-ed25519-test",
        ],
        { stdio: "ignore" },
    );

    return readFileSync(certPath, "utf8");
}

function createEphemeralCaAndLeaf(
    label: string,
    sanDns: string,
): { readonly caCertPem: Buffer; readonly leafKeyPem: Buffer; readonly leafCertPem: Buffer } {
    const dir = mkdtempSync(join(root, `peer-ca-${label}-`));

    extraDirs.push(dir);

    const caKeyPath = join(dir, "ca.key.pem");
    const caCertPath = join(dir, "ca.cert.pem");
    const leafKeyPath = join(dir, "leaf.key.pem");
    const leafCsrPath = join(dir, "leaf.csr.pem");
    const leafCertPath = join(dir, "leaf.cert.pem");
    const leafExtPath = join(dir, "leaf.ext");

    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            caKeyPath,
            "-out",
            caCertPath,
            "-days",
            "1",
            "-subj",
            "/CN=Pi Pocket Direct Test CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
        ],
        { stdio: "ignore" },
    );

    execFileSync(
        "openssl",
        [
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            leafKeyPath,
            "-out",
            leafCsrPath,
            "-subj",
            `/CN=${sanDns}`,
        ],
        { stdio: "ignore" },
    );

    writeFileSync(
        leafExtPath,
        [
            "basicConstraints=CA:FALSE",
            "keyUsage=digitalSignature,keyEncipherment",
            "extendedKeyUsage=serverAuth",
            `subjectAltName=DNS:${sanDns}`,
        ].join("\n") + "\n",
    );

    execFileSync(
        "openssl",
        [
            "x509",
            "-req",
            "-in",
            leafCsrPath,
            "-CA",
            caCertPath,
            "-CAkey",
            caKeyPath,
            "-CAcreateserial",
            "-out",
            leafCertPath,
            "-days",
            "1",
            "-extfile",
            leafExtPath,
        ],
        { stdio: "ignore" },
    );

    return {
        caCertPem: readFileSync(caCertPath),
        leafKeyPem: readFileSync(leafKeyPath),
        leafCertPem: readFileSync(leafCertPath),
    };
}

describe("peer-tls-cert: RFC 8410 Ed25519 self-signed X.509 v3 builder and verifier", () => {
    test("builds RFC 8410 Ed25519 cert matching LocalPeerIdentity fingerprint and enforces strict verification", () => {
        const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
        const dirA = mkdtempSync(join(root, "peer-cert-id-a-"));
        const dirB = mkdtempSync(join(root, "peer-cert-id-b-"));

        extraDirs.push(dirA, dirB);

        const identity = createPeerIdentity(dirA, { clock: { now: () => fixedNow } });
        const otherIdentity = createPeerIdentity(dirB, { clock: { now: () => fixedNow } });
        const { raw: publicKeyRaw } = parseEd25519PublicKey(identity.publicKey);

        const certPem = buildPeerSelfSignedCertPem({
            publicKeyRaw,
            peerId: identity.id,
            sign: (data) => Buffer.from(identity.sign(data), "base64url"),
            nowMs: fixedNow,
        });
        const certPemAgain = buildPeerSelfSignedCertPem({
            publicKeyRaw,
            peerId: identity.id,
            sign: (data) => Buffer.from(identity.sign(data), "base64url"),
            nowMs: fixedNow,
        });

        assert.equal(certPem, certPemAgain, "cert builder must be deterministic for same nowMs");

        const cert = new X509Certificate(certPem);

        assert.equal(cert.publicKey.asymmetricKeyType, "ed25519");
        assert.equal(cert.verify(cert.publicKey), true, "self-signature must verify");

        // Verify RFC 8410 Ed25519 AlgorithmIdentifier (OID 1.3.101.112 without ASN.1 NULL)
        const rfc8410AlgId = Buffer.from("300506032b6570", "hex");

        assert.ok(cert.raw.includes(rfc8410AlgId), "DER must encode RFC 8410 Ed25519 AlgId");

        const spki = cert.publicKey.export({ format: "der", type: "spki" });

        assert.ok(Buffer.isBuffer(spki));
        assert.equal(spki.length, ED25519_SPKI_PREFIX.length + 32);
        assert.ok(spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX));

        const rawPub = spki.subarray(ED25519_SPKI_PREFIX.length);
        const computedFp = `sha256:${createHash("sha256").update(rawPub).digest("hex")}`;

        assert.equal(computedFp, identity.fingerprint);

        // Matching cert accepted within validity window.
        assert.deepEqual(verifyPeerPinnedX509Certificate(cert, identity.fingerprint, fixedNow), {
            ok: true,
        });

        // Missing cert rejected.
        const missingRes = verifyPeerPinnedX509Certificate(
            undefined,
            identity.fingerprint,
            fixedNow,
        );

        assert.equal(missingRes.ok, false);

        // Wrong fingerprint rejected.
        const wrongFpRes = verifyPeerPinnedX509Certificate(
            cert,
            otherIdentity.fingerprint,
            fixedNow,
        );

        assert.equal(wrongFpRes.ok, false);

        // Tampered signature rejected.
        const tamperedDer = Buffer.from(cert.raw);

        tamperedDer[tamperedDer.length - 1] = tamperedDer[tamperedDer.length - 1]! ^ 0xff;

        const tamperedCert = new X509Certificate(tamperedDer);
        const tamperedRes = verifyPeerPinnedX509Certificate(
            tamperedCert,
            identity.fingerprint,
            fixedNow,
        );

        assert.equal(tamperedRes.ok, false);

        // Not-yet-valid rejected (builder starts validity at nowMs - 1 day).
        const notYetValidRes = verifyPeerPinnedX509Certificate(
            cert,
            identity.fingerprint,
            fixedNow - 2 * 24 * 60 * 60 * 1_000,
        );

        assert.equal(notYetValidRes.ok, false);

        // Expired rejected (builder ends validity at nowMs + 10 years).
        const expiredRes = verifyPeerPinnedX509Certificate(
            cert,
            identity.fingerprint,
            fixedNow + 11 * 365 * 24 * 60 * 60 * 1_000,
        );

        assert.equal(expiredRes.ok, false);

        // Non-Ed25519 (ECDSA P-256) cert rejected.
        const ecdsaCert = new X509Certificate(generateEcdsaP256SelfSignedCertPem("reject-ecdsa"));

        assert.equal(ecdsaCert.publicKey.asymmetricKeyType, "ec");

        const ecdsaRes = verifyPeerPinnedX509Certificate(
            ecdsaCert,
            identity.fingerprint,
            Date.now(),
        );

        assert.equal(ecdsaRes.ok, false);
    });
});

describe("selectLocalTailscaleBindAddress: cross-platform zero-CLI discovery matrix", () => {
    test("Linux tailscale0 with IPv4 + Tailscale ULA selects IPv4 (Tier 1)", async () => {
        const selected = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                lo: [ifaceV4("127.0.0.1", true), ifaceV6("::1", true)],
                eth0: [ifaceV4("192.168.1.25")],
                tailscale0: [ifaceV4("100.64.1.2"), ifaceV6("fd7a:115c:a1e0::1234")],
            }),
        });

        assert.deepEqual(selected, {
            address: "100.64.1.2",
            family: 4,
            interfaceName: "tailscale0",
            tier: 1,
        });
    });

    test("macOS standard user utun4 with co-located ULA wins over utun0..2 link-local and en0 ISP CGNAT", async () => {
        let dnsCalled = false;
        const selected = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                lo0: [ifaceV4("127.0.0.1", true), ifaceV6("::1", true)],
                en0: [ifaceV4("100.64.0.9"), ifaceV6("fe80::1")],
                utun0: [ifaceV6("fe80::a")],
                utun1: [ifaceV6("fe80::b")],
                utun2: [ifaceV6("fe80::c")],
                utun4: [ifaceV4("100.90.1.5"), ifaceV6("fd7a:115c:a1e0::5")],
            }),
            reverseLookup: async () => {
                dnsCalled = true;

                return [];
            },
        });

        assert.equal(dnsCalled, false, "Tier 1 selection must not invoke DNS");
        assert.deepEqual(selected, {
            address: "100.90.1.5",
            family: 4,
            interfaceName: "utun4",
            tier: 1,
        });
    });

    test("Windows Tailscale adapter selects Tailscale IPv4 (Tier 1)", async () => {
        const selected = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                Ethernet: [ifaceV4("10.0.0.14")],
                Tailscale: [ifaceV4("100.101.2.3")],
            }),
        });

        assert.deepEqual(selected, {
            address: "100.101.2.3",
            family: 4,
            interfaceName: "Tailscale",
            tier: 1,
        });
    });

    test("IPv4-only utun3 requires MagicDNS reverse+forward corroboration (Tier 2)", async () => {
        const interfaces = () => ({
            en0: [ifaceV4("192.168.1.40")],
            utun3: [ifaceV4("100.80.2.3")],
        });

        // With reverse + forward corroboration -> selects 100.80.2.3.
        const corroborated = await selectLocalTailscaleBindAddress({
            networkInterfaces: interfaces,
            reverseLookup: async (ip) => {
                assert.equal(ip, "100.80.2.3");

                return ["mac.tailnet.ts.net"];
            },
            forwardLookup: async (host) => {
                assert.equal(host, "mac.tailnet.ts.net");

                return ["100.80.2.3"];
            },
        });

        assert.deepEqual(corroborated, {
            address: "100.80.2.3",
            family: 4,
            interfaceName: "utun3",
            tier: 2,
        });

        // Without MagicDNS corroboration (empty PTR, non-ts.net PTR, forward mismatch, or error) -> null.
        const noPtr = await selectLocalTailscaleBindAddress({
            networkInterfaces: interfaces,
            reverseLookup: async () => [],
            forwardLookup: async () => ["100.80.2.3"],
        });

        assert.equal(noPtr, null);

        const nonTailnetPtr = await selectLocalTailscaleBindAddress({
            networkInterfaces: interfaces,
            reverseLookup: async () => ["vpn.example.com"],
            forwardLookup: async () => ["100.80.2.3"],
        });

        assert.equal(nonTailnetPtr, null);

        const forwardMismatch = await selectLocalTailscaleBindAddress({
            networkInterfaces: interfaces,
            reverseLookup: async () => ["mac.tailnet.ts.net"],
            forwardLookup: async () => ["100.80.2.99"],
        });

        assert.equal(forwardMismatch, null);

        const dnsError = await selectLocalTailscaleBindAddress({
            networkInterfaces: interfaces,
            reverseLookup: async () => {
                throw new Error("ETIMEOUT");
            },
        });

        assert.equal(dnsError, null);
    });

    test("ISP CGNAT on non-tunnel eth0/en0/Ethernet/docker0 is hard-rejected without DNS calls", async () => {
        for (const ifaceName of ["eth0", "en0", "Ethernet", "docker0"]) {
            let dnsCalled = false;
            const selected = await selectLocalTailscaleBindAddress({
                networkInterfaces: () => ({
                    [ifaceName]: [ifaceV4("100.64.10.10")],
                }),
                reverseLookup: async () => {
                    dnsCalled = true;

                    return ["spoof.tailnet.ts.net"];
                },
                forwardLookup: async () => ["100.64.10.10"],
            });

            assert.equal(selected, null, `${ifaceName} CGNAT must be hard-rejected`);
            assert.equal(dnsCalled, false, `${ifaceName} must not trigger MagicDNS lookup`);
        }
    });

    test("Tailscale IPv6-only selects overlay ULA while excluding MagicDNS and internal loopback", async () => {
        const v6Only = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                utun5: [ifaceV6("fd7a:115c:a1e0::53"), ifaceV6("fd7a:115c:a1e0::42")],
            }),
        });

        assert.deepEqual(v6Only, {
            address: "fd7a:115c:a1e0::42",
            family: 6,
            interfaceName: "utun5",
            tier: 1,
        });

        // Only MagicDNS IPv6 (::53) -> null.
        const onlyDnsV6 = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                tailscale0: [ifaceV6("fd7a:115c:a1e0::53")],
            }),
        });

        assert.equal(onlyDnsV6, null);

        // Only MagicDNS IPv4 (100.100.100.100) -> null.
        const onlyDnsV4 = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                tailscale0: [ifaceV4("100.100.100.100")],
            }),
        });

        assert.equal(onlyDnsV4, null);

        // Internal loopback entries are ignored even with Tailscale addresses.
        const internalOnly = await selectLocalTailscaleBindAddress({
            networkInterfaces: () => ({
                lo: [ifaceV4("127.0.0.1", true), ifaceV6("::1", true)],
                tailscale0: [ifaceV4("100.64.1.2", true), ifaceV6("fd7a:115c:a1e0::42", true)],
            }),
        });

        assert.equal(internalOnly, null);
    });
});

describe("NodePeerTransport: real TLS 1.3 tailnet-pin enforcement", () => {
    test("matching pin succeeds, wrong pin sends ZERO HTTP bytes, non-tailnet rejected, redirects blocked, unpinned https fails closed", async () => {
        const dirB = mkdtempSync(join(root, "peer-transport-id-b-"));
        const dirWrong = mkdtempSync(join(root, "peer-transport-id-wrong-"));

        extraDirs.push(dirB, dirWrong);

        const identityB = createPeerIdentity(dirB);
        const identityWrong = createPeerIdentity(dirWrong);
        let httpRequestCount = 0;
        let redirectMode = false;

        const tlsServer = createPeerTlsServer(identityB, (_req, res) => {
            httpRequestCount += 1;

            if (redirectMode) {
                res.writeHead(302, {
                    location: "https://127.0.0.1:443/peer/v1/descriptor",
                });
                res.end();

                return;
            }

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });

        activeServers.add(tlsServer);
        await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));

        const port = (tlsServer.address() as { port: number }).port;
        const loopbackOrigin = `https://127.0.0.1:${port}`;
        const pinnedTransport = createNodePeerTransport({ allowLoopbackPeerPin: true });
        const strictTransport = createNodePeerTransport({ allowLoopbackPeerPin: false });

        // 1. Mismatched peer key pin fails closed BEFORE sending ANY HTTP bytes.
        await assert.rejects(
            () =>
                pinnedTransport.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint(loopbackOrigin, {
                        transportMode: "tailnet-pin",
                        allowLoopbackPeerPin: true,
                    }),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(),
                    maxResponseBytes: 4096,
                    timeoutMs: 5_000,
                    tlsPin: {
                        mode: "peer_key_pin",
                        fingerprint: identityWrong.fingerprint,
                    },
                }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "FINGERPRINT_MISMATCH");

                return true;
            },
        );
        assert.equal(
            httpRequestCount,
            0,
            "mismatched TLS pin MUST fail before sending any HTTP request bytes",
        );

        // 2. Standard CA-verified https:// (no tlsPin) fails closed against self-signed Ed25519 cert.
        await assert.rejects(
            () =>
                pinnedTransport.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint(loopbackOrigin, {
                        transportMode: "https",
                    }),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(),
                    maxResponseBytes: 4096,
                    timeoutMs: 5_000,
                }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "TRANSPORT_ERROR");

                return true;
            },
        );
        assert.equal(
            httpRequestCount,
            0,
            "standard CA-verified https:// must fail closed against self-signed peer cert",
        );

        // 3. Matching Ed25519 key pin succeeds over real TLS 1.3.
        const okRes = await pinnedTransport.send({
            operation: "descriptor",
            endpoint: normalizePeerEndpoint(loopbackOrigin, {
                transportMode: "tailnet-pin",
                allowLoopbackPeerPin: true,
            }),
            method: "GET",
            path: "/peer/v1/descriptor",
            headers: {},
            rawBody: new Uint8Array(),
            maxResponseBytes: 4096,
            timeoutMs: 5_000,
            tlsPin: {
                mode: "peer_key_pin",
                fingerprint: identityB.fingerprint,
            },
        });

        assert.equal(okRes.status, 200);
        assert.equal(httpRequestCount, 1);

        // 4. Rejects redirects over tailnet-pin without following them.
        redirectMode = true;
        await assert.rejects(
            () =>
                pinnedTransport.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint(loopbackOrigin, {
                        transportMode: "tailnet-pin",
                        allowLoopbackPeerPin: true,
                    }),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(),
                    maxResponseBytes: 4096,
                    timeoutMs: 5_000,
                    tlsPin: {
                        mode: "peer_key_pin",
                        fingerprint: identityB.fingerprint,
                    },
                }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "REDIRECT_FORBIDDEN");

                return true;
            },
        );
        assert.equal(httpRequestCount, 2, "redirect must not trigger a follow-up request");

        // 5. Rejects non-Tailscale IPs & hostnames when allowLoopbackPeerPin is false.
        for (const badUrl of [
            loopbackOrigin,
            "https://192.168.1.50:8443",
            "https://10.0.0.5:8443",
            "https://peer.tailnet.ts.net:8443",
        ]) {
            assert.throws(
                () =>
                    normalizePeerEndpoint(badUrl, {
                        transportMode: "tailnet-pin",
                        allowLoopbackPeerPin: false,
                    }),
                (err: unknown) => {
                    assert.ok(err instanceof PeerProtocolError);
                    assert.equal(err.code, "INVALID_ENDPOINT");

                    return true;
                },
            );

            // Also confirm strictTransport.send rejects pre-normalized loopback endpoint.
            if (badUrl === loopbackOrigin) {
                await assert.rejects(
                    () =>
                        strictTransport.send({
                            operation: "descriptor",
                            endpoint: normalizePeerEndpoint(loopbackOrigin, {
                                transportMode: "tailnet-pin",
                                allowLoopbackPeerPin: true,
                            }),
                            method: "GET",
                            path: "/peer/v1/descriptor",
                            headers: {},
                            rawBody: new Uint8Array(),
                            maxResponseBytes: 4096,
                            timeoutMs: 5_000,
                            tlsPin: {
                                mode: "peer_key_pin",
                                fingerprint: identityB.fingerprint,
                            },
                        }),
                    (err: unknown) => {
                        assert.ok(err instanceof PeerProtocolError);
                        assert.equal(err.code, "INVALID_ENDPOINT");

                        return true;
                    },
                );
            }
        }

        // Also confirm DNS lookup returning a non-Tailscale IP for a tailnet-pin request is rejected before socket connect.
        const dnsHijackTransport = createNodePeerTransport({
            allowLoopbackPeerPin: false,
            dnsLookup: async () => [{ address: "192.168.1.99", family: 4 }],
        });

        await assert.rejects(
            () =>
                dnsHijackTransport.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint("https://100.64.5.5:41234", {
                        transportMode: "tailnet-pin",
                    }),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(),
                    maxResponseBytes: 4096,
                    timeoutMs: 5_000,
                    tlsPin: {
                        mode: "peer_key_pin",
                        fingerprint: identityB.fingerprint,
                    },
                }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "INVALID_ENDPOINT");

                return true;
            },
        );
    });
});

describe("Two-Pocket direct-tailnet full lifecycle, restart persistence, and security invariants", () => {
    test("auto-start, 0600 persistence, path isolation, pairing, session+openOnMachine, restart same port, disable/re-enable, revoke, guest denial", async () => {
        const nodeA = await startDisposablePocket("home-a", {
            displayName: "home-a",
            extra: {
                peerDirectListenerOptions: { enabled: false },
            },
        });
        const nodeB = await startDisposablePocket("remote-b", {
            displayName: "remote-b",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        await nodeB.app.setSubagentModels(owner(nodeB.app), [ALLOWED_MODEL]);
        nodeA.app.enablePeers();
        nodeB.app.enablePeers();

        const tokenA = nodeA.app.config.ownerToken;
        const tokenB = nodeB.app.config.ownerToken;
        const bIdentity = nodeB.app.peerService()!.publicIdentity();

        // 1. GET /api/peers on B auto-starts peer-only TLS 1.3 listener and persists direct-listener.json (0600).
        const bOverview = await apiJson<{
            readonly pairingDefaults: {
                readonly endpoint: {
                    readonly url: string;
                    readonly source: string;
                    readonly transportMode: string;
                } | null;
            };
        }>(nodeB.base, tokenB, "/api/peers");

        assert.equal(bOverview.status, 200);
        assert.ok(bOverview.data.pairingDefaults.endpoint !== null);
        assert.equal(bOverview.data.pairingDefaults.endpoint.source, "direct-tailnet");
        assert.equal(bOverview.data.pairingDefaults.endpoint.transportMode, "tailnet-pin");

        const activeDirect = nodeB.app.activePeerDirectEndpoint();

        assert.ok(activeDirect !== null);
        assert.equal(bOverview.data.pairingDefaults.endpoint.url, activeDirect.url);

        const persistedPort = activeDirect.port;
        const persistedFilePath = join(nodeB.dir, PEER_STORAGE_DIR, PEER_DIRECT_LISTENER_FILE);
        const persistedStat = statSync(persistedFilePath);

        assert.equal(persistedStat.mode & 0o777, 0o600, "direct-listener.json must be mode 0600");

        const persistedDoc = JSON.parse(readFileSync(persistedFilePath, "utf8")) as {
            readonly version: number;
            readonly localPeerId: string;
            readonly port: number;
        };

        assert.deepEqual(persistedDoc, {
            version: 1,
            localPeerId: bIdentity.id,
            port: persistedPort,
        });

        // 2. Non-/peer/v1/* paths on B's direct listener return 404 {"error":"Not found"} with strict headers.
        for (const nonPeerPath of ["/", "/login", "/api/me", "/api/peers", "/s/1"]) {
            const rawRes = await pinnedDirectRawRequest(
                persistedPort,
                bIdentity.fingerprint,
                nonPeerPath,
            );

            assert.equal(rawRes.tlsProtocol, "TLSv1.3");
            assert.equal(rawRes.status, 404, `${nonPeerPath} must return 404 on direct listener`);
            assert.deepEqual(JSON.parse(rawRes.body), { error: "Not found" });
            assert.equal(rawRes.headers["cache-control"], "no-store");
            assert.equal(rawRes.headers["x-content-type-options"], "nosniff");
        }

        // 3. POST /api/peers/offers rejects forged/mismatched third-party tailnet-pin endpoints fail-closed.
        const forgedOffer = await apiJson<{ readonly error?: string; readonly code?: string }>(
            nodeB.base,
            tokenB,
            "/api/peers/offers",
            "POST",
            {
                endpoint: "https://100.64.99.99:44444",
                transportMode: "tailnet-pin",
                preset: "drive",
            },
        );

        assert.equal(forgedOffer.status, 400);
        assert.equal(forgedOffer.data.code, "INVALID_ENDPOINT");

        // 4. Create genuine tailnet-pin offer on B, pair A -> B, confirm on B, probe on A -> Ready.
        const offerRes = await apiJson<{
            readonly offerId: string;
            readonly pairingString: string;
            readonly transportMode: string;
        }>(nodeB.base, tokenB, "/api/peers/offers", "POST", {
            endpoint: activeDirect.url,
            transportMode: "tailnet-pin",
            preset: "drive",
            overrides: {
                folders: ["workspace"],
                models: [ALLOWED_MODEL],
            },
            folderBindings: {
                workspace: nodeB.cwd,
            },
        });

        assert.equal(offerRes.status, 201);
        assert.equal(offerRes.data.transportMode, "tailnet-pin");
        assert.ok(offerRes.data.pairingString.startsWith(PAIRING_STRING_PREFIX));

        const decodedPayload = JSON.parse(
            Buffer.from(
                offerRes.data.pairingString.slice(PAIRING_STRING_PREFIX.length),
                "base64url",
            ).toString("utf8"),
        ) as Record<string, unknown>;

        assert.equal(decodedPayload.t, "tailnet-pin");

        const pairRes = await apiJson<{
            readonly link: {
                readonly linkId: string;
                readonly transportMode: string;
                readonly endpoint: string;
            };
        }>(nodeA.base, tokenA, "/api/peers/outgoing/pair", "POST", {
            pairingString: offerRes.data.pairingString,
        });

        assert.equal(pairRes.status, 201);
        assert.equal(pairRes.data.link.transportMode, "tailnet-pin");
        assert.equal(pairRes.data.link.endpoint, activeDirect.url);

        const linkId = pairRes.data.link.linkId;

        // Confirm explicitly on B.
        const bPending = nodeB.app.peerService()!.listPendingConfirmations();

        assert.equal(bPending.length, 1);

        const pendingLinkId = bPending[0]!.linkId;
        const confirmRes = await apiJson(
            nodeB.base,
            tokenB,
            `/api/peers/pending/${encodeURIComponent(pendingLinkId)}/confirm`,
            "POST",
            { fingerprint: bPending[0]!.callerFingerprint },
        );

        assert.equal(confirmRes.status, 200);

        // Probe on A via real TLS 1.3 pinned transport -> Ready.
        const probeRes = await apiJson<{
            readonly ok: boolean;
            readonly outcome: string;
        }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/probe`,
            "POST",
            {},
        );

        assert.equal(probeRes.status, 200);
        assert.equal(probeRes.data.ok, true);
        assert.equal(probeRes.data.outcome, "verified");

        const statusRes = await apiJson<{
            readonly status: {
                readonly state: string;
                readonly transportMode: string;
                readonly openOnMachine: {
                    readonly available: boolean;
                    readonly origin: string | null;
                    readonly url: string | null;
                    readonly machineName: string;
                };
            };
        }>(nodeA.base, tokenA, `/api/peers/outgoing/${encodeURIComponent(linkId)}/status`);

        assert.equal(statusRes.status, 200);
        assert.equal(statusRes.data.status.state, "ready");
        assert.equal(statusRes.data.status.transportMode, "tailnet-pin");
        assert.deepEqual(statusRes.data.status.openOnMachine, {
            available: false,
            origin: null,
            url: null,
            machineName: "remote-b",
        });

        // Start a permitted worker session on B via A's HTTP relay route.
        const foldersRes = await apiJson<{
            readonly folders: readonly { readonly label: string }[];
        }>(nodeA.base, tokenA, `/api/peers/outgoing/${encodeURIComponent(linkId)}/folders`);

        assert.equal(foldersRes.status, 200);
        assert.ok(foldersRes.data.folders.length >= 1);

        const startRes = await apiJson<{
            readonly sessionId: number;
            readonly openOnMachine?: {
                readonly available: boolean;
                readonly origin: string | null;
                readonly url: string | null;
                readonly machineName: string;
            };
        }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/sessions`,
            "POST",
            {
                operationKey: makeOpKey(),
                folder: foldersRes.data.folders[0]!.label,
                model: ALLOWED_MODEL,
                title: "Direct Tailnet Worker",
                message: "Hello over direct tailnet TLS 1.3",
            },
        );

        assert.equal(startRes.status, 201);

        const remoteSessionId = startRes.data.sessionId;

        assert.ok(Number.isInteger(remoteSessionId) && remoteSessionId > 0);

        if (startRes.data.openOnMachine !== undefined) {
            assert.deepEqual(startRes.data.openOnMachine, {
                available: false,
                origin: null,
                url: null,
                machineName: "remote-b",
            });
        }

        // Wait for faux assistant reply and read entries via A's relay route.
        interface EntriesPayload {
            readonly entries: readonly { readonly text?: string; readonly kind?: string }[];
            readonly openOnMachine: {
                readonly available: boolean;
                readonly origin: string | null;
                readonly url: string | null;
                readonly machineName: string;
            };
        }

        let lastEntriesData: EntriesPayload | undefined;

        await until(
            async () => {
                const res = await apiJson<EntriesPayload>(
                    nodeA.base,
                    tokenA,
                    `/api/peers/outgoing/${encodeURIComponent(linkId)}/sessions/${remoteSessionId}/entries`,
                );

                if (res.status !== 200) {
                    return false;
                }

                lastEntriesData = res.data;

                return JSON.stringify(res.data.entries).includes(SENTINEL_REPLY);
            },
            "relayed direct-tailnet session reply",
            10_000,
        );

        assert.ok(lastEntriesData !== undefined);
        assert.deepEqual(lastEntriesData.openOnMachine, {
            available: false,
            origin: null,
            url: null,
            machineName: "remote-b",
        });

        // List sessions on A and assert openOnMachine is unavailable everywhere.
        const listSessionsRes = await apiJson<{
            readonly openOnMachine?: {
                readonly available: boolean;
                readonly origin: string | null;
                readonly url: string | null;
                readonly machineName: string;
            };
            readonly sessions: readonly {
                readonly id: number;
                readonly openOnMachine: {
                    readonly available: boolean;
                    readonly origin: string | null;
                    readonly url: string | null;
                    readonly machineName: string;
                };
            }[];
        }>(nodeA.base, tokenA, `/api/peers/outgoing/${encodeURIComponent(linkId)}/sessions`);

        assert.equal(listSessionsRes.status, 200);

        const listedSession = listSessionsRes.data.sessions.find((s) => s.id === remoteSessionId);

        assert.ok(listedSession !== undefined);
        assert.deepEqual(listedSession.openOnMachine, {
            available: false,
            origin: null,
            url: null,
            machineName: "remote-b",
        });

        const storedOutgoing = nodeA.app.peerService()!.getOutgoingLink(linkId)!;

        assert.deepEqual(buildPeerOpenOnMachine(storedOutgoing, remoteSessionId), {
            available: false,
            origin: null,
            url: null,
            machineName: "remote-b",
        });

        // Stop the remote session cleanly over tailnet-pin.
        const stopRes = await apiJson(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/sessions/${remoteSessionId}/stop`,
            "POST",
            { operationKey: makeOpKey() },
        );

        assert.equal(stopRes.status, 200);

        // 5. Restart B on the same temp dataDir: auto-rebinds EXACT SAME persisted port on startup without opening UI!
        const bDataDir = nodeB.dir;
        const bCwd = nodeB.cwd;

        await nodeB.close();

        const nodeB2 = await startDisposablePocket("remote-b-restarted", {
            dataDir: bDataDir,
            cwd: bCwd,
            displayName: "remote-b",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        const rebound = nodeB2.app.activePeerDirectEndpoint();

        assert.ok(rebound !== null, "restarted B must auto-rebind direct listener on startup");
        assert.equal(
            rebound.port,
            persistedPort,
            "restarted B must rebind the EXACT SAME persisted port without opening UI",
        );

        const probeAfterRestart = await apiJson<{
            readonly ok: boolean;
            readonly outcome: string;
        }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/probe`,
            "POST",
            {},
        );

        assert.equal(probeAfterRestart.status, 200);
        assert.equal(probeAfterRestart.data.ok, true);
        assert.equal(probeAfterRestart.data.outcome, "verified");

        const statusAfterRestart = await apiJson<{ readonly status: { readonly state: string } }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/status`,
        );

        assert.equal(statusAfterRestart.status, 200);
        assert.equal(statusAfterRestart.data.status.state, "ready");

        // 6. disablePeers() on B closes direct listener immediately; A cannot reach B.
        nodeB2.app.disablePeers();
        await nodeB2.app.flushPeerLifecycle();
        assert.equal(nodeB2.app.activePeerDirectEndpoint(), null);

        const probeWhileDisabled = await nodeA.app.peerClient().probe(linkId);

        assert.equal(probeWhileDisabled.ok, false);
        assert.equal(probeWhileDisabled.outcome, "unreachable");
        assert.equal(probeWhileDisabled.code, "TRANSPORT_ERROR");

        // Re-enabling Peers and refreshing defaults resumes the exact persisted port.
        nodeB2.app.enablePeers();

        const tokenB2 = nodeB2.app.config.ownerToken;
        const b2Overview = await apiJson<{
            readonly pairingDefaults: {
                readonly endpoint: { readonly url: string; readonly source: string } | null;
            };
        }>(nodeB2.base, tokenB2, "/api/peers");

        assert.equal(b2Overview.status, 200);
        assert.equal(b2Overview.data.pairingDefaults.endpoint?.source, "direct-tailnet");
        assert.equal(nodeB2.app.activePeerDirectEndpoint()?.port, persistedPort);

        const probeAfterReenable = await apiJson<{
            readonly ok: boolean;
            readonly outcome: string;
        }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/probe`,
            "POST",
            {},
        );

        assert.equal(probeAfterReenable.status, 200);
        assert.equal(probeAfterReenable.data.ok, true);
        assert.equal(probeAfterReenable.data.outcome, "verified");

        const statusAfterReenable = await apiJson<{ readonly status: { readonly state: string } }>(
            nodeA.base,
            tokenA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/status`,
        );

        assert.equal(statusAfterReenable.status, 200);
        assert.equal(statusAfterReenable.data.status.state, "ready");

        // 7. revokeIncomingPeerLink on B denies A with 401.
        const incomingLinks = nodeB2.app.peerService()!.listIncomingLinks();

        assert.equal(incomingLinks.length, 1);
        await nodeB2.app.revokeIncomingPeerLink(incomingLinks[0]!.linkId);

        const probeAfterRevoke = await nodeA.app.peerClient().probe(linkId);

        assert.equal(probeAfterRevoke.ok, false);
        assert.equal(probeAfterRevoke.outcome, "rejected");
        assert.equal(probeAfterRevoke.status, 401);

        // 8. Guest users denied 403 on peer management routes.
        const guestA = nodeA.app.config.addUser("Guest A", "guest");
        const guestB = nodeB2.app.config.addUser("Guest B", "guest");
        const guestOverview = await apiJson(nodeB2.base, guestB.token, "/api/peers");
        const guestOffer = await apiJson(nodeB2.base, guestB.token, "/api/peers/offers", "POST", {
            transportMode: "tailnet-pin",
            preset: "watch",
        });
        const guestPair = await apiJson(
            nodeA.base,
            guestA.token,
            "/api/peers/outgoing/pair",
            "POST",
            { pairingString: offerRes.data.pairingString },
        );

        assert.equal(guestOverview.status, 403);
        assert.equal(guestOffer.status, 403);
        assert.equal(guestPair.status, 403);

        await nodeA.close();
        await nodeB2.close();
    });

    test("owner revocation mid-offer and mid-pair returns 401 with zero leaked listeners", async () => {
        // Mid-offer revocation on B: suspend inside ensurePeerDirectEndpoint via Tier 2 reverseLookup.
        const reverseEntered = makeDeferred<void>();
        const releaseReverse = makeDeferred<readonly string[]>();
        const nodeBRev = await startDisposablePocket("rev-offer-b", {
            displayName: "rev-offer-b",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    networkInterfaces: () => ({
                        utun3: [ifaceV4("100.80.2.3")],
                    }),
                    reverseLookup: async () => {
                        reverseEntered.resolve();

                        return await releaseReverse.promise;
                    },
                    forwardLookup: async () => [],
                },
            },
        });

        nodeBRev.app.enablePeers();

        const tokenB = nodeBRev.app.config.ownerToken;
        const offerPromise = apiJson(nodeBRev.base, tokenB, "/api/peers/offers", "POST", {
            transportMode: "tailnet-pin",
            preset: "watch",
        });

        await reverseEntered.promise;
        assert.ok(nodeBRev.activeOwnerListeners() >= 1);

        // Revoke/rotate owner credential while offer creation is suspended inside direct-listener startup.
        nodeBRev.app.config.rotateOwnerToken();
        releaseReverse.resolve([]);

        const offerRes = await offerPromise;

        assert.equal(offerRes.status, 401);
        assert.equal(
            nodeBRev.activeOwnerListeners(),
            0,
            "mid-offer owner revocation must not leak owner-change listeners",
        );
        await nodeBRev.close();

        // Mid-pair revocation on A: suspend real tailnet-pin transport mid-flight while pairing.
        const nodeBReal = await startDisposablePocket("rev-pair-b", {
            displayName: "rev-pair-b",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        nodeBReal.app.enablePeers();

        const directB = await nodeBReal.app.ensurePeerDirectEndpoint();

        assert.ok(directB !== null);

        const realOffer = nodeBReal.app.peerService()!.createPairingOffer({
            endpoint: directB.url,
            transportMode: "tailnet-pin",
            ceiling: ceilingFromPreset("watch"),
        });

        const pairEntered = makeDeferred<void>();
        const releasePair = makeDeferred<void>();
        const realTransport = createNodePeerTransport({ allowLoopbackPeerPin: true });
        const gatedTransport: PeerTransport = {
            async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
                pairEntered.resolve();
                await releasePair.promise;

                return await realTransport.send(req);
            },
        };

        const nodeARev = await startDisposablePocket("rev-pair-a", {
            displayName: "rev-pair-a",
            extra: {
                peerDirectListenerOptions: { enabled: false },
                peerTransport: gatedTransport,
            },
        });

        nodeARev.app.enablePeers();

        const tokenA = nodeARev.app.config.ownerToken;
        const pairPromise = apiJson(nodeARev.base, tokenA, "/api/peers/outgoing/pair", "POST", {
            pairingString: realOffer.pairingString,
        });

        await pairEntered.promise;
        assert.ok(nodeARev.activeOwnerListeners() >= 1);

        nodeARev.app.config.rotateOwnerToken();
        releasePair.resolve();

        const pairRes = await pairPromise;

        assert.equal(pairRes.status, 401);
        assert.equal(
            nodeARev.activeOwnerListeners(),
            0,
            "mid-pair owner revocation must not leak owner-change listeners",
        );
        assert.equal(
            nodeARev.app.peerService()!.listOutgoingLinks().length,
            0,
            "revoked owner must not persist an outgoing link",
        );

        await nodeARev.close();
        await nodeBReal.close();
    });

    test("precedence (configured HTTPS and verified Serve win over direct-tailnet), non-downgrade, and legacy pairing string", async () => {
        // 1. Configured HTTPS wins over direct-tailnet (direct listener is NOT started).
        const nodeConfigured = await startDisposablePocket("prec-configured", {
            displayName: "prec-configured",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        nodeConfigured.app.enablePeers();
        nodeConfigured.app.setReach({
            mode: "tailscale-serve",
            label: "Tailscale Serve",
            url: "https://configured-host.tailnet.ts.net",
        });

        const confOverview = await apiJson<{
            readonly pairingDefaults: {
                readonly endpoint: {
                    readonly url: string;
                    readonly source: string;
                    readonly transportMode: string;
                } | null;
            };
        }>(nodeConfigured.base, nodeConfigured.app.config.ownerToken, "/api/peers");

        assert.equal(confOverview.status, 200);
        assert.equal(confOverview.data.pairingDefaults.endpoint?.source, "configured");
        assert.equal(confOverview.data.pairingDefaults.endpoint?.transportMode, "https");
        assert.equal(
            nodeConfigured.app.activePeerDirectEndpoint(),
            null,
            "direct listener must NOT start when configured HTTPS exists",
        );
        await nodeConfigured.close();

        // 2. Verified external Tailscale Serve wins over direct-tailnet (direct listener is NOT started).
        const serveHost = "serve-wins.tail-test.ts.net";
        const certs = createEphemeralCaAndLeaf("serve-wins", serveHost);
        let serveBackendPort = 0;
        const serveProxy = createHttpsServer(
            {
                key: certs.leafKeyPem,
                cert: certs.leafCertPem,
            },
            (req, res) => {
                const fwd = httpRequest(
                    {
                        host: "127.0.0.1",
                        port: serveBackendPort,
                        method: req.method,
                        path: req.url,
                        headers: {
                            ...req.headers,
                            host: serveHost,
                        },
                    },
                    (upRes) => {
                        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
                        upRes.pipe(res);
                    },
                );

                fwd.on("error", () => {
                    res.writeHead(502);
                    res.end();
                });
                req.pipe(fwd);
            },
        );

        activeServers.add(serveProxy);
        await new Promise<void>((resolve) => serveProxy.listen(0, "127.0.0.1", resolve));

        const proxyPort = (serveProxy.address() as { port: number }).port;
        const discoveryOptions: ExternalServeDiscoveryOptions = {
            networkInterfaces: () => ({
                tailscale0: [ifaceV4("100.64.55.10"), ifaceV6("fd7a:115c:a1e0::55")],
            }),
            tailscaleReverse: async () => [serveHost],
            tailscaleForward: async () => ["100.64.55.10"],
            ca: certs.caCertPem,
            connectOverride: () => ({
                address: "127.0.0.1",
                family: 4,
                port: proxyPort,
            }),
        };

        const nodeServe = await startDisposablePocket("prec-serve", {
            displayName: "prec-serve",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
                peerExternalServeDiscoveryOptions: discoveryOptions,
            },
        });

        serveBackendPort = nodeServe.port;
        nodeServe.app.enablePeers();

        const serveOverview = await apiJson<{
            readonly pairingDefaults: {
                readonly endpoint: {
                    readonly url: string;
                    readonly source: string;
                    readonly transportMode: string;
                    readonly accessMode: string | null;
                } | null;
            };
        }>(nodeServe.base, nodeServe.app.config.ownerToken, "/api/peers");

        assert.equal(serveOverview.status, 200);
        assert.equal(serveOverview.data.pairingDefaults.endpoint?.source, "discovered");
        assert.equal(serveOverview.data.pairingDefaults.endpoint?.accessMode, "tailscale-serve");
        assert.equal(serveOverview.data.pairingDefaults.endpoint?.transportMode, "https");
        assert.equal(serveOverview.data.pairingDefaults.endpoint?.url, `https://${serveHost}`);
        assert.equal(
            nodeServe.app.activePeerDirectEndpoint(),
            null,
            "direct listener must NOT start when verified external Tailscale Serve exists",
        );
        await nodeServe.close();

        // 3. Non-downgrade invariants:
        //    - https -> tailnet-pin: DOWNGRADE_FORBIDDEN
        //    - tailnet-pin -> http: (loopback): DOWNGRADE_FORBIDDEN
        //    - tailnet-pin -> https: ALLOWED upgrade
        assert.throws(
            () =>
                assertNoTransportDowngrade(
                    { protocol: "https:", transportMode: "https" },
                    { protocol: "https:", transportMode: "tailnet-pin" },
                ),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "DOWNGRADE_FORBIDDEN");

                return true;
            },
        );

        assert.throws(
            () =>
                assertNoTransportDowngrade(
                    { protocol: "https:", transportMode: "tailnet-pin" },
                    { protocol: "http:", transportMode: "https" },
                ),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "DOWNGRADE_FORBIDDEN");

                return true;
            },
        );

        assert.doesNotThrow(() =>
            assertNoTransportDowngrade(
                { protocol: "https:", transportMode: "tailnet-pin" },
                { protocol: "https:", transportMode: "https" },
            ),
        );

        // Also verify via reviewOutgoingEndpointChange and live PeerService.updateOutgoingEndpoint.
        const nodeDowngradeA = await startDisposablePocket("downgrade-a", {
            displayName: "downgrade-a",
            extra: { peerDirectListenerOptions: { enabled: false } },
        });
        const nodeDowngradeB = await startDisposablePocket("downgrade-b", {
            displayName: "downgrade-b",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        nodeDowngradeA.app.enablePeers();
        nodeDowngradeB.app.enablePeers();

        const bDir = await nodeDowngradeB.app.ensurePeerDirectEndpoint();

        assert.ok(bDir !== null);

        const offer = nodeDowngradeB.app.peerService()!.createPairingOffer({
            endpoint: bDir.url,
            transportMode: "tailnet-pin",
            ceiling: ceilingFromPreset("watch"),
        });
        const paired = await nodeDowngradeA.app.peerClient().pair({
            pairingString: offer.pairingString,
        });
        const link = paired.link;

        // tailnet-pin -> http://127.0.0.1:9999 refused with DOWNGRADE_FORBIDDEN.
        const reviewToHttp = reviewOutgoingEndpointChange(link, "http://127.0.0.1:9999", {
            allowLoopbackHttp: true,
            allowLoopbackPeerPin: true,
            transportMode: "https",
        });

        assert.equal(reviewToHttp.allowed, false);
        assert.equal(reviewToHttp.downgrade, true);
        assert.throws(
            () =>
                nodeDowngradeA.app
                    .peerService()!
                    .updateOutgoingEndpoint(link.linkId, "http://127.0.0.1:9999", {
                        transportMode: "https",
                    }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "DOWNGRADE_FORBIDDEN");

                return true;
            },
        );

        // tailnet-pin -> https://upgraded.tailnet.ts.net allowed.
        const upgraded = nodeDowngradeA.app
            .peerService()!
            .updateOutgoingEndpoint(link.linkId, "https://upgraded.tailnet.ts.net", {
                transportMode: "https",
            });

        assert.equal(upgraded.transportMode, "https");
        assert.equal(upgraded.endpoint, "https://upgraded.tailnet.ts.net");

        // Now https -> tailnet-pin refused with DOWNGRADE_FORBIDDEN.
        const reviewBackToPin = reviewOutgoingEndpointChange(upgraded, bDir.url, {
            allowLoopbackHttp: true,
            allowLoopbackPeerPin: true,
            transportMode: "tailnet-pin",
        });

        assert.equal(reviewBackToPin.allowed, false);
        assert.equal(reviewBackToPin.downgrade, true);
        assert.throws(
            () =>
                nodeDowngradeA.app.peerService()!.updateOutgoingEndpoint(link.linkId, bDir.url, {
                    transportMode: "tailnet-pin",
                }),
            (err: unknown) => {
                assert.ok(err instanceof PeerProtocolError);
                assert.equal(err.code, "DOWNGRADE_FORBIDDEN");

                return true;
            },
        );

        await nodeDowngradeA.close();
        await nodeDowngradeB.close();

        // 4. Legacy pocket-pair-v1: without "t" still parses as transportMode === "https".
        const legacyDir = mkdtempSync(join(root, "peer-legacy-id-"));

        extraDirs.push(legacyDir);

        const legacyIdentity = createPeerIdentity(legacyDir);
        const legacyPayload = JSON.stringify({
            v: 1,
            u: "https://legacy-peer.tailnet.ts.net",
            fp: legacyIdentity.fingerprint,
            o: "0123456789abcdef0123456789abcdef",
            s: Buffer.from(randomBytes(32)).toString("base64url"),
        });
        const legacyString = `${PAIRING_STRING_PREFIX}${Buffer.from(legacyPayload, "utf8").toString("base64url")}`;
        const parsedLegacy = parsePairingString(legacyString);

        assert.equal(parsedLegacy.transportMode, "https");
        assert.equal(parsedLegacy.endpoint.url, "https://legacy-peer.tailnet.ts.net");
        assert.equal(parsedLegacy.fingerprint, legacyIdentity.fingerprint);
    });
});
