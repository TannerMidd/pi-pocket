/**
 * Stage A of a machine build, for a git source: an HTTPS repository pinned to one 40-character commit. Git runs with no
 * hooks, no system or global config, no credentials, no symlinks, no submodules, and no LFS filters. The repository's
 * host must resolve to public addresses only (no loopback, private, or link-local: SSRF), and git connects to exactly
 * the addresses checked (`http.curloptResolve`). The commit's files are read from git's objects as data
 * (`ls-tree` + `cat-file`), never checked out: a link or a submodule is refused.
 */
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "./errors.ts";
import { ARCHIVE_LIMITS, type ArchiveFiles } from "./dep-archive.ts";
import { canonicalJson, sha256, sha512Integrity } from "./dep-lockfile.ts";

const bad = (message: string) => new HttpError(400, message);
const SHA = /^[a-f0-9]{40}$/;
const REF = /^(?:HEAD|[A-Za-z0-9][A-Za-z0-9._/-]{0,199})$/;

/** How long one git command may take, and how large its fetched objects may grow. */
export const GIT_LIMITS = { commandMs: 120_000, objects: 256 * 1024 * 1024 } as const;

/** Addresses a repository host must not resolve to. */
const blocked = new BlockList();

for (const [address, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
] as const) {
    blocked.addSubnet(address, prefix, "ipv4");
}

for (const [address, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["64:ff9b::", 96],
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
] as const) {
    blocked.addSubnet(address, prefix, "ipv6");
}

/** Whether `address` is public (not loopback, private, link-local, reserved, or multicast). */
export function publicAddress(address: string): boolean {
    const family = isIP(address);
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];

    if (mapped !== undefined) {
        return publicAddress(mapped);
    }

    return family !== 0 && !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** How tests reach a local repository instead of the network. Never set by the app. */
export interface GitTransport {
    /** More `-c` settings, such as `url.<local>.insteadOf=<https url>`. */
    readonly config?: readonly string[];
    /** Transports git may use (`GIT_ALLOW_PROTOCOL`); default `https`. */
    readonly protocols?: string;
    /** Name lookup; default DNS. */
    readonly lookup?: (host: string) => Promise<string[]>;
    /** A local bare repository that stands in for the HTTPS one: no name lookup, no network. */
    readonly local?: string;
}

/** The transport that reads `url` from the local bare repository `folder` (tests only). */
export function localTransport(url: string, folder: string): GitTransport {
    return {
        config: [`url.file://${folder}.insteadOf=${url}`, "protocol.file.allow=always"],
        protocols: "file",
        local: folder,
    };
}

