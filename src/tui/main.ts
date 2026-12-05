/**
 * pocket-tui: a terminal client for a Pi Pocket server, beside the web app. `bin/pocket-tui.js` runs it.
 *
 *   pocket-tui [--url URL] [--session ID] [--allow-insecure-http]   open the session picker, or one session
 *   pocket-tui login [URL or invite link]                           sign in, and save the token (mode 600)
 *   pocket-tui logout [--url URL]                                   forget the saved token
 */
// Capture and delete `PI_POCKET_TOKEN` and `OSC7577_TOKEN` from `process.env` BEFORE importing any other dependency.
import { bootstrapSecrets } from "./bootstrap-env.ts";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { failCli, isLoopbackHost, runLogin, serverUrl } from "./cli-auth.ts";
import { PocketClient } from "./client.ts";
import {
    allowInsecureHttpForOrigin,
    credentialsFile,
    forgetInsecureHttpForOrigin,
    forgetToken,
    isInsecureHttpAllowedForOrigin,
    lastServer,
    savedToken,
} from "./credentials.ts";
import { HerdrReporter } from "./herdr.ts";
import { parseKeyOverrides } from "./keys.ts";
import { Live } from "./live.ts";
import { resumeArgv } from "./rex.ts";
import type { ClipboardPolicy } from "./rex-bridge.ts";
import { Screen } from "./screen.ts";
import { onPath, probeStatusSupport, ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";

const HELP = `pocket-tui: Pi Pocket in a terminal.

Usage:
  pocket-tui [--url URL] [--session ID] [--mouse | --no-mouse] [--clipboard MODE] [--allow-insecure-http]
  pocket-tui login [URL | INVITE-LINK] [--allow-insecure-http]
                                          Sign in to a server and save the sign-in.
  pocket-tui logout [--url URL]           Forget the saved sign-in.

The server is --url, else PI_POCKET_URL, else the server of the last login.
The token is PI_POCKET_TOKEN (bound to PI_POCKET_URL), else the one that login saved (${credentialsFile()}).

HTTPS is required for non-loopback servers by default. Pass --allow-insecure-http (or set
PI_POCKET_ALLOW_INSECURE_HTTP=1) only on a trusted private network or tunnel.

The mouse is on by default: the wheel scrolls the transcript and a drag selects
text. Hold Shift while dragging for your terminal's own selection. Pass
--no-mouse or set POCKET_TUI_MOUSE=0 to turn it off.

Clipboard policy: --clipboard terminal|native|both|off (or POCKET_TUI_CLIPBOARD;
defaults to terminal over SSH and both locally).

In a session: Enter sends, Shift/Alt+Enter or Ctrl+J adds a line, Esc stops Pi,
Ctrl+L picks model/thinking, Ctrl+N starts a session, Ctrl+O opens the picker,
? or F1 opens help, Ctrl+C clears or quits.`;

/** This program's script, as a real path: the resume command runs it again. */
const SCRIPT = realpathSync(fileURLToPath(new URL("../../bin/pocket-tui.js", import.meta.url)));

async function run(
    url: string | undefined,
    session: number | undefined,
    mouse: boolean,
    mouseOverride: boolean | undefined,
    allowInsecureHttp: boolean,
    clipboardPolicy: ClipboardPolicy | undefined,
): Promise<void> {
    const envUrlRaw = bootstrapSecrets.pocketUrl;
    const envToken = bootstrapSecrets.pocketToken;
    const rawTarget =
        url ??
        envUrlRaw ??
        lastServer() ??
        failCli("No server: give --url, or run pocket-tui login.");
    // Honor explicit per-origin insecure-HTTP consent stored in the non-secret profile on resume,
    // without weakening HTTPS-by-default for any other origin.
    const originConsent = isInsecureHttpAllowedForOrigin(rawTarget);
    const effectiveAllowHttp = allowInsecureHttp || originConsent;
    const base = serverUrl(rawTarget, { allowInsecureHttp: effectiveAllowHttp });

    let token: string | undefined;
    let hasSavedProfile = false;

    if (envToken !== undefined) {
        if (envUrlRaw === undefined) {
            failCli(
                "PI_POCKET_TOKEN requires PI_POCKET_URL to bind the token to its intended server. Set PI_POCKET_URL or unset PI_POCKET_TOKEN.",
            );
        }

        const boundOrigin = serverUrl(envUrlRaw, { allowInsecureHttp: effectiveAllowHttp });

        if (boundOrigin !== base) {
            failCli(
                `PI_POCKET_TOKEN is bound to ${boundOrigin}, which does not match --url (${base}). Unset PI_POCKET_TOKEN or use the matching server.`,
            );
        }

        token = envToken;
        hasSavedProfile = savedToken(base) !== undefined;
    } else {
        token = savedToken(base);
        hasSavedProfile = token !== undefined && token !== "";
    }

    if (
        hasSavedProfile &&
        allowInsecureHttp &&
        !originConsent &&
        base.startsWith("http://") &&
        !isLoopbackHost(new URL(base).hostname)
    ) {
        allowInsecureHttpForOrigin(base);
    }

    if (token === undefined || token === "") {
        failCli(
            `No sign-in for ${base}: run pocket-tui login, or set PI_POCKET_URL and PI_POCKET_TOKEN.`,
        );
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        failCli("pocket-tui requires an interactive terminal (TTY).");
    }

    const resumeToken = hasSavedProfile ? bootstrapSecrets.resumeToken : undefined;
    const write = (bytes: string) => process.stdout.write(bytes);
    const probe = await probeStatusSupport();

    if (probe.interrupted) {
        process.exit(130);
    }

    const status = new StatusOutput(write, probe.supported);

    process.env.PI_PROGRAM_STATUS = "0";
    const resume = new ResumeOutput(write, resumeToken);
    const title = new TitleOutput(write);
    const herdr = new HerdrReporter();
    const client = new PocketClient(base, token, {
        ...(envToken !== undefined ? {} : { loadToken: () => savedToken(base) }),
    });
    const live = new Live(client);
    const found = onPath("pocket-tui");
    const keyOverrides = parseKeyOverrides(process.env.POCKET_TUI_KEYS);
    let quitting = false;

    const screen = new Screen({
        live,
        status,
        resume,
        title,
        herdr,
        mouse,
        ...(clipboardPolicy === undefined ? {} : { clipboardPolicy }),
        ...(Object.keys(keyOverrides).length === 0 ? {} : { keyOverrides }),
        resumeCommand: (id) => ({
            argv: buildResumeArgv({
                onPath: found,
                script: SCRIPT,
                node: process.execPath,
                url: base,
                session: id,
                mouseOverride,
                allowInsecureHttp,
                clipboardPolicy,
            }),
        }),
        quit: () => {
            if (quitting) {
                return;
            }

            quitting = true;
            screen.stop();
            title.clear();
            resume.clear();
            status.clear();
            void herdr.release().finally(() => {
                process.exit(0);
            });
        },
    });

    for (const signal of ["SIGHUP", "SIGTERM"] as const) {
        process.on(signal, () => {
            screen.stop();
            process.exit(0);
        });
    }

    process.on("SIGCONT", () => screen.resumed());
    screen.start(session);
    replayProbeLeftover(process.stdin, probe.leftover);
}

/**
 * Whether the mouse is captured: on unless `--no-mouse` or `POCKET_TUI_MOUSE=0` says otherwise, and a flag wins over
 * the environment. `mouseOverride` is the flag alone, for the resume command.
 */
export function mouseSetting(
    flags: { mouse?: boolean; "no-mouse"?: boolean },
    env: string | undefined,
): { mouse: boolean; mouseOverride: boolean | undefined } {
    const mouseOverride =
        flags["no-mouse"] === true ? false : flags.mouse === true ? true : undefined;
    const envOff = env === "0" || env === "false";

    return { mouse: mouseOverride ?? !envOff, mouseOverride };
}

/** Build the OSC 7577 resume argv for a saved profile (never serialize `--allow-insecure-http`). */
export function buildResumeArgv(
    options: Parameters<typeof resumeArgv>[0] & { allowInsecureHttp?: boolean | undefined },
): string[] {
    return resumeArgv(options);
}

/** Replay ordinary bytes typed during the startup status probe into `stdin`. */
export function replayProbeLeftover(
    stdin: { emit(event: "data", chunk: Buffer): boolean },
    leftover: string,
): boolean {
    if (leftover === "") {
        return false;
    }

    return stdin.emit("data", Buffer.from(leftover, "latin1"));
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
                clipboard: { type: "string" },
                "allow-insecure-http": { type: "boolean" },
                help: { type: "boolean", short: "h" },
            },
        });
    } catch {
        failCli("Invalid arguments. See pocket-tui --help.");
    }

    const values = parsed.values as {
        url?: string;
        session?: string;
        mouse?: boolean;
        "no-mouse"?: boolean;
        clipboard?: string;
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
        failCli("Too many arguments. See pocket-tui --help.");
    }

    if (command === "login") {
        return runLogin(argument, allowInsecureHttp);
    }

    if (command === "logout") {
        const base = serverUrl(
            values.url ??
                argument ??
                bootstrapSecrets.pocketUrl ??
                lastServer() ??
                failCli("No server to forget."),
            { allowAnyHttp: true },
        );
        const forgot = forgetToken(base);

        forgetInsecureHttpForOrigin(base);
        process.stderr.write(
            forgot ? `Forgot the sign-in for ${base}.\n` : `No sign-in saved for ${base}.\n`,
        );

        return;
    }

    if (command !== undefined) {
        failCli("Unknown command. See pocket-tui --help.");
    }

    let session: number | undefined;

    if (values.session !== undefined) {
        session = Number(values.session.replace(/^#/, ""));

        if (!Number.isSafeInteger(session) || session <= 0) {
            failCli("Invalid --session value. Give a positive session number.");
        }
    }

    const { mouse, mouseOverride } = mouseSetting(values, process.env.POCKET_TUI_MOUSE);

    let clipboardPolicy: ClipboardPolicy | undefined;

    if (values.clipboard !== undefined) {
        const mode = values.clipboard.trim().toLowerCase();

        if (mode !== "terminal" && mode !== "native" && mode !== "both" && mode !== "off") {
            failCli("Invalid --clipboard value. Use terminal, native, both, or off.");
        }

        clipboardPolicy = mode;
    }

    await run(values.url, session, mouse, mouseOverride, allowInsecureHttp, clipboardPolicy);
}

let isEntrypoint = false;

if (process.argv[1] !== undefined) {
    try {
        const argPath = realpathSync(process.argv[1]);

        isEntrypoint =
            argPath === SCRIPT || argPath === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        isEntrypoint = false;
    }
}

if (isEntrypoint) {
    await main().catch((error: unknown) => failCli((error as Error).message));
}
