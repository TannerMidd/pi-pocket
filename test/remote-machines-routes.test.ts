import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { createHandler } from "../src/server/http.ts";
import {
    findExecutable,
    findProcessesByMarker,
    startSshd,
    startSshdOrSkip,
    wrapSsh,
} from "./ssh-fixture.ts";

function countRecordedPids(pidFile: string): number {
    if (!existsSync(pidFile)) {
        return 0;
    }

    return readFileSync(pidFile, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "").length;
}

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

const mainDataDir = join(root, "routes-main-data");
let app: App;
let server: Server;
let base = "";
const people: Record<string, { token: string; id: string }> = {};
const modelToolResults: string[] = [];

async function call(
    who: string,
    path: string,
    options: { method?: string; body?: unknown; baseUrl?: string; token?: string } = {},
) {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const response = await fetch(`${options.baseUrl ?? base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${options.token ?? people[who]!.token}`,
            "x-pocket": "1",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // Non-JSON response body.
    }

    return { status: response.status, data };
}

function quoteSh(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function runKeygen(file: string): void {
    const result = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", file, "-q"], {
        encoding: "utf8",
    });

    assert.equal(result.status, 0, `ssh-keygen failed: ${result.stderr}`);
}

function fixtureSha256Fingerprint(pubFile: string): string {
    const res = spawnSync("ssh-keygen", ["-lf", pubFile], { encoding: "utf8" });

    assert.equal(res.status, 0, `ssh-keygen -lf failed: ${res.stderr}`);
    const match = /\b(SHA256:[A-Za-z0-9+/=_-]+)\b/.exec(res.stdout);

    assert.ok(match !== null, `expected SHA256 fingerprint in ${res.stdout}`);

    return match[1]!;
}

/**
 * Open an isolated PocketApp + HTTP server loading `remote-machines.ts` through a small test
 * drop-in so `RemoteMachinesOptions` (`ssh`, `userConfigFile`, `now`) run through real HTTP/Auth.
 */
async function openSeamHttpApp(
    name: string,
    options: {
        ssh?: string;
        userConfigFile?: string;
        now?: () => number;
    },
) {
    const dir = join(root, `seam-${name}`);
    const seamApp = await openApp(scriptedModel(), dir);
    const seamKey = `__rmSeam_${name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        ...options,
        client: false,
        extensionName: `rm-seam-${name.replace(/[^a-zA-Z0-9-]/g, "-")}`,
    };

    const modUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines.ts"),
    ).href;
    const dropInDir = join(dir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "rm-seam.ts"),
        `/** Seam loader for remote-machines route tests. */
import createRemoteMachines from ${JSON.stringify(modUrl)};
export const pocketApi = 2;
export default function (host, web) {
    return createRemoteMachines(host, web, globalThis[${JSON.stringify(seamKey)}]);
}
`,
    );

    await seamApp.setExtensionEnabled(owner(seamApp), "rm-seam.ts", true);

    const seamServer = createServer(
        createHandler({ app: seamApp, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => seamServer.listen(0, "127.0.0.1", resolve));
    const seamBase = `http://127.0.0.1:${(seamServer.address() as { port: number }).port}`;
    const ownerToken = seamApp.config.ownerToken;

    return {
        app: seamApp,
        dir,
        base: seamBase,
        ownerToken,
        call: (path: string, reqOpts: { method?: string; body?: unknown; token?: string } = {}) =>
            call("owner", `/api/x/rm-seam/${path}`, {
                ...reqOpts,
                baseUrl: seamBase,
                token: reqOpts.token ?? ownerToken,
            }),
        close: async () => {
            seamServer.closeAllConnections();
            seamServer.close();
            await seamApp.close();
            delete scope[seamKey];
        },
    };
}

before(async () => {
    const model = scriptedModel((request) => {
        const { messages } = request as {
            messages: { role: string; content: unknown }[];
        };
        const last = messages.findLast((message) => message.role !== "system");

        if (last?.role === "toolResult") {
            modelToolResults.push(JSON.stringify(last.content));

            return fauxAssistantMessage([fauxText("done")]);
        }

        const userText = JSON.stringify(last?.content ?? "");
        const cmdMatch = /RUN_CMD:([^\s"\\}]+)/.exec(userText);

        if (cmdMatch !== null) {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: `printf "REMOTE_OK:%s\\n" ${cmdMatch[1]}` })],
                { stopReason: "toolUse" },
            );
        }

        const sleepMatch = /SLEEP_MARKER:([0-9.]+)/.exec(userText);

        if (sleepMatch !== null) {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: `sleep ${sleepMatch[1]}` })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    app = await openApp(model, mainDataDir);
    await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const first = await newSession(app);

    for (const [name, role, sessions] of [
        ["Gale", "guest", undefined],
        ["Vic", "viewer", undefined],
        ["Sid", "guest", [String(first)]],
    ] as const) {
        const added = app.config.addUser(name, role, sessions ? [...sessions] : undefined);

        people[name] = { token: added.token, id: added.user.id };
    }

    people.owner = { token: app.config.ownerToken, id: owner(app).id };
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    await fixture?.stop();
    cleanUp();
});

