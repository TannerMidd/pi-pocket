#!/usr/bin/env node
/**
 * Pi Pocket server. Run it through `bin/pi-pocket.js`, which restarts it when the app asks to (exit code 75).
 *
 *   node bin/pi-pocket.js [--host 127.0.0.1] [--port 8787 | --socket PATH] [--cwd DIR] [--data DIR] [--worktrees DIR] [--rotate-token]
 *
 * Under the launcher (PI_POCKET_LAUNCHER=1 with an IPC channel) the server reports `ready` instead of printing its
 * sign-in links, and takes `access` messages that say how other devices reach it (a tunnel's public URL).
 */
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
// Only types from the app here: its modules load below, after the signal handlers (loading takes a moment).
import { setServerEnv } from "./agent-env.ts";
import type { AccessInfo, PocketApp } from "./app.ts";
import { APP_ROOT, dataDir } from "./config.ts";
import type { createHandler } from "./http.ts";
import {
    claimSocket,
    parseSocketPath,
    prepareSocketPath,
    socketArgument,
    SocketPathError,
} from "./socket-path.ts";
import { restoreMissingNpmPackage } from "./update-state.ts";
import { startWatchdog } from "./watchdog.ts";

// A resident process can reach recovery even when a stopped package switch left no live folder.
restoreMissingNpmPackage(APP_ROOT);

const RESTART_CODE = 75;
/**
 * The server cannot start as configured (for example, the port is taken). On a first start the launcher gives up; after
 * the server has run, it keeps trying, since the port may still be closing or the address may come back.
 */
const CONFIG_ERROR_CODE = 78;
const launcher = process.env.PI_POCKET_LAUNCHER === "1" && typeof process.send === "function";

