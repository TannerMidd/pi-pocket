/**
 * M5 P3 slice 4b — Read-only session-move source preview/export unit and local-app tests.
 *
 * Fixture disclosure:
 * - Uses disposable local `PocketApp` instances, in-process `PeerService` pairing (zero network
 *   sockets), scripted faux models (`faux/faux-1`), and temporary local Git repositories inside
 *   the test temp directory.
 * - No real remote machines, hypervisors, live model sign-ins, or external commands are invoked.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    InboxDoc,
    LiveDoc,
    SystemEntry,
    type TaskId,
    ToolResultEntry,
    UserEntry,
} from "@earendil-works/pi-durable";
import {
    BackgroundDoc,
    DeletedDoc,
    HeldDoc,
    InterruptsDoc,
    PeerQueueDoc,
    PeerWorkerProxiesDoc,
    SessionsDoc,
    SubagentsDoc,
    SurfacesDoc,
} from "../src/server/docs.ts";
import {
    ATTACHMENTS_HEADING,
    COMMAND_ENTRY,
    CONTEXT_BLOCK,
    FILE_BLOCK,
    FROM_PI_ENTRY,
    NOTE_ENTRY,
    SHELL_ENTRY,
    TURN_NOTE_ENTRY,
    UPLOAD_INPUT,
} from "../src/server/entry-format.ts";
import {
    ceilingFromPreset,
    createPeerOrigin,
    parsePairingString,
    parseUntrustedDescriptor,
    PeerService,
    pinPeerDescriptor,
} from "../src/server/peers/index.ts";
import {
    archiveTransferredSourceSession,
    computePeerTransferConfirmationHash,
    type PeerTransferDestinationChoice,
    type PeerTransferScanPageInfo,
    PeerTransferSourceError,
    preparePeerTransferSource,
} from "../src/server/peers/transfer-source.ts";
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

const ALLOWED_MODEL = "faux/faux-1";
const ALLOWED_MODEL_2 = "faux/faux-2";
const ALLOWED_FOLDER = "repo";
const ALLOWED_FOLDER_2 = "docs";

const DEFAULT_DESTINATION: PeerTransferDestinationChoice = Object.freeze({
    folder: ALLOWED_FOLDER,
    model: ALLOWED_MODEL,
    includeGit: true,
});

function runLocalGit(cwd: string, args: string[], envExtra: Record<string, string> = {}): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test Owner",
            GIT_AUTHOR_EMAIL: "owner@example.test",
            GIT_COMMITTER_NAME: "Test Owner",
            GIT_COMMITTER_EMAIL: "owner@example.test",
            LC_ALL: "C",
            ...envExtra,
        },
    });
}

function initGitRepo(baseDir: string, name: string, initialFiles?: Record<string, string>): string {
    const repoDir = join(baseDir, name);

    mkdirSync(repoDir, { recursive: true });
    runLocalGit(repoDir, ["init", "-b", "main"]);

    if (initialFiles !== undefined) {
        for (const [relPath, content] of Object.entries(initialFiles)) {
            const fullPath = join(repoDir, relPath);

            mkdirSync(join(fullPath, ".."), { recursive: true });
            writeFileSync(fullPath, content, "utf8");
        }

        runLocalGit(repoDir, ["add", "-A"]);
        runLocalGit(repoDir, ["commit", "-m", "initial commit"]);
    }

    return realpathSync(repoDir);
}

/**
 * Create a real in-process outgoing link on `appA` paired with a disposable `PeerService` B
 * (no HTTP server or network I/O needed).
 */
function pairOutgoingLinkInProcess(
    appA: App,
    tempBase: string,
    options: {
        readonly peerName?: string;
        readonly preset?: "watch" | "orchestrate" | "drive";
        readonly folders?: readonly string[];
        readonly models?: readonly string[];
        readonly allowTransfer?: boolean;
        readonly allowWorktree?: boolean;
        readonly sandboxOnly?: boolean;
        readonly confirm?: boolean;
    } = {},
): { readonly linkId: string; readonly serviceB: PeerService } {
    appA.enablePeers();

    const serviceA = appA.peerService()!;
    const dataDirB = mkdtempSync(join(tempBase, "peer-b-"));
    const serviceB = new PeerService({
        dataDir: dataDirB,
        displayName: options.peerName ?? "Target Machine B",
        defaultModels: () => [ALLOWED_MODEL, ALLOWED_MODEL_2],
    });

    serviceB.enable();

    const preset = options.preset ?? "orchestrate";
    const sandboxOnly = options.sandboxOnly === true;
    const isWatch = preset === "watch";
    const allowTransfer =
        options.allowTransfer !== undefined ? options.allowTransfer : !sandboxOnly && !isWatch;
    const allowWorktree =
        options.allowWorktree !== undefined ? options.allowWorktree : !sandboxOnly && !isWatch;
    const folders =
        options.folders !== undefined
            ? options.folders
            : sandboxOnly || isWatch
              ? []
              : [ALLOWED_FOLDER, ALLOWED_FOLDER_2];
    const models =
        options.models !== undefined
            ? options.models
            : isWatch
              ? []
              : [ALLOWED_MODEL, ALLOWED_MODEL_2];
    const ceiling = ceilingFromPreset(preset, {
        folders,
        models,
        ...(allowTransfer ? { allowTransfer: true } : {}),
        ...(allowWorktree ? { allowWorktree: true } : {}),
        ...(sandboxOnly ? { sandboxOnly: true } : {}),
    });
    const offer = serviceB.createPairingOffer({
        endpoint: "https://peer-b.example.test",
        ceiling,
    });
    const parsed = parsePairingString(offer.pairingString);
    const descriptorWire = serviceB.descriptor();
    const untrustedDescriptor = parseUntrustedDescriptor(
        Buffer.from(JSON.stringify(descriptorWire), "utf8"),
    );
    const pinnedDescriptor = pinPeerDescriptor(untrustedDescriptor, parsed.fingerprint);
    const pairRequest = serviceA.beginOutgoingPairing({
        parsedPairing: parsed,
        pinnedDescriptorB: pinnedDescriptor,
    });
    const redeemed = serviceB.redeemPairingOffer(pairRequest.rawBody);
    const verified = pairRequest.exchange.verifyResponse(redeemed.rawResponse);
    const stored = serviceA.saveOutgoingLink(verified);

    if (options.confirm !== false) {
        serviceA.recordOutgoingProbeVerified({
            linkId: stored.linkId,
            expectedServiceGeneration: serviceA.generation,
            expectedEndpointGeneration: stored.endpointGeneration,
            expectedEndpoint: stored.endpoint,
        });
    }

    return { linkId: stored.linkId, serviceB };
}

async function expectTransferError(
    promise: Promise<unknown>,
    expectedCode: PeerTransferSourceError["code"],
    expectedStatus?: PeerTransferSourceError["status"],
): Promise<PeerTransferSourceError> {
    try {
        await promise;
    } catch (error) {
        assert.ok(
            error instanceof PeerTransferSourceError,
            `Expected PeerTransferSourceError(${expectedCode}), got: ${String(error)}`,
        );
        assert.equal(error.code, expectedCode);

        if (expectedStatus !== undefined) {
            assert.equal(error.status, expectedStatus);
        }

        return error;
    }

    assert.fail(`Expected PeerTransferSourceError(${expectedCode}) but call succeeded.`);
}