/** `git+https://host/path[.git][#ref]`, checked: HTTPS only, no credentials, no port but 443. */
export function gitSpec(input: string): { url: string; ref: string } {
    const match = /^git\+(https:\/\/[^#\s]+)(?:#([^\s]+))?$/.exec(input);
    let url: URL | undefined;

    try {
        url = match ? new URL(match[1]!) : undefined;
    } catch {
        url = undefined;
    }

    if (
        url === undefined ||
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        (url.port !== "" && url.port !== "443") ||
        url.search !== "" ||
        url.hostname === "" ||
        input.length > 500
    ) {
        throw bad("Give a git source as git+https://host/owner/repo.git#ref, with no credentials.");
    }

    const ref = match![2] ?? "HEAD";

    if (!SHA.test(ref) && (!REF.test(ref) || ref.includes("..") || ref.includes("//"))) {
        throw bad(`${ref} is not a branch, tag, or 40-character commit.`);
    }

    return { url: `https://${url.hostname}${url.pathname}`, ref };
}

/** The public addresses of the repository's host, or a refusal (SSRF). */
async function checkHost(url: string, transport?: GitTransport): Promise<string[]> {
    const { hostname } = new URL(url);
    const host = hostname.replace(/^\[|\]$/g, "");
    let addresses: string[];

    try {
        addresses =
            isIP(host) !== 0
                ? [host]
                : transport?.lookup !== undefined
                  ? await transport.lookup(host)
                  : (await lookup(host, { all: true, verbatim: true })).map((each) => each.address);
    } catch {
        throw new HttpError(502, `Could not find the git host ${host}.`);
    }

    if (addresses.length === 0 || !addresses.every(publicAddress)) {
        throw bad(
            `The git host ${host} is not a public address. Pi Pocket refuses private networks.`,
        );
    }

    return addresses;
}

/** Run git, hardened, and return its output (`limit` bytes at most). Exported for tests. */
export function git(
    args: readonly string[],
    options: {
        home: string;
        pinned: readonly string[];
        transport?: GitTransport;
        input?: string;
        limit: number;
        signal?: AbortSignal;
        watch?: string;
    },
): Promise<Buffer> {
    const settings = [
        "core.hooksPath=/dev/null",
        "core.symlinks=false",
        "core.fsmonitor=false",
        "core.askPass=",
        "credential.helper=",
        "protocol.file.allow=never",
        "protocol.ext.allow=never",
        "filter.lfs.smudge=",
        "filter.lfs.process=",
        "filter.lfs.required=false",
        "http.followRedirects=false",
        "submodule.recurse=false",
        "fetch.recurseSubmodules=false",
        "transfer.fsckObjects=true",
        "http.lowSpeedLimit=1000",
        "http.lowSpeedTime=30",
        ...options.pinned,
        ...(options.transport?.config ?? []),
    ];
    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: options.home,
        LANG: "C",
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_ALLOW_PROTOCOL: options.transport?.protocols ?? "https",
        GIT_PROTOCOL_FROM_USER: "0",
        GIT_LFS_SKIP_SMUDGE: "1",
        ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
    };

    return new Promise((resolve, reject) => {
        const child = spawn("git", [...settings.flatMap((each) => ["-c", each]), ...args], {
            env,
            cwd: options.home,
            stdio: ["pipe", "pipe", "pipe"],
            signal: options.signal,
        });
        const out: Buffer[] = [];
        let size = 0;
        let error = "";
        let failure: HttpError | undefined;

        const stop = (why: HttpError) => {
            failure ??= why;
            child.kill("SIGKILL");
        };

        const timer = setTimeout(
            () => stop(new HttpError(502, "git took too long.")),
            GIT_LIMITS.commandMs,
        );
        const watcher =
            options.watch === undefined
                ? undefined
                : setInterval(() => {
                      if (folderSize(options.watch!) > GIT_LIMITS.objects) {
                          stop(bad(`The repository is larger than ${GIT_LIMITS.objects} bytes.`));
                      }
                  }, 500);

        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;

            if (size > options.limit) {
                stop(bad(`git output is larger than ${options.limit} bytes.`));

                return;
            }

            out.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            error = (error + chunk.toString("utf8")).slice(-2000);
        });
        child.on("error", (cause) => {
            clearTimeout(timer);
            clearInterval(watcher);
            reject(failure ?? new HttpError(502, `Could not run git: ${cause.message}`));
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            clearInterval(watcher);

            if (failure !== undefined) {
                reject(failure);
            } else if (code !== 0) {
                const line = error.trim().split("\n").at(-1) ?? "";

                reject(new HttpError(502, `git failed: ${line.slice(0, 300)}`));
            } else {
                resolve(Buffer.concat(out));
            }
        });
        // git may exit, or close its input, before it reads all of it (a refusal, or a command that reads none). The
        // exit code and stderr then say what happened: a broken pipe alone is no failure.
        child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
            if (cause.code !== "EPIPE" && cause.code !== "ECONNRESET" && cause.code !== "EOF") {
                failure ??= new HttpError(502, `Could not write to git: ${cause.message}`);
            }
        });
        child.stdin.end(options.input ?? "");
    });
}

function folderSize(folder: string): number {
    let total = 0;

    try {
        for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
            if (entry.isFile()) {
                total += statSync(join(entry.parentPath, entry.name)).size;
            }
        }
    } catch {
        // A file that went away meanwhile: count the rest.
    }

    return total;
}

/** The `-c http.curloptResolve=…` pins of `url` to the checked addresses. */
function pins(url: string, addresses: readonly string[]): string[] {
    const { hostname } = new URL(url);

    if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) {
        return [];
    }

    return [
        `http.curloptResolve=${hostname}:443:${addresses
            .map((each) => (isIP(each) === 6 ? `[${each}]` : each))
            .join(",")}`,
    ];
}

/** A git source, read: its exact commit and files. */
export interface GitSource {
    readonly url: string;
    readonly commitSha: string;
    readonly files: ArchiveFiles;
    /** SHA-256 of the sorted `[path, sha256]` list of its files. */
    readonly treeSha256: string;
    /** SHA-512 of the same list, as an npm-style integrity (the npm receipt needs one). */
    readonly integrity: string;
}

/** The digests of a file tree, as a git source pins them. */
export function treeDigests(files: ReadonlyMap<string, Uint8Array>): {
    treeSha256: string;
    integrity: string;
} {
    const listing = canonicalJson(
        [...files]
            .map(([path, bytes]) => [path, sha256(bytes)])
            .sort(([a], [b]) => (a! < b! ? -1 : 1)),
    );

    return { treeSha256: sha256(listing), integrity: sha512Integrity(Buffer.from(listing)) };
}

/**
 * Resolve `ref` to its commit and read that commit's files. With `expected`, the commit must be that one (Stage B
 * again after a restart, or a pinned SHA).
 */