test("rule 13: every remote-machine route denies guests, viewers, and one-session users with identical 404s and changes nothing on disk", async () => {
    // Seed an existing machine, known_hosts entry, and audit record so every route targets real state.
    const seeded = await call("owner", "/api/x/remote-machines/machines", {
        method: "POST",
        body: { id: "existing", name: "Existing Box", host: "127.0.0.1" },
    });

    assert.equal(seeded.status, 200);
    const remoteDir = join(mainDataDir, "x.pocket-remote");
    const machinesFile = join(remoteDir, "machines.json");
    const knownHostsFile = join(remoteDir, "known_hosts");
    const auditFile = join(remoteDir, "audit.jsonl");

    writeFileSync(
        knownHostsFile,
        "pocket-existing ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForAuthTest\n",
        { mode: 0o600 },
    );

    const machinesBefore = readFileSync(machinesFile);
    const knownHostsBefore = readFileSync(knownHostsFile);
    const auditBefore = readFileSync(auditFile);

    const routes: { method: string; path: string; body?: unknown }[] = [
        { method: "GET", path: "/api/x/remote-machines/machines" },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines",
            body: { id: "sneaky", name: "Sneaky", host: "127.0.0.1" },
        },
        {
            method: "PUT",
            path: "/api/x/remote-machines/machines/existing",
            body: { name: "Edited" },
        },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines/existing/enabled",
            body: { on: false },
        },
        { method: "POST", path: "/api/x/remote-machines/machines/existing/scan", body: {} },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines/existing/accept",
            body: { token: "abc" },
        },
        { method: "POST", path: "/api/x/remote-machines/machines/existing/forget", body: {} },
        { method: "POST", path: "/api/x/remote-machines/machines/existing/test", body: {} },
        { method: "GET", path: "/api/x/remote-machines/machines/existing/folders" },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines/existing/sessions",
            body: { path: "/tmp" },
        },
        { method: "DELETE", path: "/api/x/remote-machines/machines/existing" },
        { method: "POST", path: "/api/x/remote-machines/import", body: { alias: "dev" } },
        { method: "GET", path: "/api/x/remote-machines/audit" },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines/existing/ca",
            body: { line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForAuthTest" },
        },
        {
            method: "POST",
            path: "/api/x/remote-machines/machines/existing/ca/accept",
            body: { token: "abc" },
        },
        { method: "POST", path: "/api/x/remote-machines/machines/existing/known-hosts", body: {} },
    ];

    try {
        for (const who of ["Gale", "Vic", "Sid"]) {
            const unknownGet = await call(who, "/api/x/remote-machines/no-such-route");
            const unknownPost = await call(who, "/api/x/remote-machines/no-such-route", {
                method: "POST",
                body: {},
            });

            assert.equal(unknownGet.status, 404);
            assert.equal(unknownPost.status, 404);

            for (const route of routes) {
                const res = await call(who, route.path, {
                    method: route.method,
                    ...(route.body === undefined ? {} : { body: route.body }),
                });
                const baseline = route.method === "GET" ? unknownGet : unknownPost;

                assert.equal(
                    res.status,
                    baseline.status,
                    `${who} ${route.method} ${route.path} status ${res.status} !== ${baseline.status}`,
                );
                assert.deepEqual(
                    res.data,
                    baseline.data,
                    `${who} ${route.method} ${route.path} response differed from unknown route`,
                );
            }
        }

        // Registry, known_hosts, and audit log must be byte-equal after every denied call.
        assert.equal(Buffer.compare(readFileSync(machinesFile), machinesBefore), 0);
        assert.equal(Buffer.compare(readFileSync(knownHostsFile), knownHostsBefore), 0);
        assert.equal(Buffer.compare(readFileSync(auditFile), auditBefore), 0);
    } finally {
        await call("owner", "/api/x/remote-machines/machines/existing", { method: "DELETE" });
    }

    const listRes = await call("owner", "/api/x/remote-machines/machines");

    assert.equal(listRes.status, 200);
    const body = listRes.data as {
        machines: unknown[];
        ssh: { state: string };
        jump: { allowed: boolean };
    };

    assert.deepEqual(body.machines, []);
    assert.equal(typeof body.ssh.state, "string");
    assert.equal(typeof body.jump.allowed, "boolean");
});

test(
    "rule 3, rule 2, rule 21: full first-connection flow (add -> test unknown -> scan -> accept -> test ok -> folders -> sessions -> bash) with 0700/0600 modes and ~/.ssh untouched",
    { skip },
    async () => {
        const sshd = fixture!;
        const subFolder = join(sshd.home, "alpha-project");
        const plainFile = join(sshd.home, "note.txt");

        mkdirSync(subFolder, { recursive: true });
        writeFileSync(plainFile, "hello\n");

        const userSshFiles = [
            join(homedir(), ".ssh", "known_hosts"),
            join(homedir(), ".ssh", "config"),
        ];
        const beforeUserStats = userSshFiles.map((file) => {
            try {
                const st = statSync(file);

                return { file, exists: true, size: st.size, mtimeMs: st.mtimeMs };
            } catch {
                return { file, exists: false, size: 0, mtimeMs: 0 };
            }
        });

        // 1. Add machine
        const added = await call("owner", "/api/x/remote-machines/machines", {
            method: "POST",
            body: {
                id: "box",
                name: "Dev Box",
                host: "127.0.0.1",
                port: sshd.port,
                user: currentUser,
                identityFile: sshd.userKeyFile,
            },
        });

        assert.equal(added.status, 200);

        // 2. Test before accept -> host-key-unknown, zero commands run on machine
        const logBeforeTest = sshd.log();
        const unknownTest = await call("owner", "/api/x/remote-machines/machines/box/test", {
            method: "POST",
            body: {},
        });

        assert.equal(unknownTest.status, 200);
        assert.equal((unknownTest.data as { ok: boolean }).ok, false);
        assert.equal((unknownTest.data as { kind: string }).kind, "host-key-unknown");
        assert.equal(sshd.log(), logBeforeTest, "test before accept must not connect to sshd");

        // 3. Scan -> matches ssh-keygen -lf <fixture host key>.pub
        const expectedSha = fixtureSha256Fingerprint(`${sshd.hostKeyFile}.pub`);
        const scanRes = await call("owner", "/api/x/remote-machines/machines/box/scan", {
            method: "POST",
            body: {},
        });

        assert.equal(scanRes.status, 200);
        const scanData = scanRes.data as {
            token: string;
            fingerprints: { type: string; sha256: string }[];
            route: { id: string; name: string; host: string }[];
            command: string;
        };

        assert.ok(scanData.token.length >= 22);
        assert.ok(scanData.fingerprints.some((fp) => fp.sha256 === expectedSha));
        assert.deepEqual(scanData.route, [{ id: "box", name: "Dev Box", host: "127.0.0.1" }]);
        assert.match(scanData.command, /ssh-keygen -lf \/etc\/ssh\/ssh_host_/);

        // 4. Accept with scanned token
        const acceptRes = await call("owner", "/api/x/remote-machines/machines/box/accept", {
            method: "POST",
            body: { token: scanData.token },
        });

        assert.equal(acceptRes.status, 200);
        assert.equal((acceptRes.data as { ok: boolean }).ok, true);

        // 5. Test ok -> stores platform
        const okTest = await call("owner", "/api/x/remote-machines/machines/box/test", {
            method: "POST",
            body: {},
        });

        assert.equal(okTest.status, 200);
        const testData = okTest.data as {
            ok: boolean;
            platform: string;
            arch: string;
            home: string;
            warnings: string[];
        };

        assert.equal(testData.ok, true);
        assert.equal(testData.platform, "linux");
        assert.equal(testData.home, sshd.home);
        assert.ok(Array.isArray(testData.warnings));

        // 6. Folders lists fixture home, and refuses a file or missing path with 400
        const foldersRes = await call("owner", "/api/x/remote-machines/machines/box/folders");

        assert.equal(foldersRes.status, 200);
        const foldersData = foldersRes.data as {
            path: string;
            parent: string | null;
            folders: { name: string }[];
        };

        assert.equal(foldersData.path, sshd.home);
        assert.ok(foldersData.folders.some((f) => f.name === "alpha-project"));

        const fileFolders = await call(
            "owner",
            `/api/x/remote-machines/machines/box/folders?path=${encodeURIComponent(plainFile)}`,
        );

        assert.equal(fileFolders.status, 400);

        const missingFolders = await call(
            "owner",
            `/api/x/remote-machines/machines/box/folders?path=${encodeURIComponent(join(sshd.home, "does-not-exist"))}`,
        );

        assert.equal(missingFolders.status, 400);

        // 7. Start session -> canonical cwd -> bash call runs on remote sshd
        const createdSession = await call("owner", "/api/x/remote-machines/machines/box/sessions", {
            method: "POST",
            body: { path: subFolder, title: "Remote Flow" },
        });

        assert.equal(createdSession.status, 200);
        const sessionId = (createdSession.data as { id: number }).id;

        assert.equal(app.cwdOf(sessionId as never), `ssh://box${subFolder}`);
        modelToolResults.length = 0;
        await say(app, sessionId as never, "RUN_CMD:flow_verified");
        assert.ok(
            modelToolResults.some((text) => text.includes("REMOTE_OK:flow_verified")),
            `expected remote bash output, saw: ${modelToolResults.join(" | ")}`,
        );

        // GET machines reflects key: "accepted", SHA-256 fingerprint, stored platform, and sessions: 1.
        const listed = await call("owner", "/api/x/remote-machines/machines");

        assert.equal(listed.status, 200);
        const listedBox = (
            listed.data as {
                machines: {
                    id: string;
                    key: string;
                    fingerprints: { type: string; sha256: string }[];
                    sessions: number;
                    platform?: { platform: string; home: string };
                    unavailable: string | null;
                }[];
            }
        ).machines.find((m) => m.id === "box");

        assert.ok(listedBox !== undefined);
        assert.equal(listedBox.key, "accepted");
        assert.ok(listedBox.fingerprints.some((fp) => fp.sha256 === expectedSha));
        assert.equal(listedBox.sessions, 1);
        assert.equal(listedBox.platform?.platform, "linux");
        assert.equal(listedBox.unavailable, null);

        // Rule 21: folder is 0700 and all generated/stored files are 0600.
        if (process.platform !== "win32") {
            const remoteDir = join(mainDataDir, "x.pocket-remote");

            assert.equal(statSync(remoteDir).mode & 0o777, 0o700);

            for (const name of ["machines.json", "known_hosts", "ssh_config"]) {
                assert.equal(
                    statSync(join(remoteDir, name)).mode & 0o777,
                    0o600,
                    `${name} must be 0600`,
                );
            }
        }

        // Rule 2: ~/.ssh/known_hosts and ~/.ssh/config untouched (same size and mtimeMs).
        for (const beforeStat of beforeUserStats) {
            if (!beforeStat.exists) {
                assert.equal(existsSync(beforeStat.file), false);
            } else {
                const afterStat = statSync(beforeStat.file);

                assert.equal(afterStat.size, beforeStat.size);
                assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
            }
        }
    },
);

