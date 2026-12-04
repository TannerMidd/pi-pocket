/**
 * CLI auth, origin-policy, and interactive/piped stdin prompt helpers extracted from `main.ts`
 * (findings 9, 11, 34, 45).
 */
import { userInfo } from "node:os";
import { PocketClient, redeemInvite, tokenOfLoginLink } from "./client.ts";
import { allowInsecureHttpForOrigin, credentialsFile, saveToken } from "./credentials.ts";
import { sanitizeLine } from "./sanitize.ts";

/** Redact any accidental credential tokens or query strings from diagnostic text and strip terminal escapes. */
export function safeDiagnostic(message: string): string {
    return sanitizeLine(message)
        .replace(/([?&]token=)[^&\s]+/gi, "$1<redacted>")
        .replace(/(Bearer\s+)\S+/gi, "$1<redacted>");
}

export function failCli(message: string): never {
    process.stderr.write(`pocket-tui: ${safeDiagnostic(message)}\n`);
    process.exit(1);
}

/** Whether `hostname` is a loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, or `::1`). */
export function isLoopbackHost(hostname: string): boolean {
    const lower = hostname.toLowerCase();

    if (
        lower === "localhost" ||
        lower.endsWith(".localhost") ||
        lower === "::1" ||
        lower === "[::1]"
    ) {
        return true;
    }

    const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);

    return v4 !== null && Number(v4[1]) <= 255 && Number(v4[2]) <= 255 && Number(v4[3]) <= 255;
}

/**
 * Parse and validate a server address without ever echoing raw argv input in errors.
 * Requires HTTPS for non-loopback hosts unless `allowInsecureHttp` is true.
 */
export function serverUrl(
    text: string,
    options: { allowInsecureHttp?: boolean; allowAnyHttp?: boolean } = {},
): string {
    let url: URL;

    try {
        url = new URL(text);
    } catch {
        failCli(
            "Invalid server address. Give an https:// or loopback http:// URL (e.g. http://127.0.0.1:8080).",
        );
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        failCli("Server address must use https:// or http://.");
    }

    if (
        url.protocol === "http:" &&
        options.allowAnyHttp !== true &&
        options.allowInsecureHttp !== true &&
        !isLoopbackHost(url.hostname)
    ) {
        failCli(
            `Refusing plain http:// for non-loopback host (${url.host}). Use https://, or pass --allow-insecure-http (or PI_POCKET_ALLOW_INSECURE_HTTP=1) on a trusted private network.`,
        );
    }

    return url.origin;
}

/** Whether a positional argument looks like it carries a reusable sign-in token or credentials. */
export function carriesCredentials(raw: string): boolean {
    if (/[?&#]token=/i.test(raw)) {
        return true;
    }

    try {
        const parsed = new URL(raw);

        return (
            tokenOfLoginLink(parsed) !== undefined ||
            parsed.searchParams.has("token") ||
            parsed.username !== "" ||
            parsed.password !== ""
        );
    } catch {
        return false;
    }
}

/**
 * Single buffered line reader for non-TTY stdin (finding 34): preserves bytes after the first newline across
 * multiple prompts (e.g. invite URL followed by name) without leaking listeners.
 */
export class NonTtyLineReader {
    readonly #input: NodeJS.ReadableStream;
    readonly #lines: string[] = [];
    readonly #waiters: ((line: string) => void)[] = [];
    #buf = "";
    #ended = false;
    #started = false;

    constructor(input: NodeJS.ReadableStream) {
        this.#input = input;
    }

    #ensureStarted(): void {
        if (this.#started) {
            return;
        }

        this.#started = true;
        this.#input.setEncoding("utf8");
        this.#input.on("data", (chunk: string) => {
            this.#buf += chunk;
            const parts = this.#buf.split(/\r?\n/);

            this.#buf = parts.pop() ?? "";

            for (const part of parts) {
                const waiter = this.#waiters.shift();

                if (waiter !== undefined) {
                    waiter(part.trim());
                } else {
                    this.#lines.push(part.trim());
                }
            }
        });
        this.#input.on("end", () => {
            this.#ended = true;

            if (this.#buf !== "") {
                const rem = this.#buf.trim();

                this.#buf = "";
                const waiter = this.#waiters.shift();

                if (waiter !== undefined) {
                    waiter(rem);
                } else {
                    this.#lines.push(rem);
                }
            }

            while (this.#waiters.length > 0) {
                this.#waiters.shift()!("");
            }
        });
        this.#input.resume();
    }

    nextLine(): Promise<string> {
        this.#ensureStarted();

        if (this.#lines.length > 0) {
            return Promise.resolve(this.#lines.shift()!);
        }

        if (this.#ended) {
            return Promise.resolve("");
        }

        return new Promise((resolve) => {
            this.#waiters.push(resolve);
        });
    }
}

