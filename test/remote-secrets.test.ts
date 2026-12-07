// Lancet Guard and CoreSecrets in the remote workspace namespace (final §4.4, rule 22).
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { LancetGuard } from "../src/server/lancet.ts";
import { workspaceNamespace } from "../src/server/paths.ts";

after(cleanUp);

const POSIX_URI = "ssh://dev/srv/app";
const WIN_URI = "ssh://win/C:/repo";
const BARE_URI = "gondolin://sb-1/workspace";

function registerDescribedProviders(
    app: Awaited<ReturnType<typeof openApp>>,
    backingDir: string,
    extraDescribe?: (cwd: string) => { platform?: string; displayPath: string } | undefined,
): () => void {
    return app.registerWorkspaceProvider("ssh", {
        env: () => new NodeExecutionEnv({ cwd: backingDir }),
        resolveCwd: async (cwd) => cwd,
        describe(cwd) {
            if (cwd === POSIX_URI) {
                return { displayPath: "/srv/app", platform: "linux" };
            }

            if (cwd === WIN_URI) {
                return { displayPath: "C:\\repo", platform: "win32" };
            }

            return extraDescribe?.(cwd);
        },
    });
}

test("CoreSecrets.blocked applies portable rules in POSIX and Windows remote namespaces and skips server-only rules", async () => {
    const dataDir = join(root, "remote-secrets-data");

    mkdirSync(join(dataDir, "x.vault"), { recursive: true });
    writeFileSync(join(dataDir, "x.vault", "state.json"), "{}\n");

    const app = await openApp(scriptedModel(), dataDir);
    const remove = registerDescribedProviders(app, work);
    const serverConfig = join(dataDir, "config.json");
    const localLink = join(work, "link-to-config.json");

    symlinkSync(serverConfig, localLink);

    try {
        // POSIX remote (ssh://dev/srv/app): blocked portable paths and commands.
        for (const [tool, args] of [
            ["read", { path: ".env" }],
            ["read", { path: "./.env.local" }],
            ["read", { path: "sub/.env" }],
            ["read", { path: "/srv/app/.env" }],
            ["read", { path: "~/.pi/agent/auth.json" }],
            ["read", { path: "$HOME/.pi/agent/auth.json" }],
            ["read", { path: "/home/u/.pi/agent/auth.json" }],
            ["edit", { path: ".env", edits: [] }],
            ["edit", { path: "./.env.local", edits: [] }],
            ["edit", { path: "sub/.env", edits: [] }],
            ["edit", { path: "/srv/app/.env", edits: [] }],
            ["edit", { path: "~/.pi/agent/auth.json", edits: [] }],
            ["edit", { path: "/home/u/.pi/agent/auth.json", edits: [] }],
            ["bash", { command: "cat .env" }],
            ["bash", { command: "cat ./.env.local" }],
            ["bash", { command: "cat sub/.env" }],
            ["bash", { command: "cat /srv/app/.env" }],
            ["bash", { command: "cat ~/.pi/agent/auth.json" }],
            ["bash", { command: "cat $HOME/.pi/agent/auth.json" }],
            ["bash", { command: "cat /home/u/.pi/agent/auth.json" }],
            ["bash", { command: "cat sub/.env*" }],
            ["bash", { command: "cat **/.env*" }],
            ["bash", { command: "cd ~/.pi/agent && cat auth.json" }],
        ] as const) {
            assert.ok(
                app.secrets.blocked(tool, args as Record<string, unknown>, POSIX_URI) !== undefined,
                `POSIX expected block: ${tool} ${JSON.stringify(args)}`,
            );
        }

        // Windows remote (ssh://win/C:/repo): blocked portable paths and commands.
        for (const [tool, args] of [
            ["read", { path: ".env" }],
            ["read", { path: "./.env.local" }],
            ["read", { path: "sub/.env" }],
            ["read", { path: "C:\\repo\\.env" }],
            ["read", { path: "~/.pi/agent/auth.json" }],
            ["read", { path: "$HOME/.pi/agent/auth.json" }],
            ["read", { path: "/home/u/.pi/agent/auth.json" }],
            ["read", { path: "C:\\Users\\u\\.pi\\agent\\auth.json" }],
            ["edit", { path: ".env", edits: [] }],
            ["edit", { path: "./.env.local", edits: [] }],
            ["edit", { path: "sub/.env", edits: [] }],
            ["edit", { path: "C:\\repo\\.env", edits: [] }],
            ["edit", { path: "~/.pi/agent/auth.json", edits: [] }],
            ["edit", { path: "C:\\Users\\u\\.pi\\agent\\auth.json", edits: [] }],
            ["bash", { command: "cat .env" }],
            ["bash", { command: "cat ./.env.local" }],
            ["bash", { command: "cat sub/.env" }],
            ["bash", { command: "cat 'C:\\repo\\.env'" }],
            ["bash", { command: "cat ~/.pi/agent/auth.json" }],
            ["bash", { command: "cat $HOME/.pi/agent/auth.json" }],
            ["bash", { command: "cat 'C:\\Users\\u\\.pi\\agent\\auth.json'" }],
            ["bash", { command: "cat sub/.env*" }],
            ["bash", { command: "cat **/.env*" }],
        ] as const) {
            assert.ok(
                app.secrets.blocked(tool, args as Record<string, unknown>, WIN_URI) !== undefined,
                `Windows expected block: ${tool} ${JSON.stringify(args)}`,
            );
        }

        // Server-only paths and .env templates stay allowed on both POSIX and Windows remotes,
        // even if the server's HOME is set to dataDir.
        const previousHome = process.env.HOME;

        process.env.HOME = dataDir;

        try {
            for (const uri of [POSIX_URI, WIN_URI]) {
                for (const [tool, args] of [
                    ["read", { path: "config.json" }],
                    ["read", { path: "push.json" }],
                    ["read", { path: serverConfig }],
                    ["read", { path: "x.pocket-relay/state.json" }],
                    ["read", { path: "x.vault/state.json" }],
                    ["read", { path: "~/config.json" }],
                    ["read", { path: ".env.example" }],
                    ["edit", { path: "config.json", edits: [] }],
                    ["edit", { path: serverConfig, edits: [] }],
                    ["edit", { path: ".env.example", edits: [] }],
                    ["bash", { command: "cat config.json" }],
                    ["bash", { command: "cat push.json" }],
                    ["bash", { command: `cat ${serverConfig}` }],
                    ["bash", { command: "cat x.pocket-relay/state.json" }],
                    ["bash", { command: "cat ~/config.json" }],
                    ["bash", { command: "cat .env.example" }],
                ] as const) {
                    assert.equal(
                        app.secrets.blocked(tool, args as Record<string, unknown>, uri),
                        undefined,
                        `${uri} expected allow: ${tool} ${JSON.stringify(args)}`,
                    );
                }
            }
        } finally {
            process.env.HOME = previousHome;
        }

        // Local session behavior stays completely unchanged (6 representative cases).
        assert.ok(app.secrets.blocked("read", { path: "config.json" }, dataDir) !== undefined);
        assert.ok(
            app.secrets.blocked("bash", { command: `jq . ${serverConfig}` }, work) !== undefined,
        );
        assert.ok(app.secrets.blocked("read", { path: localLink }, work) !== undefined);
        assert.ok(app.secrets.blocked("read", { path: ".env" }, work) !== undefined);
        assert.equal(app.secrets.blocked("read", { path: ".env.example" }, work), undefined);
        assert.ok(
            app.secrets.blocked(
                "bash",
                { command: `cat ${join(dataDir, "x.vault", "state.json")}` },
                work,
            ) !== undefined,
        );
    } finally {
        remove();
        await app.close();
    }
});