test(
    "route 5 token rules: missing, used, expired, wrong-machine, and wrong-user tokens fail closed without writing known_hosts",
    { skip },
    async () => {
        let clock = 1_700_000_000_000;
        const seam = await openSeamHttpApp("tokens", { now: () => clock });

        try {
            for (const id of ["tok-a", "tok-b"]) {
                const added = await seam.call("machines", {
                    method: "POST",
                    body: {
                        id,
                        name: `Machine ${id}`,
                        host: "127.0.0.1",
                        port: fixture!.port,
                        user: currentUser,
                        identityFile: fixture!.userKeyFile,
                    },
                });

                assert.equal(added.status, 200);
            }

            const knownHostsFile = join(seam.dir, "x.pocket-remote", "known_hosts");

            // Missing token -> 400
            assert.equal(
                (await seam.call("machines/tok-a/accept", { method: "POST", body: {} })).status,
                400,
            );
            assert.equal(existsSync(knownHostsFile), false);

            // Scan tok-a
            const scan1 = await seam.call("machines/tok-a/scan", { method: "POST", body: {} });

            assert.equal(scan1.status, 200);
            const token1 = (scan1.data as { token: string }).token;

            // Wrong machine -> 400, nothing written
            assert.equal(
                (
                    await seam.call("machines/tok-b/accept", {
                        method: "POST",
                        body: { token: token1 },
                    })
                ).status,
                400,
            );
            assert.equal(existsSync(knownHostsFile), false);

            // Wrong user (second owner account) -> 400, nothing written
            const secondOwner = seam.app.config.addUser("OtherOwner", "owner");

            assert.equal(
                (
                    await seam.call("machines/tok-a/accept", {
                        method: "POST",
                        body: { token: token1 },
                        token: secondOwner.token,
                    })
                ).status,
                400,
            );
            assert.equal(existsSync(knownHostsFile), false);

            // Valid accept succeeds once, then reusing the same token -> 400
            assert.equal(
                (
                    await seam.call("machines/tok-a/accept", {
                        method: "POST",
                        body: { token: token1 },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await seam.call("machines/tok-a/accept", {
                        method: "POST",
                        body: { token: token1 },
                    })
                ).status,
                400,
            );

            // Expired token -> 400, nothing written for tok-b
            const scan2 = await seam.call("machines/tok-b/scan", { method: "POST", body: {} });

            assert.equal(scan2.status, 200);
            const token2 = (scan2.data as { token: string }).token;
            const khBeforeExpire = readFileSync(knownHostsFile);

            clock += 10 * 60_000 + 1;
            assert.equal(
                (
                    await seam.call("machines/tok-b/accept", {
                        method: "POST",
                        body: { token: token2 },
                    })
                ).status,
                400,
            );
            assert.equal(Buffer.compare(readFileSync(knownHostsFile), khBeforeExpire), 0);
        } finally {
            await seam.close();
        }
    },
);

test(
    "rule 4 and edit through routes: changed key stops machine, refuses accept until forget, and changing port forgets key",
    { skip },
    async () => {
        const sshd = fixture!;

        // Rotate sshd's host key on existing accepted machine `box`.
        await sshd.rotateHostKey();

        // Test reports host-key-changed
        const changedTest = await call("owner", "/api/x/remote-machines/machines/box/test", {
            method: "POST",
            body: {},
        });

        assert.equal(changedTest.status, 200);
        assert.equal((changedTest.data as { ok: boolean }).ok, false);
        assert.equal((changedTest.data as { kind: string }).kind, "host-key-changed");

        // GET machines reports key: "changed"
        const listedChanged = await call("owner", "/api/x/remote-machines/machines");
        const boxChanged = (
            listedChanged.data as { machines: { id: string; key: string }[] }
        ).machines.find((m) => m.id === "box");

        assert.equal(boxChanged?.key, "changed");

        // Scanning and accepting without forgetting first -> 409
        const scanNew = await call("owner", "/api/x/remote-machines/machines/box/scan", {
            method: "POST",
            body: {},
        });

        assert.equal(scanNew.status, 200);
        const conflictAccept = await call("owner", "/api/x/remote-machines/machines/box/accept", {
            method: "POST",
            body: { token: (scanNew.data as { token: string }).token },
        });

        assert.equal(conflictAccept.status, 409);

        // Forget -> scan -> accept -> test ok
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/box/forget", {
                    method: "POST",
                    body: {},
                })
            ).status,
            200,
        );
        const scanAfterForget = await call("owner", "/api/x/remote-machines/machines/box/scan", {
            method: "POST",
            body: {},
        });

        assert.equal(scanAfterForget.status, 200);
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/box/accept", {
                    method: "POST",
                    body: { token: (scanAfterForget.data as { token: string }).token },
                })
            ).status,
            200,
        );
        const recoveredTest = await call("owner", "/api/x/remote-machines/machines/box/test", {
            method: "POST",
            body: {},
        });

        assert.equal(recoveredTest.status, 200);
        assert.equal((recoveredTest.data as { ok: boolean }).ok, true);

        // Edit: changing port forgets key and clears stored platform.
        const edited = await call("owner", "/api/x/remote-machines/machines/box", {
            method: "PUT",
            body: { port: sshd.port === 65535 ? 65534 : sshd.port + 1 },
        });

        assert.equal(edited.status, 200);
        assert.equal((edited.data as { platform?: unknown }).platform, undefined);

        const listedAfterEdit = await call("owner", "/api/x/remote-machines/machines");
        const boxAfterEdit = (
            listedAfterEdit.data as { machines: { id: string; key: string }[] }
        ).machines.find((m) => m.id === "box");

        assert.equal(boxAfterEdit?.key, "none");

        // Restore port and re-accept so subsequent Rule 29 test can use `box`.
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/box", {
                    method: "PUT",
                    body: { port: sshd.port },
                })
            ).status,
            200,
        );
        const rescan = await call("owner", "/api/x/remote-machines/machines/box/scan", {
            method: "POST",
            body: {},
        });

        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/box/accept", {
                    method: "POST",
                    body: { token: (rescan.data as { token: string }).token },
                })
            ).status,
            200,
        );
    },
);

