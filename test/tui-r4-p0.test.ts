/**
 * End-to-end regression tests for Round 2 Review P0 findings 37, 38, and 39.
 * Drives the real `Screen` via `test/tui-e2e-harness.ts` through exact transition interleavings.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, type UploadedAttachment } from "../src/tui/client.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

test("finding 37: identity loss/reload/switch clears drafts at once and refuses sends between hello and view", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    let reloadCalls = 0;

    h.client.reloadToken = () => {
        reloadCalls++;

        return true;
    };

    try {
        h.start(1);
        h.emitHello({ user: { id: "user-a", name: "Alice", role: "owner" } });
        h.emitView(makeViewEvent(1, { title: "Private Ops" }));
        await h.flush();

        // User A types a sensitive draft.
        h.type("ALICE_SECRET_DRAFT_37");
        const withAliceDraft = await h.flush();

        assert.match(withAliceDraft.text, /ALICE_SECRET_DRAFT_37/);

        // Stream receives 401 -> Alice's draft must vanish immediately!
        h.client.failStream(new ApiError(401, "Sign in again."));
        const after401 = await h.flush();

        assert.ok(
            !after401.text.includes("ALICE_SECRET_DRAFT_37"),
            "401 must immediately clear Alice's draft from the editor",
        );

        // User presses `r` to reload credentials and reconnect.
        h.feed("r");
        await h.flush();
        assert.equal(reloadCalls, 1, "pressing r after 401 must invoke reloadToken()");

        // Server sends `hello` naming Bob (user-b), BEFORE Bob's `view` arrives.
        h.emitHello({ user: { id: "user-b", name: "Bob", role: "guest" } });
        const betweenHelloAndView = await h.flush();

        assert.ok(
            !betweenHelloAndView.text.includes("ALICE_SECRET_DRAFT_37"),
            "Alice's draft must never reappear after Bob's hello",
        );

        // Pressing Enter between hello(Bob) and view(Bob) must NOT submit anything!
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "Enter between hello and view must not submit",
        );

        // Even if Bob starts typing before his view arrives, Enter must refuse without losing Bob's text.
        h.type("BOB_EARLY_MESSAGE");
        h.feed("\r");
        const bobBlocked = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "must refuse send until an authenticated view matches both person and session",
        );
        assert.match(
            bobBlocked.text,
            /BOB_EARLY_MESSAGE/,
            "refused send between hello and view must keep Bob's text editable",
        );

        // Once Bob's view arrives for session 1, Bob's draft submits cleanly (never Alice's).
        h.emitView(makeViewEvent(1, { title: "Private Ops" }));
        await h.flush();
        h.feed("\r");
        await h.flush();

        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 1);
        assert.equal(submits[0]!.args[1], "BOB_EARLY_MESSAGE");

        // Direct identity switch on hello (without 401): Bob types, then hello names Charlie.
        h.type("BOB_PRIVATE_SECOND");
        await h.flush();
        h.emitHello({ user: { id: "user-c", name: "Charlie", role: "guest" } });
        const afterDirectSwitch = await h.flush();

        assert.ok(
            !afterDirectSwitch.text.includes("BOB_PRIVATE_SECOND"),
            "direct hello for another person must immediately clear previous person's draft",
        );
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            1,
            "must refuse sends after direct identity switch until new person's view arrives",
        );

        // Hello with missing identity clears drafts and blocks sends as well.
        h.emitView(makeViewEvent(1, { title: "Private Ops" }));
        await h.flush();
        h.type("CHARLIE_DRAFT");
        await h.flush();
        h.client.emit({
            event: "hello",
            data: { user: undefined, server: { home: "/home/owner", now: h.clock.now() } },
        });
        const afterMissingIdentity = await h.flush();

        assert.ok(
            !afterMissingIdentity.text.includes("CHARLIE_DRAFT"),
            "hello with no identity must immediately clear drafts",
        );
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);

        // Re-authenticating even as Alice must NOT resurrect Alice's pre-401 draft from memory.
        h.emitHello({ user: { id: "user-a", name: "Alice", role: "owner" } });
        h.emitView(makeViewEvent(1, { title: "Private Ops" }));
        const aliceReturns = await h.flush();

        assert.ok(
            !aliceReturns.text.includes("ALICE_SECRET_DRAFT_37"),
            "401 must clear Alice's draft from memory, not merely hide its slot",
        );
    } finally {
        h.stop();
    }
});

test("finding 38: sending before first hello never locks the editor or loses text, and rekey keeps the slot stable", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        // Start session 1 BEFORE hello or view has arrived.
        h.start(1);
        await h.flush();

        h.type("first draft before hello");
        h.feed("\r");
        const beforeHello = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "send before first hello must be refused rather than locking an unkeyed slot",
        );
        assert.match(
            beforeHello.text,
            /first draft before hello/,
            "text typed before hello must not be lost on Enter",
        );
        assert.ok(
            !beforeHello.text.includes("Sending…"),
            "editor must not enter a stuck Sending state before hello",
        );

        // Deliver hello (triggers initial pre-hello slot rekey), still before view.
        h.emitHello({ user: { id: "u1", name: "Owner", role: "owner" } });
        const afterHello = await h.flush();

        assert.match(
            afterHello.text,
            /first draft before hello/,
            "pre-hello text must survive initial hello rekey",
        );
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "send before first view must still be refused",
        );

        // Deliver view -> editor unlocks and Enter submits cleanly.
        h.emitView(makeViewEvent(1, { title: "Initial Session" }));
        await h.flush();

        const deferred = h.client.defer<{ submissionId: number }>("submit");

        h.feed("\r");
        const sending = await h.flush();

        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);
        assert.match(sending.text, /Sending…/);

        // Even if the first send fails, recovery and unlock operate on the exact stable slot.
        deferred.reject(new ApiError(0, "network blip"));
        const afterFail = await h.flush();

        assert.ok(!afterFail.text.includes("Sending…"), "Sending lock must clear after failure");
        assert.match(
            afterFail.text,
            /first draft before hello/,
            "failed draft must be recovered into the slot",
        );

        // Pressing Enter now submits the recovered message cleanly.
        h.feed("\r");
        await h.flush();
        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2, "second Enter after recovery must submit cleanly");
        assert.equal(submits[1]!.args[1], "first draft before hello");
        assert.equal(
            submits[1]!.args[2],
            submits[0]!.args[2],
            "recovered uncertain failure must reuse the same requestId",
        );
    } finally {
        h.stop();
    }
});

test("finding 39: failed shell, extension, and attachment sends never merge with new typing and retry unchanged", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        h.start(1);
        h.emitHello({
            server: {
                home: "/home/owner",
                extensionCommands: [
                    {
                        id: "ext:deploy",
                        name: "deploy",
                        args: "<env>",
                        description: "Deploy environment",
                    },
                ],
            },
        });
        h.emitView(makeViewEvent(1, { title: "Retry Separation" }));
        await h.flush();

        // 1. Shell command fails with unknown outcome while user types an ordinary message.
        const shellReq = h.client.defer<{ taskId: number }>("runShell");

        h.type("!!echo safe-check");
        h.feed("\r");
        await h.flush();

        const firstShell = h.client.calls.find((c) => c.method === "runShell");

        assert.ok(firstShell !== undefined);
        const origShellReqId = firstShell.args[3] as string;

        // While shell request is pending, user types unrelated ordinary text.
        h.type("please explain the error");
        await h.flush();

        // Shell fails with unknown outcome (ApiError 0).
        shellReq.reject(new ApiError(0, "connection dropped"));
        const afterShellFail = await h.flush();

        assert.match(
            afterShellFail.text,
            /please explain the error/,
            "user's new typing must remain untouched in editor",
        );
        assert.match(
            afterShellFail.text,
            /!!echo safe-check/,
            "failed shell should be surfaced as a separate pending retry item",
        );

        // Pressing Enter must submit ONLY the ordinary message — NEVER a merged multiline shell command!
        h.feed("\r");
        await h.flush();

        const shellCallsBeforeRetry = h.client.calls.filter((c) => c.method === "runShell");
        const submitCalls = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(
            shellCallsBeforeRetry.length,
            1,
            "Enter must NOT re-run a combined multiline shell command",
        );
        assert.equal(submitCalls.length, 1, "ordinary typing must submit as a normal message");
        assert.equal(submitCalls[0]!.args[1], "please explain the error");
        assert.notEqual(submitCalls[0]!.args[2], origShellReqId);

        // Explicitly retrying via `/retry` replays the exact original shell command & requestId!
        h.type("/retry");
        h.feed("\r");
        await h.flush();

        const shellCallsAfterRetry = h.client.calls.filter((c) => c.method === "runShell");

        assert.equal(shellCallsAfterRetry.length, 2, "/retry must replay the failed shell");
        assert.equal(shellCallsAfterRetry[1]!.args[1], "echo safe-check");
        assert.equal(shellCallsAfterRetry[1]!.args[2], false);
        assert.equal(
            shellCallsAfterRetry[1]!.args[3],
            origShellReqId,
            "/retry must preserve the original shell requestId",
        );

        // 2. Extension command fails while user types a normal message -> never merged, retries unchanged via Alt+R!
        const extReq = h.client.defer<{ taskId: number }>("extensionCommand");

        h.type("/deploy staging");
        h.feed("\r");
        await h.flush();

        const firstExt = h.client.calls.find((c) => c.method === "extensionCommand")!;
        const origExtReqId = firstExt.args[3] as string;

        h.type("unrelated chat line");
        await h.flush();
        extReq.reject(new ApiError(0, "stream cut"));
        await h.flush();

        h.feed("\r");
        await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "extensionCommand").length,
            1,
            "Enter must not send merged extension command",
        );
        const submitsAfterExt = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submitsAfterExt.length, 2);
        assert.equal(submitsAfterExt[1]!.args[1], "unrelated chat line");

        // Alt+R retries the exact extension command with original commandId, args, and requestId.
        h.feed("\x1br");
        await h.flush();
        const extCalls = h.client.calls.filter((c) => c.method === "extensionCommand");

        assert.equal(extCalls.length, 2);
        assert.equal(extCalls[1]!.args[1], "ext:deploy");
        assert.equal(extCalls[1]!.args[2], "staging");
        assert.equal(extCalls[1]!.args[3], origExtReqId);

        // 3. Submit with attachments fails while user types a new message -> new message has NO old attachment,
        // and `/retry` replays the original message WITH its original attachment and requestId!
        const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const dir = mkdtempSync(join(tmpdir(), "pt-f39-"));
        const filePath = join(dir, "spec.txt");

        try {
            writeFileSync(filePath, "hello attachment", "utf8");
            h.type(`/attach ${filePath}`);
            h.feed("\r");
            await h.flush();
            h.feed("\r"); // confirm upload

            for (let i = 0; i < 40 && !h.client.calls.some((c) => c.method === "uploadFile"); i++) {
                await new Promise((r) => setTimeout(r, 5));
            }

            await h.flush();

            const attSubmitReq = h.client.defer<{ submissionId: number }>("submit");

            h.type("review this file");
            h.feed("\r");
            await h.flush();

            const firstAttSubmit = h.client.calls.filter((c) => c.method === "submit")[2]!;
            const origAttReqId = firstAttSubmit.args[2] as string;
            const origAtts = (
                firstAttSubmit.args[3] as { attachments?: UploadedAttachment[] } | undefined
            )?.attachments;

            assert.equal(origAtts?.length, 1);

            h.type("second plain message");
            await h.flush();

            attSubmitReq.reject(new ApiError(0, "timeout"));
            await h.flush();

            // Submit the second plain message -> must NOT carry the failed message's text or attachment!
            h.feed("\r");
            await h.flush();

            const fourthSubmit = h.client.calls.filter((c) => c.method === "submit")[3]!;

            assert.equal(fourthSubmit.args[1], "second plain message");
            assert.equal(
                (fourthSubmit.args[3] as { attachments?: UploadedAttachment[] } | undefined)
                    ?.attachments,
                undefined,
                "new message must not inherit failed message's attachments",
            );

            // Retry the failed attachment send unchanged via `/retry`.
            h.type("/retry");
            h.feed("\r");
            await h.flush();

            const retriedAttSubmit = h.client.calls.filter((c) => c.method === "submit")[4]!;

            assert.equal(retriedAttSubmit.args[1], "review this file");
            assert.equal(retriedAttSubmit.args[2], origAttReqId);
            assert.equal(
                (retriedAttSubmit.args[3] as { attachments?: UploadedAttachment[] } | undefined)
                    ?.attachments?.length,
                1,
                "retried message must retain its original attachment",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    } finally {
        h.stop();
    }
});
