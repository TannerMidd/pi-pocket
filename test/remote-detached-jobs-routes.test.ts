import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { HttpError } from "../src/server/errors.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import {
    type DetachedJobAction,
    type DetachedJobFailure,
    type DetachedJobResult,
    type DetachedJobRunOptions,
    type DetachedJobsRunner,
    type DetachedJobStatusSnapshot,
    type DetachedJobSuccess,
    registerDetachedJobsRoutes,
    validateDetachedJobActionBody,
    validateDetachedJobStatusBody,
} from "../src/server/extensions/remote-machines/detached-jobs-route.ts";
import { MAX_DETACHED_JOBS_PER_MACHINE } from "../src/server/extensions/remote-machines/registry.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import type { ExtensionWeb, WebHandler } from "../src/server/host.ts";

const OWNER = { id: "owner-1", name: "Owner", role: "owner" } as const;
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDetachedJobsHostKeyAlpha1234567890";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDetachedJobsHostKeyBravo0987654321";

after(() => {
    cleanUp();
});

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });

    return { promise, resolve };
}

function fakeSsh(name: string, versionOutput = "OpenSSH_9.6p1, OpenSSL 3.0"): string {
    const dir = join(root, `jobs-ssh-${name}`);
    const script = join(dir, "ssh-stub");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        script,
        `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(`${versionOutput}\n`)});\nprocess.exit(0);\n`,
        { mode: 0o755 },
    );
    chmodSync(script, 0o755);

    return script;
}

function snap(
    unit = "worker.service",
    activeState: "active" | "inactive" = "active",
): DetachedJobStatusSnapshot {
    return {
        unit,
        manager: "systemd-user",
        loadState: "loaded",
        activeState,
        subState: activeState === "active" ? "running" : "dead",
        result: "success",
        invocationId: "inv-1234",
        observedAt: 1_700_000_000_000,
    };
}

function okResult(action: DetachedJobAction, opts: DetachedJobRunOptions): DetachedJobSuccess {
    return {
        ok: true,
        action,
        machineId: opts.machineId,
        jobId: opts.jobId,
        unit: opts.unit,
        freshness: "live",
        status: snap(opts.unit, action === "stop" ? "inactive" : "active"),
    };
}

function actionBody(action: "start" | "stop", unit = "worker.service", machineId = "devbox") {
    return { confirmed: true, machineId, unit, action };
}

