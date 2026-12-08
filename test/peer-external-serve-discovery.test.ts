// Unit and real-TLS protocol integration tests for passive external Tailscale Serve discovery:
// - Local Tailscale overlay address filtering, prioritization, deduplication, and caps.
// - Strict `*.ts.net` MagicDNS hostname validation and normalization.
// - 3-tier FCrDNS resolution (OS -> system -> Tailscale DNS), IPv4/IPv6, stale PTR rejection, and PTR caps.
// - Real CA-verified HTTPS reverse-proxy discovery happy path with descriptor-serve-counter instance proof.
// - Security negatives: other Pocket, replayed/static descriptor, `/api/pocket/info`-only server,
//   untrusted/wrong-SAN TLS certs, redirects, gzip encoding, forbidden response headers, and oversized bodies.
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
    type DefaultPeerEndpoint,
    type ExternalServeDiscoveryOptions,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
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
                recorded.push({
                    method: req.method ?? "GET",
                    url: req.url ?? "/",
                    headers: { ...req.headers },
                });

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
        let descriptorServeCount = 0;
        let requestCount = 0;
        const server = createHttpsServer({ key: hostCert.key, cert: hostCert.cert }, (req, res) => {
            requestCount += 1;

            if (req.method === "GET" && req.url === "/peer/v1/descriptor") {
                descriptorServeCount += 1;
                const body = JSON.stringify(
                    buildPeerDescriptor(identity, DEFAULT_LOCAL_PEER_CAPABILITIES),
                );

                res.writeHead(200, { "content-type": "application/json" });
                res.end(body);

                return;
            }

            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const port = (server.address() as { port: number }).port;

        return {
            identity,
            port,
            getRequestCount: () => requestCount,
            getDescriptorServeCount: () => descriptorServeCount,
            async close(): Promise<void> {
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
                    getDescriptorServeCount: srv.getDescriptorServeCount,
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
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });
            assert.equal(tier2Calls, 0);
            assert.equal(tier3Calls, 0);
            assert.equal(srv.getRequestCount(), 1);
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
                    getDescriptorServeCount: srv.getDescriptorServeCount,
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
                    getDescriptorServeCount: srv.getDescriptorServeCount,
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

            // IPv6 overlay via Tier 3 (with expanded uppercase forward IPv6 matching compressed local IPv6).
            let v6Tier3Rev = 0;
            let v6Tier3Fwd = 0;
            const foundV6 = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: srv.identity,
                    getDescriptorServeCount: srv.getDescriptorServeCount,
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
        } finally {
            await srv.close();
        }
    });

    test("stale PTR (wrong forward IP, empty forward, or forward error) is rejected BEFORE any HTTPS probe", async () => {
        const identity = generateEphemeralPeerIdentity();
        let probeAttempts = 0;

        const runStaleCase = async (
            forwardFn: () => Promise<readonly string[]>,
        ): Promise<DefaultPeerEndpoint | null> =>
            await discoverExternalTailscaleServe(
                { expectedIdentity: identity },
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
    });

    test("excessive PTR records (50 valid *.ts.net names) are strictly bounded to <= 4 candidates and <= 4 probes", async () => {
        const identity = generateEphemeralPeerIdentity();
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
                { expectedIdentity: identity },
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
            assert.ok(elapsedMs < 5_000, `expected bounded completion, took ${elapsedMs}ms`);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

describe("4. Real CA-verified HTTPS external Serve happy path & instance proof", () => {
    test("GET /api/peers discovers external Serve endpoint over real CA-verified HTTPS with zero credential headers", async () => {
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
            assert.equal(appB.peerService()!.descriptorServeCount, 0);

            const ownerCookie = await loginCookie(httpB.baseUrl, appB.config.ownerToken);
            const res = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(res.status, 200);
            assert.deepEqual(res.body.pairingDefaults?.endpoint, {
                url: `https://${hostname}`,
                source: "discovered",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });
            assert.equal(appB.peerService()!.descriptorServeCount, 1);

            // Verify probe hit ONLY `/peer/v1/descriptor` with ZERO credential headers.
            assert.equal(proxy.recorded.length, 1);
            const probeReq = proxy.recorded[0]!;

            assert.equal(probeReq.method, "GET");
            assert.equal(probeReq.url, "/peer/v1/descriptor");
            assert.equal(probeReq.headers.cookie, undefined);
            assert.equal(probeReq.headers.authorization, undefined);
            assert.equal(probeReq.headers["x-owner-token"], undefined);
            assert.equal(probeReq.headers["x-pocket"], undefined);
            assert.equal(probeReq.headers["proxy-authorization"], undefined);
        } finally {
            await proxy.close();
            await httpB.close();
            await appB.close();
        }
    });
});

describe("5. Security negatives (all fail closed to endpoint: null)", () => {
    const hostname = "macbook-sim.tail-test.ts.net";
    const validLeafCert = pki.issueLeafCert("sec-neg-valid", hostname);

    test("another Pocket (nodeC) behind valid HTTPS cert is rejected (identity mismatch + B counter unchanged)", async () => {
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
            assert.equal(appB.peerService()!.descriptorServeCount, 0);
            assert.equal(appC.peerService()!.descriptorServeCount, 1);
        } finally {
            await proxy.close();
            await httpB.close();
            await httpC.close();
            await appB.close();
            await appC.close();
        }
    });

    test("replayed/static descriptor of Pocket B's own public key is rejected because descriptorServeCount did not increment", async () => {
        const dirB = mkdtempSync(join(root, "serve-neg-replay-b-"));
        const model = scriptedModel();
        let staticDescriptorJson = "";
        let replayHits = 0;

        const proxy = await startHttpsReverseProxy({
            cert: validLeafCert,
            initialTargetPort: null,
            onRequest: (req, res) => {
                if (req.method === "GET" && req.url === "/peer/v1/descriptor") {
                    replayHits += 1;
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
            peerExternalServeDiscoveryOptions: makeStandardDiscoveryOptions({
                hostname,
                proxyPort: proxy.port,
            }),
        });

        appB.setReach({ mode: "local", label: "This device only" });
        appB.enablePeers();

        // Snapshot Pocket B's exact genuine public descriptor BEFORE discovery runs.
        const snapshot = appB.peerService()!.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES);

        staticDescriptorJson = JSON.stringify(snapshot);
        const countBefore = appB.peerService()!.descriptorServeCount;

        try {
            const defaults = await appB.resolvePeerPairingDefaults({ forceRefresh: true });

            assert.equal(replayHits, 1);
            assert.equal(appB.peerService()!.descriptorServeCount, countBefore);
            assert.equal(defaults.endpoint, null);
        } finally {
            await proxy.close();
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
            // (a) Untrusted self-signed cert for the expected hostname.
            const resUntrusted = await discoverExternalTailscaleServe(
                {
                    expectedIdentity: appB.peerService()!.publicIdentity(),
                    getDescriptorServeCount: () => appB.peerService()!.descriptorServeCount,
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
                    expectedIdentity: appB.peerService()!.publicIdentity(),
                    getDescriptorServeCount: () => appB.peerService()!.descriptorServeCount,
                },
                makeStandardDiscoveryOptions({
                    hostname,
                    proxyPort: wrongSanProxy.port,
                }),
            );

            assert.equal(resWrongSan, null);
            assert.equal(appB.peerService()!.descriptorServeCount, 0);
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

        const runDiscoveryAgainst = async (proxyPort: number) =>
            await discoverExternalTailscaleServe(
                {
                    expectedIdentity: appB.peerService()!.publicIdentity(),
                    getDescriptorServeCount: () => appB.peerService()!.descriptorServeCount,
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

            // 5. Re-establish positive cache, then stop backend (`null`) and verify TTL expiry clears stale cache.
            proxy.setTargetPort(httpB.port);

            const rewarmed = await fetchApiPeers(httpB.baseUrl, ownerCookie, "?refresh=1");

            assert.equal(rewarmed.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, 3);
            assert.equal(proxy.recorded.length, 3);

            proxy.setTargetPort(null);

            // Still cached before TTL expires.
            const stillCached = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(stillCached.body.pairingDefaults?.endpoint?.url, `https://${hostname}`);
            assert.equal(lookupCalls, 3);

            // Advance fake clock past positive TTL -> re-verifies and returns null.
            fakeNow += EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS + 1;

            const expired = await fetchApiPeers(httpB.baseUrl, ownerCookie);

            assert.equal(expired.body.pairingDefaults?.endpoint, null);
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
