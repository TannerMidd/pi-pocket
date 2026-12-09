// Unit and real-TLS protocol integration tests for passive external Tailscale Serve discovery:
// - Local Tailscale overlay address filtering, prioritization, deduplication, and caps.
// - Strict `*.ts.net` MagicDNS hostname validation and normalization.
// - 3-tier FCrDNS resolution (OS -> system -> Tailscale DNS), IPv4/IPv6, stale PTR rejection, and PTR caps.
// - Real CA-verified HTTPS reverse-proxy discovery happy path with request-and-response-bound
//   ephemeral self-probe proof (single-use, per-candidate, short-lived, zero unknown-nonce oracle).
// - Security negatives: other Pocket, static descriptor during concurrent ordinary descriptor
//   traffic, forged/missing/tampered proof, `/api/pocket/info`-only server, untrusted/wrong-SAN
//   TLS certs, redirects, gzip encoding, forbidden response headers, and oversized bodies.
// - Cache TTL, `?refresh=1`, single-flight coalescing, configured reach bypass, `disablePeers()`, and guest 403.
// - Full 2-Pocket CA-verified HTTPS pairing, owner confirmation, probe, folders, and models relay.
import { cleanUp, home, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    request as httpRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server as HttpServer,
    type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { PocketApp } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    buildPeerDescriptor,
    createNodePeerTransport,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    discoverExternalTailscaleServe,
    EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
    EXTERNAL_SERVE_MAX_PENDING_PROBES,
    EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS,
    EXTERNAL_SERVE_MAX_PROBES,
    EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS,
    generateEphemeralPeerIdentity,
    isTailscaleOverlayIpv4,
    isTailscaleOverlayIpv6,
    listLocalTailscaleOverlayAddresses,
    normalizePeerEndpoint,
    normalizeTailscaleMagicDnsHostname,
    PAIRING_STRING_PREFIX,
    parsePairingString,
    PEER_SELF_PROBE_NONCE_HEADER,
    PEER_SELF_PROBE_PROOF_HEADER,
    SelfProbeCoordinator,
    type BeginSelfProbeAttempt,
    type DefaultPeerEndpoint,
    type ExternalServeDiscoveryOptions,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    type SelfProbeAttemptHandle,
} from "../src/server/peers/index.ts";

after(() => {
    cleanUp();
});

const HOP_BY_HOP_HEADERS = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

interface CertPair {
    readonly key: Buffer;
    readonly cert: Buffer;
}

interface TestPki {
    readonly caCertPem: Buffer;
    issueLeafCert(name: string, sanDns: string): CertPair;
    issueUntrustedSelfSignedCert(name: string, sanDns: string): CertPair;
}

/** Build an ephemeral OpenSSL CA and leaf-cert issuer inside temp `root`. */
function createTestPki(): TestPki {
    const dir = mkdtempSync(join(root, "serve-pki-"));
    const caKeyPath = join(dir, "ca.key.pem");
    const caCertPath = join(dir, "ca.cert.pem");
    const serialPath = join(dir, "ca.srl");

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
            "/CN=Pi-Pocket-External-Serve-Test-CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
        ],
        { stdio: "ignore" },
    );

    const caCertPem = readFileSync(caCertPath);
    let certCounter = 0;

    return {
        caCertPem,
        issueLeafCert(name: string, sanDns: string): CertPair {
            certCounter += 1;
            const prefix = join(dir, `${name}-${certCounter}`);
            const keyPath = `${prefix}.key.pem`;
            const csrPath = `${prefix}.csr.pem`;
            const extPath = `${prefix}.ext`;
            const certPath = `${prefix}.cert.pem`;

            execFileSync(
                "openssl",
                [
                    "req",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    keyPath,
                    "-out",
                    csrPath,
                    "-subj",
                    `/CN=${sanDns}`,
                ],
                { stdio: "ignore" },
            );

            writeFileSync(
                extPath,
                [
                    "basicConstraints=CA:FALSE",
                    "keyUsage=critical,digitalSignature,keyEncipherment",
                    "extendedKeyUsage=serverAuth",
                    `subjectAltName=DNS:${sanDns}`,
                ].join("\n") + "\n",
                "utf8",
            );

            execFileSync(
                "openssl",
                [
                    "x509",
                    "-req",
                    "-in",
                    csrPath,
                    "-CA",
                    caCertPath,
                    "-CAkey",
                    caKeyPath,
                    "-CAserial",
                    serialPath,
                    "-CAcreateserial",
                    "-out",
                    certPath,
                    "-days",
                    "1",
                    "-extfile",
                    extPath,
                ],
                { stdio: "ignore" },
            );

            return {
                key: readFileSync(keyPath),
                cert: readFileSync(certPath),
            };
        },
        issueUntrustedSelfSignedCert(name: string, sanDns: string): CertPair {
            certCounter += 1;
            const prefix = join(dir, `untrusted-${name}-${certCounter}`);
            const keyPath = `${prefix}.key.pem`;
            const certPath = `${prefix}.cert.pem`;

            execFileSync(
                "openssl",
                [
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    keyPath,
                    "-out",
                    certPath,
                    "-days",
                    "1",
                    "-subj",
                    `/CN=${sanDns}`,
                    "-addext",
                    "basicConstraints=CA:FALSE",
                    "-addext",
                    `subjectAltName=DNS:${sanDns}`,
                ],
                { stdio: "ignore" },
            );

            return {
                key: readFileSync(keyPath),
                cert: readFileSync(certPath),
            };
        },
    };
}

const pki = createTestPki();

interface RecordedProxyRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    responseStatus?: number;
    responseHeaders?: Readonly<Record<string, string | readonly string[] | undefined>>;
}

interface HttpsProxyHandle {
    readonly port: number;
    readonly recorded: RecordedProxyRequest[];
    setTargetPort(port: number | null): void;
    close(): Promise<void>;
}

function filterForwardedHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
    const dynamicHopByHop = new Set<string>(HOP_BY_HOP_HEADERS);
    const connectionHeader = headers.connection;

    if (typeof connectionHeader === "string") {
        for (const token of connectionHeader.split(",")) {
            const trimmed = token.trim().toLowerCase();

            if (trimmed !== "") {
                dynamicHopByHop.add(trimmed);
            }
        }
    }

    const out: Record<string, string | string[]> = {};

    for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();

        if (value === undefined || dynamicHopByHop.has(lower)) {
            continue;
        }

        out[lower] = value;
    }

    return out;
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];

    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }

    return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

/**
 * Start a real `node:https` reverse proxy on `127.0.0.1:0` that forwards requests to a configurable
 * local HTTP target port (or delegates to an optional override/response-mutator for negative tests).
 */