function parseArgs(argv: string[]) {
    const envWorktrees = process.env.PI_POCKET_WORKTREES_DIR?.trim();
    const options = {
        host: process.env.PI_POCKET_HOST ?? "127.0.0.1",
        port: Number(process.env.PI_POCKET_PORT ?? 8787),
        socket: process.env.PI_POCKET_SOCKET as string | undefined,
        cwd: process.cwd(),
        data: dataDir(),
        worktreesDir: envWorktrees ? resolve(envWorktrees) : undefined,
        rotateToken: false,
        keepAliveSeconds: Number(process.env.PI_POCKET_KEEPALIVE_SECONDS?.trim() || 5),
    };
    let tcpFlag: string | undefined;

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;

        const value = () => {
            const next = argv[++index];

            if (next === undefined) {
                throw new Error(`${arg} needs a value`);
            }

            return next;
        };

        if (arg === "--host") {
            options.host = value();
            tcpFlag = arg;
        } else if (arg === "--port" || arg === "-p") {
            options.port = Number(value());
            tcpFlag = arg;
        } else if (arg === "--socket") {
            options.socket = socketArgument(value());
        } else if (arg === "--cwd") {
            options.cwd = resolve(value());
        } else if (arg === "--data") {
            options.data = resolve(value());
        } else if (arg === "--worktrees") {
            const dir = value().trim();

            if (dir === "") {
                throw new Error("--worktrees needs a folder path");
            }

            options.worktreesDir = resolve(dir);
        } else if (arg === "--rotate-token") {
            options.rotateToken = true;
        } else if (arg === "--help" || arg === "-h") {
            console.log(
                "pi-pocket [--host 127.0.0.1] [--port 8787 | --socket PATH] [--cwd DIR] [--data DIR] [--worktrees DIR] [--rotate-token]",
            );
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (
        !Number.isInteger(options.keepAliveSeconds) ||
        options.keepAliveSeconds < 1 ||
        options.keepAliveSeconds > 3600
    ) {
        throw new Error(
            "PI_POCKET_KEEPALIVE_SECONDS must be a whole number of seconds from 1 to 3600",
        );
    }

    options.socket = parseSocketPath(options.socket);

    if (options.socket !== undefined && tcpFlag !== undefined) {
        throw new Error(`--socket cannot be combined with ${tcpFlag}`);
    }

    if (options.socket === undefined && (!Number.isInteger(options.port) || options.port <= 0)) {
        throw new Error("--port must be a number");
    }

    return options;
}

const options = parseArgs(process.argv.slice(2));

setServerEnv("PI_POCKET_DIR", options.data);
// The data folder holds the database, sign-in tokens, push keys, and uploads: only this user may open it, also when
// --data named a folder that already existed.
mkdirSync(options.data, { recursive: true, mode: 0o700 });
chmodSync(options.data, 0o700);

/** How long stopping may wait for running work to stop. What is still running then resumes in the next process. */
const STOP_LIMIT_MS = 10_000;

let app: PocketApp | undefined;
let watchdog: ReturnType<typeof startWatchdog> | undefined;

let stopping = false;
/** A stop asked for while starting, done once the start finishes. */
let stopWhenStarted: number | undefined;

const stop = async (code: number) => {
    if (app === undefined) {
        stopWhenStarted ??= code;

        return;
    }

    if (stopping) {
        return;
    }

    stopping = true;
    // From here on the launcher sees to it that this process ends.
    void watchdog?.stop();
    // Closing also removes the socket file (`--socket`): Node unlinks the path it listened on.
    server.close();
    server.closeAllConnections();

    try {
        // A tool or model stream that ignores its abort must not hold a restart (and the phone's only way in) forever.
        // The timer holds the process: if nothing else did, Node would end it before `process.exit` gave the code.
        const limit = new Promise<void>((resolve) => setTimeout(resolve, STOP_LIMIT_MS));

        await Promise.race([app.close(), limit]);
    } catch (error) {
        console.error("Close failed:", error);
    }

    if (launcher && process.connected && process.send !== undefined) {
        // Give the launcher the intended code before process.exit can block. Do not wait on broken IPC.
        await new Promise<void>((resolve) => {
            const fallback = setTimeout(resolve, 250);

            const done = () => {
                clearTimeout(fallback);
                resolve();
            };

            try {
                process.send?.({ type: "stopping", code }, done);
            } catch {
                done();
            }
        });
    }

    process.exit(code);
};

// Signals before anything slow (loading the app, opening the database): Node's default for SIGUSR2 and SIGHUP ends
// the process mid-start.
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
// The terminal closed.
process.on("SIGHUP", () => void stop(0));
process.on("SIGUSR2", () => void stop(RESTART_CODE));
process.on("unhandledRejection", (error) => console.error("Unhandled rejection:", error));

if (launcher) {
    // The launcher is gone (killed, or its terminal closed): stop instead of holding the port and the database.
    process.on("disconnect", () => void stop(0));
    process.on("message", (message: { type?: string; access?: AccessInfo }) => {
        if (message?.type === "access" && app !== undefined) {
            app.setReach(message.access);
        }
    });
}

/** Answers requests once the app is open; until then, a short "starting". */
let handle: ReturnType<typeof createHandler> | undefined;
const server = createServer((request, response) => {
    if (handle !== undefined) {
        return void handle(request, response);
    }

    response.writeHead(503, {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "2",
        "cache-control": "no-store",
    });
    response.end("Pi Pocket is starting…");
});

// The whole request must arrive within this: long enough for a 50 MB upload on a slow phone connection. Event streams
// and long polls are GET requests without a body, so their time on the connection does not count.
server.requestTimeout = 15 * 60_000;
server.headersTimeout = 60_000;
// How long an idle connection stays open for its next request: Node's 5 seconds by default. A reverse proxy
// that keeps idle connections longer can send a request on one as it closes here, and answers with a 502.
// The timeouts above count from a request's first byte, not from the idle time before it.
server.keepAliveTimeout = options.keepAliveSeconds * 1000;

// Take the port (or the socket) before opening the database: opening resumes interrupted work, which must not start in
// a process that then exits because it cannot serve.
try {
    if (options.socket !== undefined) {
        await prepareSocketPath(options.socket);
    }

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);

        const listening = () => {
            server.off("error", reject);
            resolve();
        };

        if (options.socket === undefined) {
            server.listen(options.port, options.host, listening);
        } else {
            server.listen(options.socket, listening);
        }
    });

    if (options.socket !== undefined) {
        claimSocket(options.socket);
    }
} catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    server.close();
    console.error(
        error instanceof SocketPathError
            ? error.message
            : options.socket !== undefined
              ? code === "EADDRINUSE"
                  ? `Socket ${options.socket} is already in use. Is Pi Pocket already running?`
                  : `Could not listen on ${options.socket}: ${(error as Error).message}`
              : code === "EADDRINUSE"
                ? `Port ${options.port} is already in use on ${options.host}. Is Pi Pocket already running? Pick another with --port.`
                : `Could not listen on ${options.host}:${options.port}: ${(error as Error).message}`,
    );
    process.exit(CONFIG_ERROR_CODE);
}

