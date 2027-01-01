/**
 * The OS sandbox of Stage B (design §3.1). macOS: `sandbox-exec` with a deny-default profile that reads only the Node
 * binary, the pinned bundler, and the work folder, writes only the work folder, and denies all network. Linux: `bwrap`
 * with no network and a read-only view of the system, or `unshare --net --map-root-user` when only user namespaces
 * work. Elsewhere (Windows, or Linux without user namespaces): a scrubbed environment only, and the approval card says
 * so (`env-only-fallback`). In every mode the environment is scrubbed, Node's permission model denies the network and
 * writes outside the work folder where Node has it, a time limit applies, and the Node worker has a heap limit. Windows
 * has no Job object around the build either: the card says what that leaves out (`sandboxDisclosure`).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { SandboxMode } from "./api/dep-builder.ts";

/** What the approval card says of `mode` on `platform`. */
export function sandboxDisclosure(mode: SandboxMode, platform = process.platform): string {
    switch (mode) {
        case "macos-seatbelt":
            return "Builds offline in a macOS sandbox: no network, writes only to its own work folder.";
        case "linux-unshare":
            return "Builds offline in a Linux namespace with no network.";
        default:
            return [
                "This machine has no OS network sandbox for builds. The build runs with a scrubbed environment and no install scripts, but the OS does not block its network. Only Pi Pocket's pinned bundler runs.",
                // No Job object (kill on close, memory limit) holds the build's processes on Windows.
                ...(platform === "win32"
                    ? [
                          "On Windows, the OS also does not limit what the build reads or writes, or its memory: only the Node worker has a heap limit. At the time limit or Stop, Pi Pocket ends the Node worker; the bundler it started ends when it loses its pipe, which the OS does not guarantee.",
                      ]
                    : []),
            ].join(" ");
    }
}

/** What the approval card says of each mode, on this machine. */
export const SANDBOX_DISCLOSURE: Readonly<Record<SandboxMode, string>> = {
    "macos-seatbelt": sandboxDisclosure("macos-seatbelt"),
    "linux-unshare": sandboxDisclosure("linux-unshare"),
    "env-only-fallback": sandboxDisclosure("env-only-fallback"),
};

let probed: { mode: SandboxMode; linux?: "bwrap" | "unshare" } | undefined;

const works = (command: string, args: readonly string[]) => {
    try {
        return spawnSync(command, args, { stdio: "ignore", timeout: 10_000 }).status === 0;
    } catch {
        return false;
    }
};

const onPath = (name: string) =>
    (process.env.PATH ?? "")
        .split(delimiter)
        .map((folder) => join(folder, name))
        .find((path) => path.startsWith("/") && existsSync(path));