async function startHttpsReverseProxy(options: {
    readonly cert: CertPair;
    readonly initialTargetPort: number | null;
    readonly onRequest?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>;
    readonly transformUpstreamResponse?: (upstream: {
        readonly status: number;
        readonly headers: Record<string, string | string[]>;
        readonly body: Buffer;
    }) => {
        readonly status: number;
        readonly headers: Record<string, string | string[]>;
        readonly body: Buffer;
    };
}): Promise<HttpsProxyHandle> {
    let targetPort = options.initialTargetPort;
    const recorded: RecordedProxyRequest[] = [];

    const server: HttpsServer = createHttpsServer(
        {
            key: options.cert.key,
            cert: options.cert.cert,
        },
        (req, res) => {
            void (async () => {
                const entry: RecordedProxyRequest = {
                    method: req.method ?? "GET",
                    url: req.url ?? "/",
                    headers: { ...req.headers },
                };

                recorded.push(entry);

                if (options.onRequest !== undefined) {
                    const handled = await options.onRequest(req, res);

                    if (handled) {
                        return;
                    }
                }

                if (targetPort === null) {
                    res.writeHead(502, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "Upstream unavailable" }));

                    return;
                }

                const body = await readIncomingBody(req);
                const forwardHeaders = filterForwardedHeaders(req.headers);

                forwardHeaders["content-length"] = String(body.byteLength);

                await new Promise<void>((resolve) => {
                    const upstreamReq = httpRequest(
                        {
                            protocol: "http:",
                            hostname: "127.0.0.1",
                            port: targetPort!,
                            method: req.method ?? "GET",
                            path: req.url ?? "/",
                            headers: forwardHeaders,
                            agent: false,
                        },
                        (upstreamRes) => {
                            void (async () => {
                                const upstreamBody = await readIncomingBody(upstreamRes);
                                const upstreamHeaders = filterForwardedHeaders(upstreamRes.headers);
                                const status = upstreamRes.statusCode ?? 502;
                                const finalRes =
                                    options.transformUpstreamResponse !== undefined
                                        ? options.transformUpstreamResponse({
                                              status,
                                              headers: upstreamHeaders,
                                              body: upstreamBody,
                                          })
                                        : {
                                              status,
                                              headers: upstreamHeaders,
                                              body: upstreamBody,
                                          };

                                if (!res.headersSent) {
                                    const outHeaders: Record<string, string | string[]> = {
                                        ...finalRes.headers,
                                    };

                                    if (outHeaders["content-length"] === undefined) {
                                        outHeaders["content-length"] = String(
                                            finalRes.body.byteLength,
                                        );
                                    }

                                    entry.responseStatus = finalRes.status;
                                    entry.responseHeaders = { ...outHeaders };
                                    res.writeHead(finalRes.status, outHeaders);
                                }

                                res.end(finalRes.body);
                                resolve();
                            })();
                        },
                    );

                    upstreamReq.on("error", () => {
                        if (!res.headersSent) {
                            res.writeHead(502, { "content-type": "application/json" });
                        }

                        res.end(JSON.stringify({ error: "Upstream error" }));
                        resolve();
                    });

                    if (body.byteLength > 0) {
                        upstreamReq.write(body);
                    }

                    upstreamReq.end();
                });
            })();
        },
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;

    return {
        port,
        recorded,
        setTargetPort(nextPort: number | null): void {
            targetPort = nextPort;
        },
        async close(): Promise<void> {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

interface AppHttpHandle {
    readonly port: number;
    readonly baseUrl: string;
    close(): Promise<void>;
}

async function startAppHttpServer(app: PocketApp): Promise<AppHttpHandle> {
    const server: HttpServer = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;

    return {
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        async close(): Promise<void> {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

async function loginCookie(baseUrl: string, token: string): Promise<string> {
    const res = await fetch(`${baseUrl}/login?token=${encodeURIComponent(token)}`, {
        redirect: "manual",
    });

    return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

interface ApiPeersBody {
    readonly enabled?: boolean;
    readonly pairingDefaults?: {
        readonly machineName: string;
        readonly endpoint: DefaultPeerEndpoint | null;
        readonly accessMode: string | null;
        readonly folder: { readonly available: boolean; readonly label?: string };
        readonly modelPolicy: { readonly source: string; readonly models: readonly string[] };
    };
}

async function fetchApiPeers(
    baseUrl: string,
    cookie: string,
    query = "",
): Promise<{ readonly status: number; readonly body: ApiPeersBody }> {
    const res = await fetch(`${baseUrl}/api/peers${query}`, {
        headers: { cookie },
    });
    const body = (await res.json()) as ApiPeersBody;

    return { status: res.status, body };
}

function iface4(address: string, internal = false): NetworkInterfaceInfo {
    return {
        address,
        netmask: "255.192.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/10`,
    };
}

function iface6(address: string, internal = false): NetworkInterfaceInfo {
    return {
        address,
        netmask: "ffff:ffff:ffff::",
        family: "IPv6",
        mac: "00:00:00:00:00:00",
        internal,
        scopeid: 0,
        cidr: `${address}/48`,
    };
}

function makeStandardDiscoveryOptions(params: {
    readonly overlayIp?: string;
    readonly hostname: string;
    readonly proxyPort: number;
    readonly ca?: Buffer;
    readonly onLookup?: () => Promise<void> | void;
}): ExternalServeDiscoveryOptions {
    const overlayIp = params.overlayIp ?? "100.64.20.30";

    return {
        networkInterfaces: () => ({
            tailscale0: [iface4(overlayIp)],
        }),
        osLookupService: async (address) => {
            if (params.onLookup !== undefined) {
                await params.onLookup();
            }

            if (address === overlayIp) {
                return { hostname: params.hostname, service: "https" };
            }

            throw new Error("not found");
        },
        osForwardLookup: async (hostname, family) => {
            if (hostname === params.hostname && family === 4) {
                return [overlayIp];
            }

            return [];
        },
        systemReverse: async () => [],
        systemForward: async () => [],
        tailscaleReverse: async () => [],
        tailscaleForward: async () => [],
        ca: params.ca ?? pki.caCertPem,
        connectOverride: () => ({
            address: "127.0.0.1",
            family: 4,
            port: params.proxyPort,
        }),
    };
}

describe("1. Local overlay interface filtering & bounds", () => {
    test("isTailscaleOverlayIpv4 accepts 100.64.0.0/10 excluding 100.100.100.100 and rejects non-overlay IPs", () => {
        assert.equal(isTailscaleOverlayIpv4("100.64.0.0"), true);
        assert.equal(isTailscaleOverlayIpv4("100.64.0.1"), true);
        assert.equal(isTailscaleOverlayIpv4("100.100.100.101"), true);
        assert.equal(isTailscaleOverlayIpv4("100.127.255.254"), true);
        assert.equal(isTailscaleOverlayIpv4("100.127.255.255"), true);

        // MagicDNS resolver IPv4 must be excluded.
        assert.equal(isTailscaleOverlayIpv4("100.100.100.100"), false);

        // Boundary / non-overlay addresses must be rejected.
        assert.equal(isTailscaleOverlayIpv4("100.63.255.255"), false);
        assert.equal(isTailscaleOverlayIpv4("100.128.0.0"), false);
        assert.equal(isTailscaleOverlayIpv4("127.0.0.1"), false);
        assert.equal(isTailscaleOverlayIpv4("192.168.1.5"), false);
        assert.equal(isTailscaleOverlayIpv4("10.0.0.5"), false);
        assert.equal(isTailscaleOverlayIpv4("198.51.100.10"), false);
        assert.equal(isTailscaleOverlayIpv4("fd7a:115c:a1e0::1"), false);
        assert.equal(isTailscaleOverlayIpv4(""), false);
    });

    test("isTailscaleOverlayIpv6 accepts fd7a:115c:a1e0::/48 excluding fd7a:115c:a1e0::53 and rejects zoned/non-overlay IPs", () => {
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e0::1"), true);
        assert.equal(isTailscaleOverlayIpv6("FD7A:115C:A1E0:ab12:4843:cd96:6251:1234"), true);
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e0:0000:0000:0000:0000:0054"), true);

        // MagicDNS resolver IPv6 must be excluded in both compressed and expanded forms.
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e0::53"), false);
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e0:0000:0000:0000:0000:0053"), false);
        assert.equal(isTailscaleOverlayIpv6("FD7A:115C:A1E0:0:0:0:0:53"), false);

        // Zoned IPv6, loopback, link-local, outside /48, public IPv6, IPv4.
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e0::1%utun4"), false);
        assert.equal(isTailscaleOverlayIpv6("::1"), false);
        assert.equal(isTailscaleOverlayIpv6("fe80::1"), false);
        assert.equal(isTailscaleOverlayIpv6("fe80::1%en0"), false);
        assert.equal(isTailscaleOverlayIpv6("fd7a:115c:a1e1::1"), false);
        assert.equal(isTailscaleOverlayIpv6("2001:db8::1"), false);
        assert.equal(isTailscaleOverlayIpv6("100.64.0.1"), false);
    });

    test("listLocalTailscaleOverlayAddresses filters, prioritizes tailscale/utun/tun and IPv4, dedupes IPv6, and caps count", () => {
        const filtered = listLocalTailscaleOverlayAddresses(
            {
                lo0: [iface4("127.0.0.1", true), iface6("::1", true), iface4("100.64.0.99", true)],
                en0: [
                    iface4("192.168.1.5"),
                    iface4("10.0.0.5"),
                    iface4("198.51.100.10"),
                    iface6("fe80::1"),
                    iface6("2001:db8::42"),
                    iface4("100.100.100.100"),
                    iface6("fd7a:115c:a1e0::53"),
                    iface6("fd7a:115c:a1e0::2%en0"),
                    iface4("100.64.5.10"),
                    // Duplicate canonical IPv6 of utun3 below, in expanded uppercase form.
                    iface6("FD7A:115C:A1E0:0000:0000:0000:0000:0001"),
                ],
                eth0: [iface6("fd7a:115c:a1e0::99")],
                utun3: [iface6("fd7a:115c:a1e0::1")],
                tun0: [iface4("100.64.2.2")],
                tailscale0: [iface4("100.64.1.1"), iface6("fd7a:115c:a1e0::2")],
            },
            10,
        );

        // Priority 0 (tailscale*/utun*/tun*) IPv4 before IPv6, then Priority 1 (en0/eth0) IPv4 before IPv6.
        // Duplicate canonical IPv6 (`fd7a:115c:a1e0::1`) kept once under `utun3`.
        assert.deepEqual(filtered, [
            { address: "100.64.1.1", family: 4, interfaceName: "tailscale0" },
            { address: "100.64.2.2", family: 4, interfaceName: "tun0" },
            { address: "fd7a:115c:a1e0::2", family: 6, interfaceName: "tailscale0" },
            { address: "fd7a:115c:a1e0::1", family: 6, interfaceName: "utun3" },
            { address: "100.64.5.10", family: 4, interfaceName: "en0" },
            { address: "fd7a:115c:a1e0::99", family: 6, interfaceName: "eth0" },
        ]);

        // Cap at default maxOverlayAddresses (4) when 20 synthetic overlay interfaces exist.
        const manyIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {};

        for (let i = 0; i < 20; i += 1) {
            const label = String(i).padStart(2, "0");

            manyIfaces[`tailscale${label}`] = [iface4(`100.64.10.${i + 1}`)];
        }

        const capped = listLocalTailscaleOverlayAddresses(manyIfaces);

        assert.equal(capped.length, 4);
        assert.deepEqual(
            capped.map((item) => item.address),
            ["100.64.10.1", "100.64.10.2", "100.64.10.3", "100.64.10.4"],
        );
    });
});

describe("2. Strict *.ts.net MagicDNS validation", () => {
    test("accepts valid 3+-label *.ts.net hostnames and normalizes case and trailing dot", () => {
        assert.deepEqual(normalizeTailscaleMagicDnsHostname("macbook-sim.tail-test.ts.net"), {
            hostname: "macbook-sim.tail-test.ts.net",
            url: "https://macbook-sim.tail-test.ts.net",
        });

        assert.deepEqual(normalizeTailscaleMagicDnsHostname("MACBOOK-SIM.Tail-Test.TS.NET."), {
            hostname: "macbook-sim.tail-test.ts.net",
            url: "https://macbook-sim.tail-test.ts.net",
        });

        assert.deepEqual(normalizeTailscaleMagicDnsHostname("sub.macbook-sim.tail-test.ts.net"), {
            hostname: "sub.macbook-sim.tail-test.ts.net",
            url: "https://sub.macbook-sim.tail-test.ts.net",
        });
    });

    test("rejects non-MagicDNS names, 2-label names, IPs, ports, paths, userinfo, whitespace, bad hyphens, and tunnels", () => {
        const invalid = [
            "",
            "macbook.local",
            "localhost",
            "macbook.example.com",
            "macbook.ts.net.example.com",
            "foo.ts.net",
            "ts.net",
            ".ts.net",
            "100.64.0.1",
            "127.0.0.1",
            "fd7a:115c:a1e0::1",
            "[fd7a:115c:a1e0::1]",
            "macbook-sim.tail-test.ts.net:443",
            "macbook-sim.tail-test.ts.net:8443",
            "macbook-sim.tail-test.ts.net/peer/v1/descriptor",
            "macbook-sim.tail-test.ts.net?foo=1",
            "macbook-sim.tail-test.ts.net#frag",
            "user@macbook-sim.tail-test.ts.net",
            "user:pass@macbook-sim.tail-test.ts.net",
            " macbook-sim.tail-test.ts.net",
            "macbook-sim.tail-test.ts.net ",
            "macbook sim.tail-test.ts.net",
            "macbook-sim.tail-test.ts.net\n",
            "-macbook.tail-test.ts.net",
            "macbook-.tail-test.ts.net",
            "macbook.-tail.ts.net",
            "macbook.tail-.ts.net",
            "macbook..tail-test.ts.net",
            "macbook-sim.tail-test.ts.net..",
            "https://macbook-sim.tail-test.ts.net",
            "demo.trycloudflare.com",
            "demo.ngrok-free.app",
            "demo.ngrok.io",
            "demo.loca.lt",
        ];

        for (const candidate of invalid) {
            assert.equal(
                normalizeTailscaleMagicDnsHostname(candidate),
                null,
                `expected '${candidate}' to be rejected`,
            );
        }
    });
});

describe("3. 3-tier FCrDNS resolution, stale PTR rejection, and PTR bounds", () => {
    const host = "macbook-sim.tail-test.ts.net";
    const hostCert = pki.issueLeafCert("tier-host", host);

    async function startDescriptorHttpsServer(identity = generateEphemeralPeerIdentity()) {
        const coordinator = new SelfProbeCoordinator();
        let requestCount = 0;
        const server = createHttpsServer({ key: hostCert.key, cert: hostCert.cert }, (req, res) => {
            requestCount += 1;

            if (req.method === "GET" && req.url === "/peer/v1/descriptor") {
                const body = JSON.stringify(
                    buildPeerDescriptor(identity, DEFAULT_LOCAL_PEER_CAPABILITIES),
                );
                const rawBody = Buffer.from(body, "utf8");
                const proof = coordinator.fulfillRequest(
                    req.headers[PEER_SELF_PROBE_NONCE_HEADER],
                    rawBody,
                    identity.id,
                );
                const headers: Record<string, string> = {
                    "content-type": "application/json",
                };

                if (proof !== null) {
                    headers[PEER_SELF_PROBE_PROOF_HEADER] = proof;
                }

                res.writeHead(200, headers);
                res.end(rawBody);

                return;
            }

            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const port = (server.address() as { port: number }).port;
        const beginSelfProbeAttempt: BeginSelfProbeAttempt = (input) =>
            coordinator.beginAttempt(input);

        return {
            identity,
            port,
            coordinator,
            beginSelfProbeAttempt,
            getRequestCount: () => requestCount,
            async close(): Promise<void> {
                coordinator.clear();
                server.closeAllConnections();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            },
        };
    }

    test("Tier 1 (OS lookupService + osForwardLookup) succeeds and short-circuits Tier 2 and Tier 3", async () => {
        const srv = await startDescriptorHttpsServer();
        let tier2Calls = 0;
        let tier3Calls = 0;

        try {
            const found = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({ tailscale0: [iface4("100.64.11.1")] }),
                    osLookupService: async () => ({ hostname: host, service: "https" }),
                    osForwardLookup: async () => ["100.64.11.1"],
                    systemReverse: async () => {
                        tier2Calls += 1;

                        return [];
                    },
                    systemForward: async () => {
                        tier2Calls += 1;

                        return [];
                    },
                    tailscaleReverse: async () => {
                        tier3Calls += 1;

                        return [];
                    },
                    tailscaleForward: async () => {
                        tier3Calls += 1;

                        return [];
                    },
                    ca: pki.caCertPem,
                    connectOverride: () => ({ address: "127.0.0.1", family: 4, port: srv.port }),
                },
            );

            assert.deepEqual(found, {
                url: `https://${host}`,
                source: "discovered",
                transportMode: "https",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });
            assert.equal(tier2Calls, 0);
            assert.equal(tier3Calls, 0);
            assert.equal(srv.getRequestCount(), 1);
            assert.equal(srv.coordinator.pendingCount, 0);
        } finally {
            await srv.close();
        }
    });

    test("Tier 1 miss falls through to Tier 2 (systemReverse + systemForward) and skips Tier 3", async () => {
        const srv = await startDescriptorHttpsServer();
        let tier2ReverseCalls = 0;
        let tier2ForwardCalls = 0;
        let tier3Calls = 0;

        try {
            const found = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({ tailscale0: [iface4("100.64.11.2")] }),
                    osLookupService: async () => ({ hostname: "macbook.local", service: "https" }),
                    osForwardLookup: async () => [],
                    systemReverse: async (addr) => {
                        tier2ReverseCalls += 1;

                        return addr === "100.64.11.2" ? [host] : [];
                    },
                    systemForward: async (name, family) => {
                        tier2ForwardCalls += 1;

                        return name === host && family === 4 ? ["100.64.11.2"] : [];
                    },
                    tailscaleReverse: async () => {
                        tier3Calls += 1;

                        return [];
                    },
                    tailscaleForward: async () => {
                        tier3Calls += 1;

                        return [];
                    },
                    ca: pki.caCertPem,
                    connectOverride: () => ({ address: "127.0.0.1", family: 4, port: srv.port }),
                },
            );

            assert.equal(found?.url, `https://${host}`);
            assert.equal(tier2ReverseCalls, 1);
            assert.equal(tier2ForwardCalls, 1);
            assert.equal(tier3Calls, 0);
            assert.equal(srv.coordinator.pendingCount, 0);
        } finally {
            await srv.close();
        }
    });

    test("Tier 1 & 2 miss falls through to Tier 3 (tailscaleReverse + tailscaleForward) for both IPv4 and IPv6", async () => {
        const srv = await startDescriptorHttpsServer();

        try {
            // IPv4 overlay via Tier 3.
            let v4Tier3Rev = 0;
            let v4Tier3Fwd = 0;
            const foundV4 = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({ tailscale0: [iface4("100.64.11.3")] }),
                    osLookupService: async () => {
                        throw new Error("ENOTFOUND");
                    },
                    osForwardLookup: async () => [],
                    systemReverse: async () => {
                        throw new Error("ENOTFOUND");
                    },
                    systemForward: async () => [],
                    tailscaleReverse: async (addr, family) => {
                        v4Tier3Rev += 1;
                        assert.equal(addr, "100.64.11.3");
                        assert.equal(family, 4);

                        return [`${host}.`];
                    },
                    tailscaleForward: async (name, family) => {
                        v4Tier3Fwd += 1;
                        assert.equal(name, host);
                        assert.equal(family, 4);

                        return ["100.64.11.3"];
                    },
                    ca: pki.caCertPem,
                    connectOverride: () => ({ address: "127.0.0.1", family: 4, port: srv.port }),
                },
            );

            assert.equal(foundV4?.url, `https://${host}`);
            assert.equal(v4Tier3Rev, 1);
            assert.equal(v4Tier3Fwd, 1);
            assert.equal(srv.coordinator.pendingCount, 0);

            // IPv6 overlay via Tier 3 (with expanded uppercase forward IPv6 matching compressed local IPv6).
            let v6Tier3Rev = 0;
            let v6Tier3Fwd = 0;
            const foundV6 = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({
                        utun5: [iface6("fd7a:115c:a1e0::1234")],
                    }),
                    osLookupService: async () => {
                        throw new Error("ENOTFOUND");
                    },
                    osForwardLookup: async () => [],
                    systemReverse: async () => [],
                    systemForward: async () => [],
                    tailscaleReverse: async (addr, family) => {
                        v6Tier3Rev += 1;
                        assert.equal(addr, "fd7a:115c:a1e0::1234");
                        assert.equal(family, 6);

                        return [host.toUpperCase()];
                    },
                    tailscaleForward: async (name, family) => {
                        v6Tier3Fwd += 1;
                        assert.equal(name, host);
                        assert.equal(family, 6);

                        return ["FD7A:115C:A1E0:0000:0000:0000:0000:1234"];
                    },
                    ca: pki.caCertPem,
                    connectOverride: (target) => {
                        assert.equal(target.family, 6);
                        assert.equal(target.address, "fd7a:115c:a1e0::1234");

                        return { address: "127.0.0.1", family: 4, port: srv.port };
                    },
                },
            );

            assert.equal(foundV6?.url, `https://${host}`);
            assert.equal(v6Tier3Rev, 1);
            assert.equal(v6Tier3Fwd, 1);
            assert.equal(srv.coordinator.pendingCount, 0);
        } finally {
            await srv.close();
        }
    });

    test("stale PTR (wrong forward IP, empty forward, or forward error) is rejected BEFORE any HTTPS probe", async () => {
        const identity = generateEphemeralPeerIdentity();
        const coordinator = new SelfProbeCoordinator();
        let probeAttempts = 0;

        const runStaleCase = async (
            forwardFn: () => Promise<readonly string[]>,
        ): Promise<DefaultPeerEndpoint | null> =>
            await discoverExternalTailscaleServe(
                {
                    expectedIdentity: identity,
                    beginSelfProbeAttempt: (input) => coordinator.beginAttempt(input),
                },
                {
                    networkInterfaces: () => ({ tailscale0: [iface4("100.64.22.1")] }),
                    osLookupService: async () => ({
                        hostname: "stale.tail-test.ts.net",
                        service: "https",
                    }),
                    osForwardLookup: forwardFn,
                    systemReverse: async () => ["stale.tail-test.ts.net"],
                    systemForward: forwardFn,
                    tailscaleReverse: async () => ["stale.tail-test.ts.net"],
                    tailscaleForward: forwardFn,
                    connectOverride: () => {
                        probeAttempts += 1;

                        return { address: "127.0.0.1", family: 4, port: 1 };
                    },
                },
            );

        assert.equal(await runStaleCase(async () => ["100.64.99.99"]), null);
        assert.equal(await runStaleCase(async () => []), null);
        assert.equal(
            await runStaleCase(async () => {
                throw new Error("SERVFAIL");
            }),
            null,
        );
        assert.equal(probeAttempts, 0);
        assert.equal(coordinator.pendingCount, 0);
    });

    test("excessive PTR records (50 valid *.ts.net names) are strictly bounded to <= 4 candidates and <= 4 probes", async () => {
        const identity = generateEphemeralPeerIdentity();
        const coordinator = new SelfProbeCoordinator();
        const fiftyNames = Array.from({ length: 50 }, (_, idx) => `node-${idx}.tail-test.ts.net`);
        let forwardLookups = 0;
        let probeAttempts = 0;
        const rejectCert = pki.issueLeafCert("reject-many", "other-host.tail-test.ts.net");
        const server = createHttpsServer(
            { key: rejectCert.key, cert: rejectCert.cert },
            (_req, res) => {
                res.writeHead(404);
                res.end();
            },
        );

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const port = (server.address() as { port: number }).port;

        try {
            const started = Date.now();
            const found = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: identity,
                    beginSelfProbeAttempt: (input) => coordinator.beginAttempt(input),
                },
                {
                    networkInterfaces: () => ({ tailscale0: [iface4("100.64.33.1")] }),
                    osLookupService: async () => {
                        throw new Error("ENOTFOUND");
                    },
                    osForwardLookup: async () => [],
                    systemReverse: async () => fiftyNames,
                    systemForward: async () => {
                        forwardLookups += 1;

                        return ["100.64.33.1"];
                    },
                    tailscaleReverse: async () => [],
                    tailscaleForward: async () => [],
                    ca: pki.caCertPem,
                    connectOverride: () => {
                        probeAttempts += 1;

                        return { address: "127.0.0.1", family: 4, port };
                    },
                },
            );
            const elapsedMs = Date.now() - started;

            assert.equal(found, null);
            assert.equal(forwardLookups, EXTERNAL_SERVE_MAX_PROBES);
            assert.equal(probeAttempts, EXTERNAL_SERVE_MAX_PROBES);
            assert.equal(coordinator.pendingCount, 0);
            assert.ok(elapsedMs < 5_000, `expected bounded completion, took ${elapsedMs}ms`);
        } finally {
            coordinator.clear();
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("incremental scheduling: working IPv4 candidate succeeds over real TLS with 0 slow IPv6 DNS calls, and failed-first IPv4 falls through to working IPv6", async () => {
        const srv = await startDescriptorHttpsServer();
        const rejectCert = pki.issueLeafCert("reject-first-v4", "bad-v4.tail-test.ts.net");
        const badServer = createHttpsServer(
            { key: rejectCert.key, cert: rejectCert.cert },
            (_req, res) => {
                res.writeHead(404);
                res.end();
            },
        );

        await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));

        const badPort = (badServer.address() as { port: number }).port;

        try {
            // Case A: working IPv4 candidate + hanging IPv6 DNS -> succeeds immediately with 0 IPv6 DNS calls.
            let ipv6DnsCalls = 0;
            const foundFast = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({
                        tailscale0: [iface4("100.64.44.1"), iface6("fd7a:115c:a1e0::4401")],
                    }),
                    osLookupService: async (addr) => {
                        if (addr.includes(":")) {
                            ipv6DnsCalls += 1;

                            return await new Promise(() => {});
                        }

                        return { hostname: host, service: "https" };
                    },
                    osForwardLookup: async (name, family) =>
                        name === host && family === 4 ? ["100.64.44.1"] : [],
                    systemReverse: async () => [],
                    systemForward: async () => [],
                    tailscaleReverse: async () => [],
                    tailscaleForward: async () => [],
                    ca: pki.caCertPem,
                    connectOverride: () => ({ address: "127.0.0.1", family: 4, port: srv.port }),
                },
            );

            assert.equal(foundFast?.url, `https://${host}`);
            assert.equal(ipv6DnsCalls, 0);
            assert.equal(srv.coordinator.pendingCount, 0);

            // Case B: IPv4 candidate fails real TLS probe -> falls through to viable IPv6 candidate and disposes every attempt.
            const probedHosts: string[] = [];
            const foundFallback = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    beginSelfProbeAttempt: srv.beginSelfProbeAttempt,
                },
                {
                    networkInterfaces: () => ({
                        tailscale0: [iface4("100.64.44.2"), iface6("fd7a:115c:a1e0::4402")],
                    }),
                    osLookupService: async (addr) =>
                        addr === "100.64.44.2"
                            ? { hostname: "bad-v4.tail-test.ts.net", service: "https" }
                            : { hostname: host, service: "https" },
                    osForwardLookup: async (name, family) => {
                        if (name === "bad-v4.tail-test.ts.net" && family === 4) {
                            return ["100.64.44.2"];
                        }

                        if (name === host && family === 6) {
                            return ["fd7a:115c:a1e0::4402"];
                        }

                        return [];
                    },
                    systemReverse: async () => [],
                    systemForward: async () => [],
                    tailscaleReverse: async () => [],
                    tailscaleForward: async () => [],
                    ca: pki.caCertPem,
                    connectOverride: (target) => {
                        probedHosts.push(target.hostname);

                        return {
                            address: "127.0.0.1",
                            family: 4,
                            port: target.hostname === host ? srv.port : badPort,
                        };
                    },
                },
            );

            assert.equal(foundFallback?.url, `https://${host}`);
            assert.deepEqual(probedHosts, ["bad-v4.tail-test.ts.net", host]);
            assert.equal(srv.coordinator.pendingCount, 0);
        } finally {
            badServer.closeAllConnections();
            await new Promise<void>((resolve) => badServer.close(() => resolve()));
            await srv.close();
        }
    });
});

