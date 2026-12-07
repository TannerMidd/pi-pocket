import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    MachineConnections,
    sshArguments,
} from "../src/server/extensions/remote-machines/connections.ts";
import {
    formatHostName,
    hostKeyAlias,
    jumpAllowed,
    type ManagedMachine,
    renderManagedConfig,
    renderUserConfig,
    routeOf,
    validateAlias,
    validateMachine,
} from "../src/server/extensions/remote-machines/ssh-config.ts";
import { sshClientSkipReason } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const sshSkip = sshClientSkipReason();
const posixSkip = process.platform === "win32" ? "POSIX file modes require POSIX" : undefined;
const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-ssh-config-")));

after(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function runSshG(args: readonly string[]): Map<string, string[]> {
    const result = spawnSync("ssh", args, { encoding: "utf8" });

    assert.strictEqual(
        result.status,
        0,
        `ssh ${args.join(" ")} failed (exit ${result.status}): ${result.stderr}`,
    );

    const parsed = new Map<string, string[]>();

    for (const line of result.stdout.split(/\r?\n/)) {
        if (line.trim() === "") {
            continue;
        }

        const split = line.indexOf(" ");
        const key = (split === -1 ? line : line.slice(0, split)).toLowerCase();
        const value = split === -1 ? "" : line.slice(split + 1);
        const existing = parsed.get(key) ?? [];

        existing.push(value);
        parsed.set(key, existing);
    }

    return parsed;
}

/**
 * Expected `ssh -G` values for the §7 hardening set + round 2 hardening additions.
 * `null` means OpenSSH omits the directive when disabled (`none` / `-*`).
 */
const EXPECTED_HARDENING: readonly [string, string | null][] = [
    ["batchmode", "yes"],
    ["clearallforwardings", "yes"],
    ["forwardagent", "no"],
    ["forwardx11", "no"],
    ["controlmaster", "false"],
    ["controlpath", null],
    ["controlpersist", "no"],
    ["remotecommand", null],
    ["permitlocalcommand", "no"],
    ["sendenv", null],
    ["connecttimeout", "15"],
    ["serveraliveinterval", "15"],
    ["serveralivecountmax", "3"],
    ["stricthostkeychecking", "true"],
    ["checkhostip", "no"],
    ["nohostauthenticationforlocalhost", "no"],
    ["verifyhostkeydns", "false"],
    ["updatehostkeys", "false"],
    ["tunnel", "false"],
    ["gssapidelegatecredentials", "no"],
    ["gatewayports", "no"],
    ["requesttty", "false"],
    ["knownhostscommand", null],
    ["addkeystoagent", "false"],
    ["forkafterauthentication", "no"],
    ["loglevel", "INFO"],
];

/** `ssh -G` writes some switches as `true`/`false` and some as `yes`/`no`, and versions differ on which. */
function switchWord(value: string): string {
    return value === "true" ? "yes" : value === "false" ? "no" : value;
}

function assertHardeningTable(parsed: Map<string, string[]>, label: string): void {
    for (const [key, expected] of EXPECTED_HARDENING) {
        const values = parsed.get(key)?.map(switchWord);

        // An `ssh` built without GSSAPI has no such switch: there is nothing to delegate.
        if (key === "gssapidelegatecredentials" && values === undefined) {
            continue;
        }

        if (expected === null) {
            assert.strictEqual(
                values,
                undefined,
                `${label}: expected ${key} to be omitted, got ${JSON.stringify(values)}`,
            );
        } else {
            assert.deepEqual(
                values,
                [switchWord(expected)],
                `${label}: expected ${key}=${expected}, got ${JSON.stringify(values)}`,
            );
        }
    }
}

test(
    "S4: ssh -G matches the full option set for a jump machine, a destination, and sshArguments",
    { skip: sshSkip },
    () => {
        const knownHostsFile = join(tempRoot, "s4", "known_hosts");
        const configFile = join(tempRoot, "s4", "managed_config");
        const jumpKey = join(tempRoot, "jump_key");
        const destKey = join(tempRoot, "dest_key");
        const machines: ManagedMachine[] = [
            {
                id: "jump-box",
                host: "198.51.100.10",
                user: "bastion",
                port: 2201,
                identityFile: jumpKey,
            },
            {
                id: "app-box",
                host: "203.0.113.20",
                user: "deploy",
                port: 2222,
                identityFile: destKey,
                proxyJump: "jump-box",
            },
        ];

        const connections = new MachineConnections({
            machines,
            configFile,
            knownHostsFile,
        });

        assert.deepEqual(connections.routeOf("jump-box"), ["jump-box"]);
        assert.deepEqual(connections.routeOf("app-box"), ["jump-box", "app-box"]);

        // 1. Jump machine via -F <generated> -G jump-box
        const jumpG = runSshG(["-F", configFile, "-G", "jump-box"]);

        assertHardeningTable(jumpG, "jump-box");
        assert.deepEqual(jumpG.get("hostname"), ["198.51.100.10"]);
        assert.deepEqual(jumpG.get("user"), ["bastion"]);
        assert.deepEqual(jumpG.get("port"), ["2201"]);
        assert.deepEqual(jumpG.get("identityfile"), [jumpKey]);
        assert.deepEqual(jumpG.get("identitiesonly"), ["yes"]);
        assert.deepEqual(jumpG.get("hostkeyalias"), ["pocket-jump-box"]);
        assert.deepEqual(jumpG.get("userknownhostsfile"), [knownHostsFile]);
        assert.deepEqual(jumpG.get("globalknownhostsfile"), ["none"]);
        assert.deepEqual(jumpG.get("hashknownhosts"), ["no"]);
        assert.strictEqual(jumpG.get("proxyjump"), undefined);

        // 2. Destination via -F <generated> -G app-box
        const destG = runSshG(["-F", configFile, "-G", "app-box"]);

        assertHardeningTable(destG, "app-box");
        assert.deepEqual(destG.get("hostname"), ["203.0.113.20"]);
        assert.deepEqual(destG.get("user"), ["deploy"]);
        assert.deepEqual(destG.get("port"), ["2222"]);
        assert.deepEqual(destG.get("identityfile"), [destKey]);
        assert.deepEqual(destG.get("identitiesonly"), ["yes"]);
        assert.deepEqual(destG.get("hostkeyalias"), ["pocket-app-box"]);
        assert.deepEqual(destG.get("proxyjump"), ["jump-box"]);
        assert.deepEqual(destG.get("userknownhostsfile"), [knownHostsFile]);
        assert.deepEqual(destG.get("globalknownhostsfile"), ["none"]);
        assert.deepEqual(destG.get("hashknownhosts"), ["no"]);

        // 3. Destination via full pi-env sshArguments(target) + -G
        const cliG = runSshG(["-G", ...sshArguments(connections.target("app-box"))]);

        assertHardeningTable(cliG, "app-box via sshArguments");
        assert.deepEqual(cliG.get("hostname"), ["203.0.113.20"]);
        assert.deepEqual(cliG.get("user"), ["deploy"]);
        assert.deepEqual(cliG.get("port"), ["2222"]);
        assert.deepEqual(cliG.get("identityfile"), [destKey]);
        assert.deepEqual(cliG.get("identitiesonly"), ["yes"]);
        assert.deepEqual(cliG.get("hostkeyalias"), ["pocket-app-box"]);
        assert.deepEqual(cliG.get("proxyjump"), ["jump-box"]);
        assert.deepEqual(cliG.get("userknownhostsfile"), [knownHostsFile]);
        assert.deepEqual(cliG.get("globalknownhostsfile"), ["none"]);
        assert.deepEqual(cliG.get("hashknownhosts"), ["no"]);
    },
);

test(
    "Rule 5 preview: renderUserConfig overrides hostile user ssh_config options while keeping User and ProxyJump",
    { skip: sshSkip },
    () => {
        const marker = join(tempRoot, "local-command-marker");
        const userConfigFile = join(tempRoot, "hostile_user_ssh_config");
        const generatedUserConfig = join(tempRoot, "generated_user_config");
        const knownHostsFile = join(tempRoot, "user_mode_known_hosts");

        writeFileSync(
            userConfigFile,
            [
                "Host corp-box",
                "    HostName 10.20.30.40",
                "    User corpuser",
                "    ProxyJump corp-bastion",
                "    ForwardAgent yes",
                "    ForwardX11 yes",
                "    LocalForward 9999 localhost:9999",
                "    RemoteForward 8888 localhost:8888",
                "    DynamicForward 7777",
                "    Tunnel yes",
                "    ControlMaster auto",
                "    ControlPath /tmp/x-%C",
                "    ControlPersist yes",
                "    VerifyHostKeyDNS yes",
                "    StrictHostKeyChecking accept-new",
                "    CheckHostIP yes",
                "    NoHostAuthenticationForLocalhost yes",
                "    UpdateHostKeys yes",
                "    PermitLocalCommand yes",
                `    LocalCommand touch ${marker}`,
                "    RequestTTY yes",
                "    KnownHostsCommand /bin/true",
                "    AddKeysToAgent yes",
                "    ForkAfterAuthentication yes",
                "    LogLevel QUIET",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        writeFileSync(generatedUserConfig, renderUserConfig({ userConfigFile }), { mode: 0o600 });

        const target = {
            host: "corp-box",
            hostKeyAlias: hostKeyAlias("corp-box"),
            knownHostsFile,
            configFile: generatedUserConfig,
        };
        const parsed = runSshG(["-G", ...sshArguments(target)]);

        assertHardeningTable(parsed, "user-config mode");
        assert.strictEqual(parsed.get("localforward"), undefined);
        assert.strictEqual(parsed.get("remoteforward"), undefined);
        assert.strictEqual(parsed.get("dynamicforward"), undefined);
        assert.deepEqual(parsed.get("userknownhostsfile"), [knownHostsFile]);
        assert.deepEqual(parsed.get("globalknownhostsfile"), ["none"]);
        assert.deepEqual(parsed.get("hashknownhosts"), ["no"]);
        assert.deepEqual(parsed.get("hostkeyalias"), ["pocket-corp-box"]);
        // User's HostName, User, and ProxyJump still apply.
        assert.deepEqual(parsed.get("hostname"), ["10.20.30.40"]);
        assert.deepEqual(parsed.get("user"), ["corpuser"]);
        assert.deepEqual(parsed.get("proxyjump"), ["corp-bastion"]);
        assert.strictEqual(existsSync(marker), false);
    },
);

test("Injection: field and alias checks reject metacharacters, newlines, leading dashes, quotes, %, trailing \\, ${, and bad proxyJump", () => {
    const base: ManagedMachine = {
        id: "ok-box",
        host: "example.com",
        user: "alice",
        port: 22,
        identityFile: "/home/alice/.ssh/id_ed25519",
    };

    assert.deepEqual(validateMachine(base), base);
    assert.strictEqual(validateAlias("my-prod.box_1"), "my-prod.box_1");

    // Bracketed IPv6 literals are valid for managed host and rendered without brackets for HostName.
    const ipv6 = validateMachine({ ...base, host: "[2001:db8::1]" });

    assert.strictEqual(ipv6.host, "[2001:db8::1]");
    assert.strictEqual(formatHostName(ipv6.host), "2001:db8::1");
    assert.match(
        renderManagedConfig([ipv6], { knownHostsFile: "/tmp/kh" }),
        /HostName 2001:db8::1\n/,
    );
    assert.throws(() => validateMachine({ ...base, host: "[not-ipv6]" }), /host/);
    assert.throws(() => validateMachine({ ...base, host: "[fe80::1%eth0]" }), /host/);

    const badTokens = [
        "$(id)",
        "`id`",
        "a;b",
        "ok\nProxyCommand evil",
        "-leading",
        "has space",
        'has"quote',
        "has%percent",
    ];

    for (const bad of badTokens) {
        assert.throws(() => validateMachine({ ...base, id: bad }), /id/, `id=${bad}`);
        assert.throws(() => validateMachine({ ...base, host: bad }), /host/, `host=${bad}`);
        assert.throws(() => validateMachine({ ...base, user: bad }), /user/, `user=${bad}`);
        assert.throws(
            () => validateMachine({ ...base, proxyJump: bad }),
            /proxyJump/,
            `proxyJump=${bad}`,
        );
    }

    // B2: user-config alias validation (host pattern only, no bracketed IPv6, enforced by constructor).
    const aliasCheckDir = join(tempRoot, "alias-check");

    for (const badAlias of [
        "",
        "$(id)",
        "`id`",
        "a;b",
        "ok\nProxyCommand evil",
        "-leading",
        "has space",
        "%h",
        "[::1]",
    ]) {
        assert.throws(() => validateAlias(badAlias), /alias/, `validateAlias(${badAlias})`);
        assert.throws(
            () =>
                new MachineConnections({
                    configFile: join(aliasCheckDir, "ssh_config"),
                    knownHostsFile: join(aliasCheckDir, "known_hosts"),
                    machines: [{ mode: "user-config", id: "ok-box", alias: badAlias }],
                }),
            /alias/,
            `constructor alias=${badAlias}`,
        );
    }

    // Identity file: must be absolute, and refuse quotes, %, control chars, trailing \, and ${ (N3).
    for (const badPath of [
        "relative/key",
        "$(id)",
        "`id`",
        "a;b",
        "-leading",
        "/tmp/key\nProxyCommand evil",
        '/tmp/key"quote',
        "/tmp/key%h",
        "/tmp/key\x00nul",
        "/tmp/key\\",
        "/tmp/${HOME}/key",
    ]) {
        assert.throws(
            () => validateMachine({ ...base, identityFile: badPath }),
            /identityFile/,
            `identityFile=${badPath}`,
        );
    }

    // Invalid ports.
    for (const badPort of [0, -1, 65536, 22.5, Number.NaN]) {
        assert.throws(() => validateMachine({ ...base, port: badPort }), /port/);
    }

    // Unknown proxyJump, self-jump, and cycles (2-hop and 3-hop).
    assert.throws(
        () =>
            renderManagedConfig([{ id: "dest", host: "10.0.0.1", proxyJump: "missing" }], {
                knownHostsFile: "/tmp/kh",
            }),
        /proxyJump.*missing/,
    );
    assert.throws(
        () =>
            renderManagedConfig([{ id: "self", host: "10.0.0.1", proxyJump: "self" }], {
                knownHostsFile: "/tmp/kh",
            }),
        /proxyJump.*itself/,
    );
    assert.throws(
        () =>
            renderManagedConfig(
                [
                    { id: "a", host: "10.0.0.1", proxyJump: "b" },
                    { id: "b", host: "10.0.0.2", proxyJump: "a" },
                ],
                { knownHostsFile: "/tmp/kh" },
            ),
        /cycle/,
    );
    assert.throws(
        () =>
            routeOf(
                [
                    { id: "a", proxyJump: "b" },
                    { id: "b", proxyJump: "c" },
                    { id: "c", proxyJump: "a" },
                ],
                "a",
            ),
        /cycle/,
    );
});

test("S7 (pure): jumpAllowed accepts only shell-safe config paths", () => {
    assert.strictEqual(jumpAllowed("/home/u/.pi-pocket/x.pocket-remote/ssh_config"), true);

    for (const unsafe of [
        "",
        "/tmp/dir with space/ssh_config",
        "/tmp/$HOME/ssh_config",
        "/tmp/o'brien/ssh_config",
        "/tmp/a;b/ssh_config",
        "/tmp/a(b)/ssh_config",
        "/tmp/a\\b/ssh_config",
        "C:\\data\\x",
    ]) {
        assert.strictEqual(jumpAllowed(unsafe), false, unsafe);
    }
});

test(
    "N4: generated config directory is tightened to 0700 even when pre-existing, and both config files are 0600",
    { skip: posixSkip },
    () => {
        const dir = join(tempRoot, "n4-private-dir");

        mkdirSync(dir, { recursive: true, mode: 0o755 });
        chmodSync(dir, 0o755);
        assert.strictEqual(statSync(dir).mode & 0o777, 0o755);

        const configFile = join(dir, "ssh_config");
        const userModeConfigFile = join(dir, "ssh_config.user");
        const knownHostsFile = join(dir, "known_hosts");

        new MachineConnections({
            configFile,
            userModeConfigFile,
            userConfigFile: join(tempRoot, "unused_user_cfg"),
            knownHostsFile,
            machines: [
                { id: "managed-box", host: "127.0.0.1" },
                { mode: "user-config", id: "user-box", alias: "user-box" },
            ],
        });

        assert.strictEqual(statSync(dir).mode & 0o777, 0o700);
        assert.strictEqual(statSync(configFile).mode & 0o777, 0o600);
        assert.strictEqual(statSync(userModeConfigFile).mode & 0o777, 0o600);
    },
);