async function createHarness(
    name: string,
    opts?: {
        readonly sshVersion?: string;
        readonly platform?: "linux" | "darwin" | "win32" | "android";
        readonly defaultJob?: boolean;
    },
) {
    const dir = join(root, `jobs-route-${name}`);
    const remoteDir = join(dir, "x.pocket-remote");
    let liveRole: "owner" | "guest" | "viewer" | undefined = "owner";
    const authListeners = new Set<() => void>();
    const runtime = createRemoteMachinesRuntime(
        {
            dataDir: dir,
            roleOf: (id) => (id === OWNER.id ? liveRole : undefined),
            onOwnerAuthChanged: (fn) => {
                authListeners.add(fn);

                return () => authListeners.delete(fn);
            },
        },
        { ssh: fakeSsh(name, opts?.sshVersion), client: false },
    );

    const routes = new Map<string, { handle: WebHandler; access?: string }>();
    const sent: string[] = [];
    const web = {
        route(method: string, path: string, handle: WebHandler, rOpts?: { access?: string }) {
            routes.set(`${method} ${path}`, { handle, access: rOpts?.access });
        },
        send(event: string) {
            sent.push(event);
        },
        error(status: number, message: string) {
            return Object.assign(new Error(message), { status });
        },
    } as unknown as ExtensionWeb;

    const calls: { action: DetachedJobAction; opts: DetachedJobRunOptions }[] = [];
    const cleared: { machineId: string; jobId: string }[] = [];
    const lastKnown = new Map<string, DetachedJobStatusSnapshot>();
    let stamp: string | undefined = "stamp-1";
    let impl: (
        a: DetachedJobAction,
        o: DetachedJobRunOptions,
    ) => Promise<DetachedJobResult> = async (a, o) => okResult(a, o);

    const run = async (action: DetachedJobAction, o: DetachedJobRunOptions) => {
        calls.push({ action, opts: o });

        return await impl(action, o);
    };

    const manager: DetachedJobsRunner = {
        status: (o) => run("status", o),
        start: (o) => run("start", o),
        stop: (o) => run("stop", o),
        getLastKnown: (m, j, u, t) => lastKnown.get(`${m}|${j}|${u}|${t}`) ?? null,
        clearJob: (machineId, jobId) => {
            cleared.push({ machineId, jobId });

            for (const k of [...lastKnown.keys()]) {
                if (k.startsWith(`${machineId}|${jobId}|`)) {
                    lastKnown.delete(k);
                }
            }
        },
        terminateMachine: () => {},
        terminateActive: () => {},
        terminateAll: () => {},
        activeCount: () => 0,
    };

    const dispose = registerDetachedJobsRoutes(web, runtime, manager, {
        machineStamp: () => stamp,
    });

    await runtime.registry.add({
        id: "devbox",
        name: "Dev Box",
        mode: "managed",
        host: "127.0.0.1",
    });
    await runtime.registry.setPlatform("devbox", {
        platform: opts?.platform ?? "linux",
        arch: "x64",
        home: "/home/dev",
    });

    if (opts?.defaultJob !== false) {
        await runtime.registry.addDetachedJob("devbox", {
            id: "worker",
            name: "Worker",
            unit: "worker.service",
        });
    }

    const acceptKey = (id: string, key = KEY_A): void => {
        const kh = join(remoteDir, "known_hosts");

        mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        writeFileSync(kh, `${hostKeyAlias(id)} ${key}\n`, { mode: 0o600 });
        chmodSync(kh, 0o600);
        runtime.invalidateKnownHosts();
        runtime.sync();
    };

    const forgetKey = (id: string): void => {
        rmSync(join(remoteDir, "known_hosts"), { force: true });
        runtime.invalidateKnownHosts();
        runtime.terminateMcp(id, undefined, "Host key forgotten.");
        runtime.sync();
    };

    acceptKey("devbox");

    const invoke = async (
        key: string,
        req?: {
            params?: Record<string, string>;
            body?: unknown;
            user?: unknown;
            signal?: AbortSignal;
        },
    ) => {
        const route = routes.get(key);

        assert.ok(route !== undefined, `missing route ${key}`);

        return await route.handle({
            method: key.split(" ")[0],
            params: req?.params ?? { id: "devbox", jobId: "worker" },
            query: new URLSearchParams(),
            body: req?.body ?? {},
            user: req !== undefined && "user" in req ? req.user : OWNER,
            signal: req?.signal ?? new AbortController().signal,
            sessions: () => [],
        } as unknown as Parameters<WebHandler>[0]);
    };

    return {
        dir,
        runtime,
        routes,
        sent,
        calls,
        cleared,
        lastKnown,
        setRole: (r: "owner" | "guest" | "viewer" | undefined) => {
            liveRole = r;
        },
        fireAuthChanged: () => {
            for (const fn of [...authListeners]) {
                fn();
            }
        },
        setStamp: (next: string | undefined) => {
            stamp = next;
        },
        setImpl: (next: typeof impl) => {
            impl = next;
        },
        acceptKey,
        forgetKey,
        invoke,
        close: () => {
            dispose();
            runtime.close(false);
        },
    };
}

async function expectStatus(p: Promise<unknown>, status: number, label: string): Promise<void> {
    await assert.rejects(
        () => p,
        (err: unknown) => {
            assert.equal(
                (err as { status?: number }).status,
                status,
                `${label}: got ${String(err)}`,
            );

            return true;
        },
    );
}