/** The sandbox this machine gives Stage B. Probed once per process. */
export function sandboxMode(): SandboxMode {
    if (probed === undefined) {
        if (
            process.platform === "darwin" &&
            existsSync("/usr/bin/sandbox-exec") &&
            works("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])
        ) {
            probed = { mode: "macos-seatbelt" };
        } else if (process.platform === "linux") {
            const bwrap = onPath("bwrap");
            const unshare = onPath("unshare");

            if (bwrap && works(bwrap, ["--unshare-net", "--ro-bind", "/", "/", "true"])) {
                probed = { mode: "linux-unshare", linux: "bwrap" };
            } else if (unshare && works(unshare, ["--net", "--map-root-user", "true"])) {
                probed = { mode: "linux-unshare", linux: "unshare" };
            } else {
                probed = { mode: "env-only-fallback" };
            }
        } else {
            probed = { mode: "env-only-fallback" };
        }
    }

    return probed.mode;
}

/** One sandboxed command. Paths must be real paths (no links), as the sandbox compares them. */
export interface SandboxedRun {
    /** An absolute program. */
    readonly command: string;
    readonly args: readonly string[];
    /** Read and write; the command's working folder. */
    readonly workdir: string;
    /** Folders and files it may read. */
    readonly readable: readonly string[];
    /** Programs it may start (the bundler's binary). */
    readonly executable: readonly string[];
    readonly timeoutMs: number;
    /** More environment, after the scrub. */
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    /** Output past this is cut (the result is a short JSON line). */
    readonly outputLimit?: number;
}

const quote = (path: string) => JSON.stringify(path);

/** The `sandbox-exec` profile of a run. Deny by default; the system libraries Node needs are read-only. */
export function seatbeltProfile(run: SandboxedRun): string {
    const read = [run.command, ...run.readable, ...run.executable];

    return [
        "(version 1)",
        "(deny default)",
        "(allow process-fork)",
        `(allow process-exec ${[run.command, ...run.executable].map((path) => `(subpath ${quote(path)})`).join(" ")})`,
        "(allow file-read-metadata)",
        '(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/System") (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
        `(allow file-read* ${read.map((path) => `(subpath ${quote(path)})`).join(" ")} (subpath ${quote(run.workdir)}))`,
        `(allow file-write* (subpath ${quote(run.workdir)}) (literal "/dev/null"))`,
        "(allow sysctl-read)",
        "(deny network*)",
    ].join("\n");
}

/** The environment of a run: nothing of the server's own (keys, tokens, proxies, `NODE_OPTIONS`). */
export function scrubbedEnv(run: SandboxedRun): NodeJS.ProcessEnv {
    return {
        PATH:
            process.platform === "win32"
                ? (process.env.SystemRoot ?? "C:\\Windows")
                : "/usr/bin:/bin",
        HOME: join(run.workdir, "home"),
        TMPDIR: join(run.workdir, "tmp"),
        TEMP: join(run.workdir, "tmp"),
        TMP: join(run.workdir, "tmp"),
        LANG: "C",
        ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
        ...run.env,
    };
}

/** The program and arguments that start `run` in this machine's sandbox. */
export function sandboxedCommand(run: SandboxedRun): { command: string; args: string[] } {
    const mode = sandboxMode();

    if (mode === "macos-seatbelt") {
        return {
            command: "/usr/bin/sandbox-exec",
            args: ["-p", seatbeltProfile(run), run.command, ...run.args],
        };
    }

    if (mode === "linux-unshare" && probed?.linux === "bwrap") {
        const binds = [
            ...new Set([run.command, ...run.readable, ...run.executable].map((path) => path)),
        ];

        return {
            command: onPath("bwrap")!,
            args: [
                "--unshare-all",
                "--die-with-parent",
                "--new-session",
                "--ro-bind",
                "/usr",
                "/usr",
                "--ro-bind-try",
                "/lib",
                "/lib",
                "--ro-bind-try",
                "/lib64",
                "/lib64",
                "--ro-bind-try",
                "/bin",
                "/bin",
                "--ro-bind-try",
                "/etc/ld.so.cache",
                "/etc/ld.so.cache",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                ...binds.flatMap((path) => ["--ro-bind", path, path]),
                "--bind",
                run.workdir,
                run.workdir,
                "--chdir",
                run.workdir,
                "--",
                run.command,
                ...run.args,
            ],
        };
    }

    if (mode === "linux-unshare") {
        return {
            command: onPath("unshare")!,
            args: ["--net", "--map-root-user", "--", run.command, ...run.args],
        };
    }

    return { command: run.command, args: [...run.args] };
}

/** Node's own permission flags for the worker, where this Node denies the network with them (Node 25 and later). */
export function nodePermissionFlags(run: Pick<SandboxedRun, "readable" | "workdir">): string[] {
    if (!process.allowedNodeEnvironmentFlags.has("--allow-net")) {
        return [];
    }

    return [
        "--permission",
        ...[...run.readable, run.workdir].map((path) => `--allow-fs-read=${path}`),
        `--allow-fs-write=${run.workdir}`,
        // The bundler is a program of its own, which the worker starts.
        "--allow-child-process",
    ];
}

/** Run `run` in the sandbox. Resolves with its exit code and output; never throws for a failed command. */
export function runSandboxed(
    run: SandboxedRun,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    const { command, args } = sandboxedCommand(run);
    const limit = run.outputLimit ?? 1024 * 1024;

    return new Promise((resolve) => {
        const child = spawn(command, args, {
            cwd: run.workdir,
            env: scrubbedEnv(run),
            stdio: ["ignore", "pipe", "pipe"],
            signal: run.signal,
            windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, run.timeoutMs);

        child.stdout.on("data", (chunk: Buffer) => {
            stdout = (stdout + chunk.toString("utf8")).slice(0, limit);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString("utf8")).slice(-limit);
        });
        child.on("error", (error) => {
            stderr += error.message;
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut });
        });
    });
}

/** The folders of the Node binary that runs the worker (`<prefix>/bin/node`: its prefix, for its libraries). */
export const nodePrefix = () => dirname(dirname(process.execPath));
