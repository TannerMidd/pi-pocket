// M6 slice 3: Bounded allowlist-only detached named jobs (systemd --user) unit + real sshd tests.
// Uses only mocked openProcess handles and a disposable fake systemctl script over 127.0.0.1 sshd.
// Never touches, probes, or starts the developer machine's real systemctl or systemd services.
import assert from "node:assert/strict";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { RemoteError } from "@earendil-works/pi-env";
import { HttpError } from "../src/server/errors.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    type RemoteProcessHandle,
    type RemoteProcessOpenOptions,
} from "../src/server/extensions/remote-machines/connections.ts";
import {
    DEFAULT_DETACHED_JOB_MAX_STDOUT_BYTES,
    DetachedJobsManager,
    parseSystemctlShowOutput,
    unsupportedPlatformReason,
    type DetachedJobRunOptions,
} from "../src/server/extensions/remote-machines/detached-jobs.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import { type SshdFixture, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-detached-jobs-")));
const currentUser = userInfo().username;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const sshdResult = await startSshdOrSkip({ baseDir: tempRoot });
const sshdSkip = sshdResult.skip;
const sshd = sshdResult.fixture;

after(async () => {
    await sshd?.stop();

    try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        // Best-effort temp cleanup.
    }
});

interface FakeUnit {
    id: string;
    loadState: string;
    activeState: string;
    subState: string;
    result: string;
    invocationId: string;
}

interface FakeState {
    busError?: string;
    delayStartMs?: number;
    units: Record<string, FakeUnit>;
}

interface FakeInvocation {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
}

function inactiveUnit(id = "worker.service"): FakeUnit {
    return {
        id,
        loadState: "loaded",
        activeState: "inactive",
        subState: "dead",
        result: "success",
        invocationId: "",
    };
}

function createFakeSystemctl(dir: string, initial: FakeState) {
    const stateDir = join(dir, "fake-systemctl-state");
    const command = join(dir, "fake-systemctl");
    const writeState = (s: FakeState): void =>
        writeFileSync(join(stateDir, "state.json"), JSON.stringify(s), { mode: 0o600 });

    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeState(initial);

    const script = [
        `#!${process.execPath}`,
        'const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");',
        "const dir=process.env.FAKE_SYSTEMCTL_STATE_DIR;",
        'if(!dir){process.stderr.write("no state dir\\n");process.exit(2);}',
        'const sf=path.join(dir,"state.json"),lf=path.join(dir,"invocations.jsonl");',
        "const argv=process.argv.slice(2);",
        'fs.appendFileSync(lf,JSON.stringify({argv,env:{LC_ALL:process.env.LC_ALL,SYSTEMD_PAGER:process.env.SYSTEMD_PAGER,SYSTEMD_COLORS:process.env.SYSTEMD_COLORS}})+"\\n");',
        'const st=JSON.parse(fs.readFileSync(sf,"utf8"));',
        'if(st.busError){process.stderr.write(st.busError+"\\n");process.exit(1);}',
        'const sep=argv.indexOf("--"),unit=sep>=0?argv[sep+1]:"",verb=argv[1];',
        'if(verb==="show"){',
        '  const e=st.units[unit]||{id:unit,loadState:"not-found",activeState:"inactive",subState:"dead",result:"success",invocationId:""};',
        '  process.stdout.write([`Id=${e.id}`,`LoadState=${e.loadState}`,`ActiveState=${e.activeState}`,`SubState=${e.subState}`,`InvocationID=${e.invocationId}`,`Result=${e.result}`,"MainPID=99999","ExecStart={ path=/bin/secret }","Environment=SECRET=no-leak",""].join("\\n"));',
        "  process.exit(0);",
        "}",
        "const finish=()=>{",
        '  const cur=JSON.parse(fs.readFileSync(sf,"utf8")),e=cur.units[unit];',
        '  if(!e){process.stderr.write("not found\\n");process.exit(5);}',
        '  if(verb==="start"){e.activeState="active";e.subState="running";e.result="success";if(!e.invocationId)e.invocationId=crypto.randomBytes(16).toString("hex");}',
        '  else if(verb==="stop"){e.activeState="inactive";e.subState="dead";e.result="success";e.invocationId="";}',
        "  else process.exit(2);",
        "  fs.writeFileSync(sf,JSON.stringify(cur));process.exit(0);",
        "};",
        'if(verb==="start"&&st.delayStartMs>0)setTimeout(finish,st.delayStartMs);else finish();',
        "",
    ].join("\n");

    writeFileSync(command, script, { mode: 0o700 });
    chmodSync(command, 0o700);

    return {
        command,
        stateDir,
        writeState,
        invocations(): FakeInvocation[] {
            try {
                return readFileSync(join(stateDir, "invocations.jsonl"), "utf8")
                    .split(/\r?\n/)
                    .filter((l) => l.length > 0)
                    .map((l) => JSON.parse(l) as FakeInvocation);
            } catch {
                return [];
            }
        },
    };
}