test(
    "1. Config CRUD: allowlist validation, max 8 cap, GET zero-SSH, DELETE never stops",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("crud", { defaultJob: false });

        try {
            const badBodies: unknown[] = [
                null,
                [],
                { id: "bad", unit: "worker@1.service" },
                { id: "bad", unit: "worker@.service" },
                { id: "bad", unit: "worker.timer" },
                { id: "bad", unit: "worker" },
                { id: "bad", unit: "a..b.service" },
                { id: "bad", unit: "sub/worker.service" },
                { id: "bad", unit: "--all.service" },
                { id: "bad", unit: "-x.service" },
                { id: "bad", unit: "worker.service", manager: "launchd" },
                { id: "bad", unit: "worker.service", command: "bash" },
                { id: "bad", unit: "worker.service", argv: ["--user"] },
                JSON.parse('{"id":"bad","unit":"worker.service","__proto__":{"x":1}}'),
            ];

            for (const body of badBodies) {
                await expectStatus(
                    h.invoke("POST machines/:id/jobs", { params: { id: "devbox" }, body }),
                    400,
                    "bad add",
                );
            }

            for (let i = 1; i <= MAX_DETACHED_JOBS_PER_MACHINE; i += 1) {
                const added = (await h.invoke("POST machines/:id/jobs", {
                    params: { id: "devbox" },
                    body: { id: `job-${i}`, name: `Job ${i}`, unit: `job-${i}.service` },
                })) as { job: { id: string; manager: string; unit: string } };

                assert.equal(added.job.id, `job-${i}`);
                assert.equal(added.job.manager, "systemd-user");
            }

            await expectStatus(
                h.invoke("POST machines/:id/jobs", {
                    params: { id: "devbox" },
                    body: { id: "job-1", unit: "x.service" },
                }),
                409,
                "duplicate id",
            );
            await expectStatus(
                h.invoke("POST machines/:id/jobs", {
                    params: { id: "devbox" },
                    body: { id: "job-9", unit: "job-1.service" },
                }),
                409,
                "duplicate unit",
            );
            await expectStatus(
                h.invoke("POST machines/:id/jobs", {
                    params: { id: "devbox" },
                    body: { id: "job-9", unit: "job-9.service" },
                }),
                409,
                "cap > 8",
            );

            const token = h.runtime.testTrustToken("devbox")!;
            const s1 = snap("job-1.service", "active");

            h.lastKnown.set(`devbox|job-1|job-1.service|${token}`, s1);

            const list = (await h.invoke("GET machines/:id/jobs", {
                params: { id: "devbox" },
            })) as {
                supported: boolean;
                unavailableReason: string | null;
                jobs: { freshness: string; lastKnown: DetachedJobStatusSnapshot | null }[];
            };

            assert.equal(list.supported, true);
            assert.equal(list.unavailableReason, null);
            assert.equal(list.jobs.length, 8);
            assert.equal(list.jobs[0]!.freshness, "last-known");
            assert.deepEqual(list.jobs[0]!.lastKnown, s1);
            assert.equal(list.jobs[1]!.freshness, "unknown");
            assert.equal(list.jobs[1]!.lastKnown, null);
            assert.equal(h.calls.length, 0);

            const deleted = await h.invoke("DELETE machines/:id/jobs/:jobId", {
                params: { id: "devbox", jobId: "job-1" },
            });

            assert.deepEqual(deleted, { ok: true, remoteUnchanged: true });
            assert.equal(h.calls.length, 0);
            assert.deepEqual(h.cleared, [{ machineId: "devbox", jobId: "job-1" }]);
            assert.ok(h.sent.includes("changed"));

            await expectStatus(
                h.invoke("GET machines/:id/jobs", { params: { id: "missing" } }),
                404,
                "missing machine",
            );
            await expectStatus(
                h.invoke("DELETE machines/:id/jobs/:jobId", {
                    params: { id: "devbox", jobId: "job-1" },
                }),
                404,
                "missing job",
            );

            const audit = await h.runtime.audit.read({ machine: "devbox" });

            assert.ok(audit.some((e) => e.kind === "edit" && e.detail === "job add job-1"));
            assert.ok(audit.some((e) => e.kind === "edit" && e.detail === "job remove job-1"));
        } finally {
            h.close();
        }
    },
);

