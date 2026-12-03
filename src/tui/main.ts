/**
 * pocket-tui: a terminal client for a Pi Pocket server, beside the web app. `bin/pocket-tui.js` runs it.
 *
 *   pocket-tui [--url URL] [--session ID]   open the session picker, or one session
 *   pocket-tui login [URL or invite link]   sign in, and save the token (mode 600)
 *   pocket-tui logout [--url URL]           forget the saved token
 *
 * The server is `--url`, else `PI_POCKET_URL`, else the one of the last login. The token is `PI_POCKET_TOKEN`, else
 * the one saved for that server. The token is never printed, and never read from the command line.
 */
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PocketClient, redeemInvite, tokenOfLoginLink } from "./client.ts";
import { credentialsFile, forgetToken, lastServer, savedToken, saveToken } from "./credentials.ts";
import { Live } from "./live.ts";
import { resumeArgv, takeResumeToken } from "./rex.ts";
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
  pocket-tui [--url URL] [--session ID] [--mouse | --no-mouse]
  pocket-tui login [URL | INVITE-LINK]    Sign in to a server and save the sign-in.
  pocket-tui logout [--url URL]           Forget the saved sign-in.

The server is --url, else PI_POCKET_URL, else the server of the last login.
The token is PI_POCKET_TOKEN, else the one that login saved (${credentialsFile()}).

Mouse wheel scrolling is off by default so native text selection works in Rex
(desktop and iPhone). Pass --mouse or set POCKET_TUI_MOUSE=1 to enable it.

In a session: Enter sends, Shift/Alt+Enter or Ctrl+J adds a line, Esc stops Pi,
Ctrl+L picks model/thinking, Ctrl+N starts a session, Ctrl+O opens the picker,
? or F1 opens help, Ctrl+C clears or quits.`;

/** This program's script, as a real path: the resume command runs it again. */
const SCRIPT = realpathSync(fileURLToPath(new URL("../../bin/pocket-tui.js", import.meta.url)));

function fail(message: string): never {
    process.stderr.write(`pocket-tui: ${message}\n`);
    process.exit(1);
}

/** A server address as a base URL, or a failure that says why it is not one. */
function serverUrl(text: string): string {
    let url: URL;

    try {
        url = new URL(text);
    } catch {
        fail(`${text} is not an address. Give one such as http://127.0.0.1:8080`);
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        fail(`${text} is not an http or https address.`);
    }

    return url.origin;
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
async function login(given: string | undefined): Promise<void> {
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
        fail("That is not a link.");
    }

    const base = serverUrl(link.origin);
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
    process.stderr.write(
        `Signed in to ${base} as ${me.user?.name ?? "?"} (${me.user?.role ?? "?"}). Saved in ${credentialsFile()}.\n`,
    );
}

async function run(
    url: string | undefined,
    session: number | undefined,
    mouse: boolean,
): Promise<void> {
    const base = serverUrl(
        url ??
            process.env.PI_POCKET_URL ??
            lastServer() ??
            fail("No server: give --url, or run pocket-tui login."),
    );
    const token = process.env.PI_POCKET_TOKEN || savedToken(base);

    if (token === undefined || token === "") {
        fail(`No sign-in for ${base}: run pocket-tui login, or set PI_POCKET_TOKEN.`);
    }

    // Taken out of the environment at once: nothing this program starts (a browser) gets it.
    const resumeToken = takeResumeToken();
    const write = (bytes: string) => process.stdout.write(bytes);
    const status = new StatusOutput(write, await detectStatusSupport());

    // pocket-tui reports the status itself: Pi's terminal library must not ask the terminal again, or report.
    process.env.PI_PROGRAM_STATUS = "0";
    const resume = new ResumeOutput(write, resumeToken);
    const title = new TitleOutput(write);
    const live = new Live(new PocketClient(base, token));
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
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            url: { type: "string" },
            session: { type: "string", short: "s" },
            mouse: { type: "boolean" },
            "no-mouse": { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });

    if (values.help === true) {
        process.stdout.write(`${HELP}\n`);

        return;
    }

    const [command, argument, ...rest] = positionals;

    if (rest.length > 0) {
        fail(`Too many arguments. See pocket-tui --help.`);
    }

    if (command === "login") {
        return login(argument);
    }

    if (command === "logout") {
        const base = serverUrl(
            values.url ??
                argument ??
                process.env.PI_POCKET_URL ??
                lastServer() ??
                fail("No server to forget."),
        );

        process.stderr.write(
            forgetToken(base)
                ? `Forgot the sign-in for ${base}.\n`
                : `No sign-in saved for ${base}.\n`,
        );

        return;
    }

    if (command !== undefined) {
        fail(`Unknown command ${command}. See pocket-tui --help.`);
    }

    let session: number | undefined;

    if (values.session !== undefined) {
        session = Number(values.session.replace(/^#/, ""));

        if (!Number.isSafeInteger(session) || session <= 0) {
            fail(`${values.session} is not a session number.`);
        }
    }

    const envMouse = process.env.POCKET_TUI_MOUSE;
    const mouse =
        values["no-mouse"] === true
            ? false
            : values.mouse === true
              ? true
              : envMouse === "1" || envMouse === "true";

    await run(values.url, session, mouse);
}

await main().catch((error: unknown) => fail((error as Error).message));