test(
    "rule 29: enabled=false and DELETE kill running remote command within 5 s, forget key, return authorizedKey, and 409 when used as jump",
    { skip },
    async () => {
        const sshd = fixture!;

        // Add a dependent machine jumping through `box` -> DELETE box must return 409.
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines", {
                    method: "POST",
                    body: {
                        id: "behind-box",
                        name: "Behind Box",
                        host: "127.0.0.1",
                        port: sshd.port,
                        user: currentUser,
                        identityFile: sshd.userKeyFile,
                        proxyJump: "box",
                    },
                })
            ).status,
            200,
        );
        assert.equal(
            (await call("owner", "/api/x/remote-machines/machines/box", { method: "DELETE" }))
                .status,
            409,
        );
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/behind-box", {
                    method: "DELETE",
                })
            ).status,
            200,
        );

        // Start a session on `box` and run a long sleep command.
        const sessRes = await call("owner", "/api/x/remote-machines/machines/box/sessions", {
            method: "POST",
            body: { path: sshd.home },
        });

        assert.equal(sessRes.status, 200);
        const sessionId = (sessRes.data as { id: number }).id;

        // 1. Disabling (`enabled: false`) kills the running command within 5 s and makes session unavailable.
        const marker1 = `59.${randomInt(100_000, 999_999)}`;

        void app.commands
            .submit(sessionId as never, owner(app), {
                text: `SLEEP_MARKER:${marker1}`,
                requestId: "r29-disable",
            })
            .catch(() => {});

        await until(() => findProcessesByMarker(marker1).length > 0, "sleep marker1 running");

        const tDisable = Date.now();
        const disableRes = await call("owner", "/api/x/remote-machines/machines/box/enabled", {
            method: "POST",
            body: { on: false },
        });

        assert.equal(disableRes.status, 200);
        await until(
            () => findProcessesByMarker(marker1).length === 0,
            "remote process killed by enabled=false",
            5_000,
        );
        assert.ok(Date.now() - tDisable < 5_000);
        assert.match(app.workspaceUnavailable(`ssh://box${sshd.home}`) ?? "", /turned off/i);

        await until(() => !app.isBusy(sessionId as never), "session idle after disable", 5_000);

        // Re-enable and start a second long sleep command for DELETE.
        assert.equal(
            (
                await call("owner", "/api/x/remote-machines/machines/box/enabled", {
                    method: "POST",
                    body: { on: true },
                })
            ).status,
            200,
        );

        const marker2 = `58.${randomInt(100_000, 999_999)}`;

        void app.commands
            .submit(sessionId as never, owner(app), {
                text: `SLEEP_MARKER:${marker2}`,
                requestId: "r29-delete",
            })
            .catch(() => {});

        await until(() => findProcessesByMarker(marker2).length > 0, "sleep marker2 running");

        const tDelete = Date.now();
        const delRes = await call("owner", "/api/x/remote-machines/machines/box", {
            method: "DELETE",
        });

        assert.equal(delRes.status, 200);
        const delData = delRes.data as { removed: boolean; authorizedKey: string | null };

        assert.equal(delData.removed, true);
        assert.equal(delData.authorizedKey, readFileSync(`${sshd.userKeyFile}.pub`, "utf8").trim());

        await until(
            () => findProcessesByMarker(marker2).length === 0,
            "remote process killed by DELETE",
            5_000,
        );
        assert.ok(Date.now() - tDelete < 5_000);

        // Key line removed from known_hosts and session is unavailable with "removed".
        const khText = readFileSync(join(mainDataDir, "x.pocket-remote", "known_hosts"), "utf8");

        assert.equal(khText.includes(hostKeyAlias("box")), false);
        assert.match(app.workspaceUnavailable(`ssh://box${sshd.home}`) ?? "", /removed/i);
    },
);