test(
    "2. Authority: all 6 routes require owner access and refuse guest/viewer/scoped/revoked users",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("auth");

        try {
            const cases = [
                { key: "GET machines/:id/jobs", body: {} },
                { key: "POST machines/:id/jobs", body: { id: "extra", unit: "extra.service" } },
                { key: "DELETE machines/:id/jobs/:jobId", body: {} },
                {
                    key: "POST machines/:id/jobs/:jobId/status",
                    body: { machineId: "devbox", unit: "worker.service" },
                },
                { key: "POST machines/:id/jobs/:jobId/start", body: actionBody("start") },
                { key: "POST machines/:id/jobs/:jobId/stop", body: actionBody("stop") },
            ];

            for (const c of cases) {
                assert.equal(h.routes.get(c.key)?.access, "owner");

                for (const user of [
                    undefined,
                    { id: "g1", name: "Guest", role: "guest" },
                    { id: "v1", name: "Viewer", role: "viewer" },
                    { id: "owner-1", name: "Scoped Owner", role: "owner", sessions: [1] },
                    { id: "s1", name: "Scoped Guest", role: "guest", sessions: [1] },
                ]) {
                    await expectStatus(
                        h.invoke(c.key, { body: c.body, user }),
                        403,
                        `${c.key} 403`,
                    );
                }
            }

            h.setRole("guest");

            for (const c of cases) {
                await expectStatus(h.invoke(c.key, { body: c.body }), 401, `${c.key} revoked`);
            }

            assert.equal(h.calls.length, 0);
            assert.equal((await h.runtime.registry.listDetachedJobs("devbox")).length, 1);
        } finally {
            h.close();
        }
    },
);

test(
    "3. Mid-flight owner demotion / onOwnerAuthChanged aborts signal and rejects with 401",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("midflight-auth");

        try {
            const started = deferred<AbortSignal>();
            const release = deferred();

            h.setImpl(async (action, opts) => {
                started.resolve(opts.signal!);
                await release.promise;

                return okResult(action, opts);
            });

            const pending = h.invoke("POST machines/:id/jobs/:jobId/start", {
                body: actionBody("start"),
            });
            const signal = await started.promise;

            assert.equal(signal.aborted, false);
            h.setRole("guest");
            h.fireAuthChanged();
            assert.equal(signal.aborted, true);
            release.resolve();
            await expectStatus(pending, 401, "owner demoted mid-flight");
        } finally {
            h.close();
        }
    },
);

