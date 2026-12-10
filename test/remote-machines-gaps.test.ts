import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AuditRecord } from "../src/server/extensions/remote-machines/audit.ts";
import {
    hostKeyAlias,
    MachineConnections,
} from "../src/server/extensions/remote-machines/connections.ts";
import type { RemoteMachinesOptions } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import { findExecutable, type SshdFixture, sshdSkipReason, startSshd } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const skipReason = process.env.PI_POCKET_REQUIRE_SSHD === "1" ? undefined : sshdSkipReason();

after(() => {
    cleanUp();
});

function quoteSh(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function runKeygen(args: readonly string[]): string {
    const res = spawnSync("ssh-keygen", args, { encoding: "utf8" });

    if (res.status !== 0) {
        throw new Error(`ssh-keygen ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }

    return res.stdout;
}

async function freeLoopbackPort(): Promise<number> {
    const srv = createNetServer();

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();

    await new Promise<void>((resolve) => srv.close(() => resolve()));

    if (addr === null || typeof addr === "string") {
        throw new Error("Could not allocate free port");
    }

    return addr.port;
}

async function openSeamApp(name: string, options: RemoteMachinesOptions) {
    const dir = join(root, `gaps-${name}`);
    const app = await openApp(scriptedModel(), dir);
    const seamKey = `__rmGaps_${name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        ...options,
        client: false,
        extensionName: `rm-gaps-${name.replace(/[^a-zA-Z0-9-]/g, "-")}`,
    };

    const modUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines.ts"),
    ).href;
    const dropInDir = join(dir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "rm-gaps.ts"),
        `/** Seam loader for remote-machines gap tests. */
import createRemoteMachines from ${JSON.stringify(modUrl)};
export const pocketApi = 2;
export default function (host, web) {
    return createRemoteMachines(host, web, globalThis[${JSON.stringify(seamKey)}]);
}
`,
    );

    await app.setExtensionEnabled(owner(app), "rm-gaps.ts", true);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const token = app.config.ownerToken;

    const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
        const method = init.method ?? (init.body === undefined ? "GET" : "POST");
        const response = await fetch(`${base}/api/x/rm-gaps/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response.
        }

        return { status: response.status, data };
    };

    return {
        app,
        dir,
        call,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
            delete scope[seamKey];
        },
    };
}

test(
    "rule 2 (user-config jump hop): accept-new and UpdateHostKeys yes never write to user known_hosts; unknown hop fails closed",
    { skip: skipReason },
    async () => {
        const jumpSshd = await startSshd({
            baseDir: root,
            keyOptions: "restrict,port-forwarding",
        });
        const destSshd = await startSshd({ baseDir: root });
        const workDir = join(root, "rule2-user-hop");
        const userKnownHosts = join(workDir, "user_known_hosts");
        const userConfig = join(workDir, "user_ssh_config");

        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        writeFileSync(userKnownHosts, "", { mode: 0o600 });

        const writeUserCfg = (extraHopLine: string) => {
            writeFileSync(
                userConfig,
                [
                    "Host jumpbox",
                    "    HostName 127.0.0.1",
                    `    Port ${jumpSshd.port}`,
                    `    User ${currentUser}`,
                    `    IdentityFile ${jumpSshd.userKeyFile}`,
                    `    UserKnownHostsFile ${userKnownHosts}`,
                    "    StrictHostKeyChecking accept-new",
                    "    CheckHostIP yes",
                    extraHopLine,
                    "",
                    "Host destbox",
                    "    HostName 127.0.0.1",
                    `    Port ${destSshd.port}`,
                    `    User ${currentUser}`,
                    `    IdentityFile ${destSshd.userKeyFile}`,
                    "    ProxyJump jumpbox",
                    `    UserKnownHostsFile ${userKnownHosts}`,
                    "    StrictHostKeyChecking accept-new",
                    "    CheckHostIP yes",
                    extraHopLine,
                    "",
                ].join("\n"),
                { mode: 0o600 },
            );
        };

        writeUserCfg("    UpdateHostKeys yes");

        const seam = await openSeamApp("r2-user-hop", { userConfigFile: userConfig });

        try {
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "destbox",
                            name: "User Jump Dest",
                            mode: "user-config",
                            host: "destbox",
                        },
                    })
                ).status,
                200,
            );

            // (a) With an empty user known_hosts, scanning destbox through jumpbox must fail closed
            // despite StrictHostKeyChecking accept-new in the user's config, and leave userKnownHosts untouched.
            const beforeEmpty = readFileSync(userKnownHosts);
            const failedScan = await seam.call("machines/destbox/scan", {
                method: "POST",
                body: {},
            });

            assert.notEqual(
                failedScan.status,
                200,
                `unknown jump hop should fail closed, got ${JSON.stringify(failedScan)}`,
            );
            assert.equal(
                Buffer.compare(readFileSync(userKnownHosts), beforeEmpty),
                0,
                "user known_hosts must remain byte-equal (ssh must never accept-new)",
            );

            // (b) Test puts jumpbox's key into the temporary user known_hosts; now scan/accept/test/exec work
            // while userKnownHosts stays byte-equal and app known_hosts holds only pocket-destbox.
            const jumpPub = readFileSync(`${jumpSshd.hostKeyFile}.pub`, "utf8").trim();

            writeFileSync(userKnownHosts, `[127.0.0.1]:${jumpSshd.port} ${jumpPub}\n`, {
                mode: 0o600,
            });
            const beforeTrusted = readFileSync(userKnownHosts);

            const scanOk = await seam.call("machines/destbox/scan", { method: "POST", body: {} });

            assert.equal(scanOk.status, 200, `scan failed: ${JSON.stringify(scanOk)}`);
            const acceptOk = await seam.call("machines/destbox/accept", {
                method: "POST",
                body: { token: (scanOk.data as { token: string }).token },
            });

            assert.equal(acceptOk.status, 200);
            const testOk = await seam.call("machines/destbox/test", { method: "POST", body: {} });

            assert.equal(testOk.status, 200);
            assert.equal((testOk.data as { ok: boolean }).ok, true);

            // Run a real command over the connection.
            const env = seam.app.envFor(
                (
                    await seam.app.commands.createSession(owner(seam.app), {
                        cwd: `ssh://destbox${destSshd.home}`,
                    })
                ).id,
            );
            const execRes = await env.exec("echo USER_HOP_OK", {}, BACKGROUND_CONTEXT);

            assert.equal(execRes.ok, true);
            assert.equal(execRes.value.exitCode, 0);

            // App known_hosts holds only pocket-destbox (not jumpbox).
            const appKnownHosts = readFileSync(
                join(seam.dir, "x.pocket-remote", "known_hosts"),
                "utf8",
            )
                .split(/\r?\n/)
                .filter((line) => line.trim() !== "");

            assert.ok(appKnownHosts.length >= 1);
            assert.ok(
                appKnownHosts.every((line) => line.startsWith(`${hostKeyAlias("destbox")} `)),
                `app known_hosts must hold only pocket-destbox, got: ${JSON.stringify(appKnownHosts)}`,
            );

            // Temporary user known_hosts is still byte-equal even with UpdateHostKeys yes.
            assert.equal(
                Buffer.compare(readFileSync(userKnownHosts), beforeTrusted),
                0,
                "user known_hosts must remain byte-equal after scan, accept, test, and exec",
            );
        } finally {
            await seam.close();
            await destSshd.stop();
            await jumpSshd.stop();
        }
    },
);