let sharedNonTtyReader: NonTtyLineReader | undefined;

/** Read one line from the terminal. With `hidden`, what is typed does not show: a link or a token is a secret. */
function ask(question: string, hidden: boolean): Promise<string> {
    const input = process.stdin;

    process.stderr.write(question);

    if (!input.isTTY) {
        sharedNonTtyReader ??= new NonTtyLineReader(input);

        return sharedNonTtyReader.nextLine();
    }

    return new Promise((resolve) => {
        let text = "";

        input.setRawMode(true);
        input.setEncoding("utf8");
        input.resume();

        const done = (value: string | undefined) => {
            input.off("data", hear);
            input.setRawMode(false);
            input.pause();
            process.stderr.write("\n");

            if (value === undefined) {
                process.exit(130);
            }

            resolve(value.trim());
        };

        const hear = (chunk: string) => {
            for (const char of chunk) {
                if (char === "\r" || char === "\n") {
                    done(text);

                    return;
                }

                if (char === "\u0003") {
                    done(undefined);

                    return;
                }

                if (char === "\u007f" || char === "\b") {
                    if (text !== "") {
                        text = text.slice(0, -1);

                        if (!hidden) {
                            process.stderr.write("\b \b");
                        }
                    }

                    continue;
                }

                if (char >= " ") {
                    text += char;

                    if (!hidden) {
                        process.stderr.write(char);
                    }
                }
            }
        };

        input.on("data", hear);
    });
}

/** Sign in: from an invite link, a sign-in link, or an address and a token typed with nothing shown. */
export async function runLogin(
    given: string | undefined,
    allowInsecureHttp: boolean,
): Promise<void> {
    if (given !== undefined && carriesCredentials(given)) {
        failCli(
            "Do not pass a sign-in link or token on the command line (it can stay in shell history). Run `pocket-tui login` and paste it at the hidden prompt.",
        );
    }

    const text =
        given ??
        (await ask(
            "Paste an invite link, or the sign-in link Pi Pocket printed (nothing shows as you type): ",
            true,
        ));

    if (text === "") {
        failCli("No link given.");
    }

    let link: URL;

    try {
        link = new URL(text);
    } catch {
        failCli("That is not a valid link.");
    }

    const base = serverUrl(link.origin, { allowInsecureHttp });
    let token = tokenOfLoginLink(link);

    if (token === undefined && /^\/join\//.test(link.pathname)) {
        const name =
            (await ask(`Your name on ${base} (Enter: ${userInfo().username}): `, false)) ||
            userInfo().username;

        try {
            token = await redeemInvite(link, name);
        } catch (error) {
            failCli((error as Error).message);
        }
    }

    token ??= await ask(`Token for ${base} (nothing shows as you type): `, true);

    if (token === "") {
        failCli("No token given.");
    }

    const client = new PocketClient(base, token);
    let me: { user?: { name: string; role: string } };

    try {
        me = await client.api("me");
    } catch (error) {
        failCli(`${base} refused the sign-in: ${(error as Error).message}`);
    }

    saveToken(base, token);

    // Finding 45: persist explicit --allow-insecure-http consent strictly for this non-loopback origin
    // in the non-secret profile so Rex can resume this saved login safely in a fresh shell.
    if (allowInsecureHttp && base.startsWith("http://") && !isLoopbackHost(link.hostname)) {
        allowInsecureHttpForOrigin(base);
    }

    const displayName = sanitizeLine(me.user?.name ?? "?");
    const displayRole = sanitizeLine(me.user?.role ?? "?");

    process.stderr.write(
        `Signed in to ${base} as ${displayName} (${displayRole}). Saved in ${credentialsFile()}.\n`,
    );
}
