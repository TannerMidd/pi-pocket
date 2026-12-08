// Focused unit and PocketApp tests for safe local pairing defaults on server B:
// - Existing default workspace (`defaultCwd`) without silently sharing `$HOME` or `/`.
// - Local model policy honoring `subagentModels`, chosen `defaultModel`, single available model,
//   and explicit bounded `"unset"` for clean multi-model profiles (never unbounded all-models).
// - Owner-configured non-loopback HTTPS endpoint reuse (never auto-sharing loopback or plain HTTP).
// - Guest denial on `/api/peers` (zero leak of `pairingDefaults` or local paths).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join, parse } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    deriveDefaultPeerFolder,
    resolveDefaultPeerEndpoint,
    resolveDefaultPeerModelPolicy,
} from "../src/server/peers/index.ts";
import { cleanUp, home, owner, root, scriptedModel } from "./helpers.ts";

after(() => {
    cleanUp();
});

describe("deriveDefaultPeerFolder", () => {
    test("uses a dedicated workspace directory and resolves symlinks canonically", () => {
        const base = mkdtempSync(join(root, "pairing-default-folder-"));
        const workDir = join(base, "Pocket-work");
        const linkDir = join(base, "link-work");

        mkdirSync(workDir, { recursive: true });
        symlinkSync(workDir, linkDir);

        const direct = deriveDefaultPeerFolder({
            defaultCwd: workDir,
            homeDir: home,
            isWorkspaceUri: (value) => value.includes("://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(direct, {
            available: true,
            label: "Pocket-work",
            path: realpathSync(workDir),
        });

        const viaSymlink = deriveDefaultPeerFolder({
            defaultCwd: linkDir,
            homeDir: home,
            isWorkspaceUri: (value) => value.includes("://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(viaSymlink, {
            available: true,
            label: "Pocket-work",
            path: realpathSync(workDir),
        });
    });

    test("never auto-shares home directory, filesystem root, workspace URIs, or missing dirs", () => {
        const homeResult = deriveDefaultPeerFolder({
            defaultCwd: home,
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(homeResult, { available: false, reason: "home_directory" });

        const fsRoot = parse(root).root;
        const rootResult = deriveDefaultPeerFolder({
            defaultCwd: fsRoot,
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(rootResult, { available: false, reason: "filesystem_root" });

        const uriResult = deriveDefaultPeerFolder({
            defaultCwd: "ssh://macbook/Users/tanner/Pocket-work",
            homeDir: home,
            isWorkspaceUri: (value) => value.startsWith("ssh://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(uriResult, { available: false, reason: "unavailable" });

        const missingResult = deriveDefaultPeerFolder({
            defaultCwd: join(root, "does-not-exist-anywhere"),
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(missingResult, { available: false, reason: "unavailable" });
    });
});

describe("resolveDefaultPeerModelPolicy", () => {
    const catalog = ["faux/faux-1", "faux/faux-2", "faux/faux-vision", "faux/faux-native"];

    test("honors configured subagentModels directly", () => {
        const policy = resolveDefaultPeerModelPolicy({
            subagentModels: ["faux/faux-2", "faux/faux-1"],
            localDefaultModel: "faux/faux-vision",
            availableModelIds: catalog,
        });

        assert.deepEqual(policy, {
            source: "subagent_models",
            models: ["faux/faux-1", "faux/faux-2"],
        });
    });

    test("uses only the single chosen localDefaultModel when subagentModels is empty", () => {
        const policy = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: "faux/faux-2",
            availableModelIds: catalog,
        });

        assert.deepEqual(policy, {
            source: "default_model",
            models: ["faux/faux-2"],
        });
    });

    test("clean multi-model profile with no subagentModels and no defaultModel stays bounded (unset, empty)", () => {
        const unset = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: catalog,
        });

        assert.deepEqual(unset, { source: "unset", models: [] });

        const unsignedDefault = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: "openai/not-signed-in",
            availableModelIds: catalog,
        });

        assert.deepEqual(unsignedDefault, { source: "unset", models: [] });
    });

    test("single signed-in model uses only that one model; zero signed-in models reports no_models", () => {
        const single = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: ["faux/faux-1"],
        });

        assert.deepEqual(single, {
            source: "single_available",
            models: ["faux/faux-1"],
        });

        const none = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: [],
        });

        assert.deepEqual(none, { source: "no_models", models: [] });
    });
});

describe("resolveDefaultPeerEndpoint", () => {
    test("reuses owner-configured non-loopback HTTPS endpoint and flags TLS-terminating tunnels", () => {
        const serve = resolveDefaultPeerEndpoint({
            mode: "tailscale-serve",
            label: "Tailscale Serve",
            url: "https://macbook.tailnet.ts.net/",
        });

        assert.deepEqual(serve, {
            url: "https://macbook.tailnet.ts.net",
            source: "configured",
            accessMode: "tailscale-serve",
            accessLabel: "Tailscale Serve",
            tlsTerminatingTunnel: null,
        });

        const tunnel = resolveDefaultPeerEndpoint({
            mode: "cloudflare",
            label: "Cloudflare quick tunnel",
            url: "https://demo-peer.trycloudflare.com",
        });

        assert.deepEqual(tunnel, {
            url: "https://demo-peer.trycloudflare.com",
            source: "configured",
            accessMode: "cloudflare",
            accessLabel: "Cloudflare quick tunnel",
            tlsTerminatingTunnel: "Cloudflare quick tunnel",
        });
    });

    test("never suggests loopback or plain HTTP addresses for remote pairing", () => {
        assert.equal(resolveDefaultPeerEndpoint(undefined), null);
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "http://127.0.0.1:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "https://127.0.0.1:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "https://localhost:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "lan",
                label: "LAN",
                url: "http://192.168.1.5:8787",
            }),
            null,
        );
    });
});

