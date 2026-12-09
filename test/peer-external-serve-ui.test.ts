// Real headless Chromium mobile (390x844) E2E tests for passive external Tailscale Serve
// discovery (standard non-admin account with zero tailscale CLI calls):
// 1. Happy path: loopback Pocket B behind an external CA-signed HTTPS reverse proxy discovers
//    https://macbook-sim.tail-test.ts.net automatically -> "HTTPS ready", zero remedy box,
//    collapsed Advanced, enabled Create pairing code immediately -> real certificate-checked
//    2-Pocket pairing & relayed session from Pocket A over the external HTTPS front end.
// 2. Negative fallback UI: re-targeting the valid HTTPS front end to a different Pocket C,
//    switching the HTTPS front end to an untrusted cert pointing at Pocket B, and serving
//    Pocket B's exact static descriptor without forwarding the ephemeral probe nonce/proof
//    (even during concurrent ordinary GET /peer/v1/descriptor traffic) all fail closed to the
//    honest non-admin fallback box ("No verified HTTPS address found.", no --access
//    tailscale-serve advice, disabled Create button, zero per-keystroke /api/peers probes),
//    and then recover cleanly to "HTTPS ready" + zero-paste Create pairing code once routed back.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    request as httpRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server as HttpServer,
    type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { join } from "node:path";
import { after, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createNodePeerTransport,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
    type ExternalServeDiscoveryOptions,
    normalizePeerEndpoint,
    PAIRING_STRING_PREFIX,
    PEER_SELF_PROBE_NONCE_HEADER,
    PEER_SELF_PROBE_PROOF_HEADER,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
} from "../src/server/peers/index.ts";
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const SYNTHETIC_HOST = "macbook-sim.tail-test.ts.net";
const SYNTHETIC_OVERLAY_IP = "100.64.42.10";
const SYNTHETIC_HTTPS_URL = `https://${SYNTHETIC_HOST}`;

const HOP_BY_HOP_HEADERS = new Set([
    "connection",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

interface EphemeralCertBundle {
    readonly caCertPem: Buffer;
    readonly leafKeyPem: Buffer;
    readonly leafCertPem: Buffer;
    readonly badKeyPem: Buffer;
    readonly badCertPem: Buffer;
}

interface SwitchableHttpsProxy {
    readonly server: HttpsServer;
    readonly port: number;
    setTargetPort(port: number): void;
    setRequestOverride(
        handler: ((req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>) | null,
    ): void;
    useValidCert(): void;
    useBadCert(): void;
    requestCount(): number;
    sawSelfProbeNonce(): boolean;
    sawSelfProbeProof(): boolean;
}

interface DisposableNode {
    readonly app: PocketApp;
    readonly server: HttpServer;
    readonly port: number;
    readonly base: string;
    readonly cwd: string;
}

const openNodes: DisposableNode[] = [];
const openBrowsers: Browsers[] = [];
const openProxies: HttpsServer[] = [];

/** Create an ephemeral CA + CA-signed leaf cert + untrusted self-signed cert inside `root`. */
function createEphemeralCertBundle(name: string, sanDns: string): EphemeralCertBundle {
    const dir = mkdtempSync(join(root, `external-serve-certs-${name}-`));
    const caKeyPath = join(dir, "ca.key.pem");
    const caCertPath = join(dir, "ca.cert.pem");
    const leafKeyPath = join(dir, "leaf.key.pem");
    const leafCsrPath = join(dir, "leaf.csr.pem");
    const leafCertPath = join(dir, "leaf.cert.pem");
    const leafExtPath = join(dir, "leaf.ext");
    const badKeyPath = join(dir, "bad.key.pem");
    const badCertPath = join(dir, "bad.cert.pem");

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
            "/CN=Pi Pocket Ephemeral Test CA",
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

    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            badKeyPath,
            "-out",
            badCertPath,
            "-days",
            "1",
            "-subj",
            `/CN=${sanDns}`,
            "-addext",
            `subjectAltName=DNS:${sanDns}`,
        ],
        { stdio: "ignore" },
    );

    return {
        caCertPem: readFileSync(caCertPath),
        leafKeyPem: readFileSync(leafKeyPath),
        leafCertPem: readFileSync(leafCertPath),
        badKeyPem: readFileSync(badKeyPath),
        badCertPem: readFileSync(badCertPath),
    };
}

function copyForwardHeaders(
    headers: IncomingHttpHeaders,
    hostOverride?: string,
): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};

    for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();

        if (value === undefined || HOP_BY_HOP_HEADERS.has(lower) || lower === "host") {
            continue;
        }

        out[lower] = value;
    }

    if (hostOverride !== undefined) {
        out.host = hostOverride;
    }

    return out;
}

