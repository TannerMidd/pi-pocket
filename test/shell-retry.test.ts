// Regression tests for `!` shell task retries, terminal-state deduplication, and `#running` finish races.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId, TaskId, TaskState } from "@earendil-works/pi-durable";
import type { User } from "../src/server/config.ts";
import { runningNow } from "../src/server/running.ts";
import { Shell } from "../src/server/shell.ts";

let app: App;
const folder = join(root, "shell-retry");

before(async () => {
    mkdirSync(folder, { recursive: true });
    app = await openApp(scriptedModel(), join(root, "shell-retry-data"));
});

after(async () => {
    await app?.close();
    cleanUp();
});

const runningTasksFor = async (id: ConversationId) =>
    (await runningNow(app, owner(app))).find((session) => session.id === Number(id))?.tasks ?? [];

type MockTaskRecord = {
    id: TaskId;
    kind: string;
    conversationId: ConversationId;
    input: { command: string; by: string; name: string; context: boolean };
    state: TaskState<unknown, unknown>;
};

function makeShellHarnessFixture(initialItems: Record<string, number> = {}) {
    const requests = { items: { ...initialItems } };
    const tasks = new Map<number, MockTaskRecord>();
    const waiters = new Map<
        number,
        { promise: Promise<MockTaskRecord>; resolve: (r: MockTaskRecord) => void }
    >();
    let nextTaskId = 100;
    const ownerUser = { id: "owner-1", name: "Owner", role: "owner" } as unknown as User;

    const getWaiter = (taskId: number) => {
        let entry = waiters.get(taskId);

        if (entry === undefined) {
            let resolve!: (record: MockTaskRecord) => void;
            const promise = new Promise<MockTaskRecord>((res) => {
                resolve = res;
            });

            entry = { promise, resolve };
            waiters.set(taskId, entry);
        }

        return entry;
    };

    const settleTask = (taskId: number, state: TaskState<unknown, unknown>) => {
        const record = tasks.get(taskId);

        if (record === undefined) {
            return;
        }

        const updated: MockTaskRecord = { ...record, state };

        tasks.set(taskId, updated);

        if (state.status === "terminal") {
            getWaiter(taskId).resolve(updated);
        }
    };

    let onAfterCommit: ((taskId: number) => Promise<void> | void) | undefined;
    let onGetTask: ((taskId: number) => Promise<void> | void) | undefined;

    const mockApp = {
        requireSee: () => {},
        requireSteer: () => {},
        requireSteerIn: () => {},
        cwdOf: () => folder,
        workspaceUnavailable: () => undefined,
        requireDriver: async () => {},
        workspace: { hasRemoteMutationInFlight: () => false },
        conversation: async () => ({ submit: async () => {} }),
        hidden: { replace: (value: string) => value },
        guardOn: () => false,
        steeringUser: (_id: ConversationId, by: string) =>
            by === ownerUser.id ? ownerUser : undefined,
        harness: {
            commit: async <T>(run: (tx: unknown) => Promise<T> | T): Promise<T> => {
                let createdId: number | undefined;
                const result = await run({
                    doc: async () => requests,
                    task: async (taskId: TaskId) => tasks.get(Number(taskId)),
                    createTask: async (
                        _task: unknown,
                        input: MockTaskRecord["input"],
                        options: { conversationId: ConversationId },
                    ) => {
                        const id = nextTaskId++ as unknown as TaskId;

                        createdId = Number(id);
                        tasks.set(Number(id), {
                            id,
                            kind: "pocket.shell",
                            conversationId: options.conversationId,
                            input,
                            state: { status: "pending", checkpoint: { phase: "run" } },
                        });

                        return id;
                    },
                });

                if (createdId !== undefined && onAfterCommit !== undefined) {
                    await onAfterCommit(createdId);
                }

                return result;
            },
            getTask: async (taskId: TaskId) => {
                const snapshot = tasks.get(Number(taskId));

                if (onGetTask !== undefined) {
                    await onGetTask(Number(taskId));
                }

                return snapshot;
            },
            waitForTask: async (taskId: TaskId) => {
                const record = tasks.get(Number(taskId));

                if (record === undefined) {
                    throw new Error(`Task ${taskId} does not exist`);
                }

                if (record.state.status === "terminal") {
                    return record;
                }

                return getWaiter(Number(taskId)).promise;
            },
            abortTask: async (taskId: TaskId) => {
                const record = tasks.get(Number(taskId));

                if (record === undefined || record.state.status === "terminal") {
                    return "terminal";
                }

                settleTask(Number(taskId), {
                    status: "terminal",
                    outcome: { status: "aborted" },
                });

                return "marked";
            },
        },
    };

    const shell = new Shell(mockApp as never);

    return {
        shell,
        user: ownerUser,
        requests,
        tasks,
        settleTask,
        setOnAfterCommit: (fn: ((taskId: number) => Promise<void> | void) | undefined) => {
            onAfterCommit = fn;
        },
        setOnGetTask: (fn: ((taskId: number) => Promise<void> | void) | undefined) => {
            onGetTask = fn;
        },
        releaseAll: () => {
            for (const [taskId, entry] of waiters.entries()) {
                const record = tasks.get(taskId);

                if (record !== undefined) {
                    entry.resolve({
                        ...record,
                        state: { status: "terminal", outcome: { status: "aborted" } },
                    });
                }
            }
        },
    };
}

