import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    accessSync,
    chmodSync,
    constants,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

/** Locate the system `sshd` executable, if installed. */
export function findSshd(): string | undefined {
    for (const candidate of ["/usr/bin/sshd", "/usr/sbin/sshd"]) {
        try {
            accessSync(candidate, constants.X_OK);

            return candidate;
        } catch {
            // Try the next standard location.
        }
    }

    return undefined;
}

/** Locate an executable on `PATH` without spawning a shell. */
export function findExecutable(name: string): string | undefined {
    const dirs = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry !== "");
    const names =
        process.platform === "win32" && !name.toLowerCase().endsWith(".exe")
            ? [name, `${name}.exe`]
            : [name];

    for (const dir of dirs) {
        for (const candidateName of names) {
            const candidate = join(dir, candidateName);

            try {
                accessSync(candidate, constants.X_OK);

                return candidate;
            } catch {
                // Try the next PATH entry.
            }
        }
    }

    return undefined;
}

/** Return a skip reason if POSIX `/bin/sh` stub/wrapper scripts cannot run on this platform. */
export function posixShellSkipReason(): string | undefined {
    if (process.platform === "win32") {
        return "sh-based ssh stub and wrapper tests require POSIX";
    }

    try {
        accessSync("/bin/sh", constants.X_OK);
    } catch {
        return "/bin/sh not found";
    }

    return undefined;
}

/** Return a skip reason if the `ssh` client executable is missing. */
export function sshClientSkipReason(): string | undefined {
    if (findExecutable("ssh") === undefined) {
        return "ssh not found on PATH";
    }

    return undefined;
}

/** Return a skip reason if any prerequisite for real `sshd` tests is missing. */
export function sshdSkipReason(): string | undefined {
    if (process.platform !== "linux") {
        return "real sshd tests run on Linux";
    }

    if (findSshd() === undefined) {
        return "sshd not found at /usr/bin/sshd or /usr/sbin/sshd";
    }

    if (findExecutable("ssh") === undefined) {
        return "ssh not found on PATH";
    }

    if (findExecutable("ssh-keygen") === undefined) {
        return "ssh-keygen not found on PATH";
    }

    return undefined;
}

function quoteSh(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

export type SshHostKeyType = "ed25519" | "ecdsa" | "rsa";

function runKeygen(file: string, keyType: SshHostKeyType = "ed25519"): void {
    const args =
        keyType === "ecdsa"
            ? ["-t", "ecdsa", "-b", "256", "-N", "", "-f", file, "-q"]
            : keyType === "rsa"
              ? ["-t", "rsa", "-b", "2048", "-N", "", "-f", file, "-q"]
              : ["-t", "ed25519", "-N", "", "-f", file, "-q"];
    const result = spawnSync("ssh-keygen", args, {
        encoding: "utf8",
    });

    if (result.status !== 0) {
        throw new Error(
            `ssh-keygen failed (exit ${result.status}): ${result.stderr || result.stdout}`,
        );
    }
}

async function allocatePort(): Promise<number> {
    const server = createServer();

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });

    if (address === null || typeof address === "string") {
        throw new Error("Could not allocate a loopback port");
    }

    return address.port;
}

