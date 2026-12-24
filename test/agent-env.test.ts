// What agents' commands get of the server's environment. helpers.ts first: it points Pi's folder at a temporary one.
import { cleanUp, context, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { agentEnvChanges, setServerEnv } from "../src/server/agent-env.ts";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

after(cleanUp);

const home = join(root, "home");
const mac = { platform: "darwin", execPath: "/Apps/Pi Pocket/node/bin/node", home } as const;
const installer = {
    NPM_CONFIG_PREFIX: "/Apps/Pi Pocket/app",
    NPM_CONFIG_CACHE: "/Apps/Pi Pocket/npm-cache",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
};
const bundled = "/Apps/Pi Pocket/node/bin:/Apps/Pi Pocket/app/bin";

const result = (env: NodeJS.ProcessEnv, machine: Parameters<typeof agentEnvChanges>[1] = mac) => {
    const all = { ...env, ...agentEnvChanges(env, machine) };

    return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
};

test("an installer setup keeps its npm folders to itself, and gives back the person's", () => {
    const bin = join(root, "own-bin");

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "npm"), "");

    const env = {
        ...installer,
        PATH: `${bundled}:${bin}:/usr/bin`,
        PI_POCKET_LAUNCHER: "1",
        A: "1",
    };

    assert.deepEqual(result(env), { PATH: `${bin}:/usr/bin:${bundled}`, A: "1" });
    assert.deepEqual(result({ ...env, PI_POCKET_USER_NPM_CONFIG_PREFIX: "/mine" }), {
        PATH: `${bin}:/usr/bin:${bundled}`,
        A: "1",
        NPM_CONFIG_PREFIX: "/mine",
    });
    // Without an npm of the person's own, the app's serves, but does not install into the app.
    assert.deepEqual(result({ ...installer, PATH: `${bundled}:/nothing` }), {
        PATH: `/nothing:${bundled}`,
        NPM_CONFIG_PREFIX: join(home, ".local"),
    });
});

test("nvm works in an agent's shell also when the server's PATH does not name it", () => {
    const nvmHome = join(root, "nvm-home");

    mkdirSync(join(nvmHome, ".nvm"), { recursive: true });
    // nvm refuses to work while NPM_CONFIG_PREFIX is set.
    assert.deepEqual(
        result({ ...installer, PATH: `${bundled}:/nothing` }, { ...mac, home: nvmHome }),
        { PATH: `/nothing:${bundled}` },
    );
});

test("an installer setup on Windows does the same, with names in any case", () => {
    const env = {
        npm_config_prefix: "C:\\Pi\\app",
        NPM_CONFIG_CACHE: "C:\\Pi\\npm-cache",
        Path: "C:\\Pi\\node;C:\\Pi\\app;C:\\Windows",
        APPDATA: "C:\\Users\\a\\AppData\\Roaming",
    };

    assert.deepEqual(
        result(env, {
            platform: "win32",
            execPath: "C:\\Pi\\node\\node.exe",
            home: "C:\\Users\\a",
        }),
        {
            npm_config_prefix: "C:\\Users\\a\\AppData\\Roaming\\npm",
            Path: "C:\\Windows;C:\\Pi\\node;C:\\Pi\\app",
            APPDATA: env.APPDATA,
        },
    );
});

test("the person's own npm folders stay as they are", () => {
    const env = {
        NPM_CONFIG_PREFIX: "/home/a/app",
        NPM_CONFIG_CACHE: "/home/a/npm-cache",
        PATH: "/b",
    };

    assert.deepEqual(result(env, { ...mac, execPath: "/usr/bin/node" }), env);
});

test(
    "the macOS start script tells what the person had",
    { skip: process.platform === "win32" },
    () => {
        const here = join(root, "Pi Pocket");

        mkdirSync(join(here, "node", "bin"), { recursive: true });
        copyFileSync(
            new URL("../packaging/macos/pi-pocket", import.meta.url),
            join(here, "pi-pocket"),
        );
        writeFileSync(join(here, "node", "bin", "node"), "#!/bin/sh\nenv\n");
        chmodSync(join(here, "node", "bin", "node"), 0o755);

        const out = execFileSync("/bin/sh", [join(here, "pi-pocket")], {
            encoding: "utf8",
            env: {
                PATH: "/usr/bin:/bin",
                NPM_CONFIG_CACHE: "/my cache",
                PI_POCKET_USER_NPM_CONFIG_PREFIX: "/stale",
            },
        });

        assert.match(out, /^PI_POCKET_USER_NPM_CONFIG_CACHE=\/my cache$/m);
        assert.doesNotMatch(out, /PI_POCKET_USER_NPM_CONFIG_PREFIX/);
        assert.match(out, /^NPM_CONFIG_PREFIX=.*Pi Pocket\/app$/m);
    },
);

test("shells and background jobs of agents get none of it, but what a command itself sets", async (t) => {
    const kept = { ...process.env };

    process.env.PI_POCKET_DIR = "/the/persons/own";
    setServerEnv("PI_POCKET_DIR", "/the/servers");
    process.env.PI_POCKET_LAUNCHER = "1";
    process.env.PI_POCKET_SUPERVISED = "1";
    t.after(() => {
        for (const name of ["PI_POCKET_DIR", "PI_POCKET_LAUNCHER", "PI_POCKET_SUPERVISED"]) {
            if (kept[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = kept[name];
            }
        }
    });

    const app = await openApp(scriptedModel(), join(root, "agent-env-data"));

    t.after(() => app.close());

    const { id } = await app.commands.createSession(owner(app), { cwd: root, title: "Env" });
    const print =
        'printf "%s|" "$PI_POCKET_DIR" "$PI_POCKET_LAUNCHER" "$PI_POCKET_SUPERVISED" "$PI_POCKET_AGY_INBOX"';
    let shell = "";
    const ran = await (app.envFor(id) as NodeExecutionEnv).exec(
        print,
        { onOutput: (text: string) => void (shell += text) } as never,
        context,
    );

    assert.ok(ran.ok);
    assert.equal(shell || JSON.stringify(ran), "/the/persons/own||||");

    const file = join(root, "job-env");

    await app.background.start(id, {
        command: `export PI_POCKET_AGY_INBOX=/inbox; ${print} > ${JSON.stringify(file)}; touch ${JSON.stringify(`${file}.done`)}`,
        requestedBy: owner(app).id,
    });
    await until(
        () => {
            try {
                readFileSync(`${file}.done`);

                return true;
            } catch {
                return false;
            }
        },
        "the job ended",
        30_000,
    );
    assert.equal(readFileSync(file, "utf8"), "/the/persons/own|||/inbox|");
});