test("retrying a completed shell request returns the same task id and leaves the session idle", async () => {
    const id = await newSession(app, folder);
    const { taskId } = await app.shell.start(id, owner(app), {
        command: "echo ok",
        context: false,
        requestId: "done-1",
    });

    await until(
        async () =>
            (await app.harness.getTask(taskId as unknown as TaskId, context))?.state.status ===
            "terminal",
        "the shell command to finish",
    );
    await until(() => !app.shell.hasRunning(id), "shell running map to clear");
    assert.equal(app.shell.hasRunning(id), false);
    assert.deepEqual(await runningTasksFor(id), []);

    for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(
            await app.shell.start(id, owner(app), {
                command: "echo ok",
                context: false,
                requestId: "done-1",
            }),
            { taskId },
        );
        assert.equal(app.shell.hasRunning(id), false);
        assert.equal(app.isBusy(id), false);
        assert.deepEqual(await runningTasksFor(id), []);
    }

    const entries = (await app.transcripts.history(id, Number.MAX_SAFE_INTEGER)).filter(
        (entry) => entry.kind === "shell",
    );

    assert.equal(entries.length, 1);
});

test("retrying a failed or cancelled shell request returns the same task id and stays idle", async () => {
    const id = await newSession(app, folder);

    // Non-zero exit (failed command) reaches terminal state.
    const failed = await app.shell.start(id, owner(app), {
        command: "echo nope; exit 7",
        context: false,
        requestId: "fail-1",
    });

    await until(
        async () =>
            (await app.harness.getTask(failed.taskId as unknown as TaskId, context))?.state
                .status === "terminal",
        "the failed shell command to finish",
    );
    await until(() => !app.shell.hasRunning(id), "failed shell command to clear");
    assert.deepEqual(
        await app.shell.start(id, owner(app), {
            command: "echo nope; exit 7",
            context: false,
            requestId: "fail-1",
        }),
        failed,
    );
    assert.equal(app.shell.hasRunning(id), false);
    assert.deepEqual(await runningTasksFor(id), []);

    // In-flight shell command stays tracked, deduplicates retries, supports cancellation, and stays idle on post-cancel retry.
    const active = await app.shell.start(id, owner(app), {
        command: "echo active-start; sleep 30",
        context: false,
        requestId: "stop-1",
    });

    try {
        assert.equal(app.shell.hasRunning(id), true);
        assert.deepEqual(
            await app.shell.start(id, owner(app), {
                command: "echo active-start; sleep 30",
                context: false,
                requestId: "stop-1",
            }),
            active,
        );
        assert.equal(app.shell.hasRunning(id), true);
        await until(
            () => app.shell.printed(active.taskId) === "active-start\n",
            "the in-flight command to print",
        );
        await app.shell.stop(id, owner(app), active.taskId);
        await until(
            async () =>
                (await app.harness.getTask(active.taskId as unknown as TaskId, context))?.state
                    .status === "terminal",
            "the cancelled shell command to reach terminal",
        );
        await until(() => !app.shell.hasRunning(id), "cancelled shell command to clear");
    } finally {
        await app.shell.stop(id, owner(app), active.taskId).catch(() => {});
    }

    assert.deepEqual(
        await app.shell.start(id, owner(app), {
            command: "echo active-start; sleep 30",
            context: false,
            requestId: "stop-1",
        }),
        active,
    );
    assert.equal(app.shell.hasRunning(id), false);
    assert.deepEqual(await runningTasksFor(id), []);
});

test("in-flight shell task deduplicates retries and cleans up when aborted via abortRevoked", async () => {
    const id = await newSession(app, folder);
    const { user: guest } = app.config.addUser("Runner", "guest");
    let taskId: number | undefined;

    try {
        const started = await app.shell.start(id, guest, {
            command: "echo guest-work; sleep 30",
            context: false,
            requestId: "guest-1",
        });

        taskId = started.taskId;
        assert.equal(app.shell.hasRunning(id), true);
        assert.deepEqual(
            await app.shell.start(id, guest, {
                command: "echo guest-work; sleep 30",
                context: false,
                requestId: "guest-1",
            }),
            started,
        );
        assert.equal(app.shell.hasRunning(id), true);
        await until(
            () => app.shell.printed(started.taskId) === "guest-work\n",
            "guest shell command output",
        );

        app.config.removeUser(guest.id);
        await app.shell.abortRevoked([id], guest.id);
        await until(
            async () =>
                (await app.harness.getTask(started.taskId as unknown as TaskId, context))?.state
                    .status === "terminal",
            "revoked guest shell command to settle",
        );
        await until(() => !app.shell.hasRunning(id), "revoked guest shell command to clear");
        assert.equal(app.shell.hasRunning(id), false);
        assert.deepEqual(await runningTasksFor(id), []);
    } finally {
        app.config.removeUser(guest.id);

        if (taskId !== undefined) {
            await app.shell.stop(id, owner(app), taskId).catch(() => {});
        }
    }
});