test(
    "rule 5 (every hop, real connect): hostile user config forwarding/tunnel/ControlMaster/LocalCommand are all blocked on hop and destination",
    { skip: skipReason },
    async () => {
        const jumpSshd = await startSshd({
            baseDir: root,
            logLevel: "DEBUG1",
            keyOptions: "restrict,port-forwarding",
        });
        const destSshd = await startSshd({ baseDir: root, logLevel: "DEBUG1" });
        const workDir = join(root, "rule5-every-hop");
        const controlDir = join(workDir, "cm");
        const localCmdMarker = join(workDir, "localcmd-pwned");
        const agentSock = join(workDir, "agent.sock");
        const userKnownHosts = join(workDir, "user_known_hosts");
        const userConfig = join(workDir, "user_ssh_config");
        const sshWrapper = join(workDir, "ssh-with-agent.sh");
        const realSsh = findExecutable("ssh") ?? "ssh";

        mkdirSync(controlDir, { recursive: true, mode: 0o700 });

        // Start a throwaway ssh-agent and add jump's key so ForwardAgent would forward it if allowed.
        const agentRes = spawnSync("ssh-agent", ["-s", "-a", agentSock], { encoding: "utf8" });

        assert.equal(agentRes.status, 0, `ssh-agent failed: ${agentRes.stderr}`);
        const pidMatch = /SSH_AGENT_PID=(\d+)/.exec(agentRes.stdout);
        const agentPid = pidMatch !== null ? Number(pidMatch[1]) : undefined;

        try {
            const addRes = spawnSync("ssh-add", [jumpSshd.userKeyFile], {
                encoding: "utf8",
                env: { ...process.env, SSH_AUTH_SOCK: agentSock },
            });

            assert.equal(addRes.status, 0, `ssh-add failed: ${addRes.stderr}`);

            const localFwdPort = await freeLoopbackPort();
            const remoteFwdPort = await freeLoopbackPort();
            const jumpPub = readFileSync(`${jumpSshd.hostKeyFile}.pub`, "utf8").trim();

            writeFileSync(userKnownHosts, `[127.0.0.1]:${jumpSshd.port} ${jumpPub}\n`, {
                mode: 0o600,
            });

            const hostileDirectives = [
                "    ForwardAgent yes",
                "    ForwardX11 yes",
                `    LocalForward 127.0.0.1:${localFwdPort} 127.0.0.1:22`,
                `    RemoteForward 127.0.0.1:${remoteFwdPort} 127.0.0.1:22`,
                "    Tunnel yes",
                "    ControlMaster auto",
                `    ControlPath ${controlDir}/cm-%C`,
                "    PermitLocalCommand yes",
                `    LocalCommand touch ${localCmdMarker}`,
            ];

            writeFileSync(
                userConfig,
                [
                    "Host jumpbox",
                    "    HostName 127.0.0.1",
                    `    Port ${jumpSshd.port}`,
                    `    User ${currentUser}`,
                    `    IdentityFile ${jumpSshd.userKeyFile}`,
                    `    UserKnownHostsFile ${userKnownHosts}`,
                    ...hostileDirectives,
                    "",
                    "Host destbox",
                    "    HostName 127.0.0.1",
                    `    Port ${destSshd.port}`,
                    `    User ${currentUser}`,
                    `    IdentityFile ${destSshd.userKeyFile}`,
                    "    ProxyJump jumpbox",
                    `    UserKnownHostsFile ${userKnownHosts}`,
                    ...hostileDirectives,
                    "",
                ].join("\n"),
                { mode: 0o600 },
            );

            // Expose the throwaway agent socket ONLY to the child ssh invocation.
            writeFileSync(
                sshWrapper,
                `#!/bin/sh
export SSH_AUTH_SOCK=${quoteSh(agentSock)}
exec ${quoteSh(realSsh)} "$@"
`,
                { mode: 0o700 },
            );
            chmodSync(sshWrapper, 0o700);

            const appKnownHosts = join(workDir, "app_known_hosts");
            const destPub = readFileSync(`${destSshd.hostKeyFile}.pub`, "utf8").trim();

            writeFileSync(
                appKnownHosts,
                [
                    `${hostKeyAlias("jumpbox")} ${jumpPub}`,
                    `${hostKeyAlias("destbox")} ${destPub}`,
                ].join("\n") + "\n",
                { mode: 0o600 },
            );

            const connections = new MachineConnections({
                machines: [
                    { mode: "user-config", id: "jumpbox", alias: "jumpbox" },
                    { mode: "user-config", id: "destbox", alias: "destbox" },
                ],
                configFile: join(workDir, "ssh_config"),
                knownHostsFile: appKnownHosts,
                userConfigFile: userConfig,
                ssh: sshWrapper,
            });

            try {
                for (const [id, homeDir] of [
                    ["jumpbox", jumpSshd.home],
                    ["destbox", destSshd.home],
                ] as const) {
                    const env = connections.env(id, homeDir);
                    let output = "";
                    const res = await env.exec(
                        'printf "SOCK=%s\\n" "${SSH_AUTH_SOCK:-unset}"',
                        { onOutput: (chunk) => (output += chunk) },
                        BACKGROUND_CONTEXT,
                    );

                    assert.equal(res.ok, true, `${id} exec failed`);
                    assert.equal(res.value.exitCode, 0);
                    assert.equal(
                        output.trim(),
                        "SOCK=unset",
                        `${id}: SSH_AUTH_SOCK must stay unset even with ForwardAgent yes in user config`,
                    );
                }
            } finally {
                connections.close();
            }

            assert.equal(
                existsSync(localCmdMarker),
                false,
                "PermitLocalCommand/LocalCommand marker must not exist",
            );
            assert.deepEqual(
                readdirSync(controlDir),
                [],
                "ControlMaster/ControlPath must not create any control socket",
            );

            for (const [label, log] of [
                ["jump", jumpSshd.log()],
                ["dest", destSshd.log()],
            ] as const) {
                assert.doesNotMatch(
                    log,
                    /auth-agent-req|x11-req|tcpip-forward|tun@openssh/i,
                    `${label} sshd log must show no agent, X11, remote, or tunnel forwarding request`,
                );
            }
        } finally {
            if (agentPid !== undefined) {
                try {
                    process.kill(agentPid, "SIGTERM");
                } catch {
                    // Already exited.
                }
            }

            await destSshd.stop();
            await jumpSshd.stop();
        }
    },
);