test("CoreSecrets.blocked makes no server symlink/stat calls for remote paths and handles nonexistent paths", async () => {
    const dataDir = join(root, "remote-nostat-data");
    const sharedDir = join(root, "same-text-folder");

    mkdirSync(sharedDir, { recursive: true });

    const app = await openApp(scriptedModel(), dataDir);
    const serverConfig = join(dataDir, "config.json");
    const sneakyLink = join(sharedDir, "innocent.txt");

    symlinkSync(serverConfig, sneakyLink);

    const samePathUri = `ssh://dev${sharedDir}`;
    const remove = registerDescribedProviders(app, work, (cwd) =>
        cwd === samePathUri ? { displayPath: sharedDir, platform: "linux" } : undefined,
    );

    try {
        // Locally, the symlink pointing at server config.json is followed and blocked.
        assert.ok(app.secrets.blocked("read", { path: "innocent.txt" }, sharedDir) !== undefined);
        assert.ok(
            app.secrets.blocked("bash", { command: "cat innocent.txt" }, sharedDir) !== undefined,
        );

        // On the remote URI whose displayPath equals `sharedDir`, core must not stat/realpath on the server.
        assert.equal(app.secrets.blocked("read", { path: "innocent.txt" }, samePathUri), undefined);
        assert.equal(
            app.secrets.blocked("edit", { path: "innocent.txt", edits: [] }, samePathUri),
            undefined,
        );
        assert.equal(
            app.secrets.blocked("bash", { command: "cat innocent.txt" }, samePathUri),
            undefined,
        );

        // Nonexistent paths on the server do not throw and decide purely by name.
        assert.equal(
            app.secrets.blocked("read", { path: "/no/such/server/path/app.ts" }, POSIX_URI),
            undefined,
        );
        assert.ok(
            app.secrets.blocked("read", { path: "/no/such/server/path/.env" }, POSIX_URI) !==
                undefined,
        );
        assert.equal(
            app.secrets.blocked("read", { path: "Z:\\nonexistent\\dir\\app.ts" }, WIN_URI),
            undefined,
        );
        assert.ok(
            app.secrets.blocked("read", { path: "Z:\\nonexistent\\dir\\.env" }, WIN_URI) !==
                undefined,
        );
    } finally {
        remove();
        await app.close();
    }
});

