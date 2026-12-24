/**
 * The environment of what agents run: their shells, `!` commands, checks, and background jobs. It is the server's own,
 * without what is there for Pi Pocket alone. With that, a second Pi Pocket that an agent starts would open this one's
 * data, and `npm install -g` would write into the app. A feature that needs a variable gives it to its command
 * (`host.commandEnv`, the `env` of a background task).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** What the launcher tells the server. */
const LAUNCHER = [
    "PI_POCKET_SUPERVISED",
    "PI_POCKET_LAUNCHER",
    "PI_POCKET_ROLLBACK",
    "PI_POCKET_NPM_ROLLBACK",
    "PI_POCKET_NPM_ROOT",
];
/** What the start script of an installer setup sets for the app's own npm. */
const INSTALLER = ["NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE", "NPM_CONFIG_UPDATE_NOTIFIER"];
/** Before the name of a variable: what the person had in it before the start script (`packaging/`) set it. */
const USER = "PI_POCKET_USER_";

/** What shows a version manager of Node.js. */
const MANAGERS = ["NVM_DIR", "NVM_HOME", "FNM_DIR", "ASDF_DIR", "ASDF_DATA_DIR", "VOLTA_HOME"];
const MANAGER_FOLDERS = [
    ".nvm",
    ".fnm",
    ".local/share/fnm",
    "Library/Application Support/fnm",
    ".asdf",
    ".volta",
    ".nodenv",
    ".local/share/mise",
];

/** What the person had in the variables that the server sets for itself. */
const before = new Map<string, string | undefined>();

/** Set a variable for the server alone: agents get what was there. */
export function setServerEnv(name: string, value: string): void {
    if (!before.has(name)) {
        before.set(name, process.env[name]);
    }

    process.env[name] = value;
}

type Machine = { platform: NodeJS.Platform; execPath: string; home: string };

/** What differs from the server's environment: a variable that is undefined goes. */
export function agentEnvChanges(
    env: NodeJS.ProcessEnv = process.env,
    { platform, execPath, home }: Machine = {
        platform: process.platform,
        execPath: process.execPath,
        home: homedir(),
    },
): NodeJS.ProcessEnv {
    const windows = platform === "win32";
    const path = windows ? win32 : posix;

    const same = (a: string, b: string) => {
        const [x, y] = [path.resolve(a), path.resolve(b)];

        return windows ? x.toLowerCase() === y.toLowerCase() : x === y;
    };

    /** Windows takes the names of variables in any case. */
    const keyOf = (name: string) =>
        (windows ? Object.keys(env).find((key) => key.toUpperCase() === name) : undefined) ?? name;
    const read = (name: string) => env[keyOf(name)];
    const changes: NodeJS.ProcessEnv = {};

    for (const [name, value] of before) {
        changes[keyOf(name)] = value;
    }

    for (const name of LAUNCHER) {
        changes[keyOf(name)] = undefined;
    }

    for (const name of INSTALLER) {
        changes[keyOf(USER + name)] = undefined;
    }

    const prefix = read("NPM_CONFIG_PREFIX");
    const nodeFolder = path.dirname(execPath);

    // The installers put the app and its Node.js side by side. Any other prefix is the person's own.
    if (prefix === undefined || path.basename(prefix) !== "app") {
        return changes;
    }

    const here = path.dirname(prefix);

    if (!same(nodeFolder, windows ? path.join(here, "node") : path.join(here, "node", "bin"))) {
        return changes;
    }

    const set: Record<string, string> = {
        NPM_CONFIG_PREFIX: prefix,
        NPM_CONFIG_CACHE: path.join(here, "npm-cache"),
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
    };

    for (const [name, value] of Object.entries(set)) {
        if (read(name) === value) {
            const user = read(USER + name);

            changes[keyOf(name)] = user === value ? undefined : user;
        }
    }

    // The app's Node.js and npm come after the person's own, and still serve who has none.
    const ours = [nodeFolder, windows ? prefix : path.join(prefix, "bin")];
    const all = (read("PATH") ?? "").split(path.delimiter);
    const own = all.filter((each) => each === "" || !ours.some((folder) => same(each, folder)));

    changes[keyOf("PATH")] = [...own, ...ours].join(path.delimiter);

    const npm = windows ? "npm.cmd" : "npm";

    if (
        changes[keyOf("NPM_CONFIG_PREFIX")] === undefined &&
        !own.some((folder) => folder !== "" && existsSync(path.join(folder, npm))) &&
        !namesPrefix(path.join(home, ".npmrc")) &&
        !MANAGERS.some((name) => read(name) !== undefined) &&
        !MANAGER_FOLDERS.some((folder) => existsSync(path.join(home, folder)))
    ) {
        // The app's npm would install into the app's own Node.js. Not for who has a version manager that the server's
        // PATH does not name: nvm refuses to work while a prefix is set, and others would install elsewhere.
        changes[keyOf("NPM_CONFIG_PREFIX")] = windows
            ? path.join(read("APPDATA") ?? path.join(home, "AppData", "Roaming"), "npm")
            : path.join(home, ".local");
    }

    return changes;
}

function namesPrefix(file: string): boolean {
    try {
        return /^\s*prefix\s*=/m.test(readFileSync(file, "utf8"));
    } catch {
        return false;
    }
}

/** The whole environment, for a process that the server starts itself. */
export const agentEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...agentEnvChanges() });