test(
    "4. Mid-flight trust/machine/job changes abort with 409; GET clears stale-trust lastKnown",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("midflight-state");

        try {
            const token1 = h.runtime.testTrustToken("devbox")!;

            h.lastKnown.set(
                `devbox|worker|worker.service|${token1}`,
                snap("worker.service", "active"),
            );
            h.acceptKey("devbox", KEY_B);

            const rotated = (await h.invoke("GET machines/:id/jobs", {
                params: { id: "devbox" },
            })) as {
                jobs: { freshness: string; lastKnown: unknown }[];
            };

            assert.equal(rotated.jobs[0]!.freshness, "unknown");
            assert.equal(rotated.jobs[0]!.lastKnown, null);

            h.forgetKey("devbox");

            const forgotten = (await h.invoke("GET machines/:id/jobs", {
                params: { id: "devbox" },
            })) as {
                jobs: { lastKnown: unknown }[];
            };

            assert.equal(forgotten.jobs[0]!.lastKnown, null);
            h.acceptKey("devbox", KEY_A);

            const midFlight = async (trigger: () => Promise<unknown> | void, label: string) => {
                const started = deferred<AbortSignal>();
                const release = deferred();

                h.setImpl(async (a, o) => {
                    started.resolve(o.signal!);
                    await release.promise;

                    return okResult(a, o);
                });

                const pending = h.invoke("POST machines/:id/jobs/:jobId/stop", {
                    body: actionBody("stop"),
                });
                const signal = await started.promise;

                await trigger();
                assert.equal(signal.aborted, true, `${label}: signal should abort`);
                release.resolve();
                await expectStatus(pending, 409, label);
            };

            await midFlight(() => h.forgetKey("devbox"), "host key forgotten");
            h.acceptKey("devbox", KEY_A);

            await midFlight(async () => {
                await h.runtime.registry.update("devbox", { enabled: false });
                h.runtime.sync();
            }, "machine disabled");
            await h.runtime.registry.update("devbox", { enabled: true });
            h.runtime.sync();

            await midFlight(
                () => h.invoke("DELETE machines/:id/jobs/:jobId"),
                "job deleted via route",
            );

            await h.runtime.registry.addDetachedJob("devbox", {
                id: "worker",
                unit: "worker.service",
            });
            await midFlight(async () => {
                await h.runtime.registry.removeDetachedJob("devbox", "worker");
                await h.runtime.registry.addDetachedJob("devbox", {
                    id: "worker",
                    unit: "worker-v2.service",
                });
            }, "job unit replaced mid-flight");
        } finally {
            h.close();
        }
    },
);

test(
    "5. Exact confirmation binding: 400 on bad fields/extra keys, 409 on stored unit mismatch",
    { timeout: 30_000 },
    async () => {
        assert.deepEqual(
            validateDetachedJobStatusBody(
                { machineId: "devbox", unit: "worker.service" },
                "devbox",
                "worker.service",
            ),
            { machineId: "devbox", unit: "worker.service" },
        );
        assert.deepEqual(
            validateDetachedJobActionBody(actionBody("start"), "devbox", "worker.service", "start"),
            actionBody("start"),
        );

        for (const extra of [
            "command",
            "argv",
            "flags",
            "system",
            "enable",
            "restart",
            "kill",
            "pid",
        ]) {
            assert.throws(
                () =>
                    validateDetachedJobActionBody(
                        { ...actionBody("start"), [extra]: 1 },
                        "devbox",
                        "worker.service",
                        "start",
                    ),
                (err: unknown) => err instanceof HttpError && err.status === 400,
            );
        }

        const h = await createHarness("binding");

        try {
            const badStartBodies: unknown[] = [
                { confirmed: false, machineId: "devbox", unit: "worker.service", action: "start" },
                { confirmed: "true", machineId: "devbox", unit: "worker.service", action: "start" },
                { machineId: "devbox", unit: "worker.service", action: "start" },
                actionBody("stop"),
                { confirmed: true, machineId: "devbox", unit: "worker.service", action: "restart" },
                actionBody("start", "worker.service", "otherbox"),
                actionBody("start", "worker@.service"),
                actionBody("start", "worker.timer"),
                { ...actionBody("start"), kill: true },
            ];

            for (const body of badStartBodies) {
                await expectStatus(
                    h.invoke("POST machines/:id/jobs/:jobId/start", { body }),
                    400,
                    "bad start",
                );
            }

            await expectStatus(
                h.invoke("POST machines/:id/jobs/:jobId/status", {
                    body: { machineId: "devbox", unit: "worker.service", flags: "--all" },
                }),
                400,
                "status extra key",
            );

            await h.runtime.registry.removeDetachedJob("devbox", "worker");
            await h.runtime.registry.addDetachedJob("devbox", {
                id: "worker",
                unit: "worker-v2.service",
            });

            await expectStatus(
                h.invoke("POST machines/:id/jobs/:jobId/status", {
                    body: { machineId: "devbox", unit: "worker.service" },
                }),
                409,
                "status stale unit",
            );
            await expectStatus(
                h.invoke("POST machines/:id/jobs/:jobId/start", { body: actionBody("start") }),
                409,
                "start stale unit",
            );
            assert.equal(h.calls.length, 0);
        } finally {
            h.close();
        }
    },
);