async function waitForPort(
    port: number,
    isExited: () => boolean,
    getLog: () => string,
    timeoutMs = 10_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (isExited()) {
            throw new Error(`sshd exited before listening on 127.0.0.1:${port}:\n${getLog()}`);
        }

        const connected = await new Promise<boolean>((resolve) => {
            const socket = createConnection({ host: "127.0.0.1", port });

            socket.once("connect", () => {
                socket.destroy();
                resolve(true);
            });
            socket.once("error", () => {
                socket.destroy();
                resolve(false);
            });
        });

        if (connected) {
            return;
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Timed out waiting for sshd on 127.0.0.1:${port}:\n${getLog()}`);
}

export interface StartSshdOptions {
    /** Parent directory for the fixture folder (e.g. `root` from `test/helpers.ts`). */
    baseDir?: string;
    /** OpenSSH `LogLevel` for `sshd_config`; defaults to `VERBOSE`. */
    logLevel?: string;
    /** Optional `Banner` file path served by `sshd` before authentication. */
    bannerFile?: string;
    /** Optional pre-generated host private key path (otherwise a fresh host key is created). */
    hostKeyFile?: string;
    /** Host key algorithm generated when `hostKeyFile` is omitted (default `"ed25519"`). */
    hostKeyType?: SshHostKeyType;
    /** Optional signed OpenSSH host certificate path (`HostCertificate`). */
    hostCertificateFile?: string;
    /**
     * The options of the key's `authorized_keys` line. Default `restrict`: no forwarding of any kind, no terminal, no
     * `~/.ssh/rc`. A machine that others jump through needs `restrict,port-forwarding`: `ProxyJump` is a forward.
     */
    keyOptions?: string;
}

export interface SshdFixture {
    readonly port: number;
    readonly dir: string;
    readonly home: string;
    readonly hostKeyFile: string;
    readonly userKeyFile: string;
    readonly configFile: string;
    log(): string;
    stop(): Promise<void>;
    rotateHostKey(keyType?: SshHostKeyType): Promise<void>;
}

/**
 * Start a throwaway `sshd` bound strictly to `127.0.0.1` with its host keys, authorized keys,
 * pid file, and session `HOME` isolated inside a temporary folder.
 */
export async function startSshd(options: StartSshdOptions = {}): Promise<SshdFixture> {
    const sshd = findSshd();

    if (sshd === undefined) {
        throw new Error("sshd not found at /usr/bin/sshd or /usr/sbin/sshd");
    }

    const parent = options.baseDir ?? tmpdir();
    const dir = realpathSync(mkdtempSync(join(parent, "pi-pocket-sshd-")));
    const home = join(dir, "home");
    const hostKeyFile = options.hostKeyFile ?? join(dir, "hostkey");
    const userKeyFile = join(dir, "userkey");
    const authorizedKeysFile = join(dir, "authorized_keys");
    const configFile = join(dir, "sshd_config");
    const pidFile = join(dir, "sshd.pid");

    mkdirSync(home, { recursive: true, mode: 0o700 });

    if (options.hostKeyFile === undefined) {
        runKeygen(hostKeyFile, options.hostKeyType ?? "ed25519");
    }

    runKeygen(userKeyFile);
    // `restrict` (no forwarding of any kind, no terminal, no `~/.ssh/rc`) is what the docs tell owners to write: every
    // test with a real `sshd` proves that Pi Pocket works with it.
    writeFileSync(
        authorizedKeysFile,
        `${options.keyOptions ?? "restrict"} ${readFileSync(`${userKeyFile}.pub`, "utf8")}`,
        { mode: 0o600 },
    );

    const port = await allocatePort();
    const config = [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${hostKeyFile}`,
        ...(options.hostCertificateFile === undefined
            ? []
            : [`HostCertificate ${options.hostCertificateFile}`]),
        ...(options.bannerFile === undefined ? [] : [`Banner ${options.bannerFile}`]),
        `PidFile ${pidFile}`,
        `AuthorizedKeysFile ${authorizedKeysFile}`,
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `SetEnv HOME=${home}`,
        `LogLevel ${options.logLevel ?? "VERBOSE"}`,
        "",
    ].join("\n");

    writeFileSync(configFile, config, { mode: 0o600 });

    let logs = "";
    let child: ReturnType<typeof spawn> | undefined;
    let exited = false;
    let exitPromise: Promise<void> = Promise.resolve();

    const launch = async (): Promise<void> => {
        exited = false;
        const proc = spawn(sshd, ["-D", "-e", "-f", configFile], {
            stdio: ["ignore", "pipe", "pipe"],
        });

        child = proc;
        proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            logs += chunk;
        });
        proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            logs += chunk;
        });

        exitPromise = new Promise<void>((resolve) => {
            proc.once("exit", () => {
                exited = true;

                if (child === proc) {
                    child = undefined;
                }

                resolve();
            });
        });

        await waitForPort(
            port,
            () => exited,
            () => logs,
        );
    };

    const stop = async (): Promise<void> => {
        const proc = child;

        if (proc === undefined) {
            return;
        }

        proc.kill("SIGTERM");

        const forced = setTimeout(() => {
            if (!exited) {
                proc.kill("SIGKILL");
            }
        }, 2000);

        forced.unref();

        try {
            await exitPromise;
        } finally {
            clearTimeout(forced);
        }
    };

    const rotateHostKey = async (keyType: SshHostKeyType = "ed25519"): Promise<void> => {
        await stop();
        rmSync(hostKeyFile, { force: true });
        rmSync(`${hostKeyFile}.pub`, { force: true });
        runKeygen(hostKeyFile, keyType);
        await launch();
    };

    try {
        await launch();
    } catch (error) {
        await stop();

        throw error;
    }

    return {
        port,
        dir,
        home,
        hostKeyFile,
        userKeyFile,
        configFile,
        log: () => logs,
        stop,
        rotateHostKey,
    };
}