/** Real `node:https` reverse proxy on `127.0.0.1:0` with switchable target port and TLS cert. */
async function startSwitchableHttpsProxy(
    certs: EphemeralCertBundle,
    initialTargetPort: number,
): Promise<SwitchableHttpsProxy> {
    let targetPort = initialTargetPort;
    let requestOverride:
        ((req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>) | null = null;
    let totalRequests = 0;
    let observedSelfProbeNonce = false;
    let observedSelfProbeProof = false;

    const forwardToUpstream = (req: IncomingMessage, res: ServerResponse): void => {
        const currentPort = targetPort;
        const forwardReqHeaders = copyForwardHeaders(req.headers, `127.0.0.1:${currentPort}`);

        if (forwardReqHeaders[PEER_SELF_PROBE_NONCE_HEADER] !== undefined) {
            observedSelfProbeNonce = true;
        }

        const upstream = httpRequest(
            {
                hostname: "127.0.0.1",
                port: currentPort,
                method: req.method,
                path: req.url,
                headers: forwardReqHeaders,
                agent: false,
            },
            (upstreamRes) => {
                const responseHeaders = copyForwardHeaders(upstreamRes.headers);

                if (responseHeaders[PEER_SELF_PROBE_PROOF_HEADER] !== undefined) {
                    observedSelfProbeProof = true;
                }

                res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
                upstreamRes.pipe(res);
            },
        );

        upstream.on("error", () => {
            if (!res.headersSent) {
                res.writeHead(502, { "content-type": "text/plain" });
            }

            res.end("Upstream proxy error");
        });

        req.on("aborted", () => {
            upstream.destroy();
        });

        res.on("close", () => {
            if (!res.writableEnded) {
                upstream.destroy();
            }
        });

        req.pipe(upstream);
    };

    const server = createHttpsServer(
        {
            key: certs.leafKeyPem,
            cert: certs.leafCertPem,
        },
        (req: IncomingMessage, res: ServerResponse) => {
            totalRequests += 1;

            const override = requestOverride;

            if (override !== null) {
                void Promise.resolve(override(req, res)).then(
                    (handled) => {
                        if (!handled) {
                            forwardToUpstream(req, res);
                        }
                    },
                    () => {
                        if (!res.headersSent) {
                            res.writeHead(500, { "content-type": "text/plain" });
                        }

                        res.end("Proxy override error");
                    },
                );

                return;
            }

            forwardToUpstream(req, res);
        },
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    openProxies.push(server);

    const port = (server.address() as { port: number }).port;

    return {
        server,
        port,
        setTargetPort(nextPort: number): void {
            targetPort = nextPort;
        },
        setRequestOverride(handler): void {
            requestOverride = handler;
        },
        useValidCert(): void {
            server.setSecureContext({
                key: certs.leafKeyPem,
                cert: certs.leafCertPem,
            });
        },
        useBadCert(): void {
            server.setSecureContext({
                key: certs.badKeyPem,
                cert: certs.badCertPem,
            });
        },
        requestCount(): number {
            return totalRequests;
        },
        sawSelfProbeNonce(): boolean {
            return observedSelfProbeNonce;
        },
        sawSelfProbeProof(): boolean {
            return observedSelfProbeProof;
        },
    };
}

/**
 * Passive external-serve discovery options simulating a standard non-admin account:
 * zero tailscale CLI calls, local overlay `utun4` -> `100.64.42.10`, unprivileged MagicDNS
 * resolver -> `macbook-sim.tail-test.ts.net`, and real TLS cert check against `httpsProxyPort`.
 */
function createSimulatedNonAdminDiscoveryOptions(
    certs: EphemeralCertBundle,
    getHttpsProxyPort: () => number,
): ExternalServeDiscoveryOptions {
    return {
        networkInterfaces: () => ({
            utun4: [
                {
                    address: SYNTHETIC_OVERLAY_IP,
                    netmask: "255.192.0.0",
                    family: "IPv4",
                    mac: "00:00:00:00:00:00",
                    internal: false,
                    cidr: `${SYNTHETIC_OVERLAY_IP}/10`,
                },
            ],
        }),
        osLookupService: async () => {
            throw new Error("simulated non-admin host without OS PTR");
        },
        osForwardLookup: async () => [],
        systemReverse: async () => [],
        systemForward: async () => [],
        tailscaleReverse: async (address) =>
            address === SYNTHETIC_OVERLAY_IP ? [`${SYNTHETIC_HOST}.`] : [],
        tailscaleForward: async (hostname, family) =>
            hostname === SYNTHETIC_HOST && family === 4 ? [SYNTHETIC_OVERLAY_IP] : [],
        ca: certs.caCertPem,
        connectOverride: ({ hostname, address, family, port }) => {
            assert.equal(hostname, SYNTHETIC_HOST);
            assert.equal(address, SYNTHETIC_OVERLAY_IP);
            assert.equal(family, 4);
            assert.equal(port, 443);

            return {
                address: "127.0.0.1",
                family: 4,
                port: getHttpsProxyPort(),
            };
        },
    };
}

/**
 * Real `createNodePeerTransport` wrapped ONLY to map port 443 -> `httpsProxyPort` while asserting
 * every outbound request targets `https://macbook-sim.tail-test.ts.net` with strict TLS pinning.
 */
function createCertificateCheckedExternalTransport(
    certs: EphemeralCertBundle,
    httpsProxyPort: number,
): { transport: PeerTransport; operations: string[] } {
    const operations: string[] = [];
    const inner = createNodePeerTransport({
        ca: certs.caCertPem,
        dnsLookup: async (hostname) => {
            assert.equal(hostname, SYNTHETIC_HOST);

            return [{ address: "127.0.0.1", family: 4 }];
        },
    });

    const transport: PeerTransport = {
        async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
            assert.equal(
                req.endpoint.url,
                SYNTHETIC_HTTPS_URL,
                `expected outbound peer request to target ${SYNTHETIC_HTTPS_URL}, got ${req.endpoint.url}`,
            );
            operations.push(req.operation);

            const proxiedEndpoint = normalizePeerEndpoint(
                `https://${req.endpoint.hostname}:${httpsProxyPort}`,
                { allowLoopbackHttp: false },
            );

            return await inner.send({
                ...req,
                endpoint: proxiedEndpoint,
            });
        },
    };

    return { transport, operations };
}

function decodePairingCodeEndpoint(pairingCode: string): string {
    assert.ok(
        pairingCode.startsWith(PAIRING_STRING_PREFIX),
        `pairing code must start with ${PAIRING_STRING_PREFIX}`,
    );

    const raw = Buffer.from(pairingCode.slice(PAIRING_STRING_PREFIX.length), "base64url").toString(
        "utf8",
    );
    const parsed = JSON.parse(raw) as { u?: unknown };

    assert.equal(typeof parsed.u, "string", "pairing payload must contain string `u` field");

    return parsed.u as string;
}

async function startNode(
    name: string,
    options: {
        folderName?: string;
        displayName: string;
        replyText?: string;
        now?: () => number;
        peerTransport?: PeerTransport;
        peerExternalServeDiscoveryOptions?: ExternalServeDiscoveryOptions;
    },
): Promise<DisposableNode> {
    const dir = mkdtempSync(join(root, `peer-ext-serve-${name}-`));
    const cwd = join(dir, options.folderName ?? "workspace");

    mkdirSync(cwd, { recursive: true });

    const model = scriptedModel(() =>
        fauxAssistantMessage(fauxText(options.replyText ?? `Reply from ${options.displayName}.`)),
    );
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...(options.now === undefined ? {} : { now: options.now }),
        peerDisplayName: options.displayName,
        peerTransport: options.peerTransport,
        peerExternalServeDiscoveryOptions: options.peerExternalServeDiscoveryOptions ?? {
            networkInterfaces: () => ({}),
        },
        peerDirectListenerOptions: { enabled: false },
    });
    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    const node: DisposableNode = {
        app,
        server,
        port,
        base: `http://127.0.0.1:${port}`,
        cwd,
    };

    openNodes.push(node);

    return node;
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function assertNoMobileOverflow(page: BrowserPage, stepLabel: string): Promise<void> {
    const width = await inPage<number>(
        page,
        `return JSON.stringify(document.documentElement.scrollWidth)`,
    );

    assert.ok(width <= MOBILE.width, `${stepLabel} overflowed ${MOBILE.width}px: ${width}px`);
}

