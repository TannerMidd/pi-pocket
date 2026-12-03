/**
 * pocket-tui's sign-ins: one token for each server, in a file only its owner can read (mode 600), in a folder only its
 * owner can open (mode 700). `login` writes it; each run reads it when `PI_POCKET_TOKEN` is not set.
 */
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The file: `$XDG_CONFIG_HOME/pocket-tui/credentials.json`, else `~/.config/pocket-tui/credentials.json`. */
export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
    const config = env.XDG_CONFIG_HOME || join(homedir(), ".config");

    return join(config, "pocket-tui", "credentials.json");
}

/** The form a server takes as a key: its origin, so `http://host:8899/` and `http://host:8899` are one. */
export function serverKey(url: string): string {
    return new URL(url).origin;
}

type Saved = { servers: Record<string, { token: string; savedAt: number }>; last?: string };

function read(file: string): Saved {
    if (!existsSync(file)) {
        return { servers: {} };
    }

    // Anyone else who can read it has the sign-in: refuse to use it until that is fixed.
    if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0) {
        throw new Error(`${file} can be read by others. Run: chmod 600 ${file}`);
    }

    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;

    return { servers: data.servers ?? {}, ...(data.last === undefined ? {} : { last: data.last }) };
}

function write(file: string, data: Saved): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;

    // Made with mode 600 from the start, so the token is never in a file others can read, even for a moment.
    writeFileSync(temporary, `${JSON.stringify(data, null, 4)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
}

/** The token saved for `url`, if any. */
export function savedToken(url: string, file = credentialsFile()): string | undefined {
    return read(file).servers[serverKey(url)]?.token;
}

/** The server the last `login` was for, if any: a run with no `--url` uses it. */
export function lastServer(file = credentialsFile()): string | undefined {
    return read(file).last;
}

/** Save `token` for `url`, which becomes the server a run uses when none is named. */
export function saveToken(url: string, token: string, file = credentialsFile()): void {
    const data = read(file);
    const key = serverKey(url);

    data.servers[key] = { token, savedAt: Date.now() };
    data.last = key;
    write(file, data);
}

/** Forget the token for `url`. True when there was one. */
export function forgetToken(url: string, file = credentialsFile()): boolean {
    const data = read(file);
    const key = serverKey(url);

    if (data.servers[key] === undefined) {
        return false;
    }

    delete data.servers[key];

    if (data.last === key) {
        delete data.last;
    }

    write(file, data);

    return true;
}