/**
 * Start a throwaway `sshd` fixture or return a skip reason when running on a non-Linux platform
 * or when `sshd` cannot start (e.g. restricted CI runners). Throws instead of skipping when
 * `PI_POCKET_REQUIRE_SSHD=1`.
 */
export async function startSshdOrSkip(
    options: StartSshdOptions = {},
): Promise<{ fixture?: SshdFixture; skip?: string }> {
    const requireSshd = process.env.PI_POCKET_REQUIRE_SSHD === "1";
    const reason = sshdSkipReason();

    if (reason !== undefined) {
        if (requireSshd) {
            throw new Error(`PI_POCKET_REQUIRE_SSHD=1 but ${reason}`);
        }

        return { skip: reason };
    }

    try {
        return { fixture: await startSshd(options) };
    } catch (error) {
        if (requireSshd) {
            throw error;
        }

        const message = error instanceof Error ? error.message : String(error);
        const tail = message.length > 500 ? message.slice(-500) : message;

        return { skip: `sshd could not start: ${tail}` };
    }
}

/**
 * Write an executable `ssh` stand-in that skips options through `--` and the host, sets `HOME`
 * to a temporary folder inside `dir`, and executes the remaining arguments locally via
 * `<shell> -c` (default `sh`), matching how `sshd` invokes the remote user's login shell.
 */
export function stubSsh(
    dir: string,
    home = join(dir, "stub-home"),
    options?: { readonly shell?: string },
): string {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const shell = options?.shell ?? "sh";
    const script = join(dir, "stub-ssh.sh");
    const body = [
        "#!/bin/sh",
        'while [ "$#" -gt 0 ]; do',
        '    arg="$1"',
        "    shift",
        '    if [ "$arg" = "--" ]; then',
        "        break",
        "    fi",
        "done",
        'if [ "$#" -gt 0 ]; then',
        "    shift",
        "fi",
        "IFS=' '",
        `export HOME=${quoteSh(home)}`,
        `exec ${quoteSh(shell)} -c "$*"`,
        "",
    ].join("\n");

    writeFileSync(script, body, { mode: 0o700 });
    chmodSync(script, 0o700);

    return script;
}

/**
 * Write an executable wrapper around the real `ssh` that appends each invoked `ssh` PID to
 * `pidFile` and then `exec`s the real `ssh` with the same arguments.
 */
export function wrapSsh(dir: string, pidFile = join(dir, "ssh.pids"), realSsh?: string): string {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const program = realSsh ?? findExecutable("ssh") ?? "ssh";
    const script = join(dir, "wrap-ssh.sh");
    const body = [
        "#!/bin/sh",
        `printf '%s\\n' "$$" >> ${quoteSh(pidFile)}`,
        `exec ${quoteSh(program)} "$@"`,
        "",
    ].join("\n");

    writeFileSync(script, body, { mode: 0o700 });
    chmodSync(script, 0o700);

    return script;
}