test(
    "6. Uncertain pass-through (single call, no retry) and unsupported SSH rejection",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("uncertain");

        try {
            const uncertain: DetachedJobFailure = {
                ok: false,
                action: "start",
                kind: "uncertain",
                machineId: "devbox",
                jobId: "worker",
                unit: "worker.service",
                freshness: "unknown",
                reason: "SSH dropped after issuing start.",
                lastKnown: snap("worker.service", "inactive"),
                retrySafe: false,
            };

            h.setImpl(async () => uncertain);

            const res = await h.invoke("POST machines/:id/jobs/:jobId/start", {
                body: actionBody("start"),
            });

            assert.deepEqual(res, uncertain);
            assert.equal(h.calls.length, 1);
        } finally {
            h.close();
        }

        const old = await createHarness("old-ssh", { sshVersion: "OpenSSH_7.9p1, OpenSSL 1.1" });

        try {
            await expectStatus(
                old.invoke("POST machines/:id/jobs/:jobId/status", {
                    body: { machineId: "devbox", unit: "worker.service" },
                }),
                400,
                "old ssh",
            );
            assert.equal(old.calls.length, 0);
        } finally {
            old.close();
        }
    },
);

test(
    "7. Non-Linux platforms return honest supported: false + OS-specific unavailableReason",
    { timeout: 30_000 },
    async () => {
        for (const [platform, pattern] of [
            ["darwin", /macOS.*launchd/i],
            ["win32", /Windows/i],
            ["android", /Android\/Termux/i],
        ] as const) {
            const h = await createHarness(`plat-${platform}`, { platform });

            try {
                const res = (await h.invoke("GET machines/:id/jobs", {
                    params: { id: "devbox" },
                })) as {
                    supported: boolean;
                    unavailableReason: string | null;
                };

                assert.equal(res.supported, false);
                assert.match(res.unavailableReason ?? "", pattern);
                assert.equal(h.calls.length, 0);
            } finally {
                h.close();
            }
        }
    },
);

test(
    "8. Zero untrusted remote content written to audit.jsonl or machineLog",
    { timeout: 30_000 },
    async () => {
        const h = await createHarness("no-leak");

        try {
            const statusSentinel = "REMOTE_STATUS_SENTINEL_9911";
            const errSentinel = "REMOTE_STDERR_SENTINEL_7733";

            h.setImpl(async (action, opts) =>
                action === "status"
                    ? {
                          ...okResult("status", opts),
                          status: { ...snap(opts.unit), subState: statusSentinel },
                          note: statusSentinel,
                      }
                    : {
                          ok: false,
                          action,
                          kind: "failed",
                          machineId: opts.machineId,
                          jobId: opts.jobId,
                          unit: opts.unit,
                          freshness: "unknown",
                          reason: errSentinel,
                          lastKnown: null,
                          retrySafe: false,
                      },
            );

            await h.invoke("POST machines/:id/jobs/:jobId/status", {
                body: { machineId: "devbox", unit: "worker.service" },
            });
            await h.invoke("POST machines/:id/jobs/:jobId/start", { body: actionBody("start") });
            await h.invoke("POST machines/:id/jobs/:jobId/stop", { body: actionBody("stop") });

            assert.equal(h.calls.length, 3);
            assert.deepEqual(h.runtime.machineLog("devbox"), []);

            const auditPath = join(h.dir, "x.pocket-remote", "audit.jsonl");
            const raw = existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "";

            assert.equal(raw.includes(statusSentinel), false);
            assert.equal(raw.includes(errSentinel), false);
            assert.deepEqual(await h.runtime.audit.read({ machine: "devbox" }), []);
        } finally {
            h.close();
        }
    },
);