function mockRuntime(
    openProcess?: (id: string, options: RemoteProcessOpenOptions) => Promise<RemoteProcessHandle>,
): Pick<RemoteMachinesRuntime, "connections"> {
    const connections =
        openProcess === undefined
            ? undefined
            : ({ openProcess } as unknown as ReturnType<RemoteMachinesRuntime["connections"]>);

    return { connections: () => connections };
}

function runOpts(overrides: Partial<DetachedJobRunOptions> = {}): DetachedJobRunOptions {
    return {
        machineId: "box",
        jobId: "worker",
        unit: "worker.service",
        cwd: "/tmp",
        platform: "linux",
        trustToken: "trust-1",
        assertAuthorized: () => {},
        ...overrides,
    };
}

function fakeProc(exited: Promise<number>, onClose = () => {}): RemoteProcessHandle {
    return { pid: 10, exited, write: () => {}, closeStdin: () => {}, close: onClose };
}

async function seedSshMachine(dataDir: string, id: string, fixture: SshdFixture): Promise<void> {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id,
        name: `Machine ${id}`,
        host: "127.0.0.1",
        port: fixture.port,
        user: currentUser,
        identityFile: fixture.userKeyFile,
    });
    await registry.setPlatform(id, { platform: "linux", arch: hostArch, home: fixture.home });

    const pub = readFileSync(`${fixture.hostKeyFile}.pub`, "utf8").trim();

    writeFileSync(join(remoteDir, "known_hosts"), `${hostKeyAlias(id)} ${pub}\n`, { mode: 0o600 });
}