describe("4. Real CA-verified HTTPS external Serve happy path & ephemeral self-probe proof", () => {
    function sendRawHttpGet(
        port: number,
        path: string,
        headers: Record<string, string | readonly string[]> = {},
    ): Promise<{
        readonly status: number;
        readonly headers: IncomingHttpHeaders;
        readonly rawBody: Buffer;
    }> {
        return new Promise((resolve, reject) => {
            const req = httpRequest(
                {
                    hostname: "127.0.0.1",
                    port,
                    method: "GET",
                    path,
                    headers: headers as Record<string, string | string[]>,
                    agent: false,
                },
                (res) => {
                    void (async () => {
                        const rawBody = await readIncomingBody(res);

                        resolve({
                            status: res.statusCode ?? 0,
                            headers: res.headers,
                            rawBody,
                        });
                    })();
                },
            );

            req.on("error", reject);
            req.end();
        });
    }

    test("GET /api/peers discovers external Serve endpoint over real CA-verified HTTPS with ephemeral self-probe proof and zero credential headers", async () => {
        const dirB = mkdtempSync(join(root, "serve-happy-b-"));
        const workB = join(dirB, "Pocket-work");

        mkdirSync(workB, { recursive: true });

        const hostname = "macbook-sim.tail-test.ts.net";
        const leafCert = pki.issueLeafCert("happy-macbook", hostname);
        const proxy = await startHttpsReverseProxy({
            cert: leafCert,
            initialTargetPort: null,
        });
        const model = scriptedModel();
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: workB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);

        proxy.setTargetPort(httpB.port);

        try {
            const ownerCookie = await loginCookie(httpB.baseUrl, appB.config.ownerToken);
            const res = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(res.status, 200);
            assert.deepEqual(res.body.pairingDefaults?.endpoint, {
                url: `https://${hostname}`,
                source: "discovered",
                transportMode: "https",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });

            // Verify probe hit ONLY `/peer/v1/descriptor`, sent an ephemeral nonce, received
            // a valid 64-hex proof header, and sent ZERO credential headers.
            assert.equal(proxy.recorded.length, 1);

            const probeReq = proxy.recorded[0]!;
            const sentNonce = probeReq.headers[PEER_SELF_PROBE_NONCE_HEADER];
            const receivedProof = probeReq.responseHeaders?.[PEER_SELF_PROBE_PROOF_HEADER];

            assert.equal(probeReq.method, "GET");
            assert.equal(probeReq.url, "/peer/v1/descriptor");
            assert.equal(typeof sentNonce, "string");
            assert.match(sentNonce as string, /^[0-9a-f]{32}$/);
            assert.equal(typeof receivedProof, "string");
            assert.match(receivedProof as string, /^[0-9a-f]{64}$/);
            assert.equal(probeReq.headers.cookie, undefined);
            assert.equal(probeReq.headers.authorization, undefined);
            assert.equal(probeReq.headers["x-owner-token"], undefined);
            assert.equal(probeReq.headers["x-pocket"], undefined);
            assert.equal(probeReq.headers["proxy-authorization"], undefined);

            // Also verify via direct SelfProbeCoordinator happy path that zero pending probes leak
            // after completion.
            const coordinator = new SelfProbeCoordinator();
            const identity = appB.peerService()!.publicIdentity();
            let observedNonce: string | readonly string[] | undefined;
            let emittedProof: string | null = null;
            const directServer = createHttpsServer(
                { key: leafCert.key, cert: leafCert.cert },
                (req, res) => {
                    observedNonce = req.headers[PEER_SELF_PROBE_NONCE_HEADER];
                    assert.equal(req.headers.cookie, undefined);
                    assert.equal(req.headers.authorization, undefined);
                    assert.equal(req.headers["x-owner-token"], undefined);
                    assert.equal(req.headers["x-pocket"], undefined);
                    assert.equal(req.headers["proxy-authorization"], undefined);

                    const rawBody = Buffer.from(
                        JSON.stringify(
                            appB.peerService()!.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES),
                        ),
                        "utf8",
                    );

                    emittedProof = coordinator.fulfillRequest(observedNonce, rawBody, identity.id);

                    const headers: Record<string, string> = {
                        "content-type": "application/json",
                    };

                    if (emittedProof !== null) {
                        headers[PEER_SELF_PROBE_PROOF_HEADER] = emittedProof;
                    }

                    res.writeHead(200, headers);
                    res.end(rawBody);
                },
            );

            await new Promise<void>((resolve) => directServer.listen(0, "127.0.0.1", resolve));

            const directPort = (directServer.address() as { port: number }).port;

            try {
                const directEndpoint = await discoverExternalTailscaleServe(
                    {
                        expectedIdentity: identity,
                        beginSelfProbeAttempt: (input) => coordinator.beginAttempt(input),
                    },
                    makeStandardDiscoveryOptions({
                        hostname,
                        proxyPort: directPort,
                    }),
                );

                assert.equal(directEndpoint?.url, `https://${hostname}`);
                assert.equal(typeof observedNonce, "string");
                assert.match(String(observedNonce), /^[0-9a-f]{32}$/);
                assert.equal(typeof emittedProof, "string");
                assert.match(String(emittedProof), /^[0-9a-f]{64}$/);
                assert.equal(coordinator.pendingCount, 0);
            } finally {
                coordinator.clear();
                directServer.closeAllConnections();
                await new Promise<void>((resolve) => directServer.close(() => resolve()));
            }
        } finally {
            await proxy.close();
            await httpB.close();
            await appB.close();
        }
    });

    test("normal GET /peer/v1/descriptor compatibility, zero unknown-nonce oracle, and single-use HTTP proof replay rejection", async () => {
        const dirB = mkdtempSync(join(root, "serve-descriptor-compat-"));
        const model = scriptedModel();
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);
        const service = appB.peerService()!;
        const expectedDescriptor = service.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES);
        const expectedPeerId = service.publicIdentity().id;

        try {
            // (a) Ordinary GET /peer/v1/descriptor with no nonce header returns exact descriptor
            //     and NO x-peer-self-probe-proof header.
            const ordinary = await sendRawHttpGet(httpB.port, "/peer/v1/descriptor");

            assert.equal(ordinary.status, 200);
            assert.equal(ordinary.headers[PEER_SELF_PROBE_PROOF_HEADER], undefined);

            const parsedOrdinary = JSON.parse(ordinary.rawBody.toString("utf8")) as Record<
                string,
                unknown
            >;

            assert.deepEqual(Object.keys(parsedOrdinary).sort(), [
                "capabilities",
                "peerId",
                "protocolVersion",
                "publicKey",
            ]);
            assert.deepEqual(parsedOrdinary, expectedDescriptor);

            // (b) Unknown random 32-hex nonce, malformed nonces, and duplicate nonce headers all
            //     return normal 200 descriptor with NO proof header (never an echo/signing oracle).
            const nonMatchingHeaderCases: readonly (string | readonly string[])[] = [
                "0123456789abcdef0123456789abcdef",
                "",
                "not-hex!",
                "a".repeat(31),
                "a".repeat(33),
                "A".repeat(32),
                ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"],
            ];

            for (const headerValue of nonMatchingHeaderCases) {
                const res = await sendRawHttpGet(httpB.port, "/peer/v1/descriptor", {
                    [PEER_SELF_PROBE_NONCE_HEADER]: headerValue,
                });

                assert.equal(res.status, 200);
                assert.equal(res.headers[PEER_SELF_PROBE_PROOF_HEADER], undefined);
                assert.deepEqual(JSON.parse(res.rawBody.toString("utf8")), expectedDescriptor);
            }

            // (c) Real single-use proof over HTTP: duplicate header even carrying a valid nonce
            //     does not mint a proof; first single-header request mints a valid response-bound
            //     proof; replaying the same nonce a second time yields NO proof.
            const dupAttempt = service.beginSelfProbeAttempt({
                candidateUrl: "https://macbook-sim.tail-test.ts.net",
                ttlMs: 1_000,
            });

            try {
                const dupValid = await sendRawHttpGet(httpB.port, "/peer/v1/descriptor", {
                    [PEER_SELF_PROBE_NONCE_HEADER]: [dupAttempt.nonce, dupAttempt.nonce],
                });

                assert.equal(dupValid.status, 200);
                assert.equal(dupValid.headers[PEER_SELF_PROBE_PROOF_HEADER], undefined);
            } finally {
                dupAttempt.dispose();
            }

            const attempt = service.beginSelfProbeAttempt({
                candidateUrl: "https://macbook-sim.tail-test.ts.net",
                ttlMs: 1_000,
            });

            try {
                // First legitimate single-header use mints a valid 64-hex proof.
                const firstUse = await sendRawHttpGet(httpB.port, "/peer/v1/descriptor", {
                    [PEER_SELF_PROBE_NONCE_HEADER]: attempt.nonce,
                });
                const proof = firstUse.headers[PEER_SELF_PROBE_PROOF_HEADER];

                assert.equal(firstUse.status, 200);
                assert.equal(typeof proof, "string");
                assert.match(proof as string, /^[0-9a-f]{64}$/);
                assert.equal(attempt.verifyResponse(proof, firstUse.rawBody, expectedPeerId), true);

                // Replaying the exact same nonce a second time yields NO proof header.
                const replayUse = await sendRawHttpGet(httpB.port, "/peer/v1/descriptor", {
                    [PEER_SELF_PROBE_NONCE_HEADER]: attempt.nonce,
                });

                assert.equal(replayUse.status, 200);
                assert.equal(replayUse.headers[PEER_SELF_PROBE_PROOF_HEADER], undefined);
            } finally {
                attempt.dispose();
            }
        } finally {
            await httpB.close();
            await appB.close();
        }
    });

    test("SelfProbeCoordinator enforces single-use, per-candidate/body/peerId binding, TTL expiry, clear/dispose, zero unknown-nonce state, and bounded capacity", () => {
        assert.equal(PEER_SELF_PROBE_NONCE_HEADER, "x-peer-self-probe-nonce");
        assert.equal(PEER_SELF_PROBE_PROOF_HEADER, "x-peer-self-probe-proof");
        assert.equal(EXTERNAL_SERVE_MAX_PENDING_PROBES, 8);
        assert.equal(EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS, 2_000);

        const idA = generateEphemeralPeerIdentity();
        const idOther = generateEphemeralPeerIdentity();
        const bodyA = Buffer.from(
            JSON.stringify(buildPeerDescriptor(idA, DEFAULT_LOCAL_PEER_CAPABILITIES)),
            "utf8",
        );
        const tamperedBodyA = Buffer.from(`${bodyA.toString("utf8")} `, "utf8");

        let fakeNow = 1_700_000_000_000;
        const coordinator = new SelfProbeCoordinator({
            clock: { now: () => fakeNow },
        });

        // 1. Unknown, malformed, missing, and duplicate nonces yield null and create ZERO state.
        assert.equal(coordinator.pendingCount, 0);
        assert.equal(coordinator.fulfillRequest(undefined, bodyA, idA.id), null);
        assert.equal(coordinator.fulfillRequest("", bodyA, idA.id), null);
        assert.equal(coordinator.fulfillRequest("not-hex", bodyA, idA.id), null);
        assert.equal(
            coordinator.fulfillRequest("0123456789abcdef0123456789abcdef", bodyA, idA.id),
            null,
        );
        assert.equal(
            coordinator.fulfillRequest(
                ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"],
                bodyA,
                idA.id,
            ),
            null,
        );
        assert.equal(coordinator.pendingCount, 0);

        // 2. Single-use fulfillment + per-candidate, body-bytes, and peerId binding.
        const mintFulfilled = (candidateUrl: string) => {
            const handle = coordinator.beginAttempt({ candidateUrl, ttlMs: 1_000 });
            const mintedProof = coordinator.fulfillRequest(handle.nonce, bodyA, idA.id);

            assert.equal(typeof mintedProof, "string");
            assert.match(mintedProof as string, /^[0-9a-f]{64}$/);

            return { handle, proof: mintedProof as string };
        };

        const attemptA = coordinator.beginAttempt({
            candidateUrl: "https://a.tail-test.ts.net",
            ttlMs: 1_000,
        });
        const attemptB = coordinator.beginAttempt({
            candidateUrl: "https://b.tail-test.ts.net",
            ttlMs: 1_000,
        });

        assert.equal(coordinator.pendingCount, 2);
        assert.match(attemptA.nonce, /^[0-9a-f]{32}$/);
        assert.match(attemptB.nonce, /^[0-9a-f]{32}$/);
        assert.notEqual(attemptA.nonce, attemptB.nonce);

        // Duplicate header containing even a valid nonce is rejected without signing.
        assert.equal(
            coordinator.fulfillRequest([attemptB.nonce, attemptB.nonce], bodyA, idA.id),
            null,
        );

        const proofA = coordinator.fulfillRequest(attemptA.nonce, bodyA, idA.id);

        assert.equal(typeof proofA, "string");
        assert.match(proofA as string, /^[0-9a-f]{64}$/);

        // Replaying the same valid nonce a second time yields null (strictly single-use).
        assert.equal(coordinator.fulfillRequest(attemptA.nonce, bodyA, idA.id), null);

        // Proof minted for candidate A is rejected when verified against candidate B, and
        // succeeds for exact matching candidate A + rawBody + peerId.
        assert.equal(attemptB.verifyResponse(proofA ?? undefined, bodyA, idA.id), false);
        assert.equal(attemptA.verifyResponse(proofA ?? undefined, bodyA, idA.id), true);

        // Disposing both attempts immediately drops pendingCount to 0.
        attemptA.dispose();
        attemptB.dispose();
        assert.equal(coordinator.pendingCount, 0);
        assert.equal(coordinator.fulfillRequest(attemptB.nonce, bodyA, idA.id), null);

        // Tampered response bytes, different peerId, missing/forged/duplicate proof headers all fail.
        const tamperedCase = mintFulfilled("https://a.tail-test.ts.net");

        assert.equal(
            tamperedCase.handle.verifyResponse(tamperedCase.proof, tamperedBodyA, idA.id),
            false,
        );
        tamperedCase.handle.dispose();

        const wrongPeerCase = mintFulfilled("https://a.tail-test.ts.net");

        assert.equal(
            wrongPeerCase.handle.verifyResponse(wrongPeerCase.proof, bodyA, idOther.id),
            false,
        );
        wrongPeerCase.handle.dispose();

        const missingProofCase = mintFulfilled("https://a.tail-test.ts.net");

        assert.equal(missingProofCase.handle.verifyResponse(undefined, bodyA, idA.id), false);
        missingProofCase.handle.dispose();

        const forgedProofCase = mintFulfilled("https://a.tail-test.ts.net");

        assert.equal(forgedProofCase.handle.verifyResponse("f".repeat(64), bodyA, idA.id), false);
        forgedProofCase.handle.dispose();

        const dupProofCase = mintFulfilled("https://a.tail-test.ts.net");

        assert.equal(
            dupProofCase.handle.verifyResponse(
                [dupProofCase.proof, dupProofCase.proof],
                bodyA,
                idA.id,
            ),
            false,
        );
        dupProofCase.handle.dispose();
        assert.equal(coordinator.pendingCount, 0);

        // 3. Fake-clock TTL expiry fails both fulfillRequest and verifyResponse (and clamps max TTL).
        const expiringUnfulfilled = coordinator.beginAttempt({
            candidateUrl: "https://a.tail-test.ts.net",
            ttlMs: 500,
        });

        fakeNow += 501;

        assert.equal(coordinator.fulfillRequest(expiringUnfulfilled.nonce, bodyA, idA.id), null);
        assert.equal(expiringUnfulfilled.verifyResponse("a".repeat(64), bodyA, idA.id), false);
        expiringUnfulfilled.dispose();

        const expiringAfterFulfill = coordinator.beginAttempt({
            candidateUrl: "https://a.tail-test.ts.net",
            ttlMs: 500,
        });
        const proofBeforeExpiry = coordinator.fulfillRequest(
            expiringAfterFulfill.nonce,
            bodyA,
            idA.id,
        );

        assert.equal(typeof proofBeforeExpiry, "string");

        fakeNow += 501;

        assert.equal(
            expiringAfterFulfill.verifyResponse(proofBeforeExpiry ?? undefined, bodyA, idA.id),
            false,
        );
        expiringAfterFulfill.dispose();

        const clampedAttempt = coordinator.beginAttempt({
            candidateUrl: "https://a.tail-test.ts.net",
            ttlMs: 60_000,
        });

        fakeNow += EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS + 1;

        assert.equal(coordinator.fulfillRequest(clampedAttempt.nonce, bodyA, idA.id), null);
        clampedAttempt.dispose();
        assert.equal(coordinator.pendingCount, 0);

        // 4. clear() immediately invalidates pending and fulfilled attempts and drops pendingCount to 0.
        const toClearFulfilled = coordinator.beginAttempt({
            candidateUrl: "https://a.tail-test.ts.net",
            ttlMs: 1_000,
        });
        const toClearPending = coordinator.beginAttempt({
            candidateUrl: "https://b.tail-test.ts.net",
            ttlMs: 1_000,
        });
        const proofBeforeClear = coordinator.fulfillRequest(toClearFulfilled.nonce, bodyA, idA.id);

        assert.equal(typeof proofBeforeClear, "string");
        coordinator.clear();
        assert.equal(coordinator.pendingCount, 0);
        assert.equal(
            toClearFulfilled.verifyResponse(proofBeforeClear ?? undefined, bodyA, idA.id),
            false,
        );
        assert.equal(coordinator.fulfillRequest(toClearPending.nonce, bodyA, idA.id), null);

        // 5. Bounded pending capacity: inserting > maxPending (8) never grows pendingCount past 8.
        const attempts: SelfProbeAttemptHandle[] = [];

        for (let i = 0; i < EXTERNAL_SERVE_MAX_PENDING_PROBES + 7; i += 1) {
            attempts.push(
                coordinator.beginAttempt({
                    candidateUrl: `https://node-${i}.tail-test.ts.net`,
                    ttlMs: 1_000,
                }),
            );
            assert.ok(coordinator.pendingCount <= EXTERNAL_SERVE_MAX_PENDING_PROBES);
        }

        assert.equal(coordinator.pendingCount, EXTERNAL_SERVE_MAX_PENDING_PROBES);

        // Oldest attempt was evicted; newest attempt still succeeds cleanly.
        assert.equal(coordinator.fulfillRequest(attempts[0]!.nonce, bodyA, idA.id), null);

        const newest = attempts[attempts.length - 1]!;
        const newestProof = coordinator.fulfillRequest(newest.nonce, bodyA, idA.id);

        assert.equal(typeof newestProof, "string");
        assert.equal(newest.verifyResponse(newestProof ?? undefined, bodyA, idA.id), true);

        coordinator.clear();
        assert.equal(coordinator.pendingCount, 0);
    });
});