test(
    "rule 24 (banner): hostile HTML, OSC 8, OSC 0 title, and RTL override in sshd Banner are cleaned in test, scan error, and GET machines log",
    { skip: skipReason },
    async () => {
        const workDir = join(root, "rule24-banner");
        const bannerFile = join(workDir, "banner.txt");
        const wrongKey = join(workDir, "wrong_key");

        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        runKeygen(["-t", "ed25519", "-N", "", "-f", wrongKey, "-q"]);
        writeFileSync(
            bannerFile,
            [
                "<img src=x onerror=alert(1)>",
                "\x1b]8;;https://evil.example\x07click-here\x1b]8;;\x07",
                "\x1b]0;PWNED-TITLE\x07",
                "bidi:\u202eEVIL\u202c",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const bannerSshd = await startSshd({ baseDir: root, bannerFile });
        const seam = await openSeamApp("r24-banner", {});

        try {
            // Machine with wrong key so `test` fails after ssh prints the pre-auth Banner to stderr.
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "banbox",
                            name: "Banner Box",
                            host: "127.0.0.1",
                            port: bannerSshd.port,
                            user: currentUser,
                            identityFile: wrongKey,
                        },
                    })
                ).status,
                200,
            );

            const scanned = await seam.call("machines/banbox/scan", { method: "POST", body: {} });

            assert.equal(scanned.status, 200);
            assert.equal(
                (
                    await seam.call("machines/banbox/accept", {
                        method: "POST",
                        body: { token: (scanned.data as { token: string }).token },
                    })
                ).status,
                200,
            );

            const failedTest = await seam.call("machines/banbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(failedTest.status, 200);
            const testBody = failedTest.data as { ok: boolean; reason: string };

            assert.equal(testBody.ok, false);

            // Also verify scan error text is cleaned (e.g. closed port or bad key).
            const listRes = await seam.call("machines");

            assert.equal(listRes.status, 200);
            const listed = (
                listRes.data as { machines: { id: string; log: string[] }[] }
            ).machines.find((entry) => entry.id === "banbox");

            assert.ok(listed !== undefined);
            const combined = [testBody.reason, ...listed.log].join("\n");

            assert.ok(
                combined.includes("<img src=x onerror=alert(1)>"),
                `expected plain banner markup in test/log output, got: ${JSON.stringify(combined)}`,
            );
            assert.equal(combined.includes("\x1b"), false, "no ESC sequences may survive");
            assert.equal(combined.includes("\x07"), false, "no BEL control chars may survive");
            assert.equal(
                combined.includes("\u202e"),
                false,
                "no RTL override (U+202E) may survive",
            );
            assert.equal(
                combined.includes("\u202c"),
                false,
                "no PDF bidi char (U+202C) may survive",
            );
        } finally {
            await seam.close();
            await bannerSshd.stop();
        }
    },
);