describe("detached jobs unit validation, parser, and safety bounds", () => {
    test("rejects invalid unit names before touching connections", async () => {
        let called = 0;
        const manager = new DetachedJobsManager(
            mockRuntime(async () => {
                called += 1;

                throw new Error("should not run");
            }),
        );

        for (const unit of [
            "worker@1.service",
            "../worker.service",
            "a..b.service",
            "dir/worker.service",
            "--system.service",
            "-flag.service",
            "worker*.service",
            "work?r.service",
            "my worker.service",
            "worker.timer",
            "",
        ]) {
            const res = await manager.status(runOpts({ unit }));

            assert.equal(res.ok, false);
            assert.equal(res.kind, "invalid-unit");
            assert.equal(res.freshness, "unknown");
            assert.equal(res.retrySafe, false);
        }

        assert.equal(called, 0);
    });

    test("parseSystemctlShowOutput filters fields, strips ANSI, rejects aliases, non-loaded, and oversized", () => {
        const raw = [
            "\x1b[32mId=worker.service\x1b[0m",
            "LoadState=loaded",
            "ActiveState=active",
            "SubState=\x1b[31mrunning\x1b[0m",
            "Result=success",
            "InvocationID=ABCDEF0123456789abcdef0123456789",
            "MainPID=54321",
            "ExecStart={ path=/bin/secret }",
            "Environment=API_KEY=supersecret",
        ].join("\n");
        const parsed = parseSystemctlShowOutput(raw, "worker.service", 1_700_000_000_000);

        assert.equal(parsed.ok, true);
        assert.deepEqual(parsed.status, {
            unit: "worker.service",
            manager: "systemd-user",
            loadState: "loaded",
            activeState: "active",
            subState: "running",
            result: "success",
            invocationId: "abcdef0123456789abcdef0123456789",
            observedAt: 1_700_000_000_000,
        });
        assert.ok(!/54321|supersecret|\x1b/.test(JSON.stringify(parsed)));

        const alias = parseSystemctlShowOutput(
            "Id=other.service\nLoadState=loaded\n",
            "worker.service",
            1,
        );

        assert.equal(alias.ok, false);
        assert.equal(alias.kind, "alias-rejected");

        const notFound = parseSystemctlShowOutput(
            "Id=worker.service\nLoadState=not-found\n",
            "worker.service",
            1,
        );

        assert.equal(notFound.ok, false);
        assert.equal(notFound.kind, "not-found");

        for (const bad of ["masked", "bad-setting", "error", "stub"]) {
            const u = parseSystemctlShowOutput(
                `Id=worker.service\nLoadState=${bad}\n`,
                "worker.service",
                1,
            );

            assert.equal(u.ok, false);
            assert.equal(u.kind, "unavailable");
        }

        const big = parseSystemctlShowOutput(
            `Id=worker.service\nLoadState=loaded\nX=${"a".repeat(DEFAULT_DETACHED_JOB_MAX_STDOUT_BYTES)}`,
            "worker.service",
            1,
        );

        assert.equal(big.ok, false);
        assert.equal(big.kind, "failed");
    });

    test("platform refusal, daemon without process feature, fatal rethrows, and concurrency 429", async () => {
        let opens = 0;
        const manager = new DetachedJobsManager(
            mockRuntime(async () => {
                opens += 1;

                throw new RemoteError({
                    code: "not_supported",
                    message: "daemon lacks process feature",
                });
            }),
        );

        for (const platform of ["darwin", "win32", "android", "freebsd"]) {
            assert.ok(unsupportedPlatformReason(platform) !== null);
            const res = await manager.status(runOpts({ platform }));

            assert.equal(res.ok, false);
            assert.equal(res.kind, "unavailable");
        }

        assert.equal(unsupportedPlatformReason("linux"), null);
        assert.equal(unsupportedPlatformReason(undefined), null);
        assert.equal(opens, 0);

        const noProc = await manager.status(runOpts());

        assert.equal(noProc.ok, false);
        assert.equal(noProc.kind, "unavailable");
        assert.equal(opens, 1);

        await assert.rejects(
            () =>
                manager.status(
                    runOpts({
                        assertAuthorized: () => {
                            throw new HttpError(403, "Owner required.");
                        },
                    }),
                ),
            (err: unknown) => err instanceof HttpError && err.status === 403,
        );
        await assert.rejects(
            () =>
                new DetachedJobsManager(
                    mockRuntime(async () => {
                        throw new HostKeyChangedError("changed");
                    }),
                ).status(runOpts()),
            HostKeyChangedError,
        );
        await assert.rejects(
            () =>
                new DetachedJobsManager(
                    mockRuntime(async () => {
                        throw new HostKeyUnknownError("unknown");
                    }),
                ).status(runOpts()),
            HostKeyUnknownError,
        );

        const ac = new AbortController();

        ac.abort();
        await assert.rejects(
            () => manager.status(runOpts({ signal: ac.signal })),
            (err: unknown) => err instanceof Error && err.name === "AbortError",
        );

        let release!: () => void;
        const capped = new DetachedJobsManager(
            mockRuntime(async (_id, opts) => {
                assert.equal(opts.requirePlatform, "linux");

                return fakeProc(
                    new Promise<number>((r) => {
                        release = () => r(0);
                    }),
                    () => release(),
                );
            }),
            { maxPerMachine: 1, maxTotal: 1 },
        );
        const first = capped.status(runOpts());

        await assert.rejects(
            () => capped.status(runOpts({ jobId: "second" })),
            (err: unknown) => err instanceof HttpError && err.status === 429,
        );
        capped.terminateAll();
        await first;
        assert.equal(capped.activeCount(), 0);
    });

    test("transport drop mid-start or follow-up show returns uncertain with zero auto-retry", async () => {
        const showOut = Buffer.from(
            "Id=worker.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nResult=success\nInvocationID=\n",
        );

        for (const dropOn of ["start", "followUp"] as const) {
            const verbs: string[] = [];
            let showCount = 0;
            const manager = new DetachedJobsManager(
                mockRuntime(async (_id, opts) => {
                    const verb = opts.argv[2] ?? "";

                    verbs.push(verb);

                    if (verb === "show") {
                        showCount += 1;

                        if (dropOn === "followUp" && showCount === 2) {
                            return fakeProc(
                                Promise.reject(
                                    new RemoteError({
                                        code: "unknown",
                                        message: "lost",
                                        lost: true,
                                    }),
                                ),
                            );
                        }

                        opts.onStdout(showOut);

                        return fakeProc(Promise.resolve(0));
                    }

                    return dropOn === "start"
                        ? fakeProc(
                              Promise.reject(
                                  new RemoteError({ code: "unknown", message: "lost", lost: true }),
                              ),
                          )
                        : fakeProc(Promise.resolve(0));
                }),
            );
            const res = await manager.start(runOpts());

            assert.equal(res.ok, false);
            assert.equal(res.kind, "uncertain");
            assert.equal(res.freshness, "unknown");
            assert.equal(res.retrySafe, false);
            assert.equal(res.lastKnown?.activeState, "inactive");
            assert.equal(verbs.filter((v) => v === "start").length, 1);
        }
    });
});

