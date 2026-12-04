/**
 * pocket-tui: a terminal client for a Pi Pocket server, beside the web app. `bin/pocket-tui.js` runs it.
 *
 *   pocket-tui [--url URL] [--session ID] [--allow-insecure-http]   open the session picker, or one session
 *   pocket-tui login [URL or invite link]                           sign in, and save the token (mode 600)
 *   pocket-tui logout [--url URL]                                   forget the saved token
 *
 * The server is `--url`, else `PI_POCKET_URL`, else the one of the last login. The token is `PI_POCKET_TOKEN` (bound
 * to `PI_POCKET_URL`), else the one saved for that server. The token is never printed, never passed to child
 * processes, and never read from the command line.
 */
// Capture and delete `PI_POCKET_TOKEN` and `OSC7577_TOKEN` from `process.env` BEFORE importing any other dependency.
import { bootstrapSecrets } from "./bootstrap-env.ts";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PocketClient, redeemInvite, tokenOfLoginLink } from "./client.ts";
import { credentialsFile, forgetToken, lastServer, savedToken, saveToken } from "./credentials.ts";
import { Live } from "./live.ts";
import { resumeArgv } from "./rex.ts";
import { sanitizeLine } from "./sanitize.ts";
import { Screen } from "./screen.ts";
import {
    detectStatusSupport,
    onPath,
    ResumeOutput,
    StatusOutput,
    TitleOutput,
} from "./terminal.ts";

const HELP = `pocket-tui: Pi Pocket in a terminal.

Usage:
  pocket-tui [--url URL] [--session ID] [--mouse | --no-mouse] [--allow-insecure-http]
  pocket-tui login [URL | INVITE-LINK] [--allow-insecure-http]
                                          Sign in to a server and save the sign-in.
  pocket-tui logout [--url URL]           Forget the saved sign-in.

The server is --url, else PI_POCKET_URL, else the server of the last login.
The token is PI_POCKET_TOKEN (bound to PI_POCKET_URL), else the one that login saved (${credentialsFile()}).

HTTPS is required for non-loopback servers by default. Pass --allow-insecure-http (or set
PI_POCKET_ALLOW_INSECURE_HTTP=1) only on a trusted private network or tunnel.

Mouse wheel scrolling is off by default so native text selection works in Rex
(desktop and iPhone). Pass --mouse or set POCKET_TUI_MOUSE=1 to enable it.

In a session: Enter sends, Shift/Alt+Enter or Ctrl+J adds a line, Esc stops Pi,
Ctrl+L picks model/thinking, Ctrl+N starts a session, Ctrl+O opens the picker,
? or F1 opens help, Ctrl+C clears or quits.`;

/** This program's script, as a real path: the resume command runs it again. */
const SCRIPT = realpathSync(fileURLToPath(new URL("../../bin/pocket-tui.js", import.meta.url)));

/** Redact any accidental credential tokens or query strings from diagnostic text and strip terminal escapes. */
function safeDiagnostic(message: string): string {
    return sanitizeLine(message)
        .replace(/([?&]token=)[^&\s]+/gi, "$1<redacted>")
        .replace(/(Bearer\s+)\S+/gi, "$1<redacted>");
}

