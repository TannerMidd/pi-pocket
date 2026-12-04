/**
 * Release-gate E2E tests for Round 6 Part A (unified `Scope`, reviewed-approval identity, and draft identity).
 * Drives the real `Screen` via `test/tui-e2e-harness.ts` for all five owners (person, session, approval card,
 * question card, draft) on both late success and late failure, including exact reproductions for findings 63, 64, 65.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApiError, type BackgroundTask, type UploadedAttachment } from "../src/tui/client.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

function makePagedOrderAndTail(count = 60, tailStart = 40) {
    const order = Array.from({ length: count }, (_, i) => i + 1);
    const entries = order.slice(tailStart).map((id) => ({
        id,
        kind: "user" as const,
        at: 1000 + id,
        from: "Owner",
        text: `tail-${id}`,
        images: 0,
    }));

    return { order, entries };
}

test("Part A · person owner (finding 63 & 72): late success from prior person never alters new person's transcript, caches, or session", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });
    let reloadCount = 0;

    h.client.reloadToken = () => {
        reloadCount++;

        return true;
    };

    try {
        const { order, entries } = makePagedOrderAndTail(60, 40);
        const clippedCall = [
            {
                id: 59,
                kind: "assistant" as const,
                at: 2000,
                blocks: [
                    { type: "toolCall" as const, id: "tc-59", name: "bash", args: { cmd: "id" } },
                ],
            },
            {
                id: 60,
                kind: "toolResult" as const,
                at: 2001,
                callId: "tc-59",
                name: "bash",
                text: "clipped-preview",
                isError: false,
                clipped: 500,
            },
        ];

        h.start(1);
        h.emitHello({ user: { id: "user-a", name: "Alice", role: "owner" } });
        h.emitView(
            makeViewEvent(1, {
                title: "Shared #1",
                order,
                entries: [...entries.slice(0, -2), ...clippedCall],
            }),
        );
        await h.flush();

        // Defer Alice's loadEarlier(1), full-entry fetch, prompts, files, and /new createSession.
        const alicePage = h.client.defer<unknown[]>("loadEarlier");
        const aliceFull = h.client.defer<unknown>("api");
        const alicePrompts =
            h.client.defer<
                { name: string; description: string; argumentHint?: string; skill?: boolean }[]
            >("prompts");
        const aliceFiles = h.client.defer<{ files: string[]; version: string }>("files");
        const aliceCreate = h.client.defer<{ id: number; cwd: string }>("createSession");

        // Trigger loadEarlier(1) via Ctrl+Home.
        h.feed("\x1b[1;5H");
        await h.flush();

        // Trigger full-entry fetch via Alt+E (expand latest clipped call).
        h.feed("\x1be");
        await h.flush();

        // Trigger prompts refresh via `/` and files fetch via `@`.
        h.type("/");
        await h.flush();
        h.feed("\x1b");
        h.feed("\x03");
        h.type("@");
        await h.flush();
        h.feed("\x1b");
        h.feed("\x03");
        await h.flush();

        // Trigger /new /alice-fixture (finding 72 exact repro).
        h.type("/new /alice-fixture");
        h.feed("\r");
        await h.flush();

        const alicePageCall = h.client.calls.find((c) => c.method === "loadEarlier");
        const aliceCreateCall = h.client.calls.find((c) => c.method === "createSession");

        assert.ok(alicePageCall !== undefined, "expected Alice's loadEarlier call");
        assert.ok(aliceCreateCall !== undefined, "expected Alice's createSession call");

        // Reload credentials and sign in as Bob on the SAME numeric session #1!
        h.live.reconnect({ reloadCredentials: true });
        assert.equal(reloadCount, 1);
        assert.equal(
            alicePageCall.signal?.aborted,
            true,
            "person switch must abort old loadEarlier",
        );
        assert.equal(
            aliceCreateCall.signal?.aborted,
            true,
            "person switch must abort old createSession",
        );

        const bobTail = makePagedOrderAndTail(60, 40);

        h.emitHello({ user: { id: "user-b", name: "Bob", role: "guest" } });
        h.emitView(
            makeViewEvent(1, {
                title: "Bob #1",
                order: bobTail.order,
                entries: [
                    ...bobTail.entries.slice(0, -2),
                    {
                        id: 59,
                        kind: "assistant",
                        at: 3000,
                        blocks: [
                            { type: "toolCall", id: "tc-59", name: "bash", args: { cmd: "pwd" } },
                        ],
                    },
                    {
                        id: 60,
                        kind: "toolResult",
                        at: 3001,
                        callId: "tc-59",
                        name: "bash",
                        text: "bob-preview",
                        isError: false,
                        clipped: 500,
                    },
                ],
            }),
        );
        await h.flush();

        const listensBeforeResolve = h.client.calls.filter((c) => c.method === "listen").length;

        // NOW resolve all of Alice's deferred requests with success (contiguous page 27..40 before entry 41)!
        alicePage.resolve(
            Array.from({ length: 14 }, (_, i) => ({
                id: 27 + i,
                kind: "user",
                at: 1027 + i,
                from: "Alice",
                text: i === 0 ? "ALICE_PRIVATE_PAGE_27" : `alice-page-${27 + i}`,
                images: 0,
            })),
        );
        aliceFull.resolve({
            id: 60,
            kind: "toolResult",
            at: 2001,
            callId: "tc-59",
            name: "bash",
            text: "ALICE_FULL_ENTRY_60",
            isError: false,
        });
        alicePrompts.resolve([
            { name: "alice-secret-prompt", description: "Alice private prompt" },
        ]);
        aliceFiles.resolve({ files: ["alice/secret-file.ts"], version: "va1" });
        aliceCreate.resolve({ id: 94, cwd: "/alice-fixture" });
        const afterResolve = await h.flush();

        // Finding 63 invariant: Bob's view entry 27 must NOT become Alice's marker!
        assert.equal(
            h.live.state.view?.entries.get(27),
            undefined,
            "Alice's late loadEarlier must NEVER populate Bob's state.view.entries",
        );
        const bobEntry60 = h.live.state.view?.entries.get(60) as { text?: string } | undefined;

        assert.equal(
            bobEntry60?.text,
            "bob-preview",
            "Alice's late full-entry fetch must NEVER overwrite Bob's entry",
        );
        // Finding 72 invariant: Bob must NOT be navigated to Alice's newly created session #94!
        assert.equal(h.live.state.session, 1, "Alice's createSession must not navigate Bob to #94");
        assert.equal(
            h.client.calls.filter((c) => c.method === "listen").length,
            listensBeforeResolve,
            "stale createSession must not open a new listen stream",
        );
        assert.ok(!afterResolve.text.includes("ALICE_PRIVATE_PAGE_27"));
        assert.ok(!afterResolve.text.includes("ALICE_FULL_ENTRY_60"));

        // Verify Bob's `/` prompts cache and `@` files cache exclude Alice's items.
        h.client.on("prompts", async () => [{ name: "bob-prompt", description: "Bob prompt" }]);
        h.client.on("files", async () => ({ files: ["bob/clean.ts"], version: "vb1" }));
        h.type("/alice-secret");
        const slashFrame = await h.flush();

        assert.ok(
            !slashFrame.text.includes("alice-secret-prompt"),
            "Alice's late prompt list must not pollute Bob's slash autocomplete",
        );
        h.feed("\x1b");
        h.feed("\x03");
        h.type("@alice");
        const atFrame = await h.flush();

        assert.ok(
            !atFrame.text.includes("alice/secret-file.ts"),
            "Alice's late files list must not pollute Bob's @ autocomplete",
        );

        // Verify Bob's paging lock is NOT stuck: Bob can load earlier pages cleanly.
        const loadCountBefore = h.client.calls.filter((c) => c.method === "loadEarlier").length;

        h.feed("\x1b");
        h.feed("\x03");
        h.feed("\x1b[1;5H"); // Ctrl+Home
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "loadEarlier").length,
            loadCountBefore + 1,
            "Bob's paging must not be stuck locked by Alice's stale request",
        );
    } finally {
        h.stop();
    }
});

test("Part A · person owner: late failure from prior person causes no flash, no stuck lock, and no focus change", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        const { order, entries } = makePagedOrderAndTail(60, 40);

        h.start(1);
        h.emitHello({ user: { id: "user-a", name: "Alice", role: "owner" } });
        h.emitView(makeViewEvent(1, { title: "Session 1", order, entries }));
        await h.flush();

        const alicePage = h.client.defer<unknown[]>("loadEarlier");
        const aliceSubmit = h.client.defer<{ submissionId: number }>("submit");
        const aliceCreate = h.client.defer<{ id: number; cwd: string }>("createSession");

        h.feed("\x1b[1;5H"); // loadEarlier
        await h.flush();
        h.type("/new /alice-dir");
        h.feed("\r");
        await h.flush();
        h.type("alice in-flight msg");
        h.feed("\r");
        await h.flush();

        // Switch to Bob via 401 + reload.
        h.client.failStream(new ApiError(401, "Expired"));
        await h.flush();
        h.feed("r");
        await h.flush();
        h.emitHello({ user: { id: "user-b", name: "Bob", role: "guest" } });
        h.emitView(makeViewEvent(1, { title: "Bob 1", order, entries }));
        await h.flush();

        h.type("bob-draft");
        await h.flush();

        // Reject all of Alice's old requests AFTER Bob is active.
        alicePage.reject(new Error("ALICE_PAGE_BOOM"));
        aliceSubmit.reject(new ApiError(0, "ALICE_SUBMIT_BOOM"));
        aliceCreate.reject(new Error("ALICE_CREATE_BOOM"));
        const frame = await h.flush();

        assert.ok(
            !frame.text.includes("ALICE_PAGE_BOOM"),
            "stale page error must not flash for Bob",
        );
        assert.ok(
            !frame.text.includes("ALICE_SUBMIT_BOOM"),
            "stale submit error must not flash for Bob",
        );
        assert.ok(
            !frame.text.includes("ALICE_CREATE_BOOM"),
            "stale create error must not flash for Bob",
        );
        assert.ok(
            !frame.text.includes("alice in-flight msg"),
            "Alice's failed msg must not appear",
        );
        assert.match(frame.text, /bob-draft/, "Bob's composer text and focus must stay intact");

        // Bob can submit immediately (composer not locked) and page immediately (paging not locked).
        h.feed("\r");
        await h.flush();
        const bobSubmits = h.client.calls.filter(
            (c) => c.method === "submit" && c.args[1] === "bob-draft",
        );

        assert.equal(bobSubmits.length, 1, "Bob must not be blocked by Alice's failed send");
    } finally {
        h.stop();
    }
});

test("Part A · session owner: late success and late failure from prior session never leak, flash, lock, or steal focus", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        const s1 = makePagedOrderAndTail(60, 40);
        const s2 = makePagedOrderAndTail(60, 40);

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, { title: "Session One", order: s1.order, entries: s1.entries }),
        );
        await h.flush();

        // Start session-1 requests: loadEarlier, prompts, files, backgroundTasks overlay.
        const s1Page = h.client.defer<unknown[]>("loadEarlier");
        const s1Prompts = h.client.defer<{ name: string; description: string }[]>("prompts");
        const s1Files = h.client.defer<{ files: string[]; version: string }>("files");
        const s1Bg = h.client.defer<{ tasks: BackgroundTask[] }>("backgroundTasks");

        h.feed("\x1b[1;5H"); // loadEarlier(1)
        await h.flush();
        h.type("/");
        await h.flush();
        h.feed("\x1b");
        h.feed("\x03");
        h.type("@");
        await h.flush();
        h.feed("\x1b");
        h.feed("\x03");
        await h.flush();
        h.feed("\x1bg"); // Alt+G -> BackgroundOverlay for session 1
        await h.flush();

        const bgCall = h.client.calls.find((c) => c.method === "backgroundTasks");

        assert.ok(bgCall !== undefined);

        // Switch to session 2! Session 1 scope closes -> requests abort & overlay closes.
        h.screen.openSession(2);
        h.emitView(
            makeViewEvent(2, { title: "Session Two", order: s2.order, entries: s2.entries }),
        );
        await h.flush();

        assert.equal(
            bgCall.signal?.aborted,
            true,
            "switching sessions must abort old overlay request",
        );
        assert.equal(
            h.screen.overlays.open,
            false,
            "switching sessions must close session-scoped overlay",
        );

        // Resolve session 1 requests with success (contiguous page 15..40 before entry 41)!
        s1Page.resolve(
            Array.from({ length: 26 }, (_, i) => ({
                id: 15 + i,
                kind: "user",
                at: 1015 + i,
                from: "Owner",
                text: i === 0 ? "S1_STALE_ENTRY_15" : `s1-page-${15 + i}`,
                images: 0,
            })),
        );
        s1Prompts.resolve([{ name: "s1-only-prompt", description: "Old session prompt" }]);
        s1Files.resolve({ files: ["s1/stale-file.ts"], version: "vs1" });
        s1Bg.resolve({
            tasks: [
                {
                    id: "t1",
                    command: "S1_BG_TASK",
                    cwd: "/tmp",
                    status: "running",
                    code: null,
                    startedAt: 1000,
                    endedAt: null,
                },
            ],
        });
        const afterSuccess = await h.flush();

        assert.equal(h.live.state.view?.id, 2);
        assert.equal(h.live.state.view?.entries.get(15), undefined);
        assert.ok(!afterSuccess.text.includes("S1_STALE_ENTRY_15"));
        assert.ok(!afterSuccess.text.includes("S1_BG_TASK"));

        // Now test late failure from session 2 arriving after switching back to session 1.
        const s2PageFail = h.client.defer<unknown[]>("loadEarlier");
        const s2StopFail = h.client.defer<unknown>("stop");

        h.emitView(
            makeViewEvent(2, {
                title: "Session Two",
                order: s2.order,
                entries: s2.entries,
                busy: true,
            }),
        );
        await h.flush();
        h.feed("\x1b[1;5H"); // loadEarlier(2)
        await h.flush();
        h.feed("\x1b"); // Esc -> stop(2)
        await h.flush();

        h.screen.openSession(1);
        h.emitView(
            makeViewEvent(1, { title: "Session One", order: s1.order, entries: s1.entries }),
        );
        await h.flush();
        h.type("s1-clean-focus");
        await h.flush();

        s2PageFail.reject(new Error("S2_PAGE_FAIL_BOOM"));
        s2StopFail.reject(new Error("S2_STOP_FAIL_BOOM"));
        const afterFail = await h.flush();

        assert.ok(!afterFail.text.includes("S2_PAGE_FAIL_BOOM"));
        assert.ok(!afterFail.text.includes("S2_STOP_FAIL_BOOM"));
        assert.match(afterFail.text, /s1-clean-focus/, "composer focus and text must stay intact");

        // Session 1's paging lock is NOT stuck.
        const loadsBefore = h.client.calls.filter(
            (c) => c.method === "loadEarlier" && c.args[0] === 1,
        ).length;

        h.feed("\x1b[1;5H");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "loadEarlier" && c.args[0] === 1).length,
            loadsBefore + 1,
            "session 1 paging must not be stuck locked after session 2 failure",
        );
    } finally {
        h.stop();
    }
});

test("Part A · approval card owner (finding 64 & 71): closing help never authorizes replacement, and late answer never steals focus or flashes", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Approvals",
                approvals: [
                    {
                        id: "a",
                        tool: "read",
                        subject: "README.md",
                        reason: "safe",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();

        // Finding 64 exact reproduction: Tab into A, open F1, replace A with B, close help, press y!
        h.feed("\t");
        await h.flush();
        h.feed("\x1bOP"); // F1 opens HelpOverlay
        const helpOpen = await h.flush();

        assert.match(helpOpen.text, /Keyboard shortcuts/);

        // Replace A with B while Help is open.
        h.emitView(
            makeViewEvent(1, {
                title: "Approvals",
                approvals: [
                    {
                        id: "b",
                        tool: "bash",
                        subject: "rm -rf /tmp/x",
                        reason: "risky",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();

        // Close Help with Esc -> focus MUST return to composer, NOT authorize B!
        h.feed("\x1b");
        const afterHelpClose = await h.flush();

        assert.match(afterHelpClose.text, /Approval changed to bash/i);

        // Press `y`: MUST NOT send answer('b', true)!
        h.feed("y");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "closing Help after approval replacement must never allow y to authorize B without fresh review",
        );

        // Clear composer, explicitly Tab to review B, then y works.
        h.feed("\x03");
        await h.flush();
        h.feed("\t");
        await h.flush();
        h.feed("y");
        await h.flush();
        const ans = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(ans.length, 1);
        assert.equal(ans[0]!.args[0], "b");
        assert.equal(ans[0]!.args[1], true);

        // Finding 71 + late success/failure across two cards [a2, b2]:
        // Defer decline of a2, cycle `]` to b2, resolve a2 -> focus must STAY on b2 (not jump to composer).
        h.emitView(
            makeViewEvent(1, {
                title: "Two Approvals",
                approvals: [
                    { id: "a2", tool: "read", subject: "one.txt", reason: "", requestedBy: "u1" },
                    { id: "b2", tool: "edit", subject: "two.txt", reason: "", requestedBy: "u1" },
                ],
            }),
        );
        await h.flush();
        h.feed("\t"); // review a2
        await h.flush();

        const deferredA2 = h.client.defer("answer");

        h.feed("n"); // decline a2
        await h.flush();
        h.feed("]"); // cycle to review b2
        await h.flush();

        deferredA2.resolve({ ok: true });
        await h.flush();

        // Pressing `y` now MUST answer b2 (focus was NOT stolen to composer!).
        h.feed("y");
        await h.flush();
        const answersAfterCycle = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answersAfterCycle.length, 3);
        assert.equal(answersAfterCycle[2]!.args[0], "b2");
        assert.equal(answersAfterCycle[2]!.args[1], true);

        // Late failure of an approval after switching sessions: no flash, no lock stuck on return.
        h.emitView(
            makeViewEvent(1, {
                title: "Two Approvals",
                approvals: [
                    { id: "a3", tool: "bash", subject: "ls", reason: "", requestedBy: "u1" },
                ],
            }),
        );
        await h.flush();
        h.feed("\t");
        await h.flush();

        const deferredA3 = h.client.defer("answer");

        h.feed("y");
        await h.flush();

        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Session Two" }));
        await h.flush();
        h.type("s2-text");
        await h.flush();

        deferredA3.reject(new Error("STALE_APPROVAL_BOOM"));
        const onS2 = await h.flush();

        assert.ok(
            !onS2.text.includes("STALE_APPROVAL_BOOM"),
            "stale approval error must not flash",
        );
        assert.match(onS2.text, /s2-text/);

        // Return to session 1 with a3 still pending: lock was released so a3 can be answered cleanly!
        h.screen.openSession(1);
        h.emitView(
            makeViewEvent(1, {
                title: "Two Approvals",
                approvals: [
                    { id: "a3", tool: "bash", subject: "ls", reason: "", requestedBy: "u1" },
                ],
            }),
        );
        await h.flush();
        h.feed("\t");
        await h.flush();
        h.feed("n");
        await h.flush();
        const a3Calls = h.client.calls.filter((c) => c.method === "answer" && c.args[0] === "a3");

        assert.equal(a3Calls.length, 2, "a3 must not be stuck locked after stale failure");
    } finally {
        h.stop();
    }
});

test("Part A · question card owner: modal replacement blocks Enter until fresh review, and late success/failure stays isolated", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });
    const makeAsk = (id: string, title: string, choice: string) => ({
        id,
        tool: "ask",
        subject: title,
        reason: "",
        requestedBy: "u1",
        form: {
            title,
            submit: "Send",
            fields: [{ name: "pick", label: title, choices: [{ label: choice }] }],
        },
    });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Ask Session",
                approvals: [makeAsk("q1", "Safe pick", "Keep")],
            }),
        );
        await h.flush();

        // Tab into Q1, open Help (F1), replace Q1 with Q2, close Help, press Enter -> ZERO answers sent!
        h.feed("\t");
        await h.flush();
        h.feed("\x1bOP"); // F1
        await h.flush();
        h.emitView(
            makeViewEvent(1, {
                title: "Ask Session",
                approvals: [makeAsk("q2", "Dangerous pick", "Drop DB")],
            }),
        );
        await h.flush();
        h.feed("\x1b"); // close Help -> focus returns to composer
        await h.flush();
        h.feed("\r"); // Enter must NOT answer Q2!
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "closing Help after question replacement must not submit Q2 on Enter",
        );

        // Fresh Tab review of Q2 allows Enter to submit Q2 (defer it to test late success + failure).
        const deferredQ2 = h.client.defer("answer");

        h.feed("\t");
        await h.flush();
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "answer").length, 1);

        // Switch to session 2 with its own question Q3 while Q2 is in flight, then resolve Q2!
        h.screen.openSession(2);
        h.emitView(
            makeViewEvent(2, {
                title: "Session 2 Ask",
                approvals: [makeAsk("q3", "S2 Pick", "Yes")],
            }),
        );
        await h.flush();
        h.feed("\t"); // focus Q3
        await h.flush();

        deferredQ2.resolve({ ok: true });
        await h.flush();

        // Focus must stay on Q3, and Enter answers Q3 (defer Q3 to test late failure next).
        const deferredQ3 = h.client.defer("answer");

        h.feed("\r");
        await h.flush();
        const q3Call = h.client.calls.filter((c) => c.method === "answer").at(-1)!;

        assert.equal(q3Call.args[0], "q3", "late Q2 resolution must not steal focus from Q3");

        // Switch back to session 1 and reject Q3 -> no flash, no stuck lock!
        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Ask Session" }));
        await h.flush();
        h.type("back-in-s1");
        await h.flush();

        deferredQ3.reject(new Error("STALE_Q3_BOOM"));
        const onS1 = await h.flush();

        assert.ok(!onS1.text.includes("STALE_Q3_BOOM"), "stale question error must not flash");
        assert.match(onS1.text, /back-in-s1/);
    } finally {
        h.stop();
    }
});

test("Part A · draft owner (finding 65 & 68): pending upload follows its draft across swap/restore on success and failure, and stash preserves retry ID", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });
    const dir = mkdtempSync(join(tmpdir(), "pt-r6-draft-"));
    const fixtureA = join(dir, "fixture-a.txt");
    const fixtureB = join(dir, "fixture-b.txt");

    try {
        writeFileSync(fixtureA, "payload-a", "utf8");
        writeFileSync(fixtureB, "payload-b", "utf8");

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Draft Identity",
                inbox: [
                    { id: 101, text: "queued replacement text", mode: "steer" },
                    { id: 102, text: "queued clean text", mode: "steer" },
                    { id: 103, text: "queued over retry", mode: "steer" },
                ],
            }),
        );
        await h.flush();

        // 1. Finding 65 exact reproduction (late upload SUCCESS after original draft is stashed):
        const deferredUploadA = h.client.defer<UploadedAttachment>("uploadFile");

        h.type(`/attach ${fixtureA}`);
        h.feed("\r");
        await h.flush();
        h.feed("\r"); // start upload on original draft D1

        for (let i = 0; i < 40 && !h.client.calls.some((c) => c.method === "uploadFile"); i++) {
            await new Promise((r) => setTimeout(r, 5));
        }

        await h.flush();
        h.type("original draft text");
        await h.flush();

        // Edit queued item #101 -> stashes D1 (with its pending upload!) and activates D2.
        h.client.on("editQueued", async (_session, id) => ({
            text:
                id === 101
                    ? "queued replacement text"
                    : id === 102
                      ? "queued clean text"
                      : "queued over retry",
            attachments: [],
        }));
        h.feed("\x11"); // Ctrl+Q
        await h.flush();
        h.feed("e"); // edit #101
        await h.flush();

        // Resolve D1's upload AFTER D1 was stashed and D2 is active!
        deferredUploadA.resolve({
            id: "att-fixture-a",
            name: "fixture-a.txt",
            mime: "text/plain",
            size: 9,
            path: "/uploads/fixture-a.txt",
        });
        const whileOnD2 = await h.flush();

        assert.ok(
            !whileOnD2.text.includes("📎 fixture-a.txt"),
            "D1's finished upload must NOT appear as an active chip on D2",
        );
        assert.ok(
            !whileOnD2.text.includes("Attached fixture-a.txt"),
            "D1's finished upload must NOT flash onto unrelated active draft D2",
        );

        // Press Enter on D2 -> MUST send D2 with ZERO attachments!
        h.feed("\r");
        await h.flush();
        const d2Submit = h.client.calls.filter((c) => c.method === "submit")[0]!;

        assert.equal(d2Submit.args[1], "queued replacement text");
        assert.equal(
            (d2Submit.args[3] as { attachments?: UploadedAttachment[] } | undefined)?.attachments,
            undefined,
            "sending replacement draft D2 must NEVER include stashed draft D1's uploaded file",
        );

        // Restore D1 via /restore-draft -> D1 comes back WITH its uploaded file att-fixture-a!
        h.type("/restore-draft");
        h.feed("\r");
        const restoredD1 = await h.flush();

        assert.match(restoredD1.text, /original draft text/);
        assert.match(restoredD1.text, /📎 fixture-a\.txt/);

        h.feed("\r");
        await h.flush();
        const d1Submit = h.client.calls.filter((c) => c.method === "submit")[1]!;

        assert.equal(d1Submit.args[1], "original draft text");
        assert.deepEqual(
            (
                d1Submit.args[3] as { attachments?: UploadedAttachment[] } | undefined
            )?.attachments?.map((a) => a.id),
            ["att-fixture-a"],
            "restored original draft D1 must carry its own uploaded file ID",
        );

        // 2. Draft owner late FAILURE: upload on D3 fails after D4 (queued edit) became active.
        const deferredUploadB = h.client.defer<UploadedAttachment>("uploadFile");

        h.type(`/attach ${fixtureB}`);
        h.feed("\r");
        await h.flush();
        h.feed("\r");

        for (
            let i = 0;
            i < 40 && h.client.calls.filter((c) => c.method === "uploadFile").length < 2;
            i++
        ) {
            await new Promise((r) => setTimeout(r, 5));
        }

        await h.flush();
        h.type("draft with failing upload");
        await h.flush();

        h.feed("\x11"); // Ctrl+Q
        await h.flush();
        h.feed("\x1b[B"); // select #102
        h.feed("e");
        await h.flush();

        deferredUploadB.reject(new Error("UPLOAD_B_BOOM"));
        const onD4AfterFail = await h.flush();

        assert.ok(
            !onD4AfterFail.text.includes("UPLOAD_B_BOOM"),
            "failed upload on stashed D3 must not flash onto active draft D4",
        );

        // D4 sends cleanly with zero attachments; restoring D3 has no stuck pending upload.
        h.feed("\r");
        await h.flush();
        const d4Submit = h.client.calls.filter((c) => c.method === "submit")[2]!;

        assert.equal(d4Submit.args[1], "queued clean text");
        assert.equal(
            (d4Submit.args[3] as { attachments?: UploadedAttachment[] } | undefined)?.attachments,
            undefined,
        );

        h.type("/restore-draft");
        h.feed("\r");
        const restoredD3 = await h.flush();

        assert.match(restoredD3.text, /draft with failing upload/);
        assert.ok(
            !restoredD3.text.includes("uploading"),
            "failed upload must not remain stuck pending",
        );
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit")[3]!.args[1],
            "draft with failing upload",
        );

        // 3. Finding 68: stashing an uncertain failed submit preserves its idempotency requestId on restore.
        const failUncertain = h.client.defer<{ submissionId: number }>("submit");

        h.type("idempotent message 68");
        h.feed("\r");
        await h.flush();
        const origReqId = h.client.calls.filter((c) => c.method === "submit").at(-1)!.args[2];

        failUncertain.reject(new ApiError(0, "lost response"));
        await h.flush();

        // Load queued #103 over recovered message (stashing it), send #103, then /restore-draft and send!
        h.feed("\x11");
        await h.flush();
        h.feed("\x1b[B");
        h.feed("\x1b[B");
        h.feed("e");
        await h.flush();
        h.feed("\r"); // send queued #103
        await h.flush();

        h.type("/restore-draft");
        h.feed("\r");
        await h.flush();
        h.feed("\r"); // resend restored original unchanged
        await h.flush();

        const restoredSubmit = h.client.calls.filter((c) => c.method === "submit").at(-1)!;

        assert.equal(restoredSubmit.args[1], "idempotent message 68");
        assert.equal(
            restoredSubmit.args[2],
            origReqId,
            "stashed and restored uncertain draft must retain its original requestId",
        );
    } finally {
        h.stop();
        rmSync(dir, { recursive: true, force: true });
    }
});