test(
    "final §6 helper 1: trust an SSH CA via /ca + /ca/accept, connect with signed HostCertificate, reject unsigned host, and forget removes CA",
    { skip: skipReason },
    async () => {
        const workDir = join(root, "helper-ca");
        const caKey = join(workDir, "ca_key");
        const signedHostKey = join(workDir, "signed_host_key");

        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        runKeygen(["-t", "ed25519", "-N", "", "-f", caKey, "-q"]);
        runKeygen(["-t", "ed25519", "-N", "", "-f", signedHostKey, "-q"]);

        // Sign host key with CA for BOTH 127.0.0.1 and pocket-cabox? Wait: test empirically what
        // principal OpenSSH checks when HostKeyAlias pocket-cabox is set!
        // First sign ONLY with `-n pocket-cabox` to verify OpenSSH checks the HostKeyAlias principal!
        runKeygen([
            "-s",
            caKey,
            "-h",
            "-I",
            "test-host-cert",
            "-n",
            hostKeyAlias("cabox"),
            `${signedHostKey}.pub`,
        ]);

        const signedSshd = await startSshd({
            baseDir: root,
            hostKeyFile: signedHostKey,
            hostCertificateFile: `${signedHostKey}-cert.pub`,
        });
        const unsignedSshd = await startSshd({ baseDir: root });
        const seam = await openSeamApp("ca-helper", {});

        try {
            // 1. Add machine pointing at signedSshd
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "cabox",
                            name: "CA Signed Box",
                            host: "127.0.0.1",
                            port: signedSshd.port,
                            user: currentUser,
                            identityFile: signedSshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );

            // Bad CA lines must return 400.
            assert.equal(
                (
                    await seam.call("machines/cabox/ca", {
                        method: "POST",
                        body: { line: "@cert-authority * ssh-ed25519 AAAA" },
                    })
                ).status,
                400,
            );
            assert.equal(
                (
                    await seam.call("machines/cabox/ca", {
                        method: "POST",
                        body: { line: "ssh-ed25519 not-valid-key\nextra" },
                    })
                ).status,
                400,
            );

            // 2. Paste real CA public key -> review token + fingerprint
            const caPubLine = readFileSync(`${caKey}.pub`, "utf8").trim();
            const caReview = await seam.call("machines/cabox/ca", {
                method: "POST",
                body: { line: caPubLine },
            });

            assert.equal(caReview.status, 200, `POST /ca failed: ${JSON.stringify(caReview)}`);
            const reviewData = caReview.data as {
                token: string;
                fingerprint: string;
                type: string;
            };

            assert.ok(reviewData.token.length >= 20);
            assert.match(reviewData.fingerprint, /^SHA256:/);
            assert.equal(reviewData.type, "ssh-ed25519");

            // 3. Accept CA token (one-use)
            const caAccept = await seam.call("machines/cabox/ca/accept", {
                method: "POST",
                body: { token: reviewData.token },
            });

            assert.equal(
                caAccept.status,
                200,
                `POST /ca/accept failed: ${JSON.stringify(caAccept)}`,
            );

            // Reusing the token must fail with 400.
            assert.equal(
                (
                    await seam.call("machines/cabox/ca/accept", {
                        method: "POST",
                        body: { token: reviewData.token },
                    })
                ).status,
                400,
            );

            // 4. GET machines shows key: "accepted", ca: true, and the CA fingerprint.
            const listed = await seam.call("machines");

            assert.equal(listed.status, 200);
            const cabox = (
                listed.data as {
                    machines: {
                        id: string;
                        key: string;
                        ca: boolean;
                        fingerprints: { type: string; sha256: string }[];
                    }[];
                }
            ).machines.find((entry) => entry.id === "cabox");

            assert.ok(cabox !== undefined);
            assert.equal(cabox.key, "accepted");
            assert.equal(cabox.ca, true);
            assert.ok(
                cabox.fingerprints.some((fp) => fp.sha256 === reviewData.fingerprint),
                `expected CA fingerprint ${reviewData.fingerprint} in ${JSON.stringify(cabox.fingerprints)}`,
            );

            // Verify app known_hosts holds ONLY the @cert-authority line (no plain host key).
            const appKnownHostsPath = join(seam.dir, "x.pocket-remote", "known_hosts");
            const khText = readFileSync(appKnownHostsPath, "utf8").trim();

            assert.ok(khText.startsWith(`@cert-authority ${hostKeyAlias("cabox")} ssh-ed25519 `));

            // 5. Test connection succeeds using ONLY the @cert-authority line!
            const tested = await seam.call("machines/cabox/test", { method: "POST", body: {} });

            assert.equal(tested.status, 200);
            assert.equal(
                (tested.data as { ok: boolean }).ok,
                true,
                `CA-trusted host should connect, got: ${JSON.stringify(tested.data)}`,
            );

            // 6. Audit recorded key-accept with detail mentioning "certificate authority".
            const auditRes = await seam.call("audit?machine=cabox&limit=20");
            const auditRecords = (auditRes.data as { records: AuditRecord[] }).records;

            assert.ok(
                auditRecords.some(
                    (record) =>
                        record.kind === "key-accept" &&
                        record.detail?.startsWith("certificate authority"),
                ),
                `expected key-accept with certificate authority detail, got ${JSON.stringify(auditRecords)}`,
            );

            // 7. A host whose key was NOT signed by this CA must fail closed.
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "unsignedbox",
                            name: "Unsigned Box",
                            host: "127.0.0.1",
                            port: unsignedSshd.port,
                            user: currentUser,
                            identityFile: unsignedSshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );
            const caReview2 = await seam.call("machines/unsignedbox/ca", {
                method: "POST",
                body: { line: caPubLine },
            });

            assert.equal(
                (
                    await seam.call("machines/unsignedbox/ca/accept", {
                        method: "POST",
                        body: { token: (caReview2.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            const unsignedTest = await seam.call("machines/unsignedbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(unsignedTest.status, 200);
            assert.equal(
                (unsignedTest.data as { ok: boolean }).ok,
                false,
                "unsigned host must fail closed when only CA is trusted",
            );

            // 8. Also check what happens when a cert is signed ONLY with `-n 127.0.0.1` (not pocket-<id>):
            // document the observed OpenSSH HostKeyAlias principal requirement!
            const ipOnlyHostKey = join(workDir, "ip_only_host_key");

            runKeygen(["-t", "ed25519", "-N", "", "-f", ipOnlyHostKey, "-q"]);
            runKeygen([
                "-s",
                caKey,
                "-h",
                "-I",
                "ip-only-cert",
                "-n",
                "127.0.0.1",
                `${ipOnlyHostKey}.pub`,
            ]);
            const ipOnlySshd: SshdFixture = await startSshd({
                baseDir: root,
                hostKeyFile: ipOnlyHostKey,
                hostCertificateFile: `${ipOnlyHostKey}-cert.pub`,
            });

            try {
                assert.equal(
                    (
                        await seam.call("machines", {
                            method: "POST",
                            body: {
                                id: "iponlybox",
                                name: "IP Only Cert Box",
                                host: "127.0.0.1",
                                port: ipOnlySshd.port,
                                user: currentUser,
                                identityFile: ipOnlySshd.userKeyFile,
                            },
                        })
                    ).status,
                    200,
                );
                const caReview3 = await seam.call("machines/iponlybox/ca", {
                    method: "POST",
                    body: { line: caPubLine },
                });

                await seam.call("machines/iponlybox/ca/accept", {
                    method: "POST",
                    body: { token: (caReview3.data as { token: string }).token },
                });
                const ipOnlyTest = await seam.call("machines/iponlybox/test", {
                    method: "POST",
                    body: {},
                });

                // OpenSSH checks certificate principals against HostKeyAlias (`pocket-<id>`),
                // so a cert signed only for `127.0.0.1` fails closed!
                assert.equal(
                    (ipOnlyTest.data as { ok: boolean }).ok,
                    false,
                    "cert signed only for 127.0.0.1 without HostKeyAlias pocket-iponlybox fails closed",
                );
            } finally {
                await ipOnlySshd.stop();
            }

            // 9. Forget removes the @cert-authority line cleanly!
            const forgot = await seam.call("machines/cabox/forget", { method: "POST", body: {} });

            assert.equal(forgot.status, 200);
            const afterForgetList = await seam.call("machines");
            const caboxAfter = (
                afterForgetList.data as {
                    machines: { id: string; key: string; ca: boolean }[];
                }
            ).machines.find((entry) => entry.id === "cabox");

            assert.equal(caboxAfter?.key, "none");
            assert.equal(caboxAfter?.ca, false);
            assert.equal(
                readFileSync(appKnownHostsPath, "utf8").includes(hostKeyAlias("cabox")),
                false,
                "forgetHostKey must remove @cert-authority lines for the machine",
            );
        } finally {
            await seam.close();
            await unsignedSshd.stop();
            await signedSshd.stop();
        }
    },
);

test(
    "final §6 helper 2: copy host key from owner known_hosts (hashed entries, skips markers, audit record, real ~/.ssh untouched)",
    { skip: skipReason },
    async () => {
        const sshd = await startSshd({ baseDir: root });
        const workDir = join(root, "helper-known-hosts");
        const tempUserKnownHosts = join(workDir, "owner_known_hosts");
        const revokedKey = join(workDir, "revoked_key");
        const caKey = join(workDir, "ca_key");

        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        runKeygen(["-t", "ed25519", "-N", "", "-f", revokedKey, "-q"]);
        runKeygen(["-t", "ed25519", "-N", "", "-f", caKey, "-q"]);

        const hostPub = readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim();
        const revokedPub = readFileSync(`${revokedKey}.pub`, "utf8").trim();
        const caPub = readFileSync(`${caKey}.pub`, "utf8").trim();

        // Populate a temporary owner known_hosts with:
        //  - a real host entry (which we hash with `ssh-keygen -H`),
        //  - a `@revoked` marker line,
        //  - a `@cert-authority` marker line.
        writeFileSync(tempUserKnownHosts, `[127.0.0.1]:${sshd.port} ${hostPub}\n`, { mode: 0o600 });
        runKeygen(["-H", "-f", tempUserKnownHosts]);
        const hashedContent = readFileSync(tempUserKnownHosts, "utf8");

        assert.ok(hashedContent.startsWith("|1|"), "entry should be hashed by ssh-keygen -H");
        writeFileSync(
            tempUserKnownHosts,
            [
                hashedContent.trim(),
                `@revoked [127.0.0.1]:${sshd.port} ${revokedPub}`,
                `@cert-authority [127.0.0.1]:${sshd.port} ${caPub}`,
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const realKnownHostsPath = join(homedir(), ".ssh", "known_hosts");
        let realBefore: { exists: boolean; size?: number; mtimeMs?: number };

        try {
            const st = statSync(realKnownHostsPath);

            realBefore = { exists: true, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
            realBefore = { exists: false };
        }

        const tempBeforeBytes = readFileSync(tempUserKnownHosts);
        const seam = await openSeamApp("kh-helper", { userKnownHostsFile: tempUserKnownHosts });

        try {
            // Machine with matching host+port
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "khbox",
                            name: "Known Hosts Box",
                            host: "127.0.0.1",
                            port: sshd.port,
                            user: currentUser,
                            identityFile: sshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );

            // Machine with no matching entry -> 404
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "missingkh",
                            name: "Missing Box",
                            host: "198.51.100.42",
                            port: 2222,
                        },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await seam.call("machines/missingkh/known-hosts", {
                        method: "POST",
                        body: {},
                    })
                ).status,
                404,
            );

            // Lookup khbox -> finds hashed plain line, skips @revoked and @cert-authority!
            const lookup = await seam.call("machines/khbox/known-hosts", {
                method: "POST",
                body: {},
            });

            assert.equal(lookup.status, 200, `POST /known-hosts failed: ${JSON.stringify(lookup)}`);
            const lookupData = lookup.data as {
                token: string;
                fingerprints: { type: string; sha256: string }[];
                lines: number;
            };

            assert.equal(
                lookupData.lines,
                1,
                "only the 1 plain host key must be copied (not @revoked/@cert-authority)",
            );
            assert.equal(lookupData.fingerprints.length, 1);

            // Accept through the existing /accept route with that token!
            const accepted = await seam.call("machines/khbox/accept", {
                method: "POST",
                body: { token: lookupData.token },
            });

            assert.equal(accepted.status, 200);

            // App known_hosts holds the rewritten pocket-khbox line (no markers, no raw host).
            const appKh = readFileSync(join(seam.dir, "x.pocket-remote", "known_hosts"), "utf8");

            assert.ok(appKh.includes(`${hostKeyAlias("khbox")} ssh-ed25519 `));
            assert.equal(appKh.includes("@revoked"), false);
            assert.equal(appKh.includes("@cert-authority"), false);

            // Connection works with the copied key!
            const tested = await seam.call("machines/khbox/test", { method: "POST", body: {} });

            assert.equal(tested.status, 200);
            assert.equal((tested.data as { ok: boolean }).ok, true);

            // Audit recorded key-accept with detail starting with "copied from known_hosts".
            const auditRes = await seam.call("audit?machine=khbox&limit=20");
            const auditRecords = (auditRes.data as { records: AuditRecord[] }).records;

            assert.ok(
                auditRecords.some(
                    (record) =>
                        record.kind === "key-accept" &&
                        record.detail?.startsWith("copied from known_hosts"),
                ),
                `expected copied from known_hosts audit record, got ${JSON.stringify(auditRecords)}`,
            );

            // Temporary owner known_hosts was never written, and real ~/.ssh/known_hosts is untouched.
            assert.equal(Buffer.compare(readFileSync(tempUserKnownHosts), tempBeforeBytes), 0);

            if (realBefore.exists) {
                const stAfter = statSync(realKnownHostsPath);

                assert.equal(stAfter.size, realBefore.size);
                assert.equal(stAfter.mtimeMs, realBefore.mtimeMs);
            } else {
                assert.equal(existsSync(realKnownHostsPath), false);
            }
        } finally {
            await seam.close();
            await sshd.stop();
        }
    },
);