test(
    "rule 8: ssh -V classification covers unsupported, old, ok, non-OpenSSH, and missing, refusing adds when unsupported/missing",
    { skip: process.platform === "win32" },
    async () => {
        const cases: {
            name: string;
            output: string | null;
            expectedState: "ok" | "old" | "unsupported" | "missing";
            expectAdvicePattern?: RegExp;
            refuseAdd: boolean;
        }[] = [
            {
                name: "8_2p1",
                output: "OpenSSH_8.2p1 Ubuntu-4ubuntu0.11, OpenSSL 1.1.1f",
                expectedState: "unsupported",
                expectAdvicePattern: /8\.7.*9\.9p2.*10\.1/s,
                refuseAdd: true,
            },
            {
                name: "9_5p1",
                output: "OpenSSH_9.5p1, OpenSSL 3.0.13",
                expectedState: "old",
                expectAdvicePattern: /9\.6.*9\.9p2.*10\.1/s,
                refuseAdd: false,
            },
            {
                name: "9_6p1",
                output: "OpenSSH_9.6p1, OpenSSL 3.0.13",
                expectedState: "ok",
                expectAdvicePattern: /9\.9p2.*10\.1/s,
                refuseAdd: false,
            },
            {
                name: "10_6p1",
                output: "OpenSSH_10.6p1, OpenSSL 3.5.0",
                expectedState: "ok",
                refuseAdd: false,
            },
            {
                name: "non_openssh",
                output: "Dropbear v2022.83",
                expectedState: "unsupported",
                expectAdvicePattern: /8\.7/,
                refuseAdd: true,
            },
            {
                name: "missing",
                output: null,
                expectedState: "missing",
                expectAdvicePattern: /not found/i,
                refuseAdd: true,
            },
        ];

        for (const item of cases) {
            let sshProgram: string;

            if (item.output === null) {
                sshProgram = join(root, `missing-ssh-${item.name}`);
            } else {
                const script = join(root, `stub-ssh-v-${item.name}.sh`);

                writeFileSync(
                    script,
                    `#!/bin/sh\nprintf '%s\\n' ${quoteSh(item.output)} >&2\nexit 0\n`,
                    { mode: 0o700 },
                );
                chmodSync(script, 0o700);
                sshProgram = script;
            }

            const seam = await openSeamHttpApp(`ver_${item.name}`, { ssh: sshProgram });

            try {
                const res = await seam.call("machines");

                assert.equal(res.status, 200);
                const ssh = (
                    res.data as {
                        ssh: { version: string | null; state: string; advice: string | null };
                    }
                ).ssh;

                assert.equal(ssh.state, item.expectedState, `case ${item.name}`);

                if (item.expectAdvicePattern !== undefined) {
                    assert.match(
                        ssh.advice ?? "",
                        item.expectAdvicePattern,
                        `advice for ${item.name}`,
                    );
                } else {
                    assert.equal(ssh.advice, null, `advice for ${item.name}`);
                }

                if (item.refuseAdd) {
                    const addRes = await seam.call("machines", {
                        method: "POST",
                        body: { id: "dev", name: "Dev", host: "10.0.0.1" },
                    });

                    assert.equal(
                        addRes.status,
                        400,
                        `unsupported/missing ssh must refuse POST machines (${item.name})`,
                    );
                }
            } finally {
                await seam.close();
            }
        }
    },
);

test(
    "rule 10 import: rejects injection aliases with 0 ssh runs and returns only the 5 fields + needsUserConfig without modifying machines.json",
    { skip },
    async () => {
        const dir = join(root, "import-test");
        const pidFile = join(dir, "ssh.pids");
        const tempCfg = join(dir, "user_ssh_config");
        const realSsh = findExecutable("ssh") ?? "ssh";
        const wrapper = join(dir, "wrap-ssh.sh");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            wrapper,
            `#!/bin/sh\nprintf '%s\\n' "$$" >> ${quoteSh(pidFile)}\nexec ${quoteSh(realSsh)} "$@"\n`,
            { mode: 0o700 },
        );
        chmodSync(wrapper, 0o700);

        writeFileSync(
            tempCfg,
            [
                "Host prodbox",
                "    HostName 10.20.30.40",
                "    User deploy",
                "    Port 2202",
                "    IdentityFile /opt/keys/prod_ed25519",
                "    ProxyCommand nc -X connect %h %p",
                "    LocalForward 8080 127.0.0.1:8080",
                "    ForwardAgent yes",
                "",
                "Host jumpbox",
                "    HostName 10.20.30.50",
                "    User ops",
                "    Port 2222",
                "    ProxyJump bastion",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const seam = await openSeamHttpApp("import", { ssh: wrapper, userConfigFile: tempCfg });

        try {
            for (const bad of ["$(id)", "`id`", "a;b", "a\nb", "-oProxyCommand=x"]) {
                const res = await seam.call("import", { method: "POST", body: { alias: bad } });

                assert.equal(res.status, 400, `import must reject ${JSON.stringify(bad)}`);
            }

            assert.equal(
                existsSync(pidFile),
                false,
                "bad import aliases must start 0 ssh processes",
            );

            const good = await seam.call("import", { method: "POST", body: { alias: "prodbox" } });

            assert.equal(good.status, 200);
            const imported = good.data as Record<string, unknown>;

            assert.deepEqual(Object.keys(imported).sort(), [
                "host",
                "identityFile",
                "needsUserConfig",
                "port",
                "user",
            ]);
            assert.equal(imported.host, "10.20.30.40");
            assert.equal(imported.user, "deploy");
            assert.equal(imported.port, 2202);
            assert.equal(imported.identityFile, "/opt/keys/prod_ed25519");
            assert.equal(imported.needsUserConfig, true);

            const withJump = await seam.call("import", {
                method: "POST",
                body: { alias: "jumpbox" },
            });

            assert.equal(withJump.status, 200);
            const jumpImported = withJump.data as Record<string, unknown>;

            assert.deepEqual(Object.keys(jumpImported).sort(), [
                "host",
                "needsUserConfig",
                "port",
                "proxyJump",
                "user",
            ]);
            assert.equal(jumpImported.host, "10.20.30.50");
            assert.equal(jumpImported.user, "ops");
            assert.equal(jumpImported.port, 2222);
            assert.equal(jumpImported.proxyJump, "bastion");
            assert.equal(jumpImported.needsUserConfig, false);
            assert.equal(
                existsSync(join(seam.dir, "x.pocket-remote", "machines.json")),
                false,
                "import must not write machines.json",
            );
        } finally {
            await seam.close();
        }
    },
);

test(
    "rule 20: ssh stderr hidden values and escape sequences are redacted/stripped and capped at 2,000 chars",
    { skip: process.platform === "win32" },
    async () => {
        const dir = join(root, "r20-test");
        const stub = join(dir, "noisy-ssh.sh");

        mkdirSync(dir, { recursive: true });
        // Answers OpenSSH_10.6p1 to `-V`; otherwise prints secret + ANSI/OSC escapes + 3000 chars on stderr and fails.
        writeFileSync(
            stub,
            `#!/bin/sh
if [ "$1" = "-V" ]; then
    printf 'OpenSSH_10.6p1, OpenSSL 3.5.0\\n' >&2
    exit 0
fi
printf '\\033[31mRED_ERR\\033[0m \\033]0;evil-title\\007 secret=MY_HIDDEN_ROUTE_SECRET_999 ' >&2
i=0
while [ "$i" -lt 250 ]; do
    printf '0123456789' >&2
    i=$((i + 1))
done
printf '\\n' >&2
exit 255
`,
            { mode: 0o700 },
        );
        chmodSync(stub, 0o700);

        const seam = await openSeamHttpApp("r20", { ssh: stub });
        const unhide = seam.app.hidden.add({
            value: "MY_HIDDEN_ROUTE_SECRET_999",
            label: "owner secret",
        });

        try {
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: { id: "noisy", name: "Noisy", host: "127.0.0.1", port: 2222 },
                    })
                ).status,
                200,
            );
            writeFileSync(
                join(seam.dir, "x.pocket-remote", "known_hosts"),
                `${hostKeyAlias("noisy")} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890\n`,
                { mode: 0o600 },
            );

            const res = await seam.call("machines/noisy/test", { method: "POST", body: {} });

            assert.equal(res.status, 200);
            const body = res.data as { ok: boolean; reason: string; kind: string };

            assert.equal(body.ok, false);
            assert.ok(
                !body.reason.includes("MY_HIDDEN_ROUTE_SECRET_999"),
                "hidden value must be redacted",
            );
            assert.ok(
                body.reason.includes("[owner secret]"),
                "hidden value replacement label expected",
            );
            assert.ok(!body.reason.includes("\x1b"), "ANSI/OSC escape sequences must be stripped");
            assert.ok(!body.reason.includes("\x07"), "BEL control character must be stripped");
            assert.ok(
                body.reason.length <= 2000,
                `reason length ${body.reason.length} must be <= 2000`,
            );
        } finally {
            unhide();
            await seam.close();
        }
    },
);