test("with no describe hook (e.g. Gondolin), core uses the URI path part with POSIX rules", async () => {
    const app = await openApp(scriptedModel(), join(root, "remote-nodescribe-data"));
    const remove = app.registerWorkspaceProvider("gondolin", {
        env: () => new NodeExecutionEnv({ cwd: work }),
        resolveCwd: async (cwd) => cwd,
    });

    try {
        assert.deepEqual(
            workspaceNamespace(BARE_URI, (cwd) => app.describeWorkspace(cwd)),
            { cwd: "/workspace", style: "posix" },
        );
        assert.deepEqual(
            workspaceNamespace("gondolin://sb-1", (cwd) => app.describeWorkspace(cwd)),
            { cwd: "/", style: "posix" },
        );
        assert.ok(app.secrets.blocked("read", { path: ".env" }, BARE_URI) !== undefined);
        assert.ok(app.secrets.blocked("bash", { command: "cat .env" }, BARE_URI) !== undefined);
        assert.equal(app.secrets.blocked("read", { path: "config.json" }, BARE_URI), undefined);
    } finally {
        remove();
        await app.close();
    }
});

test("LancetGuard.judge passes remote folder (never the URI) to judgePath, keeps bash shell, and skips live-database on remote", async () => {
    const previousLancetDir = process.env.PI_POCKET_LANCET_DIR;
    const previousGuard = process.env.PI_POCKET_GUARD;
    const stubPkg = join(root, "stub-lancet-remote");
    const settingsFile = join(root, "stub-lancet-settings.json");

    mkdirSync(join(stubPkg, "src"), { recursive: true });
    mkdirSync(join(stubPkg, "node_modules", "onnxruntime-node"), { recursive: true });
    writeFileSync(
        join(stubPkg, "node_modules", "onnxruntime-node", "package.json"),
        JSON.stringify({ name: "onnxruntime-node", main: "index.js" }),
    );
    writeFileSync(
        join(stubPkg, "node_modules", "onnxruntime-node", "index.js"),
        "module.exports = {};\n",
    );
    writeFileSync(join(stubPkg, "src", "index.ts"), "");
    writeFileSync(
        join(stubPkg, "src", "gate.ts"),
        `export const judgeCommand = async (command, shell) => {
    globalThis.__lancetRecorded.commands.push({ command, shell });
    return { action: "allow", source: "rules", reason: "ok", audited: false };
};
export const judgePath = (target, cwd) => {
    globalThis.__lancetRecorded.paths.push({ target, cwd });
    return { action: "allow", source: "rules", reason: "ok", audited: false };
};
`,
    );
    writeFileSync(
        join(stubPkg, "src", "settings.ts"),
        "export const loadSettings = () => ({ enabled: true });\n",
    );
    writeFileSync(
        join(stubPkg, "src", "runtime.mjs"),
        `export function useRuntimeImporter() {}
export async function classifier() {
    return { score: async () => ({ classification: "not_flagged", score: 0, reason: null }) };
}
`,
    );
    writeFileSync(settingsFile, '{"enabled":true}\n');

    const recorded: {
        paths: { target: string; cwd: string }[];
        commands: { command: string; shell: string }[];
    } = { paths: [], commands: [] };

    (globalThis as Record<string, unknown>).__lancetRecorded = recorded;
    process.env.PI_POCKET_LANCET_DIR = stubPkg;
    delete process.env.PI_POCKET_GUARD;

    try {
        const guard = new LancetGuard(undefined, { settingsFile });

        guard.workspaceNamespace = (cwd) =>
            workspaceNamespace(cwd, (target) => {
                if (target === POSIX_URI) {
                    return { displayPath: "/srv/app", platform: "linux" };
                }

                if (target === WIN_URI) {
                    return { displayPath: "C:\\repo", platform: "win32" };
                }

                return undefined;
            });

        await guard.judge("edit", { path: "src/app.ts" }, POSIX_URI);
        await guard.judge("write", { path: "src\\app.ts" }, WIN_URI);
        await guard.judge("edit", { path: "index.ts" }, BARE_URI);
        await guard.judge("edit", { path: "local.ts" }, work);

        assert.deepEqual(recorded.paths, [
            { target: "src/app.ts", cwd: "/srv/app" },
            { target: "src\\app.ts", cwd: "C:\\repo" },
            { target: "index.ts", cwd: "/workspace" },
            { target: "local.ts", cwd: work },
        ]);

        for (const call of recorded.paths) {
            assert.ok(!call.cwd.startsWith("ssh://"), `URI leaked to judgePath: ${call.cwd}`);
            assert.ok(!call.cwd.startsWith("gondolin://"), `URI leaked to judgePath: ${call.cwd}`);
        }

        // Shell label stays "bash" on both POSIX and Windows remotes.
        await guard.judge("bash", { command: "ls" }, POSIX_URI);
        await guard.judge("bash", { command: "ls" }, WIN_URI);
        assert.deepEqual(recorded.commands, [
            { command: "ls", shell: "bash" },
            { command: "ls", shell: "bash" },
        ]);

        // Live-database rule applies locally, not on remote workspaces.
        const localDb = await guard.judge("bash", { command: "cp pocket.sqlite /tmp/x" }, work);

        assert.equal(localDb?.decision.action, "ask");
        assert.equal(localDb?.decision.source, "live-database");

        const remoteDb = await guard.judge(
            "bash",
            { command: "cp pocket.sqlite /tmp/x" },
            POSIX_URI,
        );

        assert.equal(remoteDb?.decision.action, "allow");
    } finally {
        delete (globalThis as Record<string, unknown>).__lancetRecorded;

        if (previousLancetDir !== undefined) {
            process.env.PI_POCKET_LANCET_DIR = previousLancetDir;
        } else {
            delete process.env.PI_POCKET_LANCET_DIR;
        }

        if (previousGuard !== undefined) {
            process.env.PI_POCKET_GUARD = previousGuard;
        } else {
            delete process.env.PI_POCKET_GUARD;
        }
    }
});