async function waitForAppLoaded(page: BrowserPage, label: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(
                    document.querySelector('[aria-label="Menu"]') !== null ||
                    document.querySelector('[data-nav="account"]') !== null
                )`,
            ),
        label,
        15_000,
    );
}

async function openMachinesViaMenu(page: BrowserPage): Promise<void> {
    const hasMenuBtn = await inPage<boolean>(
        page,
        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
    );

    if (hasMenuBtn) {
        await page.click({ selector: '[aria-label="Menu"]' });
    } else {
        await page.click({ selector: '[data-nav="account"]' });
    }

    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
            ),
        "Machines menu row",
        10_000,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector('[data-part="peers-section"]') !== null)`,
            ),
        "Machines sheet Peers section",
        10_000,
    );
}

async function clickButtonIn(
    page: BrowserPage,
    rootSelector: string,
    exactLabel: string,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const host = document.querySelector(${JSON.stringify(rootSelector)});
                 if (!host) return JSON.stringify(false);
                 return JSON.stringify([...host.querySelectorAll("button")].some((b) => b.textContent.trim() === ${JSON.stringify(exactLabel)} && !b.disabled));`,
            ),
        `button "${exactLabel}" in ${rootSelector}`,
        15_000,
    );
    await page.evaluate(`
        const host = document.querySelector(${JSON.stringify(rootSelector)});
        const btn = [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(exactLabel)} && !b.disabled);
        btn.click();
    `);
}

after(async () => {
    for (const browser of openBrowsers) {
        await browser.closeAll({ final: true });
    }

    for (const proxy of openProxies) {
        proxy.closeAllConnections();
        proxy.close();
    }

    for (const node of openNodes) {
        node.server.closeAllConnections();
        node.server.close();
        await node.app.close();
    }

    cleanUp();
});

test(
    "external Tailscale Serve discovery happy path at 390x844: zero address paste + real certificate-checked 2-Pocket pairing and session relay",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const certs = createEphemeralCertBundle("happy", SYNTHETIC_HOST);
        let httpsProxyPort = 0;

        const nodeB = await startNode("happy-b", {
            folderName: "Pocket-work",
            displayName: "macbook",
            replyText: "External HTTPS macbook reply!",
            peerExternalServeDiscoveryOptions: createSimulatedNonAdminDiscoveryOptions(
                certs,
                () => httpsProxyPort,
            ),
        });

        // Loopback-only reach config (NO configured HTTPS URL!) and worker model configured.
        nodeB.app.setReach({ mode: "local", label: "This device only" });
        await nodeB.app.setSubagentModels(owner(nodeB.app), ["faux/faux-1"]);

        const httpsProxy = await startSwitchableHttpsProxy(certs, nodeB.port);

        httpsProxyPort = httpsProxy.port;

        const aTransport = createCertificateCheckedExternalTransport(certs, httpsProxy.port);
        const nodeA = await startNode("happy-a", {
            folderName: "home-work",
            displayName: "linux-home",
            replyText: "Local linux reply.",
            peerTransport: aTransport.transport,
        });

        await nodeA.app.commands.createSession(owner(nodeA.app), {
            cwd: nodeA.cwd,
            title: "Local Linux Session",
        });

        const browserB = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-ext-happy-browser-b-")),
            load: async () => undefined,
            save: () => {},
        });
        const browserA = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-ext-happy-browser-a-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserB, browserA);

        const pageB = await browserB.open(1);
        const pageA = await browserA.open(1);

        await pageB.setViewport(MOBILE);
        await pageA.setViewport(MOBILE);

        // Plain HTTP browser origins on both Pocket B and Pocket A.
        await pageB.navigate(
            `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await pageA.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );

        await waitForAppLoaded(pageB, "pageB loaded");
        await waitForAppLoaded(pageA, "pageA loaded");

        for (const page of [pageA, pageB]) {
            await page.evaluate(`
                window.__extErrors = [];
                window.__extForeign = [];
                window.addEventListener("error", (e) => window.__extErrors.push(String(e.message || e.error)));
                window.addEventListener("unhandledrejection", (e) => window.__extErrors.push(String(e.reason)));
                const origFetch = window.fetch.bind(window);
                window.fetch = (input, init) => {
                    const url = typeof input === "string" ? input : input?.url ?? "";
                    try {
                        const resolved = new URL(url, location.origin);
                        if (resolved.origin !== location.origin) {
                            window.__extForeign.push(resolved.href);
                        }
                    } catch {}
                    return origFetch(input, init);
                };
            `);
        }

        // 1. On Pocket B (390x844, plain HTTP origin, local reach): Machines -> Turn Peers on ->
        //    "Let another Pi Pocket connect".
        await openMachinesViaMenu(pageB);
        await assertNoMobileOverflow(pageB, "B Machines (Peers off)");
        await clickButtonIn(pageB, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on B",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B Machines (Peers on)");

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const summary = document.querySelector('[data-peer-offer-summary="true"]');
                     return JSON.stringify(Boolean(summary && summary.textContent.includes("HTTPS ready")));`,
                ),
            "B offer screen discovered external HTTPS automatically",
            15_000,
        );
        await assertNoMobileOverflow(pageB, "B offer screen (HTTPS ready)");

        const offerAudit = await inPage<{
            summaryText: string;
            pillText: string;
            endpointText: string;
            hasRemedy: boolean;
            advancedOpen: boolean;
            hasUrlInputOutsideAdvanced: boolean;
            anyVisibleUrlInput: boolean;
            createDisabled: boolean;
        }>(
            pageB,
            `const summary = document.querySelector('[data-peer-offer-summary="true"]');
             const pill = summary?.querySelector('.peer-pill.state-ready');
             const endpointEl = summary?.querySelector('.peer-endpoint');
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const adv = document.querySelector('[data-peer-offer-advanced="true"]');
             const urlInputs = [...document.querySelectorAll('.peer-subview input[inputmode="url"]')];
             const hasUrlInputOutsideAdvanced = urlInputs.some((el) => !el.closest('[data-peer-offer-advanced="true"]'));
             const anyVisibleUrlInput = urlInputs.some((el) =>
                 typeof el.checkVisibility === "function"
                     ? el.checkVisibility()
                     : el.offsetParent !== null,
             );
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 summaryText: summary?.textContent || "",
                 pillText: pill?.textContent?.trim() || "",
                 endpointText: endpointEl?.textContent?.trim() || "",
                 hasRemedy: remedy !== null,
                 advancedOpen: Boolean(adv?.open),
                 hasUrlInputOutsideAdvanced,
                 anyVisibleUrlInput,
                 createDisabled: Boolean(createBtn?.disabled),
             });`,
        );

        assert.ok(offerAudit.summaryText.includes("macbook"), "must display machine name macbook");
        assert.equal(offerAudit.pillText, "HTTPS ready", "must show HTTPS ready pill");
        assert.equal(
            offerAudit.endpointText,
            SYNTHETIC_HTTPS_URL,
            "must display discovered MagicDNS HTTPS URL",
        );
        assert.equal(offerAudit.hasRemedy, false, "must NOT show remedy box when verified");
        assert.equal(offerAudit.advancedOpen, false, "Advanced options must stay collapsed");
        assert.equal(
            offerAudit.hasUrlInputOutsideAdvanced,
            false,
            "NO address input may appear outside Advanced",
        );
        assert.equal(
            offerAudit.anyVisibleUrlInput,
            false,
            "NO address input may be visible while Advanced is collapsed",
        );
        assert.equal(
            offerAudit.createDisabled,
            false,
            "Create pairing code must be enabled immediately without typing or pasting an address",
        );

        // 2. Click "Create pairing code" immediately -> verify decoded `u` is the discovered HTTPS URL.
        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                ),
            "B pairing code created",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B pairing code output");

        const pairingCode = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );
        const decodedEndpoint = decodePairingCodeEndpoint(pairingCode);

        assert.equal(
            decodedEndpoint,
            SYNTHETIC_HTTPS_URL,
            "pairing code `u` field must literally equal the discovered external HTTPS URL",
        );

        // 3. On Pocket A (390x844): Menu -> Machines -> Turn Peers on -> Connect -> paste code -> Connect.
        await openMachinesViaMenu(pageA);
        await clickButtonIn(pageA, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on A",
            10_000,
        );
        await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                ),
            "A connect view loaded",
            10_000,
        );
        await pageA.evaluate(`
            const ta = document.querySelector(".peer-subview textarea");
            ta.value = ${JSON.stringify(pairingCode)};
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pageA, ".peer-subview", "Connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                ),
            "A waiting for confirmation on macbook",
            15_000,
        );
        await assertNoMobileOverflow(pageA, "A waiting for confirmation");

        const aDisplayedFp = await inPage<string>(
            pageA,
            `return JSON.stringify(document.querySelector(".peer-subview .peer-fp")?.textContent?.trim() || "")`,
        );

        // 4. Back on Pocket B (390x844): verify in-place Confirm card with matching fingerprint -> Confirm!
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                ),
            "B in-place Confirm card appeared",
            15_000,
        );
        await assertNoMobileOverflow(pageB, "B in-place Confirm card");

        const bConfirmAudit = await inPage<{ text: string; fp: string }>(
            pageB,
            `const card = document.querySelector(".peer-pending-card");
             return JSON.stringify({
                 text: card?.textContent || "",
                 fp: card?.querySelector(".peer-fp")?.textContent?.trim() || "",
             });`,
        );

        assert.ok(bConfirmAudit.text.includes("Confirm"), "B must show in-place Confirm prompt");
        assert.ok(aDisplayedFp.startsWith("sha256:"), "A must show its SHA-256 fingerprint");
        assert.equal(
            bConfirmAudit.fp,
            aDisplayedFp,
            "B's displayed fingerprint must match A's fingerprint exactly",
        );

        await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") !== null)`,
                ),
            "B shows confirmed incoming link",
            15_000,
        );

        // 5. Back on Pocket A (390x844): verify auto-Ready over certificate-checked external HTTPS
        //    -> Start session -> send message -> verify relayed reply from Pocket B's scripted model!
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const card = document.querySelector(".machines-sheet [data-peer-link]");
                     return JSON.stringify(Boolean(card && card.textContent.includes("Ready") && card.textContent.includes("Start session")));`,
                ),
            "A link auto-transitioned to Ready over external HTTPS",
            20_000,
        );
        await assertNoMobileOverflow(pageA, "A Machines Ready card");

        await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Start session");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('.peer-start-sheet textarea') !== null)`,
                ),
            "A PeerStartSheet loaded",
            15_000,
        );
        await assertNoMobileOverflow(pageA, "A PeerStartSheet");

        await pageA.evaluate(`
            const ta = document.querySelector(".peer-start-sheet textarea");
            ta.value = "Verify external HTTPS relay on macbook";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("External HTTPS macbook reply!")));`,
                ),
            "relayed reply rendered from Pocket B over external HTTPS",
            25_000,
        );
        await assertNoMobileOverflow(pageA, "A relayed peer session view");

        assert.ok(
            httpsProxy.requestCount() >= 4,
            `external HTTPS proxy should have served discovery + peer wire requests (got ${httpsProxy.requestCount()})`,
        );
        assert.equal(
            httpsProxy.sawSelfProbeNonce(),
            true,
            "external HTTPS proxy must forward x-peer-self-probe-nonce on discovery probe requests",
        );
        assert.equal(
            httpsProxy.sawSelfProbeProof(),
            true,
            "external HTTPS proxy must forward x-peer-self-probe-proof on discovery probe responses",
        );
        assert.ok(
            aTransport.operations.includes("pair") &&
                aTransport.operations.includes("probe") &&
                aTransport.operations.includes("sessions.start"),
            `expected real HTTPS transport operations (pair, probe, sessions.start), got: ${aTransport.operations.join(", ")}`,
        );

        for (const [label, page] of [
            ["pageA", pageA],
            ["pageB", pageB],
        ] as const) {
            const health = await inPage<{ errors: string[]; foreign: string[] }>(
                page,
                `return JSON.stringify({ errors: window.__extErrors ?? [], foreign: window.__extForeign ?? [] })`,
            );

            assert.deepEqual(health.errors, [], `zero page errors on ${label}`);
            assert.deepEqual(health.foreign, [], `zero foreign-origin browser fetches on ${label}`);
        }
    },
);