test("retrying a known request in any non-live task state skips #running registration", async () => {
    const id = 7 as ConversationId;
    const cases: Array<{ label: string; state?: TaskState<unknown, unknown> }> = [
        {
            label: "completed",
            state: { status: "terminal", outcome: { status: "completed", result: null } },
        },
        {
            label: "failed",
            state: {
                status: "terminal",
                outcome: { status: "failed", error: { message: "boom" } },
            },
        },
        { label: "aborted", state: { status: "terminal", outcome: { status: "aborted" } } },
        {
            label: "faulted",
            state: {
                status: "terminal",
                outcome: { status: "faulted", error: { message: "crash" } },
            },
        },
        {
            label: "orphaned",
            state: { status: "terminal", outcome: { status: "orphaned", reason: "missing" } },
        },
        {
            label: "completing",
            state: { status: "completing", outcome: { status: "completed", result: null } },
        },
        { label: "missing", state: undefined },
    ];

    for (const [index, entry] of cases.entries()) {
        const taskId = 200 + index;
        const requestId = `non-live-${entry.label}`;
        const fixture = makeShellHarnessFixture({ [`owner-1:${requestId}`]: taskId });

        try {
            if (entry.state !== undefined) {
                fixture.tasks.set(taskId, {
                    id: taskId as unknown as TaskId,
                    kind: "pocket.shell",
                    conversationId: id,
                    input: {
                        command: "echo hi",
                        by: fixture.user.id,
                        name: "Owner",
                        context: false,
                    },
                    state: entry.state,
                });
            }

            assert.deepEqual(
                await fixture.shell.start(id, fixture.user, {
                    command: "echo hi",
                    context: false,
                    requestId,
                }),
                { taskId },
                entry.label,
            );
            assert.equal(
                fixture.shell.hasRunning(id),
                false,
                `${entry.label} must not leak #running`,
            );
        } finally {
            fixture.releaseAll();
        }
    }
});

test("finish race: task reaching terminal before post-commit registration does not leak #running", async () => {
    const id = 8 as ConversationId;
    const fixture = makeShellHarnessFixture();

    try {
        // Simulate phases.run completing and clearing #running before start() resumes after commit().
        fixture.setOnAfterCommit(async (createdId) => {
            const record = fixture.tasks.get(createdId)!;

            await fixture.shell.task.definition.phases.run(
                { id: record.id, input: { ...record.input, by: "revoked-user" } } as never,
                {
                    conversationId: id,
                    commit: async (run: () => TaskState<unknown, unknown>) => {
                        fixture.settleTask(createdId, run());
                    },
                } as never,
                context,
            );
        });

        const started = await fixture.shell.start(id, fixture.user, {
            command: "echo fast",
            context: false,
            requestId: "race-pre-mark",
        });

        assert.equal(started.taskId, 100);
        assert.equal(fixture.shell.hasRunning(id), false);
    } finally {
        fixture.releaseAll();
    }
});

test("finish race: task finishing during getTask or faulting via scheduler cleans up #running", async () => {
    const id = 9 as ConversationId;
    const fixture = makeShellHarnessFixture();

    try {
        // Subcase A: getTask snapshots live state, then task finishes and clears #running before getTask resolves.
        fixture.setOnGetTask(async (taskId) => {
            const record = fixture.tasks.get(taskId)!;

            await fixture.shell.task.definition.phases.run(
                { id: record.id, input: { ...record.input, by: "revoked-user" } } as never,
                {
                    conversationId: id,
                    commit: async (run: () => TaskState<unknown, unknown>) => {
                        fixture.settleTask(taskId, run());
                    },
                } as never,
                context,
            );
        });

        await fixture.shell.start(id, fixture.user, {
            command: "echo mid-race",
            context: false,
            requestId: "race-during-get",
        });
        assert.equal(fixture.shell.hasRunning(id), false);

        // Subcase B: task stays live through start(), deduplicates retry, then faults directly at the scheduler.
        fixture.setOnGetTask(undefined);
        const faulted = await fixture.shell.start(id, fixture.user, {
            command: "echo scheduler-fault",
            context: false,
            requestId: "race-fault",
        });

        assert.equal(fixture.shell.hasRunning(id), true);
        assert.deepEqual(
            await fixture.shell.start(id, fixture.user, {
                command: "echo scheduler-fault",
                context: false,
                requestId: "race-fault",
            }),
            faulted,
        );
        assert.equal(fixture.shell.hasRunning(id), true);

        fixture.settleTask(faulted.taskId, {
            status: "terminal",
            outcome: { status: "faulted", error: { message: "scheduler fault" } },
        });
        await until(() => !fixture.shell.hasRunning(id), "faulted shell task to clear #running");
        assert.equal(fixture.shell.hasRunning(id), false);
    } finally {
        fixture.releaseAll();
    }
});