/** Read recorded PIDs from a `wrapSsh` pid file that are still alive. */
export function liveRecordedPids(pidFile: string): number[] {
    let text: string;

    try {
        text = readFileSync(pidFile, "utf8");
    } catch {
        return [];
    }

    const alive: number[] = [];

    for (const line of text.split(/\r?\n/)) {
        const pid = Number(line.trim());

        if (!Number.isInteger(pid) || pid <= 0) {
            continue;
        }

        try {
            process.kill(pid, 0);
            alive.push(pid);
        } catch {
            // Already exited.
        }
    }

    return alive;
}

/**
 * Find live processes whose command line contains `marker` (excluding zombies and this process).
 * Uses `/proc` on Linux and `ps -axo pid=,stat=,command=` on other POSIX systems.
 */
export function findProcessesByMarker(marker: string): number[] {
    if (process.platform === "win32") {
        return [];
    }

    if (process.platform === "linux") {
        const matches: number[] = [];

        for (const entry of readdirSync("/proc")) {
            if (!/^\d+$/.test(entry)) {
                continue;
            }

            const pid = Number(entry);

            if (pid === process.pid) {
                continue;
            }

            try {
                const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");

                if (!cmdline.includes(marker)) {
                    continue;
                }

                const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
                const afterComm = stat.slice(stat.lastIndexOf(")") + 2);

                if (afterComm.startsWith("Z")) {
                    continue;
                }

                matches.push(pid);
            } catch {
                // Process exited or is unreadable.
            }
        }

        return matches;
    }

    const result = spawnSync("ps", ["-axo", "pid=,stat=,command="], { encoding: "utf8" });

    if (result.status !== 0 || typeof result.stdout !== "string") {
        return [];
    }

    const matches: number[] = [];

    for (const line of result.stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);

        if (match === null) {
            continue;
        }

        const pid = Number(match[1]);
        const stat = match[2] ?? "";
        const command = match[3] ?? "";

        if (pid === process.pid || stat.includes("Z")) {
            continue;
        }

        if (command.includes(marker)) {
            matches.push(pid);
        }
    }

    return matches;
}

/**
 * Run `ssh` with `args` (typically `["-G", ...]`), assert exit 0, and return a lowercase
 * key -> values map of parsed OpenSSH effective configuration directives.
 */
export function runSshG(args: readonly string[]): Map<string, string[]> {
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

/** Bind an ephemeral `127.0.0.1` TCP port and close it immediately, returning a closed port number. */
export async function allocateClosedLoopbackPort(): Promise<number> {
    return allocatePort();
}

/**
 * Register a disposable loopback `sshd` fixture in `MachineRegistry` under `dataDir/x.pocket-remote`
 * and pin its host public key in `known_hosts` (mode 0600).
 */
export async function seedSshMachine(
    dataDir: string,
    id: string,
    fixture: SshdFixture,
    name = `Machine ${id}`,
): Promise<void> {
    const [{ hostKeyAlias }, { MachineRegistry }] = await Promise.all([
        import("../src/server/extensions/remote-machines/connections.ts"),
        import("../src/server/extensions/remote-machines/registry.ts"),
    ]);
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);
    const hostArch = process.arch === "arm64" ? "arm64" : "x64";

    await registry.add({
        id,
        name,
        host: "127.0.0.1",
        port: fixture.port,
        user: userInfo().username,
        identityFile: fixture.userKeyFile,
    });
    await registry.setPlatform(id, {
        platform: "linux",
        arch: hostArch,
        home: fixture.home,
    });

    const pub = readFileSync(`${fixture.hostKeyFile}.pub`, "utf8").trim();
    const knownHostsFile = join(remoteDir, "known_hosts");
    let existing = "";

    try {
        existing = readFileSync(knownHostsFile, "utf8");
    } catch {
        // Fresh known_hosts file.
    }

    const line = `${hostKeyAlias(id)} ${pub}\n`;

    if (!existing.includes(line)) {
        writeFileSync(knownHostsFile, `${existing}${line}`, { mode: 0o600 });
    }
}