test(
    "rule 6 and rule 19: managed ssh argv starts with -F <generated> (no Include) and private key bytes never leak or get read",
    { skip },
    async () => {
        const dir = join(root, "r6-r19-test");
        const argvLog = join(dir, "ssh.argv");
        const badKey = join(dir, "unauthorized_key");
        const realSsh = findExecutable("ssh") ?? "ssh";
        const wrapper = join(dir, "log-ssh.sh");

        mkdirSync(dir, { recursive: true });
        runKeygen(badKey);
        const privateKeyLines = readFileSync(badKey, "utf8")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line !== "" && !line.startsWith("-----"));

        assert.ok(privateKeyLines.length > 0);

        writeFileSync(
            wrapper,
            `#!/bin/sh
if [ "$1" != "-V" ]; then
    printf '%s\\n' "$*" >> ${quoteSh(argvLog)}
fi
exec ${quoteSh(realSsh)} "$@"
`,
            { mode: 0o700 },
        );
        chmodSync(wrapper, 0o700);

        const seam = await openSeamHttpApp("r6r19", { ssh: wrapper });

        try {
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "unauth",
                            name: "Unauth Box",
                            host: "127.0.0.1",
                            port: fixture!.port,
                            user: currentUser,
                            identityFile: badKey,
                        },
                    })
                ).status,
                200,
            );

            const scan = await seam.call("machines/unauth/scan", { method: "POST", body: {} });

            assert.equal(scan.status, 200);
            assert.equal(
                (
                    await seam.call("machines/unauth/accept", {
                        method: "POST",
                        body: { token: (scan.data as { token: string }).token },
                    })
                ).status,
                200,
            );

            // Failed auth connect must return kind: "auth" and leak zero private key bytes.
            const failedTest = await seam.call("machines/unauth/test", {
                method: "POST",
                body: {},
            });

            assert.equal(failedTest.status, 200);
            assert.equal((failedTest.data as { ok: boolean }).ok, false);
            assert.equal((failedTest.data as { kind: string }).kind, "auth");

            const serializedResponses = JSON.stringify([scan.data, failedTest.data]);

            for (const chunk of privateKeyLines) {
                assert.equal(
                    serializedResponses.includes(chunk),
                    false,
                    "route output must never contain private key bytes",
                );
            }

            // Rule 6: the plan's "write a hostile ~/.ssh/config and confirm its ProxyCommand marker
            // does not appear" test cannot write to the real ~/.ssh directory under build limits.
            // Instead we verify:
            //   1. Every managed ssh invocation starts with `-F <generated ssh_config>`.
            //   2. The generated config contains zero `Include` directives.
            //   3. Running `ssh -F <generated> -G unauth` with `HOME` pointed at a temp folder
            //      holding a hostile `.ssh/config` (`ProxyCommand touch ...`, `Match exec ...`)
            //      produces the exact same resolved options and creates no marker.
            // Note: OpenSSH locates the default per-user config via `getpwuid().pw_dir` rather than
            // `$HOME`, so the `HOME` sub-check confirms `ssh -F` does not touch `$HOME/.ssh/config`,
            // while the real isolation from `~/.ssh/config` rests on OpenSSH's `-F <file>` semantics
            // plus the absence of any `Include` directive in the generated file.
            const generatedConfig = join(seam.dir, "x.pocket-remote", "ssh_config");
            const configText = readFileSync(generatedConfig, "utf8");

            assert.doesNotMatch(configText, /^\s*Include\b/im);

            const loggedLines = readFileSync(argvLog, "utf8")
                .split(/\r?\n/)
                .filter((line) => line.trim() !== "");

            assert.ok(loggedLines.length > 0);

            for (const line of loggedLines) {
                assert.ok(
                    line.startsWith(`-F ${generatedConfig} `),
                    `expected managed ssh invocation to start with -F ${generatedConfig}, got: ${line}`,
                );
            }

            const hostileHome = join(dir, "hostile-home");
            const hostileSshDir = join(hostileHome, ".ssh");
            const hostileMarker = join(dir, "rule6-pwned");

            mkdirSync(hostileSshDir, { recursive: true, mode: 0o700 });
            writeFileSync(
                join(hostileSshDir, "config"),
                [
                    "Host *",
                    `    ProxyCommand touch ${hostileMarker}`,
                    `    Match exec "touch ${hostileMarker}"`,
                    "",
                ].join("\n"),
                { mode: 0o600 },
            );

            const cleanResolved = spawnSync(realSsh, ["-F", generatedConfig, "-G", "unauth"], {
                encoding: "utf8",
            });
            const hostileResolved = spawnSync(realSsh, ["-F", generatedConfig, "-G", "unauth"], {
                encoding: "utf8",
                env: { ...process.env, HOME: hostileHome },
            });

            assert.equal(cleanResolved.status, 0);
            assert.equal(hostileResolved.status, 0);
            assert.equal(hostileResolved.stdout, cleanResolved.stdout);
            assert.equal(existsSync(hostileMarker), false);

            // Rule 19: DELETE reads only `<identityFile>.pub` and never opens `<identityFile>` itself.
            chmodSync(badKey, 0o000);
            const delRes = await seam.call("machines/unauth", { method: "DELETE" });

            assert.equal(delRes.status, 200);
            assert.equal(
                (delRes.data as { authorizedKey: string | null }).authorizedKey,
                readFileSync(`${badKey}.pub`, "utf8").trim(),
            );
        } finally {
            chmodSync(badKey, 0o600);
            await seam.close();
        }
    },
);

