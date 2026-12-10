/**
 * Git as Pi Pocket runs it for itself (Changes, branches, worktrees): without a file system monitor, without optional
 * locks so it never gets in the way of Pi's own git commands, with paths taken literally (a file named `*` is that
 * file, not every file), and in English, so a failure can be told from another by what git says. Programs a
 * repository configures, such as clean and smudge filters, still run, as they do for any git command there.
 */
import { execFile } from "node:child_process";

export type GitOptions = {
    /** Exit codes besides 0 that still mean success. */
    allowExit?: number[];
    timeoutMs?: number;
    maxBuffer?: number;
    /** Disable repository hooks, attributes, submodules, protocols, and inherited `GIT_*` overrides. */
    hardened?: boolean;
    /** Reject if git writes anything to stderr, even when it exits with code 0. */
    rejectStderr?: boolean;
    /** Optional UTF-8 data piped to git stdin (e.g. `git apply -`). */
    input?: string;
};

const HARDENED_GIT_FLAGS = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "core.autocrlf=false",
    "-c",
    "diff.external=",
    "-c",
    "safe.bareRepository=explicit",
    "-c",
    "submodule.recurse=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "core.pager=cat",
] as const;

function hardenedGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith("GIT_") && value !== undefined) {
            env[key] = value;
        }
    }

    env.GIT_LITERAL_PATHSPECS = "1";
    env.GIT_OPTIONAL_LOCKS = "0";
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_ATTR_NOSYSTEM = "1";
    env.LC_ALL = "C";

    return env;
}

/** A git command that failed, with what git said (or why it did not run) as its message. */
export class GitError extends Error {
    /** Git's exit code; undefined when it did not get to exit (a timeout, or no git). */
    readonly exitCode: number | undefined;
    /** True only when git exited with completely empty stdout and stderr. */
    readonly quiet: boolean;

    constructor(message: string, exitCode: number | undefined, quiet = false) {
        super(message);
        this.exitCode = exitCode;
        this.quiet = quiet;
    }
}

/** Run git in `cwd` and return what it printed. */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
    const {
        allowExit = [],
        timeoutMs = 60_000,
        maxBuffer = 16 * 1024 * 1024,
        hardened = false,
        rejectStderr = false,
        input,
    } = options;
    const argv = hardened
        ? [...HARDENED_GIT_FLAGS, ...args]
        : ["-c", "core.fsmonitor=false", ...args];
    const env = hardened
        ? hardenedGitEnv()
        : {
              ...process.env,
              GIT_LITERAL_PATHSPECS: "1",
              GIT_OPTIONAL_LOCKS: "0",
              LC_ALL: "C",
          };

    return new Promise((resolve, reject) => {
        const child = execFile(
            "git",
            argv,
            {
                cwd,
                timeout: timeoutMs,
                maxBuffer,
                env,
            },
            (error, stdout, stderr) => {
                const code = typeof error?.code === "number" ? error.code : undefined;

                if (error === null && rejectStderr && stderr !== "") {
                    reject(new GitError(stderr.trim(), 0, false));
                } else if (error === null || (code !== undefined && allowExit.includes(code))) {
                    resolve(stdout);
                } else {
                    reject(
                        new GitError(
                            stderr.trim() || error.message,
                            code,
                            stdout === "" && stderr === "",
                        ),
                    );
                }
            },
        );

        if (input !== undefined && child.stdin !== null) {
            child.stdin.on("error", () => undefined);
            child.stdin.end(input, "utf8");
        }
    });
}
