/**
 * Minimal secret-bootstrap and child-environment sanitizer for pocket-tui (finding 2).
 * Must have ZERO imports from UI or process-spawning modules so importing it first in `main.ts` captures and deletes
 * `PI_POCKET_TOKEN` and `OSC7577_TOKEN` from `process.env` before any other dependency loads.
 */

export const POCKET_TOKEN_ENV = "PI_POCKET_TOKEN";
export const POCKET_URL_ENV = "PI_POCKET_URL";
export const RESUME_TOKEN_ENV = "OSC7577_TOKEN";

/** Token shape enforced by OSC 7577 (22 to 64 base64url-style characters). */
export const RESUME_TOKEN_SHAPE = /^[A-Za-z0-9_-]{22,64}$/;

export interface EnvSecrets {
    pocketToken: string | undefined;
    pocketUrl: string | undefined;
    resumeToken: string | undefined;
}

/**
 * Capture `PI_POCKET_TOKEN` and `OSC7577_TOKEN` from `env` and delete both immediately so no later code or child
 * process can inherit them.
 */
export function captureEnvSecrets(env: NodeJS.ProcessEnv = process.env): EnvSecrets {
    const rawPocket = env[POCKET_TOKEN_ENV];
    const pocketUrl = env[POCKET_URL_ENV];
    const rawResume = env[RESUME_TOKEN_ENV];

    delete env[POCKET_TOKEN_ENV];
    delete env[RESUME_TOKEN_ENV];

    return {
        pocketToken: rawPocket !== undefined && rawPocket !== "" ? rawPocket : undefined,
        pocketUrl: pocketUrl !== undefined && pocketUrl !== "" ? pocketUrl : undefined,
        resumeToken:
            rawResume !== undefined && RESUME_TOKEN_SHAPE.test(rawResume) ? rawResume : undefined,
    };
}

/** Safe allowlist of desktop/runtime environment variables for external browser helper processes. */
const SAFE_CHILD_ENV_KEYS = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "TERM",
    "COLORTERM",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "XDG_CURRENT_DESKTOP",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "DBUS_SESSION_BUS_ADDRESS",
    "TMPDIR",
    "TMP",
    "TEMP",
    "BROWSER",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
]);

/**
 * Build a deliberately sanitized environment for spawning external desktop helpers (`open`, `xdg-open`, `explorer`).
 * Never includes `PI_POCKET_TOKEN`, `OSC7577_TOKEN`, or arbitrary shell secrets.
 */
export function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
            continue;
        }

        if (key === POCKET_TOKEN_ENV || key === RESUME_TOKEN_ENV) {
            continue;
        }

        if (key.startsWith("PI_POCKET_") || key.startsWith("OSC7577_")) {
            continue;
        }

        if (SAFE_CHILD_ENV_KEYS.has(key) || key.startsWith("LC_")) {
            clean[key] = value;
        }
    }

    return clean;
}
