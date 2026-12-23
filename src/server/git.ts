/**
 * Git as Pi Pocket runs it for itself (Changes, branches, worktrees): without a file system monitor, without optional
 * locks so it never gets in the way of Pi's own git commands, with paths taken literally (a file named `*` is that
 * file, not every file), and in English, so a failure can be told from another by what git says. Programs a
 * repository configures, such as clean and smudge filters, still run, as they do for any git command there.
 */
import { type ChildProcess, execFile } from "node:child_process";

/**
 * For a command that writes a whole checkout: on a busy disk that takes many minutes, and stopping it only loses the
 * work. A git that hangs for good still ends.
 */
export const CHECKOUT_TIMEOUT_MS = 30 * 60_000;

export type GitOptions = {
    /** Exit codes besides 0 that still mean success. */
    allowExit?: number[];
    timeoutMs?: number;
    /** What the command is for, in the error when it takes too long: "make the worktree". */
    purpose?: string;
    maxBuffer?: number;
    /** Disable hooks and file-protocol handlers for read-only metadata inspection. */
    safeReadOnly?: boolean;
    /** Stops git. The call ends once git has: what it held or wrote is then safe to clean up. */
    signal?: AbortSignal;
    env?: Record<string, string>;
    input?: string | Buffer;
};

/** A git command that failed, with what git said (or why it did not run) as its message. */
export class GitError extends Error {
    /** Git's exit code; undefined when it did not get to exit (a timeout, or no git). */
    readonly exitCode: number | undefined;

    constructor(message: string, exitCode: number | undefined) {
        super(message);
        this.exitCode = exitCode;
    }
}

/** What git was doing, not why it failed: `Updating files:  12% (99/800)`, and the line before it. */
const PROGRESS =
    /^(?:remote: )?[A-Z][\w ]*: +\d+(?:% \(\d+\/\d+\).*|, done\.)?$|^Preparing worktree /;

/** What git printed as errors, without its progress. A terminal would draw the parts between `\r` over each other. */
const withoutProgress = (stderr: string) =>
    stderr
        .split(/[\r\n]+/)
        .filter((line) => !PROGRESS.test(line.trim()))
        .join("\n")
        .trim();

const span = (ms: number) => {
    const [count, unit] = ms < 60_000 ? [ms / 1000, "second"] : [ms / 60_000, "minute"];

    return `${String(Math.round(count * 10) / 10)} ${unit}${count === 1 ? "" : "s"}`;
};

/** The command without its options and paths, such as `git worktree add`. */
const nameOf = ([command = "", action = ""]: string[]) =>
    `git ${command}${/^(?:worktree|stash)$/.test(command) ? ` ${action}` : ""}`;

/** Git that takes no notice of a stop is killed after this long. */
const STOP_GRACE_MS = 3000;

/** Run `then` when a stopped child has ended; also soon after a kill, as one stuck in the system may not end at all. */
function whenEnded(child: ChildProcess, then: () => void): void {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        then();

        return;
    }

    let giveUp: NodeJS.Timeout | undefined;
    const kill = setTimeout(() => {
        child.kill("SIGKILL");
        giveUp = setTimeout(done, STOP_GRACE_MS);
    }, STOP_GRACE_MS);

    function done(): void {
        clearTimeout(kill);
        clearTimeout(giveUp);
        child.off("exit", done);
        then();
    }

    child.once("exit", done);
}

/** Run git in `cwd` and return what it printed. */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
    const {
        allowExit = [],
        timeoutMs = 60_000,
        purpose,
        maxBuffer = 16 * 1024 * 1024,
        safeReadOnly = false,
        signal,
        env,
        input,
    } = options;
    const prefix = safeReadOnly
        ? [
              "-c",
              "core.fsmonitor=false",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "protocol.file.allow=never",
          ]
        : ["-c", "core.fsmonitor=false"];

    return new Promise((resolve, reject) => {
        const child = execFile(
            "git",
            [...prefix, ...args],
            {
                cwd,
                timeout: timeoutMs,
                maxBuffer,
                ...(signal === undefined ? {} : { signal }),
                env: {
                    ...process.env,
                    GIT_LITERAL_PATHSPECS: "1",
                    GIT_OPTIONAL_LOCKS: "0",
                    LC_ALL: "C",
                    ...env,
                },
            },
            (error, stdout, stderr) => {
                const code = typeof error?.code === "number" ? error.code : undefined;

                if (error === null || (code !== undefined && allowExit.includes(code))) {
                    resolve(stdout);
                } else if (signal?.aborted === true) {
                    // Node calls back at the abort, while git still runs.
                    whenEnded(child, () => {
                        reject(new GitError("Git was stopped.", undefined));
                    });
                } else {
                    // Killed with no code of its own: at the limit (too much output has a code).
                    const late = error.killed === true && error.code == null;

                    reject(
                        new GitError(
                            late
                                ? `Git took longer than ${span(timeoutMs)} ${purpose === undefined ? `for ${nameOf(args)}` : `to ${purpose}`}.`
                                : withoutProgress(stderr) ||
                                      // Node's own message repeats what git printed after its first line.
                                      error.message.split("\n", 1)[0]!,
                            code,
                        ),
                    );
                }
            },
        );

        if (input !== undefined) {
            child.stdin?.on("error", () => {});
            child.stdin?.end(input);
        }
    });
}