describe("5. Security negatives (all fail closed to endpoint: null)", () => {
    const hostname = "macbook-sim.tail-test.ts.net";
    const validLeafCert = pki.issueLeafCert("sec-neg-valid", hostname);

    test("another Pocket (nodeC) behind valid HTTPS cert is rejected (identity mismatch + zero unknown-nonce proof)", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-other-b-"));
        const dirC = mkdtempSync(join(root, "serve-neg-other-c-"));
        const model = scriptedModel();
        const appC = await PocketApp.open({
            dataDir: dirC,
            defaultCwd: dirC,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "other-pocket-c",
        });

        appC.enablePeers();

        const httpC = await startAppHttpServer(appC);
        const proxy = await startHttpsReverseProxy({
            cert: validLeafCert,
            initialTargetPort: httpC.port,
        });
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);

        try {
            const cookieB = await loginCookie(httpB.baseUrl, appB.config.ownerToken);
            const res = await fetchApiPeers(httpB.baseUrl, cookieB);

            assert.equal(res.status, 200);
            assert.equal(res.body.pairingDefaults?.endpoint, null);
            assert.equal(proxy.recorded.length, 1);
            assert.equal(typeof proxy.recorded[0]?.headers[PEER_SELF_PROBE_NONCE_HEADER], "string");
            assert.equal(
                proxy.recorded[0]?.responseHeaders?.[PEER_SELF_PROBE_PROOF_HEADER],
                undefined,
            );
        } finally {
            await proxy.close();
            await httpB.close();
            await httpC.close();
            await appB.close();
            await appC.close();
        }
    });

    test("replayed/static descriptor of Pocket B is rejected even when concurrent ordinary GET /peer/v1/descriptor traffic hits Pocket B during the probe window", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-replay-b-"));
        const model = scriptedModel();
        let staticDescriptorJson = "";
        let httpBBaseUrl = "";
        let replayHits = 0;
        let concurrentOrdinaryHits = 0;

        const proxy = await startHttpsReverseProxy({
            cert: validLeafCert,
            initialTargetPort: null,
            onRequest: async (req, res) => {
                if (req.method === "GET" && req.url === "/peer/v1/descriptor") {
                    replayHits += 1;
                    assert.equal(typeof req.headers[PEER_SELF_PROBE_NONCE_HEADER], "string");
                    assert.match(
                        req.headers[PEER_SELF_PROBE_NONCE_HEADER] as string,
                        /^[0-9a-f]{32}$/,
                    );

                    // Issue real concurrent ordinary GET /peer/v1/descriptor requests directly
                    // to Pocket B strictly inside the active self-probe window.
                    const ordinaryResponses = await Promise.all([
                        fetch(`${httpBBaseUrl}/peer/v1/descriptor`),
                        fetch(`${httpBBaseUrl}/peer/v1/descriptor`),
                        fetch(`${httpBBaseUrl}/peer/v1/descriptor`, {
                            headers: {
                                [PEER_SELF_PROBE_NONCE_HEADER]: "0123456789abcdef0123456789abcdef",
                            },
                        }),
                    ]);

                    for (const ordinaryRes of ordinaryResponses) {
                        assert.equal(ordinaryRes.status, 200);
                        assert.equal(ordinaryRes.headers.get(PEER_SELF_PROBE_PROOF_HEADER), null);
                        assert.equal(await ordinaryRes.text(), staticDescriptorJson);
                        concurrentOrdinaryHits += 1;
                    }

                    // Reply with Pocket B's exact public descriptor JSON but NO proof header.
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(staticDescriptorJson);

                    return true;
                }

                return false;
            },
        });

        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);

        httpBBaseUrl = httpB.baseUrl;

        // Snapshot Pocket B's exact genuine public descriptor BEFORE discovery runs.
        const snapshot = appB.peerService()!.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES);

        staticDescriptorJson = JSON.stringify(snapshot);

        try {
            const defaults = await appB.resolvePeerPairingDefaults({ forceRefresh: true });

            assert.equal(replayHits, 1);
            assert.equal(concurrentOrdinaryHits, 3);
            assert.equal(defaults.endpoint, null);
        } finally {
            await proxy.close();
            await httpB.close();
            await appB.close();
        }
    });

    test("missing proof header, forged 64-hex proof header, and tampered descriptor body bytes all fail closed with zero leaked pending probes", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-proof-b-"));
        const model = scriptedModel();
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);
        const service = appB.peerService()!;
        const identity = service.publicIdentity();

        const runAgainstProxy = async (
            proxyPort: number,
            coordinator?: SelfProbeCoordinator,
        ): Promise<DefaultPeerEndpoint | null> =>
            await discoverExternalTailscaleServe(
                {
                    expectedIdentity: identity,
                    beginSelfProbeAttempt:
                        coordinator !== undefined
                            ? (input) => coordinator.beginAttempt(input)
                            : (input) => service.beginSelfProbeAttempt(input),
                },
                makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort,
                }),
            );

        try {
            // (a) Valid upstream Pocket B response with x-peer-self-probe-proof stripped.
            const strippedProofProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => {
                    const nextHeaders = { ...headers };

                    delete nextHeaders[PEER_SELF_PROBE_PROOF_HEADER];

                    return { status, headers: nextHeaders, body };
                },
            });

            try {
                assert.equal(await runAgainstProxy(strippedProofProxy.port), null);
                assert.equal(strippedProofProxy.recorded.length, 1);
            } finally {
                await strippedProofProxy.close();
            }

            // (b) Valid upstream Pocket B response with forged/wrong 64-hex proof header.
            const forgedProofProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => {
                    const realProof = headers[PEER_SELF_PROBE_PROOF_HEADER];
                    const forged =
                        typeof realProof === "string" && realProof.startsWith("0")
                            ? `f${realProof.slice(1)}`
                            : "0".repeat(64);

                    return {
                        status,
                        headers: {
                            ...headers,
                            [PEER_SELF_PROBE_PROOF_HEADER]: forged,
                        },
                        body,
                    };
                },
            });

            try {
                assert.equal(await runAgainstProxy(forgedProofProxy.port), null);
                assert.equal(forgedProofProxy.recorded.length, 1);
            } finally {
                await forgedProofProxy.close();
            }

            // (c) Valid upstream Pocket B response with authentic proof header but 1-byte body mutation
            //     (trailing space still parses as identical JSON, proving byte-level response binding).
            const tamperedBodyProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => {
                    const mutated = Buffer.concat([body, Buffer.from(" ", "utf8")]);

                    return {
                        status,
                        headers: {
                            ...headers,
                            "content-length": String(mutated.byteLength),
                        },
                        body: mutated,
                    };
                },
            });

            try {
                assert.equal(await runAgainstProxy(tamperedBodyProxy.port), null);
                assert.equal(tamperedBodyProxy.recorded.length, 1);
            } finally {
                await tamperedBodyProxy.close();
            }

            // (d) Direct coordinator check: missing/forged proof leaves zero leaked pending entries.
            const coordinator = new SelfProbeCoordinator();
            const wrongProofServer = createHttpsServer(
                { key: validLeafCert.key, cert: validLeafCert.cert },
                (req, res) => {
                    const body = Buffer.from(
                        JSON.stringify(service.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES)),
                        "utf8",
                    );

                    assert.equal(typeof req.headers[PEER_SELF_PROBE_NONCE_HEADER], "string");
                    res.writeHead(200, {
                        "content-type": "application/json",
                        [PEER_SELF_PROBE_PROOF_HEADER]: "a".repeat(64),
                    });
                    res.end(body);
                },
            );

            await new Promise<void>((resolve) => wrongProofServer.listen(0, "127.0.0.1", resolve));

            const wrongProofPort = (wrongProofServer.address() as { port: number }).port;

            try {
                assert.equal(await runAgainstProxy(wrongProofPort, coordinator), null);
                assert.equal(coordinator.pendingCount, 0);
            } finally {
                coordinator.clear();
                wrongProofServer.closeAllConnections();
                await new Promise<void>((resolve) => wrongProofServer.close(() => resolve()));
            }
        } finally {
            await httpB.close();
            await appB.close();
        }
    });

    test("non-Pocket /api/pocket/info-only server behind valid HTTPS cert is rejected", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-info-only-"));
        const model = scriptedModel();
        const proxy = await startHttpsReverseProxy({
            cert: validLeafCert,
            initialTargetPort: null,
            onRequest: (req, res) => {
                if (req.method === "GET" && req.url === "/api/pocket/info") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ name: "pi-pocket", bridge: 1 }));

                    return true;
                }

                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "Not found" }));

                return true;
            },
        });
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        try {
            const defaults = await appB.resolvePeerPairingDefaults({ forceRefresh: true });

            assert.equal(defaults.endpoint, null);
            assert.equal(proxy.recorded.length, 1);
            assert.equal(proxy.recorded[0]?.url, "/peer/v1/descriptor");
        } finally {
            await proxy.close();
            await appB.close();
        }
    });

    test("bad TLS certificates (untrusted self-signed cert and CA-signed wrong SAN) fail closed", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-tls-"));
        const model = scriptedModel();
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);
        const untrustedCert = pki.issueUntrustedSelfSignedCert("untrusted-macbook", hostname);
        const wrongSanCert = pki.issueLeafCert("wrong-san", "wrong-host.tail-test.ts.net");
        const untrustedProxy = await startHttpsReverseProxy({
            cert: untrustedCert,
            initialTargetPort: httpB.port,
        });
        const wrongSanProxy = await startHttpsReverseProxy({
            cert: wrongSanCert,
            initialTargetPort: httpB.port,
        });

        try {
            const service = appB.peerService()!;

            // (a) Untrusted self-signed cert for the expected hostname.
            const resUntrusted = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: service.publicIdentity(),
                    beginSelfProbeAttempt: (input) => service.beginSelfProbeAttempt(input),
                },
                makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort: untrustedProxy.port,
                }),
            );

            assert.equal(resUntrusted, null);

            // (b) CA-signed cert for wrong SAN (`wrong-host.tail-test.ts.net`).
            const resWrongSan = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: service.publicIdentity(),
                    beginSelfProbeAttempt: (input) => service.beginSelfProbeAttempt(input),
                },
                makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort: wrongSanProxy.port,
                }),
            );

            assert.equal(resWrongSan, null);
            assert.equal(untrustedProxy.recorded.length, 0);
            assert.equal(wrongSanProxy.recorded.length, 0);
        } finally {
            await untrustedProxy.close();
            await wrongSanProxy.close();
            await httpB.close();
            await appB.close();
        }
    });

    test("protocol and header violations (302 redirect, gzip, set-cookie/authorization, oversized > 64 KiB) all fail closed", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-proto-"));
        const model = scriptedModel();
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);

        const service = appB.peerService()!;
        const runDiscoveryAgainst = async (proxyPort: number) =>
            await discoverExternalTailscaleServe(
                {
                    expectedIdentity: service.publicIdentity(),
                    beginSelfProbeAttempt: (input) => service.beginSelfProbeAttempt(input),
                },
                makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort,
                }),
            );

        try {
            // (a) 302 redirect to /peer/v1/descriptor (must NOT follow).
            const redirectProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                onRequest: (_req, res) => {
                    res.writeHead(302, {
                        location: `https://${hostname}/peer/v1/descriptor`,
                    });
                    res.end();

                    return true;
                },
            });

            try {
                assert.equal(await runDiscoveryAgainst(redirectProxy.port), null);
                assert.equal(redirectProxy.recorded.length, 1);
            } finally {
                await redirectProxy.close();
            }

            // (b) gzip content-encoding wrapping Pocket B's genuine descriptor.
            const gzipProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => {
                    const compressed = gzipSync(body);

                    return {
                        status,
                        headers: {
                            ...headers,
                            "content-encoding": "gzip",
                            "content-length": String(compressed.byteLength),
                        },
                        body: compressed,
                    };
                },
            });

            try {
                assert.equal(await runDiscoveryAgainst(gzipProxy.port), null);
            } finally {
                await gzipProxy.close();
            }

            // (c.1) Response carrying forbidden `set-cookie` header.
            const setCookieProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => ({
                    status,
                    headers: {
                        ...headers,
                        "set-cookie": "session=injected; HttpOnly",
                    },
                    body,
                }),
            });

            try {
                assert.equal(await runDiscoveryAgainst(setCookieProxy.port), null);
            } finally {
                await setCookieProxy.close();
            }

            // (c.2) Response carrying forbidden `authorization` header.
            const authHeaderProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                transformUpstreamResponse: ({ status, headers, body }) => ({
                    status,
                    headers: {
                        ...headers,
                        authorization: "Bearer leaked-token",
                    },
                    body,
                }),
            });

            try {
                assert.equal(await runDiscoveryAgainst(authHeaderProxy.port), null);
            } finally {
                await authHeaderProxy.close();
            }

            // (d.1) Oversized body (> 64 KiB) with declared Content-Length.
            const oversizedPayload = Buffer.from(
                JSON.stringify({
                    padding: "x".repeat(70 * 1024),
                }),
                "utf8",
            );
            const oversizedDeclaredProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                onRequest: (_req, res) => {
                    res.writeHead(200, {
                        "content-type": "application/json",
                        "content-length": String(oversizedPayload.byteLength),
                    });
                    res.end(oversizedPayload);

                    return true;
                },
            });

            try {
                assert.equal(await runDiscoveryAgainst(oversizedDeclaredProxy.port), null);
            } finally {
                await oversizedDeclaredProxy.close();
            }

            // (d.2) Oversized body (> 64 KiB) streamed chunked without Content-Length.
            const oversizedChunkedProxy = await startHttpsReverseProxy({
                cert: validLeafCert,
                initialTargetPort: httpB.port,
                onRequest: (_req, res) => {
                    res.writeHead(200, {
                        "content-type": "application/json",
                    });
                    res.write(oversizedPayload.subarray(0, 35 * 1024));
                    res.end(oversizedPayload.subarray(35 * 1024));

                    return true;
                },
            });

            try {
                assert.equal(await runDiscoveryAgainst(oversizedChunkedProxy.port), null);
            } finally {
                await oversizedChunkedProxy.close();
            }
        } finally {
            await httpB.close();
            await appB.close();
        }
    });
});