server.on("error", (error) => console.error("Server error:", error));

const [{ PocketApp: App }, { createHandler: makeHandler }] = await Promise.all([
    import("./app.ts"),
    import("./http.ts"),
]);

watchdog = startWatchdog(options.data, launcher);
const opened = await App.open({
    dataDir: options.data,
    defaultCwd: options.cwd,
    ...(options.worktreesDir === undefined ? {} : { worktreesDir: options.worktreesDir }),
    supervised: process.env.PI_POCKET_SUPERVISED === "1",
    rotateOwnerToken: options.rotateToken,
    // For updates of Pi Pocket itself, which restart the server once the new version is in place.
    restart: () => void stop(RESTART_CODE),
});

app = opened;

if (options.rotateToken) {
    console.log("Rotated the owner token; old owner links no longer work.");
}

handle = makeHandler({
    app: opened,
    listen:
        options.socket === undefined
            ? { host: options.host, port: options.port }
            : { socket: options.socket },
    restart: () => void stop(RESTART_CODE),
});
// The live-edit watchers start once the server serves: the web tree, the extension modules, the themes, and the
// browser modules (`PocketApp.watchLiveFiles`). Closing them is the app's too, for an npm update's package swap.
opened.watchLiveFiles();

const token = encodeURIComponent(opened.config.ownerToken);

// An update this process started for is done only now: a start that fails before here, the launcher undoes. One that
// stopped part way is put back, and the server restarts on the files before.
await opened.updates.recover().catch((error: unknown) => {
    console.error(`Pi Pocket could not finish its update: ${(error as Error).message}`);
});

watchdog.ready();

if (launcher) {
    process.send?.({
        type: "ready",
        ...(options.socket === undefined
            ? { host: options.host, port: options.port }
            : { socket: options.socket }),
        loginPath: `/login?token=${token}`,
    });
} else if (options.socket !== undefined) {
    console.log(`\nPi Pocket is running on the Unix socket ${options.socket}.`);
    console.log(`  data:     ${options.data}`);
    console.log(`  sessions: new sessions start in ${options.cwd}`);
    console.log(
        "  Open this path once per browser at your reverse proxy's address to sign in as the owner (keep it private):",
    );
    console.log(`    /login?token=${token}`);
    console.log("  Other devices: open the app's menu and use “Sign in another device”.\n");
} else {
    const hosts = new Set<string>([
        options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host,
    ]);

    if (options.host === "0.0.0.0" || options.host === "::") {
        for (const list of Object.values(networkInterfaces())) {
            for (const net of list ?? []) {
                if (net.family === "IPv4" && !net.internal) {
                    hosts.add(net.address);
                }
            }
        }
    }

    console.log("\nPi Pocket is running.");
    console.log(`  data:     ${options.data}`);
    console.log(`  sessions: new sessions start in ${options.cwd}`);
    console.log(
        "  Open one of these once per browser to sign in as the owner (keep them private):",
    );

    for (const host of hosts) {
        console.log(`    http://${host}:${options.port}/login?token=${token}`);
    }

    console.log("  Other devices: open the app's menu and use “Sign in another device”.\n");
}

if (stopWhenStarted !== undefined) {
    void stop(stopWhenStarted);
}