test(
    "external Tailscale Serve negative fallback UI at 390x844: different Pocket, bad TLS cert, and static descriptor without proof (during concurrent ordinary descriptor traffic) fail closed and recover cleanly",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const certs = createEphemeralCertBundle("negative", SYNTHETIC_HOST);
        let httpsProxyPort = 0;
        let clockOffsetMs = 0;

        const nodeB = await startNode("neg-b", {
            folderName: "Pocket-work",
            displayName: "macbook",
            now: () => Date.now() + clockOffsetMs,
            peerExternalServeDiscoveryOptions: createSimulatedNonAdminDiscoveryOptions(
                certs,
                () => httpsProxyPort,
            ),
        });
        const nodeC = await startNode("neg-c", {
            folderName: "other-work",
            displayName: "other-pocket",
        });

        nodeB.app.setReach({ mode: "local", label: "This device only" });
        await nodeB.app.setSubagentModels(owner(nodeB.app), ["faux/faux-1"]);

        // Both B and C have Peers enabled with distinct cryptographic identities.
        nodeB.app.enablePeers();
        nodeC.app.enablePeers();
        assert.notEqual(
            nodeB.app.peerService()!.publicIdentity().fingerprint,
            nodeC.app.peerService()!.publicIdentity().fingerprint,
            "Pocket B and Pocket C must have distinct identities",
        );

        // Start external HTTPS proxy with valid CA-signed cert pointing to Pocket B first, then
        // re-target it to Pocket C to verify Refresh invalidates any positive discovery state.
        const httpsProxy = await startSwitchableHttpsProxy(certs, nodeB.port);

        httpsProxyPort = httpsProxy.port;

        const browserB = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-ext-neg-browser-b-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserB);

        const pageB = await browserB.open(1);

        await pageB.setViewport(MOBILE);
        await pageB.navigate(
            `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await waitForAppLoaded(pageB, "pageB loaded");

        // Instrument fetch on Pocket B to observe `/api/peers` calls and completion counts.
        await pageB.evaluate(`
            window.__peerApiRequests = [];
            window.__peerApiCompleted = 0;
            window.__extNegErrors = [];
            window.addEventListener("error", (e) => window.__extNegErrors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__extNegErrors.push(String(e.reason)));
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
                const rawUrl = typeof input === "string" ? input : input?.url ?? "";
                const resolved = new URL(rawUrl, location.origin);
                const isPeersOverview = resolved.pathname === "/api/peers";
                if (isPeersOverview) {
                    window.__peerApiRequests.push(resolved.pathname + resolved.search);
                }
                try {
                    return await origFetch(input, init);
                } finally {
                    if (isPeersOverview) {
                        window.__peerApiCompleted += 1;
                    }
                }
            };
        `);

        // Open Machines initially while proxy points to B (confirms discovery works before re-target).
        await openMachinesViaMenu(pageB);
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true && window.__peerApiCompleted >= 1)`,
                ),
            "initial B Machines overview loaded",
            10_000,
        );

        // Case 1: Re-target the external HTTPS front end (still carrying valid CA-signed cert for
        // macbook-sim.tail-test.ts.net!) to a DIFFERENT disposable Pocket C.
        httpsProxy.setTargetPort(nodeC.port);

        const beforeRefresh1 = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiCompleted)`,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Refresh");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(window.__peerApiCompleted > ${beforeRefresh1})`,
                ),
            "B Refresh completed after re-targeting to Pocket C",
            15_000,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-offer-summary="true"]') !== null)`,
                ),
            "B offer screen opened after re-target to Pocket C",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B fallback offer screen (different Pocket C)");

        const wrongIdentityAudit = await inPage<{
            subviewText: string;
            remedyText: string;
            hasRemedy: boolean;
            createDisabled: boolean;
        }>(
            pageB,
            `const subview = document.querySelector(".peer-subview");
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 subviewText: subview?.textContent || "",
                 remedyText: remedy?.textContent || "",
                 hasRemedy: remedy !== null,
                 createDisabled: Boolean(createBtn?.disabled),
             });`,
        );

        assert.equal(
            wrongIdentityAudit.subviewText.includes("HTTPS ready"),
            false,
            "must NOT claim HTTPS ready when front end proxies to a different Pocket",
        );
        assert.equal(
            wrongIdentityAudit.subviewText.includes(SYNTHETIC_HTTPS_URL),
            false,
            "must NOT show unverified synthetic HTTPS URL",
        );
        assert.equal(wrongIdentityAudit.hasRemedy, true, "must show non-admin fallback box");
        assert.ok(
            wrongIdentityAudit.remedyText.includes("No verified HTTPS address found."),
            `fallback box must contain honest copy, got: ${wrongIdentityAudit.remedyText}`,
        );
        assert.equal(
            wrongIdentityAudit.remedyText.includes("--access tailscale-serve"),
            false,
            "fallback box must NOT tell non-admin users to run --access tailscale-serve",
        );
        assert.equal(
            wrongIdentityAudit.remedyText.includes("tailscale-serve"),
            false,
            "fallback box must NOT tell non-admin users to pass tailscale-serve flag",
        );
        assert.equal(
            wrongIdentityAudit.createDisabled,
            true,
            "Create pairing code must remain disabled until an address is entered",
        );

        // Verify typing into the fallback URL input does NOT trigger per-keystroke `/api/peers` probes.
        const peerReqCountBeforeTyping = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiRequests.length)`,
        );

        for (const partial of [
            "https://m",
            "https://ma",
            "https://mac",
            "https://macbook-sim.tail-test.ts.net",
        ]) {
            await pageB.evaluate(`
                const input = document.querySelector('.peer-subview input[inputmode="url"]');
                input.value = ${JSON.stringify(partial)};
                input.dispatchEvent(new Event("input", { bubbles: true }));
            `);
        }

        await new Promise((resolve) => setTimeout(resolve, 300));

        const peerReqCountAfterTyping = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiRequests.length)`,
        );

        assert.equal(
            peerReqCountAfterTyping,
            peerReqCountBeforeTyping,
            "typing in the fallback URL input must NOT trigger per-keystroke /api/peers probes",
        );

        // Case 2: Re-target proxy back to Pocket B itself, but switch to an untrusted self-signed
        // TLS certificate -> advance past forced-refresh cooldown -> Refresh -> must STILL fail closed to the exact same fallback UI!
        httpsProxy.setTargetPort(nodeB.port);
        httpsProxy.useBadCert();
        clockOffsetMs += EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS;

        await clickButtonIn(pageB, ".peer-subview", "Back");

        const beforeRefresh2 = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiCompleted)`,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Refresh");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(window.__peerApiCompleted > ${beforeRefresh2})`,
                ),
            "B Refresh completed after switching to bad TLS cert",
            15_000,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-offer-summary="true"]') !== null)`,
                ),
            "B offer screen opened with bad TLS cert",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B fallback offer screen (bad TLS cert)");

        const badCertAudit = await inPage<{
            subviewText: string;
            remedyText: string;
            hasRemedy: boolean;
            createDisabled: boolean;
            refreshRequests: string[];
            errors: string[];
        }>(
            pageB,
            `const subview = document.querySelector(".peer-subview");
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 subviewText: subview?.textContent || "",
                 remedyText: remedy?.textContent || "",
                 hasRemedy: remedy !== null,
                 createDisabled: Boolean(createBtn?.disabled),
                 refreshRequests: window.__peerApiRequests.filter((u) => u.includes("refresh=1")),
                 errors: window.__extNegErrors ?? [],
             });`,
        );

        assert.equal(
            badCertAudit.subviewText.includes("HTTPS ready"),
            false,
            "must NOT claim HTTPS ready when TLS certificate is untrusted",
        );
        assert.equal(
            badCertAudit.subviewText.includes(SYNTHETIC_HTTPS_URL),
            false,
            "must NOT show synthetic HTTPS URL when TLS verification fails",
        );
        assert.equal(badCertAudit.hasRemedy, true, "must show fallback box on TLS cert failure");
        assert.ok(
            badCertAudit.remedyText.includes("No verified HTTPS address found."),
            "fallback box on bad cert must contain honest copy",
        );
        assert.equal(
            badCertAudit.remedyText.includes("--access tailscale-serve"),
            false,
            "fallback box on bad cert must NOT suggest --access tailscale-serve",
        );
        assert.equal(
            badCertAudit.createDisabled,
            true,
            "Create pairing code must stay disabled on bad TLS cert",
        );
        assert.ok(
            badCertAudit.refreshRequests.length >= 2,
            `expected explicit Refresh calls with refresh=1, got: ${JSON.stringify(badCertAudit.refreshRequests)}`,
        );
        assert.deepEqual(badCertAudit.errors, [], "zero page errors during bad TLS cert fallback");

        // Case 3: Restore valid CA-signed cert, but serve Pocket B's exact public descriptor JSON
        // statically WITHOUT forwarding the ephemeral self-probe nonce/proof while concurrent
        // ordinary GET /peer/v1/descriptor requests hit Pocket B directly -> must STILL fail closed!
        const staticDescriptorJson = JSON.stringify(
            nodeB.app.peerService()!.descriptor(DEFAULT_LOCAL_PEER_CAPABILITIES),
        );
        let staticReplayHits = 0;
        let concurrentOrdinaryHits = 0;

        httpsProxy.useValidCert();
        clockOffsetMs += EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS;
        httpsProxy.setRequestOverride(async (req, res) => {
            if (req.method === "GET" && req.url === "/peer/v1/descriptor") {
                staticReplayHits += 1;
                assert.equal(typeof req.headers[PEER_SELF_PROBE_NONCE_HEADER], "string");

                const ordinaryResponses = await Promise.all([
                    fetch(`${nodeB.base}/peer/v1/descriptor`),
                    fetch(`${nodeB.base}/peer/v1/descriptor`, {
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

                res.writeHead(200, { "content-type": "application/json" });
                res.end(staticDescriptorJson);

                return true;
            }

            return false;
        });

        await clickButtonIn(pageB, ".peer-subview", "Back");

        const beforeRefresh3 = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiCompleted)`,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Refresh");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(window.__peerApiCompleted > ${beforeRefresh3})`,
                ),
            "B Refresh completed against static descriptor without proof",
            15_000,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-offer-summary="true"]') !== null)`,
                ),
            "B offer screen opened against static descriptor without proof",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B fallback offer screen (static descriptor no proof)");

        const staticNoProofAudit = await inPage<{
            subviewText: string;
            remedyText: string;
            hasRemedy: boolean;
            createDisabled: boolean;
        }>(
            pageB,
            `const subview = document.querySelector(".peer-subview");
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 subviewText: subview?.textContent || "",
                 remedyText: remedy?.textContent || "",
                 hasRemedy: remedy !== null,
                 createDisabled: Boolean(createBtn?.disabled),
             });`,
        );

        assert.ok(staticReplayHits >= 1, "static descriptor front end must have been probed");
        assert.ok(
            concurrentOrdinaryHits >= 2,
            "concurrent ordinary GET /peer/v1/descriptor requests must have hit Pocket B during probe",
        );
        assert.equal(
            staticNoProofAudit.subviewText.includes("HTTPS ready"),
            false,
            "must NOT claim HTTPS ready when descriptor lacks valid self-probe proof",
        );
        assert.equal(
            staticNoProofAudit.subviewText.includes(SYNTHETIC_HTTPS_URL),
            false,
            "must NOT show synthetic HTTPS URL without valid self-probe proof",
        );
        assert.equal(
            staticNoProofAudit.hasRemedy,
            true,
            "must show concise non-admin fallback box when proof is missing",
        );
        assert.ok(
            staticNoProofAudit.remedyText.includes("No verified HTTPS address found."),
            "fallback box on missing proof must contain honest copy",
        );
        assert.equal(
            staticNoProofAudit.remedyText.includes("--access tailscale-serve"),
            false,
            "fallback box on missing proof must NOT suggest --access tailscale-serve",
        );
        assert.equal(
            staticNoProofAudit.createDisabled,
            true,
            "Create pairing code must stay disabled when self-probe proof is missing",
        );

        // Case 4: Route valid-cert HTTPS front end cleanly back to Pocket B -> Refresh -> recovers
        // to "HTTPS ready" + zero-paste "Create pairing code" with discovered HTTPS URL!
        httpsProxy.setRequestOverride(null);
        httpsProxy.setTargetPort(nodeB.port);
        httpsProxy.useValidCert();
        clockOffsetMs += EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS;

        await clickButtonIn(pageB, ".peer-subview", "Back");

        const beforeRefresh4 = await inPage<number>(
            pageB,
            `return JSON.stringify(window.__peerApiCompleted)`,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Refresh");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(window.__peerApiCompleted > ${beforeRefresh4})`,
                ),
            "B Refresh completed after routing back to Pocket B",
            15_000,
        );

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const summary = document.querySelector('[data-peer-offer-summary="true"]');
                     return JSON.stringify(Boolean(summary && summary.textContent.includes("HTTPS ready")));`,
                ),
            "B offer screen recovered to HTTPS ready",
            15_000,
        );
        await assertNoMobileOverflow(pageB, "B recovered offer screen (HTTPS ready)");

        const recoveredAudit = await inPage<{
            pillText: string;
            endpointText: string;
            hasRemedy: boolean;
            advancedOpen: boolean;
            createDisabled: boolean;
            refreshRequests: string[];
            errors: string[];
        }>(
            pageB,
            `const summary = document.querySelector('[data-peer-offer-summary="true"]');
             const pill = summary?.querySelector('.peer-pill.state-ready');
             const endpointEl = summary?.querySelector('.peer-endpoint');
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const adv = document.querySelector('[data-peer-offer-advanced="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 pillText: pill?.textContent?.trim() || "",
                 endpointText: endpointEl?.textContent?.trim() || "",
                 hasRemedy: remedy !== null,
                 advancedOpen: Boolean(adv?.open),
                 createDisabled: Boolean(createBtn?.disabled),
                 refreshRequests: window.__peerApiRequests.filter((u) => u.includes("refresh=1")),
                 errors: window.__extNegErrors ?? [],
             });`,
        );

        assert.equal(recoveredAudit.pillText, "HTTPS ready", "recovered UI must show HTTPS ready");
        assert.equal(
            recoveredAudit.endpointText,
            SYNTHETIC_HTTPS_URL,
            "recovered UI must display verified MagicDNS HTTPS URL",
        );
        assert.equal(recoveredAudit.hasRemedy, false, "recovered UI must clear fallback box");
        assert.equal(recoveredAudit.advancedOpen, false, "Advanced options must stay collapsed");
        assert.equal(
            recoveredAudit.createDisabled,
            false,
            "Create pairing code must be re-enabled immediately without pasting an address",
        );

        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                ),
            "B pairing code created after recovery",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B recovered pairing code output");

        const recoveredPairingCode = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );

        assert.equal(
            decodePairingCodeEndpoint(recoveredPairingCode),
            SYNTHETIC_HTTPS_URL,
            "recovered zero-paste pairing code must encode the verified external HTTPS URL",
        );
        assert.equal(
            httpsProxy.sawSelfProbeNonce(),
            true,
            "recovered probe must have forwarded x-peer-self-probe-nonce",
        );
        assert.equal(
            httpsProxy.sawSelfProbeProof(),
            true,
            "recovered probe must have forwarded x-peer-self-probe-proof",
        );
        assert.ok(
            recoveredAudit.refreshRequests.length >= 4,
            `expected explicit Refresh calls with refresh=1 across all 4 transitions, got: ${JSON.stringify(recoveredAudit.refreshRequests)}`,
        );
        assert.deepEqual(
            recoveredAudit.errors,
            [],
            "zero page errors during negative fallback and recovery flow",
        );
    },
);