describe("detached jobs over real loopback sshd", () => {
    test("lifecycle survives SSH disconnect/reconnect with identical invocationId", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const caseDir = join(tempRoot, "sshd-lifecycle");
        const dataDir = join(caseDir, "data");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const fake = createFakeSystemctl(caseDir, { units: { "worker.service": inactiveUnit() } });
        const runtime = createRemoteMachinesRuntime({ dataDir });
        const manager = new DetachedJobsManager(runtime, {
            managerCommand: fake.command,
            managerEnv: { FAKE_SYSTEMCTL_STATE_DIR: fake.stateDir },
        });

        try {
            const initial = await manager.status(runOpts({ cwd: sshd.home }));

            assert.equal(initial.ok, true);
            assert.equal(initial.freshness, "live");
            assert.equal(initial.status.activeState, "inactive");
            assert.equal(initial.status.subState, "dead");
            assert.equal(initial.status.invocationId, null);

            const started = await manager.start(runOpts({ cwd: sshd.home }));

            assert.equal(started.ok, true);
            assert.equal(started.status.activeState, "active");
            assert.equal(started.status.subState, "running");
            assert.match(started.status.invocationId ?? "", /^[0-9a-f]{32}$/);
            const inv1 = started.status.invocationId!;

            // Drop SSH completely; verify lastKnown stays keyed by (machineId, jobId, unit, trustToken).
            runtime.connections()?.close("box");
            assert.equal(
                manager.getLastKnown("box", "worker", "worker.service", "trust-1")?.invocationId,
                inv1,
            );
            assert.equal(manager.getLastKnown("box", "worker", "worker.service", "wrong"), null);
            assert.equal(manager.getLastKnown("box", "worker", "other.service", "trust-1"), null);

            // Reconnect over a fresh SSH connection; exact same invocationId proves survival.
            const reconnected = await manager.status(runOpts({ cwd: sshd.home }));

            assert.equal(reconnected.ok, true);
            assert.equal(reconnected.freshness, "live");
            assert.equal(reconnected.status.activeState, "active");
            assert.equal(reconnected.status.subState, "running");
            assert.equal(reconnected.status.invocationId, inv1);

            const stopped = await manager.stop(runOpts({ cwd: sshd.home }));

            assert.equal(stopped.ok, true);
            assert.equal(stopped.status.activeState, "inactive");
            assert.equal(stopped.status.subState, "dead");
            assert.equal(stopped.status.invocationId, null);

            for (const entry of fake.invocations()) {
                assert.equal(entry.argv[0], "--user");
                assert.equal(entry.env.LC_ALL, "C");
                assert.equal(entry.env.SYSTEMD_PAGER, "");
                assert.equal(entry.env.SYSTEMD_COLORS, "0");
            }
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });

    test("alias rejection refuses status, start, and stop with 0 start/stop invocations", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const caseDir = join(tempRoot, "sshd-alias");
        const dataDir = join(caseDir, "data");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const fake = createFakeSystemctl(caseDir, {
            units: { "alias.service": inactiveUnit("other.service") },
        });
        const runtime = createRemoteMachinesRuntime({ dataDir });
        const manager = new DetachedJobsManager(runtime, {
            managerCommand: fake.command,
            managerEnv: { FAKE_SYSTEMCTL_STATE_DIR: fake.stateDir },
        });

        try {
            for (const action of ["status", "start", "stop"] as const) {
                const res = await manager.run(
                    action,
                    runOpts({ cwd: sshd.home, unit: "alias.service" }),
                );

                assert.equal(res.ok, false);
                assert.equal(res.kind, "alias-rejected");
                assert.equal(res.freshness, "unknown");
                assert.equal(res.retrySafe, false);
            }

            assert.equal(
                fake.invocations().filter((e) => e.argv[1] === "start" || e.argv[1] === "stop")
                    .length,
                0,
            );
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });

    test("missing binary, unavailable user bus, timeout uncertainty, and non-destructive clearJob", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const caseDir = join(tempRoot, "sshd-prereqs");
        const dataDir = join(caseDir, "data");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const runtime = createRemoteMachinesRuntime({ dataDir });

        try {
            const missingRes = await new DetachedJobsManager(runtime, {
                managerCommand: join(caseDir, "missing-systemctl-binary"),
            }).status(runOpts({ cwd: sshd.home }));

            assert.equal(missingRes.ok, false);
            assert.equal(missingRes.kind, "unavailable");

            const fake = createFakeSystemctl(caseDir, {
                busError: "Failed to connect to bus: No medium found (SECRET_TOKEN_XYZ)",
                units: { "worker.service": inactiveUnit() },
            });
            const busRes = await new DetachedJobsManager(runtime, {
                managerCommand: fake.command,
                managerEnv: { FAKE_SYSTEMCTL_STATE_DIR: fake.stateDir },
            }).status(runOpts({ cwd: sshd.home }));

            assert.equal(busRes.ok, false);
            assert.equal(busRes.kind, "unavailable");
            assert.ok(!busRes.reason.includes("SECRET_TOKEN_XYZ"));

            fake.writeState({ delayStartMs: 2_000, units: { "worker.service": inactiveUnit() } });
            const timedOut = await new DetachedJobsManager(runtime, {
                timeoutMs: 600,
                managerCommand: fake.command,
                managerEnv: { FAKE_SYSTEMCTL_STATE_DIR: fake.stateDir },
            }).start(runOpts({ cwd: sshd.home }));

            assert.equal(timedOut.ok, false);
            assert.equal(timedOut.kind, "uncertain");
            assert.equal(timedOut.freshness, "unknown");
            assert.equal(timedOut.retrySafe, false);
            assert.equal(fake.invocations().filter((e) => e.argv[1] === "start").length, 1);

            fake.writeState({ units: { "worker.service": inactiveUnit() } });
            const cleanMgr = new DetachedJobsManager(runtime, {
                managerCommand: fake.command,
                managerEnv: { FAKE_SYSTEMCTL_STATE_DIR: fake.stateDir },
            });
            const started = await cleanMgr.start(runOpts({ cwd: sshd.home }));

            assert.equal(started.ok, true);
            const inv = started.status.invocationId!;

            cleanMgr.clearJob("box", "worker");
            assert.equal(cleanMgr.getLastKnown("box", "worker", "worker.service", "trust-1"), null);
            assert.equal(fake.invocations().filter((e) => e.argv[1] === "stop").length, 0);

            const stillRunning = await cleanMgr.status(runOpts({ cwd: sshd.home }));

            assert.equal(stillRunning.ok, true);
            assert.equal(stillRunning.status.activeState, "active");
            assert.equal(stillRunning.status.invocationId, inv);

            cleanMgr.terminateMachine("box");
            assert.equal(cleanMgr.getLastKnown("box", "worker", "worker.service", "trust-1"), null);
            assert.equal(fake.invocations().filter((e) => e.argv[1] === "stop").length, 0);
        } finally {
            runtime.close();
        }
    });
});