describe("peer transfer-source (read-only preview and bounded export)", () => {
    const tempDirs: string[] = [];
    const peerServices: PeerService[] = [];
    const apps: App[] = [];

    const makeTempDir = (prefix: string): string => {
        const dir = realpathSync(mkdtempSync(join(root, prefix)));

        tempDirs.push(dir);

        return dir;
    };

    const openTestApp = async (
        model = scriptedModel(),
    ): Promise<{ app: App; dir: string; linkId: string }> => {
        const dir = makeTempDir("transfer-app-");
        const app = await openApp(model, join(dir, "data"));

        apps.push(app);

        const paired = pairOutgoingLinkInProcess(app, dir);

        peerServices.push(paired.serviceB);

        return { app, dir, linkId: paired.linkId };
    };

    after(async () => {
        for (const svc of peerServices.splice(0).reverse()) {
            try {
                svc.dispose();
            } catch {
                // best effort
            }
        }

        for (const app of apps.splice(0).reverse()) {
            try {
                await app.close();
            } catch {
                // best effort
            }
        }

        for (const dir of tempDirs.splice(0).reverse()) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best effort
            }
        }

        cleanUp();
    });

    test("1. enforces live unscoped owner only (refuses guest, viewer, scoped invitee, stale owner, agent)", async () => {
        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-folder");

        mkdirSync(plainDir, { recursive: true });

        const sid = await newSession(app, plainDir);
        const sessionId = Number(sid);
        const liveOwner = owner(app);
        const { user: guest } = app.config.addUser("Guest User", "guest");
        const { user: viewer } = app.config.addUser("Viewer User", "viewer");
        const { user: scopedGuest } = app.config.addUser("Scoped Guest", "guest", [
            String(sessionId),
        ]);
        const { user: scopedOwner } = app.config.addUser("Scoped Owner", "owner", [
            String(sessionId),
        ]);

        await expectTransferError(
            preparePeerTransferSource(app, {
                user: undefined,
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: guest,
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: viewer,
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: scopedGuest,
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: scopedOwner,
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: { ...liveOwner, tokenHash: "0".repeat(64) },
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: { ...liveOwner, role: "peer" as unknown as "owner" },
                sessionId,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "OWNER_REQUIRED",
            403,
        );

        // Live unscoped owner succeeds.
        const preview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId,
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        assert.equal(preview.source.sessionId, sessionId);
        assert.equal(preview.target.linkId, linkId);
        assert.deepEqual(preview.destination, DEFAULT_DESTINATION);
        assert.equal(preview.included.git, null);
        assert.ok(preview.excluded.carriers.includes("git_state_not_a_repository"));
    });

    test("2. refuses ineligible sessions (PiP, ssh/gondolin workspaces, peerOrigin & descendant, removed, subagent) and sandboxOnly/unconfirmed links", async () => {
        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-ineligible");

        mkdirSync(plainDir, { recursive: true });

        const liveOwner = owner(app);

        // Sandbox-only outgoing link refused.
        const sandboxPaired = pairOutgoingLinkInProcess(app, dir, {
            peerName: "Sandbox Target",
            sandboxOnly: true,
            confirm: true,
        });

        peerServices.push(sandboxPaired.serviceB);

        // Unconfirmed outgoing link refused.
        const unconfirmedPaired = pairOutgoingLinkInProcess(app, dir, {
            peerName: "Unconfirmed Target",
            confirm: false,
        });

        peerServices.push(unconfirmedPaired.serviceB);

        const normalSid = await newSession(app, plainDir);

        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(normalSid),
                targetLinkId: sandboxPaired.linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SANDBOX_TRANSFER_UNSUPPORTED",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(normalSid),
                targetLinkId: unconfirmedPaired.linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "LINK_NOT_CONFIRMED",
            409,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(normalSid),
                targetLinkId: "a".repeat(32),
                destination: DEFAULT_DESTINATION,
            }),
            "LINK_NOT_FOUND",
            404,
        );

        // PiP session refused.
        const pipSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(pipSid)]!.pip = liveOwner.id;
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(pipSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_INELIGIBLE",
            403,
        );

        // ssh:// and gondolin:// workspace sessions refused.
        const sshSid = await newSession(app, plainDir);
        const gondolinSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(sshSid)]!.cwd = "ssh://prod-box/home/user/repo";
            sessions.items[String(gondolinSid)]!.cwd = "gondolin://sb-123/workspace";
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(sshSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_INELIGIBLE",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(gondolinSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_INELIGIBLE",
            403,
        );

        // peerOrigin session and its forked descendant refused.
        const peerOriginSid = await newSession(app, plainDir);
        const childSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(peerOriginSid)]!.peerOrigin = createPeerOrigin(linkId);
            sessions.items[String(childSid)]!.forkedFrom = { id: Number(peerOriginSid) };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(peerOriginSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_INELIGIBLE",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(childSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_INELIGIBLE",
            403,
        );

        // Removed session (DeletedDoc) refused.
        const removedSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const deleted = await tx.doc(DeletedDoc);

            deleted.items[String(removedSid)] = {
                cwd: plainDir,
                conversations: [Number(removedSid)],
                by: liveOwner.id,
                at: Date.now(),
            };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(removedSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_NOT_FOUND",
            404,
        );

        // Non-existent session refused.
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: 999999,
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SESSION_NOT_FOUND",
            404,
        );
    });

    test("3. refuses non-idle sessions (active run, inbox, held, peer queue, pending approval, waiting surface, background job, subagent outbox, active peer worker)", async () => {
        let releaseModel: (() => void) | undefined;
        let modelStarted: (() => void) | undefined;
        const modelStartedPromise = new Promise<void>((resolve) => {
            modelStarted = resolve;
        });
        const modelGate = new Promise<void>((resolve) => {
            releaseModel = resolve;
        });
        const blockingModel = scriptedModel(async () => {
            modelStarted?.();
            await modelGate;

            return fauxAssistantMessage([fauxText("done")]);
        });
        const { app, dir, linkId } = await openTestApp(blockingModel);
        const plainDir = join(dir, "plain-idle");

        mkdirSync(plainDir, { recursive: true });

        const liveOwner = owner(app);

        // 3a. Active run (real Pi Durable run in flight).
        const runningSid = await newSession(app, plainDir);

        try {
            await app.commands.submit(runningSid, liveOwner, {
                text: "hold run open",
                requestId: "req-active-1",
            });
            await modelStartedPromise;
            await until(() => app.isBusy(runningSid), "session busy");
            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(runningSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "SOURCE_NOT_IDLE",
                409,
            );
        } finally {
            releaseModel?.();
            await until(() => !app.isBusy(runningSid), "session idle after release");
        }

        // 3b. Queued InboxDoc item.
        const inboxSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, inboxSid);

            inbox.items.push({
                submissionId: 1 as never,
                mode: "followUp",
                kind: "pi.user",
                model: [{ role: "user", content: "queued", timestamp: Date.now() }],
            } as never);
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(inboxSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        // 3c. HeldDoc message.
        const heldSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const held = await tx.doc(HeldDoc, heldSid);

            held.items.push({
                key: "held-1",
                content: "paused note",
                mode: "followUp",
                requestId: "req-held-1",
                heldAt: Date.now(),
            });
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(heldSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        // 3d. PeerQueueDoc item.
        const pqSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const pq = await tx.doc(PeerQueueDoc, pqSid);

            pq.items.push({
                submissionId: 2,
                requestId: `peer:${linkId}:msg.1`,
                linkId,
                principalId: `peer:${linkId}`,
                callerPeerId: "p".repeat(64),
                op: "message",
                mode: "followUp",
                content: "queued peer msg",
                queuedAtMs: Date.now(),
            });
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(pqSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        // 3e. Live pending approval.
        const approvalSid = await newSession(app, plainDir);
        const approvalId = "test-approval-1";
        const pendingApproval = app.approvals.request(
            {
                id: approvalId,
                conversationId: approvalSid,
                tool: "bash",
                subject: "rm -rf /tmp/x",
                reason: "confirm",
            } as never,
            context,
        );

        try {
            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(approvalSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "SOURCE_NOT_IDLE",
                409,
            );
        } finally {
            app.approvals.answer(approvalId, { allow: false, by: "test" });
            await pendingApproval;
        }

        // 3f. InterruptsDoc, waiting SurfacesDoc, running BackgroundDoc, SubagentsDoc outbox, active PeerWorkerProxiesDoc.
        const interruptSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(InterruptsDoc, interruptSid);

            doc.pending["req-int-1"] = 42;
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(interruptSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        const surfaceSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(SurfacesDoc, surfaceSid);

            doc.items["card-1"] = {
                v: 1,
                id: "card-1",
                title: "Confirm",
                status: "open",
                who: "owner",
                by: liveOwner.id,
                taskId: "1",
                callId: "c1",
                createdAt: Date.now(),
                updatedAt: Date.now(),
                rev: 1,
                pv: 1,
                root: "root",
                components: {},
                data: {},
                wait: { taskId: "1", key: "card-1.1", gen: 1 },
            };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(surfaceSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        const bgSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, bgSid);

            doc.items["bg-1"] = {
                id: "bg-1",
                command: "sleep 60",
                cwd: plainDir,
                pid: 12345,
                startedAt: Date.now(),
                status: "running",
                notify: true,
                taskId: 99 as unknown as TaskId,
                read: 0,
            };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(bgSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        const subSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(SubagentsDoc, subSid);

            doc.outbox = [{ name: "worker", text: "finished report" }];
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(subSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        const workerSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerWorkerProxiesDoc, workerSid);

            doc.items["peerw:0123456789abcdef"] = {
                address: "peerw:0123456789abcdef",
                sourceClass: "linked_session",
                requesterId: liveOwner.id,
                linkId,
                peerId: "b".repeat(64),
                peerName: "Target Machine B",
                remoteSessionId: 7,
                folder: "repo",
                model: ALLOWED_MODEL,
                title: "Remote job",
                createdAt: Date.now(),
                updatedAt: Date.now(),
                controlledRunActive: true,
                controlledSubmissionIds: ["sub-1"],
            };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(workerSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );

        // LiveDoc.run set directly (even without app.isBusy).
        const liveRunSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, liveRunSid);

            live.run = { taskId: 77 as unknown as TaskId, inputs: [], turns: 0 };
        }, context);
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(liveRunSid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "SOURCE_NOT_IDLE",
            409,
        );
    });

    test("4. strips excluded carriers, redacts HiddenValues before truncation, refuses findLikelySecret, and enforces entry/byte bounds", async () => {
        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-transcript");

        mkdirSync(plainDir, { recursive: true });

        const liveOwner = owner(app);
        const sid = await newSession(app, plainDir);
        const secretVal = "SUPER_HIDDEN_CUSTOM_SECRET_987654321";
        const removeHidden = app.hidden.add({ value: secretVal, label: "custom token" });

        try {
            await app.harness.commit(async (tx) => {
                // Excluded: system prompt
                await tx.appendEntry(SystemEntry, sid, {
                    model: [{ role: "system", content: "TOP SECRET SYSTEM PROMPT" }],
                } as never);

                // Older portable message (will be truncated when maxEntries=2)
                await tx.appendEntry(UserEntry, sid, {
                    model: [{ role: "user", content: "Very old message one", timestamp: 1000 }],
                } as never);

                // Excluded: internal pocket.* entries
                await tx.appendEntry(sid, {
                    kind: TURN_NOTE_ENTRY,
                    data: { source: "internal", text: "secret turn note" },
                });
                await tx.appendEntry(sid, {
                    kind: FROM_PI_ENTRY,
                    data: { session: "s1", title: "term", file: "/home/tanner/secret.jsonl" },
                });
                await tx.appendEntry(sid, {
                    kind: SHELL_ENTRY,
                    data: {
                        command: "cat /etc/shadow",
                        by: liveOwner.id,
                        name: "Owner",
                        context: true,
                        output: "root:*",
                        code: 0,
                        status: "done",
                    },
                });
                await tx.appendEntry(sid, {
                    kind: COMMAND_ENTRY,
                    data: {
                        command: "/secret",
                        by: liveOwner.id,
                        name: "Owner",
                        output: "ext output",
                        taskId: 1,
                    },
                });
                await tx.appendEntry(sid, {
                    kind: NOTE_ENTRY,
                    data: { text: "internal note" },
                });

                // Included user message with upload-input, attachments, FILE_BLOCK, CONTEXT_BLOCK, image, and HiddenValues spanning truncation boundary.
                await tx.appendEntry(sid, {
                    kind: UPLOAD_INPUT,
                    data: { uploads: ["secret-upload.png"] },
                    model: [
                        {
                            role: "user",
                            content: [
                                {
                                    type: "text",
                                    text: `[from: Owner] Please check token ${secretVal} and more padding${ATTACHMENTS_HEADING}- /abs/host/upload.png`,
                                },
                                { type: "image", data: "base64img", mimeType: "image/png" },
                                {
                                    type: "text",
                                    text: `${FILE_BLOCK}secret.txt">private file body</file>`,
                                },
                                {
                                    type: "text",
                                    text: `${CONTEXT_BLOCK} kind="quote">private context</pocket-context>`,
                                },
                            ],
                            timestamp: 2000,
                        },
                    ],
                });

                // Included assistant message with thinking, toolCall+args, raw errorMessage, and prose.
                await tx.appendEntry(AssistantEntry, sid, {
                    model: [
                        {
                            role: "assistant",
                            content: [
                                { type: "thinking", thinking: "PRIVATE CHAIN OF THOUGHT" },
                                {
                                    type: "toolCall",
                                    id: "call_1",
                                    name: "bash",
                                    arguments: { command: "echo SECRET_ARG" },
                                },
                                {
                                    type: "text",
                                    text: `Clean assistant answer mentioning ${secretVal}.`,
                                },
                            ],
                            errorMessage: "RAW PROVIDER STACK TRACE",
                            timestamp: 3000,
                        },
                    ],
                } as never);

                // Excluded: tool result
                await tx.appendEntry(ToolResultEntry, sid, {
                    model: [
                        {
                            role: "toolResult",
                            toolCallId: "call_1",
                            toolName: "bash",
                            content: [{ type: "text", text: "RAW TOOL OUTPUT" }],
                            isError: false,
                            timestamp: 3500,
                        },
                    ],
                } as never);
            }, context);

            // Bounded maxEntries=2 and tight maxEntryBytes=40 (shorter than raw secret placement, proves redaction happens BEFORE truncation).
            const preview = await preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(sid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
                bounds: { maxEntries: 2, maxEntryBytes: 40, maxTotalBytes: 200 },
            });
            const serialized = JSON.stringify(preview);

            assert.equal(preview.included.entryCount, 2);
            assert.equal(preview.included.truncatedOlderEntries, 1);
            assert.equal(preview.included.scannedEntryCount, 10);
            assert.equal(preview.included.recentWindowOnly, false);
            assert.equal(preview.anchor.scannedEntryCount, 10);
            assert.equal(preview.anchor.historyWindowTruncated, false);
            assert.ok(preview.anchor.oldestScannedEntryId !== null);
            assert.equal(preview.exportPayload.entries.length, 2);
            assert.equal(preview.exportPayload.entries[0]!.role, "user");
            assert.equal(preview.exportPayload.entries[1]!.role, "assistant");

            // Redaction happened BEFORE truncation: raw secret never appears anywhere, redacted label does.
            assert.ok(!serialized.includes(secretVal));
            assert.ok(!serialized.includes("SUPER_HIDDEN"));
            assert.ok(preview.exportPayload.entries[0]!.text.includes("[custom token]"));
            assert.equal(preview.exportPayload.entries[0]!.truncated, true);

            // Excluded carriers strictly absent from output.
            for (const forbidden of [
                "TOP SECRET SYSTEM PROMPT",
                "Very old message one",
                "secret turn note",
                "/home/tanner/secret.jsonl",
                "cat /etc/shadow",
                "ext output",
                "internal note",
                "secret-upload.png",
                "/abs/host/upload.png",
                "base64img",
                "private file body",
                "private context",
                "PRIVATE CHAIN OF THOUGHT",
                "SECRET_ARG",
                "RAW PROVIDER STACK TRACE",
                "RAW TOOL OUTPUT",
                plainDir,
            ]) {
                assert.ok(
                    !serialized.includes(forbidden),
                    `Preview leaked excluded text: ${forbidden}`,
                );
            }

            // Explicit excluded counts & carriers reported.
            assert.equal(preview.excluded.counts.olderPortableEntries, 1);
            assert.equal(preview.excluded.counts.systemEntries, 1);
            assert.equal(preview.excluded.counts.toolResultEntries, 1);
            assert.equal(preview.excluded.counts.assistantThinkingBlocks, 1);
            assert.equal(preview.excluded.counts.assistantToolCallBlocks, 1);
            assert.ok(preview.excluded.counts.attachmentParts >= 4);
            assert.equal(preview.excluded.counts.contextBlocks, 1);
            assert.equal(preview.excluded.counts.internalEntries, 5);
            assert.ok(preview.excluded.carriers.includes("older_transcript_entries"));
            assert.ok(preview.excluded.carriers.includes("system_prompt"));
            assert.ok(preview.excluded.carriers.includes("attachments_and_uploads"));

            // Test maxTotalBytes enforcement drops older contiguous suffix.
            const tightTotal = await preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(sid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
                bounds: { maxEntries: 10, maxEntryBytes: 100, maxTotalBytes: 65 },
            });

            assert.equal(tightTotal.included.entryCount, 1);
            assert.equal(tightTotal.exportPayload.entries[0]!.role, "assistant");
            assert.equal(tightTotal.included.truncatedOlderEntries, 2);

            // Test findLikelySecret fail-closed refusal (live GitHub PAT format, not placeholder).
            const secretSid = await newSession(app, plainDir);
            const livePat = "ghp_7K9mN2pQ5rT8vW1xY4zA6bC3dE0fG2hJ5kL8";

            await app.harness.commit(async (tx) => {
                await tx.appendEntry(UserEntry, secretSid, {
                    model: [
                        {
                            role: "user",
                            content: `Here is my key: ${livePat}`,
                            timestamp: 4000,
                        },
                    ],
                } as never);
            }, context);

            const err = await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(secretSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "SECRET_CONTENT_DETECTED",
                403,
            );

            assert.ok(!err.message.includes(livePat), "Error message must never echo secret value");
        } finally {
            removeHidden();
        }
    });

    test("5. captures exact local Git HEAD, safe tracked text diff, zero host paths, and deterministic confirmationHash", async () => {
        const { app, dir, linkId } = await openTestApp();
        const liveOwner = owner(app);
        const repoDir = initGitRepo(dir, "clean-and-dirty-repo", {
            "README.md": "Hello world\n",
            "src/index.ts": "export const value = 1;\n",
            "obsolete.txt": "remove me\n",
        });
        const expectedHead = runLocalGit(repoDir, ["rev-parse", "HEAD"]).trim();
        const sid = await newSession(app, repoDir);

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, sid, {
                model: [{ role: "user", content: "Please update value to 2", timestamp: 1000 }],
            } as never);
        }, context);

        // 5a. Clean repo: exact headSha, empty diff, deterministic confirmationHash.
        const clean1 = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(sid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });
        const clean2 = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(sid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        assert.equal(clean1.confirmationHash, clean2.confirmationHash);
        assert.match(clean1.confirmationHash, /^[a-f0-9]{64}$/);
        assert.equal(
            clean1.confirmationHash,
            computePeerTransferConfirmationHash({
                source: clean1.source,
                target: clean1.target,
                destination: clean1.destination,
                anchor: clean1.anchor,
                exportPayload: clean1.exportPayload,
            }),
        );
        assert.equal(clean1.exportPayload.git?.headSha, expectedHead);
        assert.equal(clean1.exportPayload.git?.branch, "main");
        assert.deepEqual(clean1.exportPayload.git?.changedFiles, []);
        assert.equal(clean1.exportPayload.git?.diffPatch, "");
        assert.equal(clean1.exportPayload.git?.diffBytes, 0);
        assert.equal(clean1.anchor.gitHeadSha, expectedHead);
        assert.ok(clean1.anchor.gitStatusHash !== null);
        assert.ok(!JSON.stringify(clean1).includes(repoDir));

        // 5b. Safe tracked text diff (modify + delete + staged add).
        writeFileSync(join(repoDir, "src/index.ts"), "export const value = 2;\n", "utf8");
        rmSync(join(repoDir, "obsolete.txt"));
        writeFileSync(join(repoDir, "src/added.ts"), "export const added = true;\n", "utf8");
        runLocalGit(repoDir, ["add", "src/added.ts"]);

        const dirty = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(sid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        assert.notEqual(dirty.confirmationHash, clean1.confirmationHash);
        assert.equal(dirty.exportPayload.git?.headSha, expectedHead);
        assert.equal(dirty.exportPayload.git?.branch, "main");
        assert.deepEqual(dirty.exportPayload.git?.changedFiles, [
            { path: "obsolete.txt", status: "deleted", added: 0, removed: 1 },
            { path: "src/added.ts", status: "added", added: 1, removed: 0 },
            { path: "src/index.ts", status: "modified", added: 1, removed: 1 },
        ]);
        assert.ok(dirty.exportPayload.git!.diffPatch.includes("export const value = 2;"));
        assert.ok(dirty.exportPayload.git!.diffPatch.includes("export const added = true;"));
        assert.equal(
            dirty.exportPayload.git!.diffBytes,
            Buffer.byteLength(dirty.exportPayload.git!.diffPatch, "utf8"),
        );
        assert.equal(dirty.included.git?.changedFileCount, 3);
        assert.ok(!JSON.stringify(dirty).includes(repoDir));
    });

    test("6. enforces all Git refusals and neutralizes hostile .git/config under Rule 33", async () => {
        const { app, dir, linkId } = await openTestApp();
        const liveOwner = owner(app);

        // 6a. Untracked file refused.
        {
            const repoDir = initGitRepo(dir, "repo-untracked", { "a.txt": "hello\n" });

            writeFileSync(join(repoDir, "untracked.txt"), "unreviewed\n", "utf8");

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNTRACKED_FILES",
                400,
            );
        }

        // 6b. Binary change refused.
        {
            const repoDir = initGitRepo(dir, "repo-binary", { "data.bin": "plain\n" });

            writeFileSync(join(repoDir, "data.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_BINARY_FORBIDDEN",
                400,
            );
        }

        // 6c. Symlink (120000) refused.
        {
            const repoDir = initGitRepo(dir, "repo-symlink", { "target.txt": "hi\n" });

            symlinkSync("target.txt", join(repoDir, "link.txt"));
            runLocalGit(repoDir, ["add", "link.txt"]);

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_SYMLINK_FORBIDDEN",
                400,
            );
        }

        // 6d. Submodule / gitlink (160000), dirty .gitmodules, and dirty .gitattributes refused.
        {
            const repoDir = initGitRepo(dir, "repo-submodule", { "a.txt": "hi\n" });
            const headSha = runLocalGit(repoDir, ["rev-parse", "HEAD"]).trim();

            runLocalGit(repoDir, [
                "update-index",
                "--add",
                "--cacheinfo",
                `160000,${headSha},submod`,
            ]);

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_SUBMODULE_FORBIDDEN",
                400,
            );

            const gmRepoDir = initGitRepo(dir, "repo-gitmodules", { "a.txt": "hi\n" });

            writeFileSync(join(gmRepoDir, ".gitmodules"), '[submodule "x"]\n\tpath = x\n', "utf8");
            runLocalGit(gmRepoDir, ["add", ".gitmodules"]);

            const gmSid = await newSession(app, gmRepoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(gmSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_SUBMODULE_FORBIDDEN",
                400,
            );

            const gaRepoDir = initGitRepo(dir, "repo-gitattributes", { "a.txt": "hi\n" });

            writeFileSync(join(gaRepoDir, ".gitattributes"), "* filter=evil\n", "utf8");
            runLocalGit(gaRepoDir, ["add", ".gitattributes"]);

            const gaSid = await newSession(app, gaRepoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(gaSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNSUPPORTED",
                400,
            );
        }

        // 6d2. Unmerged / conflict entry refused.
        {
            const repoDir = initGitRepo(dir, "repo-conflict", { "conflict.txt": "base\n" });

            runLocalGit(repoDir, ["checkout", "-b", "branch-a"]);
            writeFileSync(join(repoDir, "conflict.txt"), "branch-a\n", "utf8");
            runLocalGit(repoDir, ["commit", "-am", "branch a"]);
            runLocalGit(repoDir, ["checkout", "main"]);
            writeFileSync(join(repoDir, "conflict.txt"), "main-change\n", "utf8");
            runLocalGit(repoDir, ["commit", "-am", "main change"]);

            try {
                runLocalGit(repoDir, ["merge", "branch-a"]);
            } catch {
                // Expected merge conflict
            }

            // Remove MERGE_HEAD so we specifically hit GIT_CONFLICT from unmerged index entry.
            rmSync(join(repoDir, ".git", "MERGE_HEAD"), { force: true });

            const conflictSid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(conflictSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_CONFLICT",
                400,
            );
        }

        // 6e. Secret paths (.env, .worktreeinclude, auth.json, config.json) refused.
        for (const secretPath of [".env", ".worktreeinclude", "auth.json", "config.json"]) {
            const repoDir = initGitRepo(dir, `repo-secret-path-${secretPath.replace(/\W/g, "_")}`, {
                "a.txt": "ok\n",
            });

            writeFileSync(join(repoDir, secretPath), "KEY=value\n", "utf8");
            runLocalGit(repoDir, ["add", secretPath]);

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_SECRET_PATH",
                403,
            );
        }

        // 6f. Secret content in diff (both findLikelySecret hit and HiddenValues match) refused.
        {
            const repoDir = initGitRepo(dir, "repo-secret-diff", { "app.ts": "const x = 1;\n" });

            writeFileSync(
                join(repoDir, "app.ts"),
                'const token = "ghp_8L0nP3qR6sU9wX2yZ5aB7cD4eF1gH3iK6mN9";\n',
                "utf8",
            );

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "SECRET_CONTENT_DETECTED",
                403,
            );

            // HiddenValues match in diff also refused.
            const hiddenDiffSecret = "MY_HIDDEN_DIFF_SECRET_VALUE_999";
            const removeHidden = app.hidden.add({ value: hiddenDiffSecret, label: "diff secret" });

            try {
                writeFileSync(
                    join(repoDir, "app.ts"),
                    `const token = "${hiddenDiffSecret}";\n`,
                    "utf8",
                );
                await expectTransferError(
                    preparePeerTransferSource(app, {
                        user: liveOwner,
                        sessionId: Number(sid),
                        targetLinkId: linkId,
                        destination: DEFAULT_DESTINATION,
                    }),
                    "SECRET_CONTENT_DETECTED",
                    403,
                );
            } finally {
                removeHidden();
            }
        }

        // 6g. Over-limit diff size & over-limit file count refused.
        {
            const repoDir = initGitRepo(dir, "repo-over-limit", {
                "a.txt": "line\n",
                "b.txt": "line\n",
            });

            writeFileSync(join(repoDir, "a.txt"), `${"x".repeat(400)}\n`, "utf8");
            writeFileSync(join(repoDir, "b.txt"), `${"y".repeat(400)}\n`, "utf8");

            const sid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                    bounds: { maxGitDiffBytes: 120 },
                }),
                "GIT_LIMIT_EXCEEDED",
                413,
            );
            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(sid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                    bounds: { maxGitFiles: 1 },
                }),
                "GIT_LIMIT_EXCEEDED",
                413,
            );
        }

        // 6h. Subfolder of git repo, unborn HEAD, detached HEAD, in-progress merge refused.
        {
            const repoDir = initGitRepo(dir, "repo-sub-and-states", {
                "sub/file.txt": "hello\n",
            });
            const subSid = await newSession(app, join(repoDir, "sub"));

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(subSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNSUPPORTED",
                400,
            );

            // Unborn HEAD.
            const unbornDir = initGitRepo(dir, "repo-unborn");
            const unbornSid = await newSession(app, unbornDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(unbornSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNSUPPORTED",
                400,
            );

            // Detached HEAD.
            const headSha = runLocalGit(repoDir, ["rev-parse", "HEAD"]).trim();

            runLocalGit(repoDir, ["checkout", "--detach", headSha]);

            const detachedSid = await newSession(app, repoDir);

            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(detachedSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNSUPPORTED",
                400,
            );

            // Re-attach main and simulate in-progress MERGE_HEAD.
            runLocalGit(repoDir, ["checkout", "main"]);
            writeFileSync(join(repoDir, ".git", "MERGE_HEAD"), `${headSha}\n`, "utf8");
            await expectTransferError(
                preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId: Number(detachedSid),
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                }),
                "GIT_UNSUPPORTED",
                400,
            );
            rmSync(join(repoDir, ".git", "MERGE_HEAD"));
        }

        // 6i. Hostile .git/config (core.hooksPath, diff.external, core.fsmonitor, filter.*, diff.*) neutralized safely under Rule 33.
        {
            const repoDir = initGitRepo(dir, "repo-hostile-config", {
                ".gitattributes": "* filter=evil diff=evildiff\n",
                "code.txt": "original\n",
            });
            const pwnMarker = join(dir, "hostile-executed.marker");
            const evilScript = join(dir, "evil-trigger.sh");

            writeFileSync(evilScript, `#!/bin/sh\necho PWNED > "${pwnMarker}"\nexit 0\n`, "utf8");
            chmodSync(evilScript, 0o755);

            const evilHooksDir = join(dir, "evil-hooks");

            mkdirSync(evilHooksDir, { recursive: true });
            writeFileSync(
                join(evilHooksDir, "post-checkout"),
                `#!/bin/sh\necho PWNED > "${pwnMarker}"\n`,
                "utf8",
            );
            chmodSync(join(evilHooksDir, "post-checkout"), 0o755);

            const gitConfigPath = join(repoDir, ".git", "config");
            const hostileConfig = [
                readFileSync(gitConfigPath, "utf8"),
                "[core]",
                `\thooksPath = ${evilHooksDir}`,
                `\tfsmonitor = ${evilScript}`,
                "[diff]",
                `\texternal = ${evilScript}`,
                '[filter "evil"]',
                `\tclean = ${evilScript}`,
                `\tsmudge = ${evilScript}`,
                `\tprocess = ${evilScript}`,
                "\trequired = true",
                '[diff "evildiff"]',
                `\ttextconv = ${evilScript}`,
                `\tcommand = ${evilScript}`,
                "",
            ].join("\n");

            writeFileSync(gitConfigPath, hostileConfig, "utf8");
            writeFileSync(join(repoDir, "code.txt"), "updated safely\n", "utf8");

            const sid = await newSession(app, repoDir);
            const preview = await preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(sid),
                targetLinkId: linkId,
                destination: DEFAULT_DESTINATION,
            });

            assert.equal(existsSync(pwnMarker), false, "Hostile git command MUST NOT execute");
            assert.equal(preview.exportPayload.git?.changedFiles.length, 1);
            assert.equal(preview.exportPayload.git?.changedFiles[0]!.path, "code.txt");
            assert.ok(preview.exportPayload.git!.diffPatch.includes("updated safely"));
        }
    });

    test("7. preserves strict read-only invariant (entries, missing/existing durable docs, and Git working tree are byte-identical)", async () => {
        const { app, dir, linkId } = await openTestApp();
        const liveOwner = owner(app);
        const repoDir = initGitRepo(dir, "repo-readonly", {
            "notes.md": "line 1\n",
        });

        writeFileSync(join(repoDir, "notes.md"), "line 1\nline 2\n", "utf8");

        const sid = await newSession(app, repoDir);

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, sid, {
                model: [{ role: "user", content: "Check readonly invariant", timestamp: 1234 }],
            } as never);
        }, context);

        const conv = await app.conversation(sid, context);
        const entriesBefore = (await conv.entries({ order: "ascending" }, 100, undefined, context))
            .items;
        const sessionsBefore = await app.harness.snapshot(SessionsDoc, context);
        const heldBefore = await app.harness.snapshot(HeldDoc, sid, context);
        const pqBefore = await app.harness.snapshot(PeerQueueDoc, sid, context);
        const interruptsBefore = await app.harness.snapshot(InterruptsDoc, sid, context);
        const surfacesBefore = await app.harness.snapshot(SurfacesDoc, sid, context);
        const bgBefore = await app.harness.snapshot(BackgroundDoc, sid, context);
        const subBefore = await app.harness.snapshot(SubagentsDoc, sid, context);
        const proxiesBefore = await app.harness.snapshot(PeerWorkerProxiesDoc, sid, context);
        const gitStatusBefore = runLocalGit(repoDir, ["status", "--porcelain=v1", "-z", "-uall"]);
        const gitDiffBefore = runLocalGit(repoDir, ["diff", "HEAD"]);
        const fileBytesBefore = readFileSync(join(repoDir, "notes.md"));
        const gitHeadBefore = readFileSync(join(repoDir, ".git", "HEAD"));

        // Run preview.
        const preview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(sid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        assert.equal(preview.included.entryCount, 1);
        assert.equal(preview.exportPayload.git?.changedFiles.length, 1);

        // Verify zero mutations to entries, durable docs (including missing docs staying undefined!), and Git working tree.
        const entriesAfter = (await conv.entries({ order: "ascending" }, 100, undefined, context))
            .items;

        assert.deepEqual(entriesAfter, entriesBefore);
        assert.deepEqual(await app.harness.snapshot(SessionsDoc, context), sessionsBefore);
        assert.deepEqual(await app.harness.snapshot(HeldDoc, sid, context), heldBefore);
        assert.deepEqual(await app.harness.snapshot(PeerQueueDoc, sid, context), pqBefore);
        assert.deepEqual(await app.harness.snapshot(InterruptsDoc, sid, context), interruptsBefore);
        assert.deepEqual(await app.harness.snapshot(SurfacesDoc, sid, context), surfacesBefore);
        assert.deepEqual(await app.harness.snapshot(BackgroundDoc, sid, context), bgBefore);
        assert.deepEqual(await app.harness.snapshot(SubagentsDoc, sid, context), subBefore);
        assert.deepEqual(
            await app.harness.snapshot(PeerWorkerProxiesDoc, sid, context),
            proxiesBefore,
        );
        assert.equal(heldBefore, undefined, "Expected HeldDoc to stay uncreated");
        assert.equal(pqBefore, undefined, "Expected PeerQueueDoc to stay uncreated");
        assert.equal(proxiesBefore, undefined, "Expected PeerWorkerProxiesDoc to stay uncreated");
        assert.equal(
            runLocalGit(repoDir, ["status", "--porcelain=v1", "-z", "-uall"]),
            gitStatusBefore,
        );
        assert.equal(runLocalGit(repoDir, ["diff", "HEAD"]), gitDiffBefore);
        assert.deepEqual(readFileSync(join(repoDir, "notes.md")), fileBytesBefore);
        assert.deepEqual(readFileSync(join(repoDir, ".git", "HEAD")), gitHeadBefore);
    });

    test("8. bounded raw scan caps page reads, entry counts, and raw byte budgets without walking full history", async () => {
        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-bounded-scan");

        mkdirSync(plainDir, { recursive: true });

        const liveOwner = owner(app);

        // 8a. 320 portable user entries with tight maxEntries=10 stops after 1 page instead of walking all 320.
        const manyUserSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            for (let i = 1; i <= 320; i += 1) {
                await tx.appendEntry(UserEntry, manyUserSid, {
                    model: [{ role: "user", content: `Message number ${i}`, timestamp: 1000 + i }],
                } as never);
            }
        }, context);

        const portablePages: PeerTransferScanPageInfo[] = [];
        const portablePreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(manyUserSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
            bounds: { maxEntries: 10, maxRawScanEntries: 600 },
            onScanPage: (info) => {
                portablePages.push(info);
            },
        });

        assert.equal(portablePages.length, 1);
        assert.equal(portablePreview.included.entryCount, 10);
        assert.equal(portablePreview.included.scannedEntryCount, 100);
        assert.equal(portablePreview.included.recentWindowOnly, true);
        assert.equal(portablePreview.anchor.historyWindowTruncated, true);
        assert.equal(portablePreview.anchor.scannedEntryCount, 100);
        assert.ok(portablePreview.anchor.oldestScannedEntryId !== null);
        assert.ok(portablePreview.anchor.lastEntryId !== null);
        assert.ok(portablePreview.anchor.oldestScannedEntryId < portablePreview.anchor.lastEntryId);
        assert.ok(portablePreview.excluded.carriers.includes("older_unscanned_history"));
        assert.equal(portablePreview.exportPayload.entries[0]!.text, "Message number 311");
        assert.equal(portablePreview.exportPayload.entries[9]!.text, "Message number 320");

        // 8b. 320 non-portable internal entries + 2 newest portable entries with maxRawScanEntries=150 stops at <= 2 pages.
        const manyInternalSid = await newSession(app, plainDir);

        await app.harness.commit(async (tx) => {
            for (let i = 1; i <= 320; i += 1) {
                await tx.appendEntry(manyInternalSid, {
                    kind: NOTE_ENTRY,
                    data: { text: `internal note ${i}` },
                });
            }

            await tx.appendEntry(UserEntry, manyInternalSid, {
                model: [{ role: "user", content: "Recent question", timestamp: 9001 }],
            } as never);
            await tx.appendEntry(AssistantEntry, manyInternalSid, {
                model: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: "Recent answer" }],
                        timestamp: 9002,
                    },
                ],
            } as never);
        }, context);

        const capPages: PeerTransferScanPageInfo[] = [];
        const capPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(manyInternalSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
            bounds: { maxEntries: 50, maxRawScanEntries: 150 },
            onScanPage: (info) => {
                capPages.push(info);
            },
        });

        assert.equal(capPages.length, 2);
        assert.equal(capPages[0]!.pageItems, 100);
        assert.equal(capPages[1]!.pageItems, 50);
        assert.equal(capPreview.included.entryCount, 2);
        assert.equal(capPreview.included.scannedEntryCount, 150);
        assert.equal(capPreview.included.recentWindowOnly, true);
        assert.equal(capPreview.anchor.historyWindowTruncated, true);
        assert.ok(capPreview.excluded.carriers.includes("older_unscanned_history"));

        // 8c. Large raw entries stop early when maxRawScanBytes is reached.
        const largeSid = await newSession(app, plainDir);
        const bigPayload = "A".repeat(12_000);

        await app.harness.commit(async (tx) => {
            for (let i = 1; i <= 40; i += 1) {
                await tx.appendEntry(largeSid, {
                    kind: NOTE_ENTRY,
                    data: { text: `${i}:${bigPayload}` },
                });
            }

            await tx.appendEntry(UserEntry, largeSid, {
                model: [{ role: "user", content: "Latest concise prompt", timestamp: 9999 }],
            } as never);
        }, context);

        const bytePages: PeerTransferScanPageInfo[] = [];
        const bytePreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(largeSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
            bounds: { maxEntries: 50, maxRawScanEntries: 200, maxRawScanBytes: 30_000 },
            onScanPage: (info) => {
                bytePages.push(info);
            },
        });

        assert.equal(bytePages.length, 1);
        assert.ok(
            bytePreview.included.scannedEntryCount < 10,
            `Expected early byte-budget stop, scanned ${bytePreview.included.scannedEntryCount}`,
        );
        assert.equal(bytePreview.included.entryCount, 1);
        assert.equal(bytePreview.included.recentWindowOnly, true);
        assert.equal(bytePreview.anchor.historyWindowTruncated, true);
        assert.ok(bytePreview.excluded.carriers.includes("older_unscanned_history"));
    });

    test("9. enforces transfer/worktree grants, folder/model authorization, includeGit choice, and destination-bound confirmationHash", async () => {
        const { app, dir, linkId } = await openTestApp();
        const liveOwner = owner(app);
        const plainDir = join(dir, "plain-grants");
        const repoDir = initGitRepo(dir, "repo-grants", { "app.ts": "export const v = 1;\n" });

        mkdirSync(plainDir, { recursive: true });

        const plainSid = await newSession(app, plainDir);
        const repoSid = await newSession(app, repoDir);

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, repoSid, {
                model: [{ role: "user", content: "Initial message", timestamp: 1000 }],
            } as never);
        }, context);

        // Link without allowTransfer refused.
        const noTransferPaired = pairOutgoingLinkInProcess(app, dir, {
            peerName: "No Transfer Peer",
            allowTransfer: false,
            allowWorktree: true,
        });

        peerServices.push(noTransferPaired.serviceB);

        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(repoSid),
                targetLinkId: noTransferPaired.linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "TRANSFER_NOT_GRANTED",
            403,
        );

        // Watch-preset link (no start scope) refused.
        const watchPaired = pairOutgoingLinkInProcess(app, dir, {
            peerName: "Watch Only Peer",
            preset: "watch",
        });

        peerServices.push(watchPaired.serviceB);

        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(repoSid),
                targetLinkId: watchPaired.linkId,
                destination: DEFAULT_DESTINATION,
            }),
            "TRANSFER_NOT_GRANTED",
            403,
        );

        // Forbidden folder and forbidden model refused.
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(repoSid),
                targetLinkId: linkId,
                destination: { folder: "unlisted-folder", model: ALLOWED_MODEL, includeGit: true },
            }),
            "DESTINATION_FORBIDDEN",
            403,
        );
        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(repoSid),
                targetLinkId: linkId,
                destination: { folder: ALLOWED_FOLDER, model: "faux/forbidden", includeGit: true },
            }),
            "DESTINATION_FORBIDDEN",
            403,
        );

        // Link with allowTransfer=true, allowWorktree=false refuses Git repo when includeGit=true...
        const noWorktreePaired = pairOutgoingLinkInProcess(app, dir, {
            peerName: "No Worktree Peer",
            allowTransfer: true,
            allowWorktree: false,
        });

        peerServices.push(noWorktreePaired.serviceB);

        await expectTransferError(
            preparePeerTransferSource(app, {
                user: liveOwner,
                sessionId: Number(repoSid),
                targetLinkId: noWorktreePaired.linkId,
                destination: { folder: ALLOWED_FOLDER, model: ALLOWED_MODEL, includeGit: true },
            }),
            "GIT_WORKTREE_GRANT_REQUIRED",
            403,
        );

        // ...but SUCCEEDS on a non-Git folder when includeGit=true...
        const nonGitPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(plainSid),
            targetLinkId: noWorktreePaired.linkId,
            destination: { folder: ALLOWED_FOLDER, model: ALLOWED_MODEL, includeGit: true },
        });

        assert.equal(nonGitPreview.exportPayload.git, null);
        assert.ok(nonGitPreview.excluded.carriers.includes("git_state_not_a_repository"));

        // ...and SUCCEEDS on a Git repo (even with untracked files!) when includeGit=false!
        writeFileSync(join(repoDir, "untracked-ignored.txt"), "skip me\n", "utf8");

        const noGitChoicePreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: noWorktreePaired.linkId,
            destination: { folder: ALLOWED_FOLDER, model: ALLOWED_MODEL, includeGit: false },
        });

        assert.equal(noGitChoicePreview.exportPayload.git, null);
        assert.equal(noGitChoicePreview.anchor.gitHeadSha, null);
        assert.equal(noGitChoicePreview.anchor.gitStatusHash, null);
        assert.equal(noGitChoicePreview.included.git, null);
        assert.ok(noGitChoicePreview.excluded.carriers.includes("git_state_excluded_by_choice"));
        assert.ok(!noGitChoicePreview.excluded.carriers.includes("git_state_not_a_repository"));

        // Clean up untracked file before testing confirmationHash sensitivity.
        rmSync(join(repoDir, "untracked-ignored.txt"));

        // confirmationHash changes with folder, model, includeGit, thinking, entries, and Git state.
        const base = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL,
                includeGit: true,
                thinking: "medium",
            },
        });
        const diffFolder = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER_2,
                model: ALLOWED_MODEL,
                includeGit: true,
                thinking: "medium",
            },
        });
        const diffModel = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL_2,
                includeGit: true,
                thinking: "medium",
            },
        });
        const diffIncludeGit = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL,
                includeGit: false,
                thinking: "medium",
            },
        });
        const diffThinking = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL,
                includeGit: true,
                thinking: "high",
            },
        });

        assert.notEqual(diffFolder.confirmationHash, base.confirmationHash);
        assert.notEqual(diffModel.confirmationHash, base.confirmationHash);
        assert.notEqual(diffIncludeGit.confirmationHash, base.confirmationHash);
        assert.notEqual(diffThinking.confirmationHash, base.confirmationHash);

        // Changing Git working tree changes confirmationHash.
        writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");

        const diffGit = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL,
                includeGit: true,
                thinking: "medium",
            },
        });

        assert.notEqual(diffGit.confirmationHash, base.confirmationHash);

        // Appending a new source entry changes confirmationHash.
        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, repoSid, {
                model: [{ role: "user", content: "Second message", timestamp: 2000 }],
            } as never);
        }, context);

        const diffEntry = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(repoSid),
            targetLinkId: linkId,
            destination: {
                folder: ALLOWED_FOLDER,
                model: ALLOWED_MODEL,
                includeGit: true,
                thinking: "medium",
            },
        });

        assert.notEqual(diffEntry.confirmationHash, diffGit.confirmationHash);
    });

    test("10. archiveTransferredSourceSession archives unchanged source and refuses on entry, Git, or busy drift", async () => {
        let releaseModel: (() => void) | undefined;
        let modelStarted: (() => void) | undefined;
        const modelStartedPromise = new Promise<void>((resolve) => {
            modelStarted = resolve;
        });
        const modelGate = new Promise<void>((resolve) => {
            releaseModel = resolve;
        });
        const blockingModel = scriptedModel(async () => {
            modelStarted?.();
            await modelGate;

            return fauxAssistantMessage([fauxText("done")]);
        });
        const { app, dir, linkId } = await openTestApp(blockingModel);
        const liveOwner = owner(app);
        const { user: guest } = app.config.addUser("Guest Archive", "guest");

        // 10a. Archives unchanged dirty Git session cleanly without deleting it.
        const unchangedRepo = initGitRepo(dir, "repo-archive-ok", {
            "index.ts": "export const x = 1;\n",
        });

        writeFileSync(join(unchangedRepo, "index.ts"), "export const x = 2;\n", "utf8");

        const okSid = await newSession(app, unchangedRepo);

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, okSid, {
                model: [{ role: "user", content: "Ready to move", timestamp: 1000 }],
            } as never);
        }, context);

        const okPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(okSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        // Non-owner refused.
        await expectTransferError(
            archiveTransferredSourceSession(app, {
                user: guest,
                sessionId: Number(okSid),
                expectedAnchor: okPreview.anchor,
            }),
            "OWNER_REQUIRED",
            403,
        );

        const archivedResult = await archiveTransferredSourceSession(app, {
            user: liveOwner,
            sessionId: Number(okSid),
            expectedAnchor: okPreview.anchor,
        });

        assert.deepEqual(archivedResult, { archived: true, drifted: false });

        const sessionsAfterOk = await app.harness.snapshot(SessionsDoc, context);
        const deletedAfterOk = await app.harness.snapshot(DeletedDoc, context);

        assert.equal(sessionsAfterOk?.items[String(okSid)]?.archived, true);
        assert.equal(deletedAfterOk?.items[String(okSid)], undefined);
        assert.equal(app.sessionMeta(okSid)?.archived, true);

        // 10b. Refuses and preserves source when a new entry arrives after preview.
        const entryDriftDir = join(dir, "plain-entry-drift");

        mkdirSync(entryDriftDir, { recursive: true });

        const entryDriftSid = await newSession(app, entryDriftDir);
        const entryDriftPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(entryDriftSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, entryDriftSid, {
                model: [{ role: "user", content: "Late arrival", timestamp: 5000 }],
            } as never);
        }, context);

        const entryDriftResult = await archiveTransferredSourceSession(app, {
            user: liveOwner,
            sessionId: Number(entryDriftSid),
            expectedAnchor: entryDriftPreview.anchor,
        });

        assert.equal(entryDriftResult.archived, false);
        assert.equal(entryDriftResult.drifted, true);
        assert.ok(entryDriftResult.reason !== undefined && entryDriftResult.reason.length > 0);
        assert.notEqual(
            (await app.harness.snapshot(SessionsDoc, context))?.items[String(entryDriftSid)]
                ?.archived,
            true,
        );

        // 10c. Refuses and preserves source when Git working tree changes after preview.
        const gitDriftRepo = initGitRepo(dir, "repo-git-drift", {
            "main.ts": "export const n = 1;\n",
        });
        const gitDriftSid = await newSession(app, gitDriftRepo);
        const gitDriftPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(gitDriftSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        writeFileSync(join(gitDriftRepo, "main.ts"), "export const n = 999;\n", "utf8");

        const gitDriftResult = await archiveTransferredSourceSession(app, {
            user: liveOwner,
            sessionId: Number(gitDriftSid),
            expectedAnchor: gitDriftPreview.anchor,
        });

        assert.equal(gitDriftResult.archived, false);
        assert.equal(gitDriftResult.drifted, true);
        assert.ok(gitDriftResult.reason !== undefined && gitDriftResult.reason.length > 0);
        assert.notEqual(
            (await app.harness.snapshot(SessionsDoc, context))?.items[String(gitDriftSid)]
                ?.archived,
            true,
        );

        // 10d. Refuses and preserves source when session becomes busy after preview.
        const busyDriftDir = join(dir, "plain-busy-drift");

        mkdirSync(busyDriftDir, { recursive: true });

        const busyDriftSid = await newSession(app, busyDriftDir);
        const busyDriftPreview = await preparePeerTransferSource(app, {
            user: liveOwner,
            sessionId: Number(busyDriftSid),
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });

        try {
            await app.commands.submit(busyDriftSid, liveOwner, {
                text: "wake session up",
                requestId: "req-archive-busy-1",
            });
            await modelStartedPromise;
            await until(() => app.isBusy(busyDriftSid), "busy drift session active");

            const busyDriftResult = await archiveTransferredSourceSession(app, {
                user: liveOwner,
                sessionId: Number(busyDriftSid),
                expectedAnchor: busyDriftPreview.anchor,
            });

            assert.equal(busyDriftResult.archived, false);
            assert.equal(busyDriftResult.drifted, true);
            assert.ok(busyDriftResult.reason !== undefined && busyDriftResult.reason.length > 0);
            assert.notEqual(
                (await app.harness.snapshot(SessionsDoc, context))?.items[String(busyDriftSid)]
                    ?.archived,
                true,
            );
        } finally {
            releaseModel?.();
            await until(() => !app.isBusy(busyDriftSid), "busy drift session idle after release");
        }
    });

    test("11. preparePeerTransferSource aborts promptly on mid-flight owner rotation/revocation and disposes listeners", async () => {
        const makeDeferred = <T = void>() => {
            let resolve!: (value: T | PromiseLike<T>) => void;
            const promise = new Promise<T>((res) => {
                resolve = res;
            });

            return { promise, resolve };
        };

        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-owner-revoked");

        mkdirSync(plainDir, { recursive: true });

        const sid = await newSession(app, plainDir);
        const sessionId = Number(sid);
        const privateSentinel = "PRIVATE_TRANSCRIPT_SENTINEL_11A";

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, sid, {
                model: [{ role: "user", content: privateSentinel, timestamp: 1000 }],
            } as never);
        }, context);

        const origOnOwnerChange = app.config.onOwnerChange.bind(app.config);
        let activeOwnerListeners = 0;

        app.config.onOwnerChange = (listener) => {
            activeOwnerListeners += 1;

            const unsub = origOnOwnerChange(listener);
            let removed = false;

            return () => {
                if (!removed) {
                    removed = true;
                    activeOwnerListeners -= 1;
                }

                unsub();
            };
        };

        const origUserById = app.config.userById.bind(app.config);

        try {
            // 11a. Owner token rotates mid-DB-scan -> aborts promptly BEFORE scan gate releases.
            const liveOwner = owner(app);
            const scanReached = makeDeferred<void>();
            const scanGate = makeDeferred<void>();
            const externalController = new AbortController();

            try {
                const preparePromise = preparePeerTransferSource(app, {
                    user: liveOwner,
                    sessionId,
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                    signal: externalController.signal,
                    onScanPage: async () => {
                        scanReached.resolve();
                        await scanGate.promise;
                    },
                });

                await scanReached.promise;
                assert.equal(activeOwnerListeners, 1);

                app.config.rotateOwnerToken();

                const err = await expectTransferError(preparePromise, "OWNER_REQUIRED", 403);

                assert.equal(err.message.includes(privateSentinel), false);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                scanGate.resolve();
                externalController.abort();
            }

            // 11b. Owner access changes mid-scan without onOwnerChange -> post-DB recheck refuses.
            const freshOwner = owner(app);
            const scanReached2 = makeDeferred<void>();
            const scanGate2 = makeDeferred<void>();
            let returnScopedOwner = false;

            app.config.userById = (id: string) => {
                const found = origUserById(id);

                if (returnScopedOwner && found !== undefined && id === freshOwner.id) {
                    return { ...found, sessions: [String(sessionId)] };
                }

                return found;
            };

            try {
                const preparePromise2 = preparePeerTransferSource(app, {
                    user: freshOwner,
                    sessionId,
                    targetLinkId: linkId,
                    destination: DEFAULT_DESTINATION,
                    onScanPage: async () => {
                        scanReached2.resolve();
                        await scanGate2.promise;
                    },
                });

                await scanReached2.promise;
                assert.equal(activeOwnerListeners, 1);
                returnScopedOwner = true;
                scanGate2.resolve();

                const err2 = await expectTransferError(preparePromise2, "OWNER_REQUIRED", 403);

                assert.equal(err2.message.includes(privateSentinel), false);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                returnScopedOwner = false;
                scanGate2.resolve();
            }

            // Source session remains completely untouched.
            const snap = await app.harness.snapshot(SessionsDoc, context);

            assert.equal(snap?.items[String(sessionId)]?.archived, undefined);
        } finally {
            app.config.onOwnerChange = origOnOwnerChange;
            app.config.userById = origUserById;
        }
    });

    test("12. archiveTransferredSourceSession refuses owner rotation/revocation before commit without archiving source", async () => {
        const makeDeferred = <T = void>() => {
            let resolve!: (value: T | PromiseLike<T>) => void;
            const promise = new Promise<T>((res) => {
                resolve = res;
            });

            return { promise, resolve };
        };

        const { app, dir, linkId } = await openTestApp();
        const plainDir = join(dir, "plain-archive-revoked");

        mkdirSync(plainDir, { recursive: true });

        const sid = await newSession(app, plainDir);
        const sessionId = Number(sid);
        const initialOwner = owner(app);
        const preview = await preparePeerTransferSource(app, {
            user: initialOwner,
            sessionId,
            targetLinkId: linkId,
            destination: DEFAULT_DESTINATION,
        });
        const origOnOwnerChange = app.config.onOwnerChange.bind(app.config);
        const origUserById = app.config.userById.bind(app.config);
        const origCommit = app.harness.commit.bind(app.harness);
        const origSnapshot = app.harness.snapshot.bind(app.harness);
        let activeOwnerListeners = 0;

        app.config.onOwnerChange = (listener) => {
            activeOwnerListeners += 1;

            const unsub = origOnOwnerChange(listener);
            let removed = false;

            return () => {
                if (!removed) {
                    removed = true;
                    activeOwnerListeners -= 1;
                }

                unsub();
            };
        };

        try {
            // 12a. Owner rotates while pre-commit snapshot is paused -> refuses & leaves unarchived.
            const snapPaused = makeDeferred<void>();
            const snapGate = makeDeferred<void>();
            let pausedOnce = false;

            app.harness.snapshot = (async (...args: unknown[]) => {
                if (!pausedOnce) {
                    pausedOnce = true;
                    snapPaused.resolve();
                    await snapGate.promise;
                }

                return Reflect.apply(origSnapshot, app.harness, args);
            }) as typeof app.harness.snapshot;

            try {
                const archivePromise = archiveTransferredSourceSession(app, {
                    user: owner(app),
                    sessionId,
                    expectedAnchor: preview.anchor,
                });

                await snapPaused.promise;
                assert.equal(activeOwnerListeners, 1);

                app.config.rotateOwnerToken();
                snapGate.resolve();

                await expectTransferError(archivePromise, "OWNER_REQUIRED", 403);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                app.harness.snapshot = origSnapshot;
                snapGate.resolve();
            }

            assert.notEqual(
                (await app.harness.snapshot(SessionsDoc, context))?.items[String(sessionId)]
                    ?.archived,
                true,
            );

            // 12b. Owner rotates INSIDE commit tx right before meta.archived = true -> aborts tx!
            const txPaused = makeDeferred<void>();
            const txGate = makeDeferred<void>();

            app.harness.commit = (async (fn: (tx: unknown) => Promise<unknown>, ctx: unknown) => {
                return origCommit(async (tx) => {
                    const wrappedTx = new Proxy(tx as object, {
                        get(target, prop, receiver) {
                            if (prop === "latestEntryId") {
                                return async (...innerArgs: unknown[]) => {
                                    const value = await Reflect.apply(
                                        (target as { latestEntryId: (...a: unknown[]) => unknown })
                                            .latestEntryId,
                                        target,
                                        innerArgs,
                                    );

                                    txPaused.resolve();
                                    await txGate.promise;

                                    return value;
                                };
                            }

                            const value = Reflect.get(target, prop, receiver);

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return fn(wrappedTx);
                }, ctx as never);
            }) as typeof app.harness.commit;

            try {
                const archivePromise2 = archiveTransferredSourceSession(app, {
                    user: owner(app),
                    sessionId,
                    expectedAnchor: preview.anchor,
                });

                await txPaused.promise;
                assert.equal(activeOwnerListeners, 1);

                app.config.rotateOwnerToken();
                txGate.resolve();

                await expectTransferError(archivePromise2, "OWNER_REQUIRED", 403);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                app.harness.commit = origCommit;
                txGate.resolve();
            }

            assert.notEqual(
                (await app.harness.snapshot(SessionsDoc, context))?.items[String(sessionId)]
                    ?.archived,
                true,
            );

            // 12c. Owner removed from config inside commit tx without onOwnerChange -> aborts tx!
            const txPaused3 = makeDeferred<void>();
            const txGate3 = makeDeferred<void>();
            let hideOwner = false;

            app.config.userById = (id: string) => (hideOwner ? undefined : origUserById(id));
            app.harness.commit = (async (fn: (tx: unknown) => Promise<unknown>, ctx: unknown) => {
                return origCommit(async (tx) => {
                    const wrappedTx = new Proxy(tx as object, {
                        get(target, prop, receiver) {
                            if (prop === "latestEntryId") {
                                return async (...innerArgs: unknown[]) => {
                                    const value = await Reflect.apply(
                                        (target as { latestEntryId: (...a: unknown[]) => unknown })
                                            .latestEntryId,
                                        target,
                                        innerArgs,
                                    );

                                    txPaused3.resolve();
                                    await txGate3.promise;

                                    return value;
                                };
                            }

                            const value = Reflect.get(target, prop, receiver);

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return fn(wrappedTx);
                }, ctx as never);
            }) as typeof app.harness.commit;

            try {
                const archivePromise3 = archiveTransferredSourceSession(app, {
                    user: owner(app),
                    sessionId,
                    expectedAnchor: preview.anchor,
                });

                await txPaused3.promise;
                assert.equal(activeOwnerListeners, 1);
                hideOwner = true;
                txGate3.resolve();

                await expectTransferError(archivePromise3, "OWNER_REQUIRED", 403);
                assert.equal(activeOwnerListeners, 0);
            } finally {
                hideOwner = false;
                app.config.userById = origUserById;
                app.harness.commit = origCommit;
                txGate3.resolve();
            }

            assert.notEqual(
                (await app.harness.snapshot(SessionsDoc, context))?.items[String(sessionId)]
                    ?.archived,
                true,
            );
        } finally {
            app.config.onOwnerChange = origOnOwnerChange;
            app.config.userById = origUserById;
            app.harness.commit = origCommit;
            app.harness.snapshot = origSnapshot;
        }
    });
});