test("remote session blocks read of .env before reaching ExecutionEnv and allows read of config.json", async () => {
    const readPaths: string[] = [];
    const remoteDir = join(root, "remote-session-backing");

    mkdirSync(remoteDir, { recursive: true });
    writeFileSync(join(remoteDir, "config.json"), '{"remote":true}\n');
    writeFileSync(join(remoteDir, ".env"), "SECRET=should-never-read\n");

    const makeSpyEnv = (): ExecutionEnv => {
        const backing = new NodeExecutionEnv({ cwd: remoteDir });
        const readMethods = new Set([
            "openTextLineReader",
            "readTextFile",
            "readTextLines",
            "readBinaryFile",
            "openBinaryReader",
            "fileInfo",
        ]);

        return new Proxy(backing, {
            get(target, prop) {
                const value = Reflect.get(target, prop, target);

                if (
                    typeof prop === "string" &&
                    readMethods.has(prop) &&
                    typeof value === "function"
                ) {
                    return (...args: unknown[]) => {
                        if (typeof args[0] === "string") {
                            readPaths.push(args[0]);
                        }

                        return Reflect.apply(value, target, args);
                    };
                }

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    };

    const toolResults: string[] = [];

    const route: FauxResponseStep = (request) => {
        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            toolResults.push(text);

            return fauxAssistantMessage([fauxText("done")]);
        }

        if (text.startsWith("read ")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: text.slice(5) })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    };

    const app = await openApp(scriptedModel(route), join(root, "remote-session-secrets-data"));
    const remove = app.registerWorkspaceProvider("ssh", {
        env: () => makeSpyEnv(),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) =>
            cwd === POSIX_URI ? { displayPath: "/srv/app", platform: "linux" } : undefined,
    });

    try {
        await app.setExtensionEnabled(owner(app), "guard.ts", true);
        const id = await newSession(app, POSIX_URI);

        // 1. Reading .env is blocked by Lancet Guard before the fake env sees any read.
        await say(app, id, "read .env");
        assert.equal(readPaths.length, 0);
        assert.match(toolResults.at(-1) ?? "", /Lancet Guard blocked this read call/);
        assert.doesNotMatch(toolResults.at(-1) ?? "", /should-never-read/);

        // 2. Reading config.json is allowed on the remote and reaches the fake env.
        await say(app, id, "read config.json");
        assert.ok(readPaths.length > 0, "expected fake env to be asked for config.json");
        assert.ok(
            readPaths.some((each) => each.endsWith("config.json")),
            `expected config.json in ${JSON.stringify(readPaths)}`,
        );
        assert.match(toolResults.at(-1) ?? "", /"remote":true/);
    } finally {
        remove();
        await app.close();
    }
});