export async function fetchGitSource(
    spec: { url: string; ref: string },
    options: { transport?: GitTransport; signal?: AbortSignal; expected?: string } = {},
): Promise<GitSource> {
    const { url, ref } = spec;
    const { transport, signal } = options;
    const addresses = transport?.local === undefined ? await checkHost(url, transport) : [];
    const pinned = pins(url, addresses);
    const home = mkdtempSync(join(tmpdir(), "pocket-git-"));

    try {
        const run = (args: readonly string[], limit = 1024 * 1024, extra = {}) =>
            git(args, { home, pinned, transport, limit, signal, ...extra });
        let commit = SHA.test(ref) ? ref : undefined;

        if (commit === undefined) {
            const listed = (await run(["ls-remote", "--", url, ref, `refs/tags/${ref}^{}`]))
                .toString("utf8")
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => line.split("\t") as [string, string]);
            const find = (name: string) => listed.find(([, each]) => each === name)?.[0];

            commit =
                ref === "HEAD"
                    ? find("HEAD")
                    : (find(`refs/heads/${ref}`) ??
                      find(`refs/tags/${ref}^{}`) ??
                      find(`refs/tags/${ref}`));

            if (commit === undefined || !SHA.test(commit)) {
                throw bad(`The repository has no branch or tag ${ref}.`);
            }
        }

        if (options.expected !== undefined && options.expected !== commit) {
            throw new HttpError(
                409,
                `${ref} now points to ${commit}, not the approved ${options.expected}. Review a new preview.`,
            );
        }

        const repo = join(home, "repo.git");

        // No template: no sample hooks, nothing from the machine's git setup.
        await run(["init", "--bare", "--quiet", "--template=", repo]);
        await run(
            [
                "-C",
                repo,
                "fetch",
                "--quiet",
                "--depth=1",
                "--no-tags",
                "--no-recurse-submodules",
                "--",
                url,
                // A name, not its commit: not every server lets a client ask for a commit by its SHA.
                ref,
            ],
            1024 * 1024,
            { watch: repo },
        );

        const fetched = (await run(["-C", repo, "rev-parse", "--verify", "FETCH_HEAD^{commit}"]))
            .toString("utf8")
            .trim();

        if (fetched !== commit) {
            throw new HttpError(409, `The repository sent ${fetched}, not ${commit}.`);
        }

        const listing = await run(
            ["-C", repo, "ls-tree", "-r", "-l", "-z", "--full-tree", commit],
            16 * 1024 * 1024,
        );
        const blobs: { path: string; oid: string; size: number }[] = [];
        let total = 0;

        for (const entry of listing.toString("utf8").split("\0").filter(Boolean)) {
            const match = /^(\d{6}) (\w+) ([a-f0-9]{40,64}) +(-|\d+)\t(.+)$/s.exec(entry);

            if (match === null) {
                throw new HttpError(502, "git listed a damaged tree.");
            }

            const [, mode, type, oid, size, path] = match as unknown as string[];

            if (mode === "120000") {
                throw bad(`${path} is a symbolic link. Links are not followed.`);
            }

            if (mode === "160000" || type !== "blob") {
                throw bad(`${path} is a submodule. Submodules are not fetched.`);
            }

            if (mode !== "100644" && mode !== "100755") {
                throw bad(`${path} is not a regular file.`);
            }

            if (
                path!.split("/").some((part) => part === "" || part === "." || part === "..") ||
                path!.length > 1024
            ) {
                throw bad(`The repository has an unsafe path ${JSON.stringify(path)}.`);
            }

            total += Number(size);
            blobs.push({ path: path!, oid: oid!, size: Number(size) });
        }

        if (blobs.length > ARCHIVE_LIMITS.files) {
            throw bad(`The commit has more than ${ARCHIVE_LIMITS.files} files.`);
        }

        if (total > ARCHIVE_LIMITS.expanded) {
            throw bad(`The commit's files are larger than ${ARCHIVE_LIMITS.expanded} bytes.`);
        }

        const contents = await run(
            ["-C", repo, "cat-file", "--batch"],
            total + blobs.length * 128 + 1024,
            { input: blobs.map((each) => each.oid).join("\n") + "\n" },
        );
        const files: ArchiveFiles = new Map();
        const folded = new Set<string>();
        let at = 0;

        for (const blob of blobs) {
            const end = contents.indexOf(0x0a, at);
            const header = contents.toString("utf8", at, end).split(" ");

            if (header[0] !== blob.oid || header[1] !== "blob" || Number(header[2]) !== blob.size) {
                throw new HttpError(502, "git returned other objects than it listed.");
            }

            const key = blob.path.toLowerCase();

            if (folded.has(key)) {
                throw bad(`The commit has two paths that differ by case only: ${blob.path}.`);
            }

            folded.add(key);
            files.set(blob.path, Buffer.from(contents.subarray(end + 1, end + 1 + blob.size)));
            at = end + 1 + blob.size + 1;
        }

        return { url, commitSha: commit, files, ...treeDigests(files) };
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}