test(
    "R2 (rule 4): offering a different host key type on direct machine or jump hop is classified as changed, blocks retries, refuses accept with 409, and recovers after forget",
    { skip },
    async () => {
        const directSshd = await startSshd({ baseDir: root, hostKeyType: "ecdsa" });
        const jumpSshd = await startSshd({
            baseDir: root,
            hostKeyType: "ecdsa",
            keyOptions: "restrict,port-forwarding",
        });
        const destSshd = await startSshd({ baseDir: root, hostKeyType: "ed25519" });
        const dir = join(root, "r2-key-type");
        const pidFile = join(dir, "ssh.pids");

        mkdirSync(dir, { recursive: true });
        const sshWrapper = wrapSsh(join(dir, "wrap"), pidFile);
        const seam = await openSeamHttpApp("r2-type", { ssh: sshWrapper });

        try {
            // --- Part A: direct machine (ecdsa -> ed25519) ---
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "direct",
                            name: "Direct Box",
                            host: "127.0.0.1",
                            port: directSshd.port,
                            user: currentUser,
                            identityFile: directSshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );
            const scan1 = await seam.call("machines/direct/scan", { method: "POST", body: {} });

            assert.equal(scan1.status, 200);
            assert.equal((scan1.data as { differs: boolean }).differs, false);
            assert.equal(
                (
                    await seam.call("machines/direct/accept", {
                        method: "POST",
                        body: { token: (scan1.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            const test1 = await seam.call("machines/direct/test", { method: "POST", body: {} });

            assert.equal((test1.data as { ok: boolean }).ok, true);

            const khBeforeDirect = readFileSync(join(seam.dir, "x.pocket-remote", "known_hosts"));

            // Restart directSshd with only ed25519 (type B) after ecdsa (type A) was accepted.
            await directSshd.rotateHostKey("ed25519");

            const testChanged = await seam.call("machines/direct/test", {
                method: "POST",
                body: {},
            });

            assert.equal(testChanged.status, 200);
            assert.equal((testChanged.data as { ok: boolean }).ok, false);
            assert.equal(
                (testChanged.data as { kind: string }).kind,
                "host-key-changed",
                "new key type must be classified as host-key-changed",
            );

            const listChanged = await seam.call("machines");
            const directRow = (
                listChanged.data as { machines: { id: string; key: string }[] }
            ).machines.find((m) => m.id === "direct");

            assert.equal(directRow?.key, "changed");

            // Next test starts zero new ssh processes.
            const pidsAfterChanged = countRecordedPids(pidFile);
            const testAgain = await seam.call("machines/direct/test", { method: "POST", body: {} });

            assert.equal((testAgain.data as { kind: string }).kind, "host-key-changed");
            assert.equal(countRecordedPids(pidFile), pidsAfterChanged);

            // Scan reports differs: true, and accept returns 409 leaving known_hosts byte-equal.
            const scanDiff = await seam.call("machines/direct/scan", { method: "POST", body: {} });

            assert.equal(scanDiff.status, 200);
            assert.equal((scanDiff.data as { differs: boolean }).differs, true);
            const acceptRefused = await seam.call("machines/direct/accept", {
                method: "POST",
                body: { token: (scanDiff.data as { token: string }).token },
            });

            assert.equal(acceptRefused.status, 409);
            assert.equal(
                Buffer.compare(
                    readFileSync(join(seam.dir, "x.pocket-remote", "known_hosts")),
                    khBeforeDirect,
                ),
                0,
            );

            // Forget -> scan -> accept -> test works.
            assert.equal(
                (await seam.call("machines/direct/forget", { method: "POST", body: {} })).status,
                200,
            );
            const scanAfterForget = await seam.call("machines/direct/scan", {
                method: "POST",
                body: {},
            });

            assert.equal((scanAfterForget.data as { differs: boolean }).differs, false);
            assert.equal(
                (
                    await seam.call("machines/direct/accept", {
                        method: "POST",
                        body: { token: (scanAfterForget.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            const testRecovered = await seam.call("machines/direct/test", {
                method: "POST",
                body: {},
            });

            assert.equal((testRecovered.data as { ok: boolean }).ok, true);

            // --- Part B: jump hop (ecdsa -> ed25519) ---
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "jhop",
                            name: "Jump Hop",
                            host: "127.0.0.1",
                            port: jumpSshd.port,
                            user: currentUser,
                            identityFile: jumpSshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "jdest",
                            name: "Jump Dest",
                            host: "127.0.0.1",
                            port: destSshd.port,
                            user: currentUser,
                            identityFile: destSshd.userKeyFile,
                            proxyJump: "jhop",
                        },
                    })
                ).status,
                200,
            );
            const jhopScan = await seam.call("machines/jhop/scan", { method: "POST", body: {} });

            assert.equal(
                (
                    await seam.call("machines/jhop/accept", {
                        method: "POST",
                        body: { token: (jhopScan.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            const jdestScan = await seam.call("machines/jdest/scan", { method: "POST", body: {} });

            assert.equal(
                (
                    await seam.call("machines/jdest/accept", {
                        method: "POST",
                        body: { token: (jdestScan.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    (await seam.call("machines/jdest/test", { method: "POST", body: {} })).data as {
                        ok: boolean;
                    }
                ).ok,
                true,
            );

            const khBeforeHop = readFileSync(join(seam.dir, "x.pocket-remote", "known_hosts"));

            await jumpSshd.rotateHostKey("ed25519");

            const destChanged = await seam.call("machines/jdest/test", {
                method: "POST",
                body: {},
            });

            assert.equal((destChanged.data as { kind: string }).kind, "host-key-changed");

            const pidsAfterHopChange = countRecordedPids(pidFile);
            const destRetry = await seam.call("machines/jdest/test", { method: "POST", body: {} });

            assert.equal((destRetry.data as { kind: string }).kind, "host-key-changed");
            assert.equal(countRecordedPids(pidFile), pidsAfterHopChange);

            const hopScanDiff = await seam.call("machines/jhop/scan", { method: "POST", body: {} });

            assert.equal((hopScanDiff.data as { differs: boolean }).differs, true);
            const hopAcceptRefused = await seam.call("machines/jhop/accept", {
                method: "POST",
                body: { token: (hopScanDiff.data as { token: string }).token },
            });

            assert.equal(hopAcceptRefused.status, 409);
            assert.equal(
                Buffer.compare(
                    readFileSync(join(seam.dir, "x.pocket-remote", "known_hosts")),
                    khBeforeHop,
                ),
                0,
            );

            // Forget hop -> scan -> accept -> dest recovers.
            assert.equal(
                (await seam.call("machines/jhop/forget", { method: "POST", body: {} })).status,
                200,
            );
            const hopScan2 = await seam.call("machines/jhop/scan", { method: "POST", body: {} });

            assert.equal(
                (
                    await seam.call("machines/jhop/accept", {
                        method: "POST",
                        body: { token: (hopScan2.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    (await seam.call("machines/jdest/test", { method: "POST", body: {} })).data as {
                        ok: boolean;
                    }
                ).ok,
                true,
            );
        } finally {
            await seam.close();
            await directSshd.stop();
            await jumpSshd.stop();
            await destSshd.stop();
        }
    },
);

test(
    "R3 (rule 29): a previously acquired ExecutionEnv refuses disabled or removed machines with zero new ssh processes and resumes when re-enabled",
    { skip },
    async () => {
        const sshd = fixture!;
        const dir = join(root, "r3-disabled-env");
        const pidFile = join(dir, "ssh.pids");
        const testFile = join(sshd.home, "r3-read.txt");

        mkdirSync(dir, { recursive: true });
        writeFileSync(testFile, "r3-hello\n");

        const sshWrapper = wrapSsh(join(dir, "wrap"), pidFile);
        const seam = await openSeamHttpApp("r3-env", { ssh: sshWrapper });

        try {
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "r3box",
                            name: "R3 Box",
                            host: "127.0.0.1",
                            port: sshd.port,
                            user: currentUser,
                            identityFile: sshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );
            const scan = await seam.call("machines/r3box/scan", { method: "POST", body: {} });

            assert.equal(
                (
                    await seam.call("machines/r3box/accept", {
                        method: "POST",
                        body: { token: (scan.data as { token: string }).token },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    (await seam.call("machines/r3box/test", { method: "POST", body: {} })).data as {
                        ok: boolean;
                    }
                ).ok,
                true,
            );

            const created = await seam.call("machines/r3box/sessions", {
                method: "POST",
                body: { path: sshd.home },
            });
            const sessionId = (created.data as { id: number }).id as unknown as ConversationId;
            const env = seam.app.envFor(sessionId);

            // Works initially on this env object.
            const firstExec = await env.exec("echo r3-ok", undefined, BACKGROUND_CONTEXT);

            assert.equal(firstExec.ok, true);

            // Turn machine off through the route; the SAME env object must refuse exec & readTextFile with zero new ssh processes.
            assert.equal(
                (
                    await seam.call("machines/r3box/enabled", {
                        method: "POST",
                        body: { on: false },
                    })
                ).status,
                200,
            );
            const pidsWhileOff = countRecordedPids(pidFile);
            const offExec = await env.exec("echo should-fail", undefined, BACKGROUND_CONTEXT);
            const offRead = await env.readTextFile(testFile, BACKGROUND_CONTEXT);

            assert.equal(offExec.ok, false);
            assert.match(offExec.error.message, /turned off/i);
            assert.equal(offRead.ok, false);
            assert.match(offRead.error.message, /turned off/i);
            assert.equal(
                countRecordedPids(pidFile),
                pidsWhileOff,
                "R3: disabled machine must spawn zero new ssh processes",
            );

            // Turn machine back on; the SAME env object works again.
            assert.equal(
                (
                    await seam.call("machines/r3box/enabled", {
                        method: "POST",
                        body: { on: true },
                    })
                ).status,
                200,
            );
            const backOnExec = await env.exec("echo back-on", undefined, BACKGROUND_CONTEXT);

            assert.equal(backOnExec.ok, true);
            const backOnRead = await env.readTextFile(testFile, BACKGROUND_CONTEXT);

            assert.equal(backOnRead.ok, true);
            assert.equal(backOnRead.value.trim(), "r3-hello");

            // Remove machine; the SAME env object refuses exec & readTextFile with zero new ssh processes.
            assert.equal((await seam.call("machines/r3box", { method: "DELETE" })).status, 200);
            const pidsAfterRemove = countRecordedPids(pidFile);
            const removedExec = await env.exec("echo after-rm", undefined, BACKGROUND_CONTEXT);
            const removedRead = await env.readTextFile(testFile, BACKGROUND_CONTEXT);

            assert.equal(removedExec.ok, false);
            assert.match(removedExec.error.message, /removed/i);
            assert.equal(removedRead.ok, false);
            assert.match(removedRead.error.message, /removed/i);
            assert.equal(
                countRecordedPids(pidFile),
                pidsAfterRemove,
                "R3: removed machine must spawn zero new ssh processes",
            );
        } finally {
            await seam.close();
        }
    },
);

test(
    "R4 (rule 3): editing a machine during an in-flight scan invalidates its token on accept (409) and writes nothing",
    { skip },
    async () => {
        const sshd = fixture!;
        const dir = join(root, "r4-scan-race");
        const startedMarker = join(dir, "scan.started");
        const releaseGate = join(dir, "scan.release");
        const capturedOut = join(dir, "scan.out");
        const capturedErr = join(dir, "scan.err");
        const realSsh = findExecutable("ssh") ?? "ssh";
        const slowWrapper = join(dir, "slow-ssh.sh");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            slowWrapper,
            `#!/bin/sh
if [ "$1" = "-V" ]; then
    exec ${quoteSh(realSsh)} "$@"
fi
${quoteSh(realSsh)} "$@" >${quoteSh(capturedOut)} 2>${quoteSh(capturedErr)}
rc=$?
touch ${quoteSh(startedMarker)}
i=0
while [ ! -f ${quoteSh(releaseGate)} ] && [ "$i" -lt 100 ]; do
    sleep 0.05
    i=$((i + 1))
done
cat ${quoteSh(capturedOut)}
cat ${quoteSh(capturedErr)} >&2
exit "$rc"
`,
            { mode: 0o700 },
        );
        chmodSync(slowWrapper, 0o700);

        const seam = await openSeamHttpApp("r4-race", { ssh: slowWrapper });

        try {
            assert.equal(
                (
                    await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "racebox",
                            name: "Race Box",
                            host: "127.0.0.1",
                            port: sshd.port,
                            user: currentUser,
                            identityFile: sshd.userKeyFile,
                        },
                    })
                ).status,
                200,
            );

            // Start scan in background, wait until the ssh subprocess starts.
            const scanPromise = seam.call("machines/racebox/scan", { method: "POST", body: {} });

            await until(() => existsSync(startedMarker), "slow ssh wrapper to start");

            // Edit the port while scan is still in flight.
            const edited = await seam.call("machines/racebox", {
                method: "PUT",
                body: { port: sshd.port === 65535 ? 65534 : sshd.port + 1 },
            });

            assert.equal(edited.status, 200);

            // Release the in-flight scan so it finishes and returns a token minted for the old port.
            writeFileSync(releaseGate, "go\n");
            const scanRes = await scanPromise;

            assert.equal(scanRes.status, 200);
            const staleToken = (scanRes.data as { token: string }).token;

            assert.ok(typeof staleToken === "string" && staleToken.length > 0);

            const khFile = join(seam.dir, "x.pocket-remote", "known_hosts");
            const existedBefore = existsSync(khFile);
            const khBefore = existedBefore ? readFileSync(khFile) : null;

            const acceptRes = await seam.call("machines/racebox/accept", {
                method: "POST",
                body: { token: staleToken },
            });

            assert.equal(acceptRes.status, 409);
            assert.match(JSON.stringify(acceptRes.data), /changed since the scan/i);

            if (existedBefore) {
                assert.equal(Buffer.compare(readFileSync(khFile), khBefore!), 0);
            } else {
                assert.equal(existsSync(khFile), false);
            }
        } finally {
            await seam.close();
        }
    },
);