describe("6. Cache, staleness, single-flight, configured bypass, and owner isolation", () => {
    test("coalesces concurrent GET /api/peers, caches within TTL, re-verifies on ?refresh=1 and TTL expiry, respects reach/disablePeers, and isolates guests", async () => {
        const dirB = mkdtempSync(join(root, "serve-cache-b-"));
        const dirC = mkdtempSync(join(root, "serve-cache-c-"));
        const hostname = "macbook-sim.tail-test.ts.net";
        const leafCert = pki.issueLeafCert("cache-macbook", hostname);
        const model = scriptedModel();

        let fakeNow = Date.now();
        let holdLookup: Promise<void> | null = null;
        let lookupStartedResolve: (() => void) | null = null;
        let lookupCalls = 0;

        const proxy = await startHttpsReverseProxy({
            cert: leafCert,
            initialTargetPort: null,
        });
        const appC = await PocketApp.open({
            dataDir: dirC,
            defaultCwd: dirC,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            now: () => fakeNow,
            peerDisplayName: "other-c",
        });

        appC.enablePeers();

        const httpC = await startAppHttpServer(appC);
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: dirB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            now: () => fakeNow,
            peerDisplayName: "macbook-sim",
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: {
                ...makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort: proxy.port,
                    onLookup: async () => {
                        lookupCalls += 1;

                        if (lookupStartedResolve !== null) {
                            const notify = lookupStartedResolve;

                            lookupStartedResolve = null;
                            notify();
                        }

                        if (holdLookup !== null) {
                            await holdLookup;
                        }
                    },
                }),
                clock: { now: () => fakeNow },
            },
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const guest = appB.config.addUser("Guest Viewer", "guest");
        const httpB = await startAppHttpServer(appB);

        proxy.setTargetPort(httpB.port);

        try {
            const ownerCookie = await loginCookie(httpB.baseUrl, appB.config.ownerToken);
            const guestCookie = await loginCookie(httpB.baseUrl, guest.token);

            // 1. Guest GET /api/peers returns 403 and triggers ZERO discovery probes even on a cold cache.
            const guestRes = await fetchApiPeers(httpB.baseUrl, guestCookie);
            const guestRefreshRes = await fetchApiPeers(httpB.baseUrl, guestCookie, "?refresh=1");

            assert.equal(guestRes.status, 403);
            assert.equal(guestRefreshRes.status, 403);
            assert.equal(lookupCalls, 0);
            assert.equal(proxy.recorded.length, 0);

            // 2. Concurrent owner GET /api/peers calls coalesce into a single in-flight probe (single-flight).
            let releaseHold!: () => void;

            holdLookup = new Promise<void>((resolve) => {
                releaseHold = resolve;
            });
            const lookupStarted = new Promise<void>((resolve) => {
                lookupStartedResolve = resolve;
            });

            const concurrentPromise = Promise.all([
                fetchApiPeers(httpB.baseUrl, ownerCookie),
                fetchApiPeers(httpB.baseUrl, ownerCookie),
                fetchApiPeers(httpB.baseUrl, ownerCookie),
                fetchApiPeers(httpB.baseUrl, ownerCookie),
                fetchApiPeers(httpB.baseUrl, ownerCookie),
            ]);

            await lookupStarted;
            // Give the remaining HTTP requests time to enter `/api/peers` while the single flight is pending.
            await new Promise((resolve) => setTimeout(resolve, 60));

            holdLookup = null;
            releaseHold();

            const concurrentResults = await concurrentPromise;

            for (const item of concurrentResults) {
                assert.equal(item.status, 200);
                assert.equal(item.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
                assert.equal(item.body.pairingDefaults?.endpoint?.source, "discovered");
            }

            assert.equal(lookupCalls, 1);
            assert.equal(proxy.recorded.length, 1);

            // 3. Subsequent polls within positive TTL trigger ZERO additional probes.
            fakeNow += Math.floor(EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS / 2);

            const cached1 = await fetchApiPeers(httpB.baseUrl, ownerCookie);
            const cached2 = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(cached1.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(cached2.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, 1);
            assert.equal(proxy.recorded.length, 1);

            // 4. Stale positive cache: switch proxy backend to Pocket C -> `?refresh=1` immediately re-verifies to null.
            proxy.setTargetPort(httpC.port);

            const refreshedStale = await fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            assert.equal(refreshedStale.status, 200);
            assert.equal(refreshedStale.body.pairingDefaults?.endpoint, null);
            assert.equal(lookupCalls, 2);
            assert.equal(proxy.recorded.length, 2);

            // 4b. Immediate repeated `?refresh=1` burst within forced-refresh cooldown returns cached negative result with 0 extra probes.
            proxy.setTargetPort(httpB.port);

            const throttledNegative = await fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            assert.equal(throttledNegative.status, 200);
            assert.equal(throttledNegative.body.pairingDefaults?.endpoint, null);
            assert.equal(lookupCalls, 2);
            assert.equal(proxy.recorded.length, 2);

            // 5. Advance past forced-refresh cooldown -> `?refresh=1` recovers to positive endpoint.
            fakeNow += EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS;

            const rewarmed = await fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            assert.equal(rewarmed.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, 3);
            assert.equal(proxy.recorded.length, 3);

            proxy.setTargetPort(null);

            // Immediate repeated `?refresh=1` burst on positive cache also returns cached positive endpoint with 0 extra probes.
            const throttledPositive = await fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            assert.equal(
                throttledPositive.body.pairingDefaults?.endpoint?.url,
                `https://${hostname}`,
            );
            assert.equal(lookupCalls, 3);
            assert.equal(proxy.recorded.length, 3);

            // Still cached before TTL expires.
            const stillCached = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(stillCached.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, 3);

            // Advance fake clock past positive TTL -> mixed concurrent ordinary + `?refresh=1` coalesce into 1 run.
            fakeNow += EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS + 1;

            let releaseMixedHold!: () => void;

            holdLookup = new Promise<void>((resolve) => {
                releaseMixedHold = resolve;
            });
            const mixedLookupStarted = new Promise<void>((resolve) => {
                lookupStartedResolve = resolve;
            });

            const ordinaryExpiredPromise = fetchApiPeers(httpB.baseUrl, ownerCookie);

            await mixedLookupStarted;

            const forcedJoinPromise = fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            await new Promise((resolve) => setTimeout(resolve, 40));

            holdLookup = null;
            releaseMixedHold();

            const [expired, forcedJoin] = await Promise.all([
                ordinaryExpiredPromise,
                forcedJoinPromise,
            ]);

            assert.equal(expired.body.pairingDefaults?.endpoint, null);
            assert.equal(forcedJoin.body.pairingDefaults?.endpoint, null);
            assert.equal(lookupCalls, 4);
            assert.equal(proxy.recorded.length, 4);

            // Restore backend for reach / disablePeers checks.
            proxy.setTargetPort(httpB.port);

            // 6. Configured reach bypasses discovery immediately with 0 probes; clearing reach invalidates cache.
            const probesBeforeReach = proxy.recorded.length;
            const lookupsBeforeReach = lookupCalls;

            appB.setReach({
                mode: "tailscale-serve",
                label: "Tailscale Serve",
                url: "https://configured.tail-test.ts.net",
            });

            const configuredRes = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(configuredRes.status, 200);
            assert.deepEqual(configuredRes.body.pairingDefaults?.endpoint, {
                url: "https://configured.tail-test.ts.net",
                source: "configured",
                transportMode: "https",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });
            assert.equal(lookupCalls, lookupsBeforeReach);
            assert.equal(proxy.recorded.length, probesBeforeReach);

            // Clearing reach invalidates cache -> next GET /api/peers runs fresh discovery.
            appB.setReach(undefined);

            const afterClearRes = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(afterClearRes.status, 200);
            assert.equal(afterClearRes.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(afterClearRes.body.pairingDefaults?.endpoint?.source, "discovered");
            assert.equal(lookupCalls, lookupsBeforeReach + 1);
            assert.equal(proxy.recorded.length, probesBeforeReach + 1);

            // 7. `disablePeers()` invalidates cache and returns endpoint: null with 0 probes while Peers is off.
            const probesBeforeDisable = proxy.recorded.length;
            const lookupsBeforeDisable = lookupCalls;

            appB.disablePeers();
            assert.equal(appB.peerPairingDefaults().endpoint, null);

            const disabledRes = await fetchApiPeers(httpB.baseUrl, ownerCookie);
            const disabledRefreshRes = await fetchApiPeers(
                httpB.baseUrl,
                ownerCookie,
                "?refresh=1",
            );

            assert.equal(disabledRes.status, 200);
            assert.equal(disabledRes.body.pairingDefaults?.endpoint, null);
            assert.equal(disabledRefreshRes.body.pairingDefaults?.endpoint, null);
            assert.equal(lookupCalls, lookupsBeforeDisable);
            assert.equal(proxy.recorded.length, probesBeforeDisable);

            // Re-enabling Peers runs fresh discovery (proving disablePeers invalidated the old positive cache).
            appB.enablePeers();

            const reenabledRes = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(reenabledRes.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, lookupsBeforeDisable + 1);
            assert.equal(proxy.recorded.length, probesBeforeDisable + 1);
        } finally {
            await proxy.close();
            await httpB.close();
            await httpC.close();
            await appB.close();
            await appC.close();
        }
    });
});

describe("7. End-to-end 2-Pocket CA-verified HTTPS pairing & relay via discovered endpoint", () => {
    test("Pocket B discovers its external Serve URL and Pocket A pairs, confirms, probes, and lists folders/models over CA-verified TLS", async () => {
        const dirA = mkdtempSync(join(root, "serve-e2e-a-"));
        const dirB = mkdtempSync(join(root, "serve-e2e-b-"));
        const workB = join(dirB, "Pocket-work");

        mkdirSync(workB, { recursive: true });

        const hostname = "macbook-sim.tail-test.ts.net";
        const expectedDiscoveredUrl = `https://${hostname}`;
        const leafCert = pki.issueLeafCert("e2e-macbook", hostname);
        const proxy = await startHttpsReverseProxy({
            cert: leafCert,
            initialTargetPort: null,
        });
        const model = scriptedModel();

        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: workB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook-sim",
            peerDirectListenerOptions: { enabled: false },
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        const httpB = await startAppHttpServer(appB);

        proxy.setTargetPort(httpB.port);

        // Pocket A uses the real `createNodePeerTransport` with CA verification and pinned DNS,
        // wrapped ONLY to remap default HTTPS port 443 for `macbook-sim.tail-test.ts.net` to
        // the ephemeral local HTTPS proxy port.
        const rawTransportEndpoints: string[] = [];
        const baseTransport = createNodePeerTransport({
            ca: pki.caCertPem,
            dnsLookup: async (requestedHost) => {
                assert.equal(requestedHost, hostname);

                return [{ address: "127.0.0.1", family: 4 }];
            },
        });
        const portMappedTransport: PeerTransport = {
            async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
                rawTransportEndpoints.push(req.endpoint.url);

                if (
                    req.endpoint.protocol === "https:" &&
                    req.endpoint.hostname === hostname &&
                    req.endpoint.port === ""
                ) {
                    return await baseTransport.send({
                        ...req,
                        endpoint: normalizePeerEndpoint(`https://${hostname}:${proxy.port}`),
                    });
                }

                return await baseTransport.send(req);
            },
        };

        const appA = await PocketApp.open({
            dataDir: dirA,
            defaultCwd: dirA,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "linux-workstation",
            peerTransport: portMappedTransport,
        });

        appA.enablePeers();

        try {
            // 1. Pocket B discovers its external Serve URL via owner GET /api/peers.
            const ownerCookieB = await loginCookie(httpB.baseUrl, appB.config.ownerToken);
            const peersRes = await fetchApiPeers(httpB.baseUrl, ownerCookieB);

            assert.equal(peersRes.status, 200);
            const discoveredEndpoint = peersRes.body.pairingDefaults?.endpoint;

            assert.deepEqual(discoveredEndpoint, {
                url: expectedDiscoveredUrl,
                source: "discovered",
                transportMode: "https",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });

            // 2. Pocket B creates a pairing offer using that exact discovered URL (no manual override).
            const offer = appB.peerService()!.createPairingOffer({
                endpoint: discoveredEndpoint!.url,
                ceiling: {
                    scopes: ["list", "read", "start", "message", "stop"],
                    reach: "all",
                    folders: ["Pocket-work"],
                    models: ["faux/faux-1"],
                    maxSpendUsd: null,
                    maxRunningSessions: 4,
                    maxStartsPerHour: 20,
                    maxMessagesPerHour: 120,
                    allowAgents: true,
                },
                folderBindings: { "Pocket-work": realpathSync(workB) },
            });

            // Assert the raw pairing string encodes literally `https://macbook-sim.tail-test.ts.net` (no port).
            assert.ok(offer.pairingString.startsWith(PAIRING_STRING_PREFIX));
            const rawPairingPayload = JSON.parse(
                Buffer.from(
                    offer.pairingString.slice(PAIRING_STRING_PREFIX.length),
                    "base64url",
                ).toString("utf8"),
            ) as { readonly u?: string };

            assert.equal(rawPairingPayload.u, expectedDiscoveredUrl);

            const parsedPairing = parsePairingString(offer.pairingString);

            try {
                assert.equal(parsedPairing.endpoint.url, expectedDiscoveredUrl);
                assert.equal(parsedPairing.endpoint.port, "");
            } finally {
                parsedPairing.dispose();
            }

            // 3. Pocket A pairs over CA-verified TLS to the HTTPS proxy.
            const paired = await appA.peerClient().pair({
                pairingString: offer.pairingString,
            });

            assert.equal(paired.link.endpoint, expectedDiscoveredUrl);
            assert.equal(paired.link.peerName, "macbook-sim");

            // 4. Pocket B's owner confirms A's fingerprint.
            const confirmed = appB
                .peerService()!
                .confirmPendingPairing(
                    paired.link.linkId,
                    appA.peerService()!.publicIdentity().fingerprint,
                );

            assert.equal(confirmed.linkId, paired.link.linkId);

            // 5. Pocket A probes B -> ready.
            const probed = await appA.peerClient().probe(paired.link.linkId);

            assert.equal(probed.ok, true);
            assert.equal(appA.peerClient().listLinkStatuses()[0]?.state, "ready");

            // 6. Pocket A lists folders and models over the CA-verified HTTPS proxy.
            const foldersRes = await appA.peerClient().listFolders(paired.link.linkId);

            assert.deepEqual(
                foldersRes.folders.map((folder) => folder.label),
                ["Pocket-work"],
            );

            const modelsRes = await appA.peerClient().listModels(paired.link.linkId);

            assert.deepEqual(
                modelsRes.models.map((item) => item.id),
                ["faux/faux-1"],
            );

            // Verify every single outbound request from A targeted the exact discovered URL over TLS.
            assert.ok(rawTransportEndpoints.length >= 4);

            for (const targetUrl of rawTransportEndpoints) {
                assert.equal(targetUrl, expectedDiscoveredUrl);
            }

            const proxyPaths = proxy.recorded.map((entry) => `${entry.method} ${entry.url}`);

            assert.ok(proxyPaths.includes("GET /peer/v1/descriptor"));
            assert.ok(proxyPaths.includes("POST /peer/v1/pair"));
            assert.ok(proxyPaths.includes("POST /peer/v1/probe"));
            assert.ok(proxyPaths.includes("GET /peer/v1/folders"));
            assert.ok(proxyPaths.includes("GET /peer/v1/models"));
        } finally {
            await proxy.close();
            await httpB.close();
            await appA.close();
            await appB.close();
        }
    });
});