function fail(message: string): never {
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
function serverUrl(
    text: string,
    options: { allowInsecureHttp?: boolean; allowAnyHttp?: boolean } = {},
): string {
    let url: URL;

    try {
        url = new URL(text);
    } catch {
        fail(
            "Invalid server address. Give an https:// or loopback http:// URL (e.g. http://127.0.0.1:8080).",
        );
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        fail("Server address must use https:// or http://.");
    }

    if (
        url.protocol === "http:" &&
        options.allowAnyHttp !== true &&
        options.allowInsecureHttp !== true &&
        !isLoopbackHost(url.hostname)
    ) {
        fail(
            `Refusing plain http:// for non-loopback host (${url.host}). Use https://, or pass --allow-insecure-http (or PI_POCKET_ALLOW_INSECURE_HTTP=1) on a trusted private network.`,
        );
    }

    return url.origin;
}

/** Whether a positional argument looks like it carries a reusable sign-in token or credentials. */
function carriesCredentials(raw: string): boolean {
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

/** Read one line from the terminal. With `hidden`, what is typed does not show: a link or a token is a secret. */
function ask(question: string, hidden: boolean): Promise<string> {
    const input = process.stdin;

    process.stderr.write(question);

    if (!input.isTTY) {
        return new Promise((resolve) => {
            let text = "";

            input.setEncoding("utf8");
            input.on("data", (chunk: string) => {
                text += chunk;

                if (text.includes("\n")) {
                    input.pause();
                    resolve(text.split("\n")[0]!.trim());
                }
            });
            input.on("end", () => resolve(text.trim()));
        });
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
async function login(given: string | undefined, allowInsecureHttp: boolean): Promise<void> {
    if (given !== undefined && carriesCredentials(given)) {
        fail(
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
        fail("No link given.");
    }

    let link: URL;

    try {
        link = new URL(text);
    } catch {
        fail("That is not a valid link.");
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
            fail((error as Error).message);
        }
    }

    token ??= await ask(`Token for ${base} (nothing shows as you type): `, true);

    if (token === "") {
        fail("No token given.");
    }

    const client = new PocketClient(base, token);
    let me: { user?: { name: string; role: string } };

    try {
        me = await client.api("me");
    } catch (error) {
        fail(`${base} refused the sign-in: ${(error as Error).message}`);
    }

    saveToken(base, token);
    const displayName = sanitizeLine(me.user?.name ?? "?");
    const displayRole = sanitizeLine(me.user?.role ?? "?");

    process.stderr.write(
        `Signed in to ${base} as ${displayName} (${displayRole}). Saved in ${credentialsFile()}.\n`,
    );
}

async function run(
    url: string | undefined,
    session: number | undefined,
    mouse: boolean,
    allowInsecureHttp: boolean,
): Promise<void> {
    const envUrlRaw = bootstrapSecrets.pocketUrl;
    const envToken = bootstrapSecrets.pocketToken;
    const base = serverUrl(
        url ?? envUrlRaw ?? lastServer() ?? fail("No server: give --url, or run pocket-tui login."),
        { allowInsecureHttp },
    );

    let token: string | undefined;

    if (envToken !== undefined) {
        // Bind PI_POCKET_TOKEN strictly to PI_POCKET_URL so a shell token never leaks to another --url.
        if (envUrlRaw === undefined) {
            fail(
                "PI_POCKET_TOKEN requires PI_POCKET_URL to bind the token to its intended server. Set PI_POCKET_URL or unset PI_POCKET_TOKEN.",
            );
        }

        const boundOrigin = serverUrl(envUrlRaw, { allowInsecureHttp });

        if (boundOrigin !== base) {
            fail(
                `PI_POCKET_TOKEN is bound to ${boundOrigin}, which does not match --url (${base}). Unset PI_POCKET_TOKEN or use the matching server.`,
            );
        }

        token = envToken;
    } else {
        token = savedToken(base);
    }

    if (token === undefined || token === "") {
        fail(
            `No sign-in for ${base}: run pocket-tui login, or set PI_POCKET_URL and PI_POCKET_TOKEN.`,
        );
    }

    const resumeToken = bootstrapSecrets.resumeToken;
    const write = (bytes: string) => process.stdout.write(bytes);
    const status = new StatusOutput(write, await detectStatusSupport());

    // pocket-tui reports the status itself: Pi's terminal library must not ask the terminal again, or report.
    process.env.PI_PROGRAM_STATUS = "0";
    const resume = new ResumeOutput(write, resumeToken);
    const title = new TitleOutput(write);
    const client = new PocketClient(base, token, {
        ...(envToken !== undefined ? {} : { loadToken: () => savedToken(base) }),
    });
    const live = new Live(client);
    const found = onPath("pocket-tui");
    let quitting = false;

    const screen = new Screen({
        live,
        status,
        resume,
        title,
        mouse,
        resumeCommand: (id) => ({
            argv: resumeArgv({
                onPath: found,
                script: SCRIPT,
                node: process.execPath,
                url: base,
                session: id,
            }),
        }),
        // The person quits: the terminal must not bring pocket-tui back, and the status record goes.
        quit: () => {
            if (quitting) {
                return;
            }

            quitting = true;
            screen.stop();
            title.clear();
            resume.clear();
            status.clear();
            process.exit(0);
        },
    });

    // The terminal ends (a closed pane, a restart): the resume record stays, which is what brings this back.
    for (const signal of ["SIGHUP", "SIGTERM"] as const) {
        process.on(signal, () => {
            screen.stop();
            process.exit(0);
        });
    }

    process.on("SIGCONT", () => screen.resumed());
    screen.start(session);
}

async function main(): Promise<void> {
    let parsed: ReturnType<typeof parseArgs>;

    try {
        parsed = parseArgs({
            allowPositionals: true,
            options: {
                url: { type: "string" },
                session: { type: "string", short: "s" },
                mouse: { type: "boolean" },
                "no-mouse": { type: "boolean" },
                "allow-insecure-http": { type: "boolean" },
                help: { type: "boolean", short: "h" },
            },
        });
    } catch {
        // Never echo arbitrary argv tokens (which may contain pasted credential links).
        fail("Invalid arguments. See pocket-tui --help.");
    }

    const values = parsed.values as {
        url?: string;
        session?: string;
        mouse?: boolean;
        "no-mouse"?: boolean;
        "allow-insecure-http"?: boolean;
        help?: boolean;
    };
    const positionals = parsed.positionals;

    if (values.help === true) {
        process.stdout.write(`${HELP}\n`);

        return;
    }

    const envAllowHttp = process.env.PI_POCKET_ALLOW_INSECURE_HTTP;
    const allowInsecureHttp =
        values["allow-insecure-http"] === true || envAllowHttp === "1" || envAllowHttp === "true";

    const [command, argument, ...rest] = positionals;

    if (rest.length > 0) {
        fail("Too many arguments. See pocket-tui --help.");
    }

    if (command === "login") {
        return login(argument, allowInsecureHttp);
    }

    if (command === "logout") {
        const base = serverUrl(
            values.url ??
                argument ??
                bootstrapSecrets.pocketUrl ??
                lastServer() ??
                fail("No server to forget."),
            { allowAnyHttp: true },
        );

        process.stderr.write(
            forgetToken(base)
                ? `Forgot the sign-in for ${base}.\n`
                : `No sign-in saved for ${base}.\n`,
        );

        return;
    }

    if (command !== undefined) {
        // Never echo unknown positional commands (a user may have pasted a sign-in link as an argument).
        fail("Unknown command. See pocket-tui --help.");
    }

    let session: number | undefined;

    if (values.session !== undefined) {
        session = Number(values.session.replace(/^#/, ""));

        if (!Number.isSafeInteger(session) || session <= 0) {
            fail("Invalid --session value. Give a positive session number.");
        }
    }

    const envMouse = process.env.POCKET_TUI_MOUSE;
    const mouse =
        values["no-mouse"] === true
            ? false
            : values.mouse === true
              ? true
              : envMouse === "1" || envMouse === "true";

    await run(values.url, session, mouse, allowInsecureHttp);
}

await main().catch((error: unknown) => fail((error as Error).message));