describe("PocketApp.peerPairingDefaults and GET /api/peers owner isolation", () => {
    test("returns safe defaults across clean, defaultModel, subagentModels, and home-dir profiles, and denies guests", async () => {
        const dir = mkdtempSync(join(root, "pairing-defaults-app-"));
        const workDir = join(dir, "Pocket-work");

        mkdirSync(workDir, { recursive: true });

        const model = scriptedModel();
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: workDir,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook",
        });

        try {
            // 1. Clean profile: workspace derived, no configured HTTPS, multi-model profile is bounded ("unset").
            const clean = app.peerPairingDefaults();

            assert.equal(clean.machineName, "macbook");
            assert.equal(clean.endpoint, null);
            assert.deepEqual(clean.folder, {
                available: true,
                label: "Pocket-work",
                path: realpathSync(workDir),
            });
            assert.deepEqual(clean.modelPolicy, { source: "unset", models: [] });

            // 2. Setting local defaultModel (without subagentModels) yields ONLY that single model.
            await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-2" });
            assert.deepEqual(app.peerPairingDefaults().modelPolicy, {
                source: "default_model",
                models: ["faux/faux-2"],
            });

            // 3. Setting subagentModels takes precedence and honors the owner's worker model list.
            await app.setSubagentModels(owner(app), ["faux/faux-1", "faux/faux-vision"]);
            assert.deepEqual(app.peerPairingDefaults().modelPolicy, {
                source: "subagent_models",
                models: ["faux/faux-1", "faux/faux-vision"],
            });

            // 4. Setting Tailscale Serve reach exposes the configured HTTPS endpoint.
            app.setReach({
                mode: "tailscale-serve",
                label: "Tailscale Serve",
                url: "https://macbook.tailnet.ts.net",
            });
            assert.equal(app.peerPairingDefaults().endpoint?.url, "https://macbook.tailnet.ts.net");

            // 5. HTTP GET /api/peers serves pairingDefaults to owner and returns 403 to guest.
            const guest = app.config.addUser("Guest Reader", "guest");
            const server = createServer(
                createHandler({
                    app,
                    listen: { host: "127.0.0.1", port: 0 },
                    restart: () => {},
                }),
            );

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

            try {
                const port = (server.address() as { port: number }).port;
                const base = `http://127.0.0.1:${port}`;
                const ownerLogin = await fetch(
                    `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
                    { redirect: "manual" },
                );
                const ownerCookie = ownerLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
                const ownerRes = await fetch(`${base}/api/peers`, {
                    headers: { cookie: ownerCookie },
                });

                assert.equal(ownerRes.status, 200);
                const ownerBody = (await ownerRes.json()) as {
                    pairingDefaults?: {
                        machineName: string;
                        endpoint: { url: string } | null;
                        folder: { available: boolean; label?: string };
                        modelPolicy: { source: string; models: string[] };
                    };
                };

                assert.equal(ownerBody.pairingDefaults?.machineName, "macbook");
                assert.equal(
                    ownerBody.pairingDefaults?.endpoint?.url,
                    "https://macbook.tailnet.ts.net",
                );
                assert.equal(ownerBody.pairingDefaults?.folder.available, true);
                assert.equal(ownerBody.pairingDefaults?.folder.label, "Pocket-work");
                assert.deepEqual(ownerBody.pairingDefaults?.modelPolicy, {
                    source: "subagent_models",
                    models: ["faux/faux-1", "faux/faux-vision"],
                });

                const guestLogin = await fetch(
                    `${base}/login?token=${encodeURIComponent(guest.token)}`,
                    { redirect: "manual" },
                );
                const guestCookie = guestLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
                const guestRes = await fetch(`${base}/api/peers`, {
                    headers: { cookie: guestCookie },
                });

                assert.equal(guestRes.status, 403);
            } finally {
                server.closeAllConnections();
                server.close();
            }
        } finally {
            await app.close();
        }
    });

    test("PocketApp with defaultCwd === home refuses to auto-share home directory", async () => {
        const dir = mkdtempSync(join(root, "pairing-defaults-home-"));
        const model = scriptedModel();
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: home,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
        });

        try {
            assert.deepEqual(app.peerPairingDefaults().folder, {
                available: false,
                reason: "home_directory",
            });
        } finally {
            await app.close();
        }
    });
});
