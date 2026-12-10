// The work bar, above the message box: what this session's linked sessions (its workers) and its subagents do now, in
// one bar. Folded, one line: a dot for each that runs or needs a person, the counts with what waits for a person first,
// what waits first (else the newest step, else what the newest at work does), and how long the oldest has gone.
// Unfolded, one list by state: wait for you, work, queued, failed; each row with its time, a worker's step and minutes
// left, what it does now (its peek), what waits there, a Stop that asks once, and a call answered in place. Finished
// work (done, stopped, a failure dealt with) is one line at the end, with Show and Clear. Nothing runs and nothing
// needs a person: no bar.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "./agent-now.js";
import { useOnScreen, wholeOnTile } from "./peeks.js";
import {
    formatReportStatusLabel,
    isAmbiguousPeerMutationError,
    makeOperationKey,
    openPeerSession,
    peersApi,
    peersRelayActive,
    refreshPeerSessions,
} from "./peers-store.js";
import { personStorage } from "./person-storage.js";
import { fromServer } from "./seen.js";
import { dismissFailures, needOf } from "./sessions.js";
import { dismiss, newest, openSubagent, stateOf, SubagentModel, unresolved } from "./subagents.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    navigate,
    notify,
    openSheet,
    serverClockOffset,
    store,
    viewSynced,
} from "./store.js";
import { clockTime, formatDuration, html, Icon, Spinner, timeAgo } from "./ui.js";

/** When each session's finished work was cleared in this browser, by the server's clock: newer work shows again. */
const CLEARED_KEY = "pocket.workCleared";
/** Account-scoped dismissed peer worker failures / terminal stale notices, keyed by `<conversationId>:<address>`. */
const PEER_DISMISSED_KEY = "peerWorkDismissed";
/** Finished work counts for this long after it ended, until it is cleared. */
const ENDED_MS = 24 * 60 * 60_000;
/** How many active rows the unfolded bar shows before offering a Show all toggle. */
const ROW_CAP = 10;
/** How many finished rows Show lists, the newest first. */
const FINISHED_SHOWN = 5;

const formatSpend = (amount) => `$${amount.toFixed(2)}`;

const readMarks = (key) => {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "{}");
    } catch {
        return {};
    }
};

/** Keep a mark, and only the newest 50. */
function writeMark(key, id, at) {
    const kept = Object.entries({ ...readMarks(key), [id]: at })
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50);

    localStorage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
}

/** Account-scoped fallback for peer dismissal marks when `personStorage` is locked or unavailable. */
let memoryPeerDismissed = { account: null, marks: {} };

/**
 * Memory-only pending/uncertain peer Stop requests keyed by `<accountId>:<conversationId>:<address>`.
 * Never written to localStorage, sessionStorage, personStorage, or IndexedDB.
 */
const pendingPeerStops = new Map();

/** Maximum number of remote peer timestamp observations retained in memory. */
const MAX_PEER_OBSERVATIONS = 200;

/**
 * Memory-only remote peer timestamp observations keyed by `<accountId>:<conversationId>:<address>`.
 * Keeps clock-ahead remote timestamps stable across re-renders and unchanged refreshes without device storage.
 */
const peerObservations = new Map();

const peerScopeKey = (conversationId, address, accountId = store.state.me?.id ?? "") =>
    `${accountId}:${conversationId ?? ""}:${address}`;

const isSamePendingStopTarget = (entry, accountId, conversationId, item) =>
    entry.accountId === accountId &&
    entry.conversationId === conversationId &&
    entry.address === item.address &&
    entry.linkId === item.linkId &&
    entry.peerId === item.peerId &&
    entry.remoteSessionId === item.remoteSessionId;

function readPendingPeerStop(item, conversationId) {
    if (item.kind !== "peer" || conversationId == null) {
        return null;
    }

    if (!peersRelayActive(store.state)) {
        pendingPeerStops.clear();

        return null;
    }

    const accountId = store.state.me?.id ?? "";
    const key = peerScopeKey(conversationId, item.address, accountId);
    const entry = pendingPeerStops.get(key);

    if (entry === undefined) {
        return null;
    }

    if (
        !isSamePendingStopTarget(entry, accountId, conversationId, item) ||
        !item.peerWorker?.canStop ||
        item.liveSession?.actions?.canStop === false ||
        item.linkState === "rejected" ||
        item.linkState === "unlinked" ||
        item.state === "stopped" ||
        item.state === "done" ||
        item.state === "failed"
    ) {
        pendingPeerStops.delete(key);

        return null;
    }

    return entry;
}

async function executePeerStop(stopKey, conversationId, item) {
    if (!peersRelayActive(store.state) || conversationId == null) {
        return;
    }

    const accountId = store.state.me?.id ?? "";
    const existing = pendingPeerStops.get(stopKey);

    if (
        existing !== undefined &&
        isSamePendingStopTarget(existing, accountId, conversationId, item) &&
        existing.status === "in_flight"
    ) {
        return;
    }

    const operationKey =
        existing !== undefined && isSamePendingStopTarget(existing, accountId, conversationId, item)
            ? existing.operationKey
            : makeOperationKey();
    const entry = {
        accountId,
        conversationId,
        address: item.address,
        linkId: item.linkId,
        peerId: item.peerId,
        remoteSessionId: item.remoteSessionId,
        operationKey,
        status: "in_flight",
        errorMessage: null,
    };

    pendingPeerStops.set(stopKey, entry);
    store.set({});

    try {
        const res = await peersApi.stopSession(entry.linkId, entry.remoteSessionId, {
            operationKey: entry.operationKey,
        });

        if (pendingPeerStops.get(stopKey) !== entry) {
            return;
        }

        pendingPeerStops.delete(stopKey);

        if (
            res?.replayed ||
            res?.recovered ||
            res?.status === "replayed" ||
            res?.status === "recovered"
        ) {
            notify("info", `Stop request reconciled on ${item.peerName}.`);
        } else {
            notify("info", `Stopped run on ${item.peerName}.`);
        }

        void refreshPeerSessions({ force: true });
        store.set({});
    } catch (error) {
        if (pendingPeerStops.get(stopKey) !== entry) {
            return;
        }

        const message = error instanceof Error ? error.message : String(error);

        if (isAmbiguousPeerMutationError(error)) {
            pendingPeerStops.set(stopKey, {
                ...entry,
                status: "uncertain",
                errorMessage: message,
            });
            store.set({});
        } else {
            pendingPeerStops.delete(stopKey);
            notify("error", message);
            store.set({});
        }
    }
}

function setPeerObservation(obsKey, value) {
    if (peerObservations.has(obsKey)) {
        peerObservations.delete(obsKey);
    }

    peerObservations.set(obsKey, value);

    while (peerObservations.size > MAX_PEER_OBSERVATIONS) {
        const oldestKey = peerObservations.keys().next().value;

        if (oldestKey === undefined) {
            break;
        }

        peerObservations.delete(oldestKey);
    }
}

if (typeof addEventListener === "function") {
    addEventListener("pocket:signedOut", () => {
        memoryPeerDismissed = { account: null, marks: {} };
        pendingPeerStops.clear();
        peerObservations.clear();
    });
}

store.subscribe((state) => {
    if (!peersRelayActive(state)) {
        pendingPeerStops.clear();
        peerObservations.clear();

        return;
    }

    const currentAccountId = state.me?.id ?? "";

    for (const [key, entry] of pendingPeerStops) {
        if (entry.accountId !== currentAccountId) {
            pendingPeerStops.delete(key);
        }
    }

    for (const [key, entry] of peerObservations) {
        if (entry.accountId !== currentAccountId) {
            peerObservations.delete(key);
        }
    }
});

function readPeerDismissedMarks() {
    const account = store.state.me?.id ?? null;
    const raw = personStorage.get(PEER_DISMISSED_KEY);

    if (raw === null) {
        return memoryPeerDismissed.account === account ? memoryPeerDismissed.marks : {};
    }

    try {
        const parsed = JSON.parse(raw);

        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function writePeerDismissedMark(id, at) {
    const account = store.state.me?.id ?? null;
    const kept = Object.entries({ ...readPeerDismissedMarks(), [id]: at })
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50);
    const next = Object.fromEntries(kept);

    if (personStorage.set(PEER_DISMISSED_KEY, JSON.stringify(next))) {
        memoryPeerDismissed = { account, marks: {} };
    } else {
        memoryPeerDismissed = { account, marks: next };
    }
}

const plural = (count, one, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

const since = (ms) => formatDuration(Date.now() - fromServer(ms));

function brief(ms) {
    const minutes = Math.floor((Date.now() - fromServer(ms)) / 60_000);

    if (minutes < 1) {
        return since(ms);
    }

    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function ago(ms) {
    const said = ms === undefined ? undefined : timeAgo(fromServer(ms));

    return said === undefined ? "" : said === "now" ? "just now" : `${said} ago`;
}

/** When a worker last changed: its last message, its run's end, or its stop (a long run's end is later than its start). */
const changedAt = (session) =>
    Math.max(session.updatedAt ?? 0, session.endedAt ?? 0, session.stopped?.at ?? 0);

/** The jobs of a worker that run now, a queued heavy one included. */
const liveJobs = (jobs) =>
    (jobs ?? []).filter((job) => job.status === "running" || job.status === "starting");

/** Where a worker is: waiting for a person, working, its heavy job queued, failed, stopped, or done. */
function workerState(session, jobs) {
    if (session.waiting) {
        return "waiting";
    }

    if (session.busy) {
        return "working";
    }

    if ((session.backgroundQueued ?? 0) > 0 || liveJobs(jobs).some((job) => job.queued)) {
        return "queued";
    }

    if (session.failed) {
        return "failed";
    }

    return session.stopped ? "stopped" : "done";
}

const LIVE = new Set(["waiting", "working", "queued"]);
/** A state's class: `queued` is taken by queued messages (`style.css`). */
const look = (state) => (state === "queued" ? "in-queue" : state);
/** The order of the states, in the dots, the counts, and the rows: what needs a person first. */
const RANK = { waiting: 0, working: 1, queued: 2, stale: 3, failed: 4, stopped: 5, done: 6 };
const MARKS = { waiting: "!", stale: "○", failed: "×", stopped: "■", done: "✓" };
const COUNTS = {
    waiting: (n) => (n === 1 ? "1 waits for you" : `${n} wait for you`),
    working: (n) => (n === 1 ? "1 works" : `${n} work`),
    queued: (n) => `${n} queued`,
    jobs: (n) => (n === 1 ? "1 runs a job" : `${n} run jobs`),
    stale: (n) => `${n} stale`,
    offline: (n) => `${n} offline`,
    failed: (n) => `${n} failed`,
    stopped: (n) => `${n} stopped`,
    done: (n) => `${n} done`,
};

/** A step the worker said for this run (`team step`), with the minutes left when it knows them. */
function stepOf(session, state) {
    const step = session.step;

    if (!step?.text || !LIVE.has(state)) {
        return undefined;
    }

    // A step from an earlier run says nothing of this one.
    if (session.runAt !== undefined && step.at < session.runAt) {
        return undefined;
    }

    return step.eta === undefined
        ? { text: step.text, at: step.at }
        : { text: step.text, at: step.at, eta: step.eta };
}

/** The minutes left of a step, as the row draws it: overdue steps show "+Xm over" once past 2 minutes. */
function leftOf(step) {
    if (step?.eta === undefined) {
        return undefined;
    }

    const left = Math.round((fromServer(step.eta) - Date.now()) / 60_000);

    if (left >= 1) {
        return `~${left} min left`;
    }

    return left <= -2 ? `+${Math.abs(left)}m over` : "due now";
}

/** Leaf ticking elapsed time: ticks every 1s under a minute, every 15s once past a minute, without re-rendering parents. */
function Elapsed({ since: at, prefix = "" }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (at === undefined) {
            return;
        }

        let timer;

        const schedule = () => {
            const elapsed = Date.now() - fromServer(at);
            const delay = elapsed < 60_000 ? 1000 : 15_000;

            timer = setTimeout(() => {
                tick((n) => n + 1);
                schedule();
            }, delay);
        };

        schedule();

        return () => clearTimeout(timer);
    }, [at]);

    return `${prefix}${brief(at)}`;
}

/** Leaf ticking step ETA: refreshes every 15s without re-rendering the bar or sibling rows. */
function StepEta({ step }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (step?.eta === undefined) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 15_000);

        return () => clearInterval(timer);
    }, [step?.eta]);

    const label = leftOf(step);

    return label ? html`<span class="team-eta">${label}</span>` : null;
}

/** Why a worker stopped, in words: who, and the lead's reason or the limit. */
function stopWords(stop) {
    const note = stop.note ? `: ${stop.note}` : "";

    switch (stop.by) {
        case "person":
            return `Stopped by ${stop.who ?? "a person"}${note}.`;
        case "lead":
            return `Stopped by its lead${note}.`;
        case "spend":
            return `Stopped: spend limit${note}.`;
        case "interrupt":
            return `Interrupted by ${stop.who ?? "a person"}${note}.`;
        case "access":
            return `Stopped: ${stop.who ?? "the person it worked for"} lost access.`;
        case "deadline":
            return `Stopped: no progress${note}.`;
        default:
            return "Stopped.";
    }
}

const doing = (session) => nowDoing(session, store.state.peeks?.[session.id]);

function waitWords(session) {
    if (session.approval) {
        return `${session.approval.tool} ${session.approval.subject}`.trim();
    }

    return session.card ? `card: ${session.card.title}` : "waits for a person";
}

/**
 * The call a subagent waits on, with what answers it: the session list carries the oldest call of each session, its
 * subagents' included. Only that one can be answered from here; another opens the subagent.
 */
function subagentCall(agent) {
    const ask = store.state.sessions.find(
        (session) => session.id === store.state.conversationId,
    )?.approval;

    return ask?.conversationId === agent.conversationId ? ask : undefined;
}

function workerItem(session, jobs) {
    const state = workerState(session, jobs);

    return {
        kind: "session",
        key: `s${session.id}`,
        id: session.id,
        title: session.title ?? "New session",
        state,
        session,
        jobs,
        step: stepOf(session, state),
        started: session.runAt,
        changed: changedAt(session),
        // A failure stands until it is seen: then it is finished work.
        trouble: state === "failed" && needOf(session) === "failed",
        // A worker that ended but whose jobs still run stays in the list, for its Stop: by the list's count until its
        // jobs are read.
        running: jobs === undefined ? (session.background ?? 0) > 0 : liveJobs(jobs).length > 0,
    };
}

function subagentItem(agent) {
    const state = stateOf(agent);

    return {
        kind: "subagent",
        key: `a${agent.conversationId}`,
        id: agent.conversationId,
        title: agent.name,
        state,
        agent,
        started: agent.askedAt,
        changed: newest(agent),
        trouble: unresolved(agent),
        running: false,
    };
}

function peerKnownWord(pw) {
    switch (pw.lastStatus) {
        case "working":
            return "working";
        case "waiting":
            return "waiting";
        case "failed":
            return "failed";
        default:
            return pw.controlledRunActive ? "working" : "unknown";
    }
}

function peerStaleReason(pw, linkState, peerName, hasOfflineSince) {
    switch (linkState) {
        case "unlinked":
            return "Link removed · status unknown";
        case "rejected":
            return `Link revoked on ${peerName} · status unknown`;
        case "probe_required":
            return `Probe required on ${peerName} · status stale`;
        case "awaiting_peer_owner":
            return `Confirm pairing on ${peerName} · status stale`;
        case "degraded":
            return "Link degraded · status stale";
        default:
            break;
    }

    if (linkState === "offline" || (linkState === "ready" && hasOfflineSince)) {
        if (pw.report != null) {
            const reportedLabel = formatReportStatusLabel(
                pw.report.status,
                pw.report.outcome,
                pw.report.stopBy,
            ).toLowerCase();
            const at =
                typeof pw.report.receivedAt === "number" && pw.report.receivedAt > 0
                    ? ` ${ago(pw.report.receivedAt)}`
                    : "";

            return `Offline · reported ${reportedLabel}${at} (not live)`;
        }

        const sinceOffline =
            hasOfflineSince && pw.offlineSince > 0 ? ` · ${ago(pw.offlineSince)}` : "";

        return `Offline · last known ${peerKnownWord(pw)}${sinceOffline}`;
    }

    return `Unavailable on ${peerName} · status unknown`;
}

/**
 * Join a source-owned peer worker strictly by `(linkId, peerId, remoteSessionId)` against relayed peer groups.
 * Never matches by title or session number alone, and never mislabels unreachable active workers as done/stopped.
 */
function peerWorkerItem(pw, peersData, conversationId, dismissedMarks) {
    const accountId = store.state.me?.id ?? "";
    const scopeKey = peerScopeKey(conversationId, pw.address, accountId);

    if (pw.archived === true) {
        if (conversationId != null) {
            pendingPeerStops.delete(scopeKey);
        }

        peerObservations.delete(scopeKey);

        return null;
    }

    const groups = Array.isArray(peersData?.groups) ? peersData.groups : [];
    const group = groups.find((each) => each.linkId === pw.linkId && each.peerId === pw.peerId);
    const liveSession =
        group?.ok === true
            ? (group.sessions ?? []).find(
                  (each) =>
                      each.id === pw.remoteSessionId &&
                      each.linkId === pw.linkId &&
                      each.peerId === pw.peerId,
              )
            : undefined;
    const peerName = group?.peerName || pw.peerName || "Peer";
    const serverLinkState =
        typeof pw.linkState === "string" && pw.linkState !== "" ? pw.linkState : null;
    const groupLinkState =
        typeof group?.status?.state === "string" && group.status.state !== ""
            ? group.status.state
            : null;
    const linkState =
        serverLinkState && serverLinkState !== "ready"
            ? serverLinkState
            : (groupLinkState ?? serverLinkState ?? "offline");
    const initialSeed = peersData?.loading === true && group?.ok === false && group?.error == null;
    const hasOfflineSince = typeof pw.offlineSince === "number" && pw.offlineSince > 0;
    const hasTerminalError =
        typeof pw.followTerminalError === "string" && pw.followTerminalError !== "";
    const groupFetchedAt = group?.fetchedAt ?? peersData?.fetchedAt;
    const liveAfterOffline =
        !hasOfflineSince ||
        (liveSession !== undefined &&
            group?.ok === true &&
            groupLinkState === "ready" &&
            typeof groupFetchedAt === "number" &&
            groupFetchedAt > pw.offlineSince);
    const liveReachable =
        linkState === "ready" &&
        (group === undefined || initialSeed || group.ok !== false) &&
        liveAfterOffline;

    if (liveReachable && liveSession?.archived === true) {
        if (conversationId != null) {
            pendingPeerStops.delete(scopeKey);
        }

        peerObservations.delete(scopeKey);

        return null;
    }

    const freshLive = liveReachable ? liveSession : undefined;
    let state;
    let staleReason = null;

    if (liveReachable && freshLive) {
        if (
            freshLive.waitingApprovalOnMachine ||
            freshLive.waiting ||
            freshLive.status === "waiting"
        ) {
            state = "waiting";
        } else if (freshLive.busy || freshLive.status === "working") {
            state = "working";
        } else if (freshLive.status === "failed" || Boolean(freshLive.failure)) {
            state = "failed";
        } else if (freshLive.status === "stopped") {
            state = "stopped";
        } else if (!pw.controlledRunActive && pw.lastStatus === "stopped") {
            state = "stopped";
        } else if (!pw.controlledRunActive && pw.lastStatus === "failed") {
            state = "failed";
        } else {
            state = "done";
        }
    } else if (liveReachable && group?.ok === true && !group.truncated && !freshLive) {
        if (pw.controlledRunActive) {
            state = "stale";
            staleReason = `Unavailable on ${peerName} · status unknown`;
        } else if (pw.lastStatus === "stopped") {
            state = "stopped";
        } else if (pw.lastStatus === "failed") {
            state = "failed";
        } else {
            state = "done";
        }
    } else if (liveReachable) {
        if (pw.lastStatus === "waiting") {
            state = "waiting";
        } else if (pw.controlledRunActive || pw.lastStatus === "working") {
            state = "working";
        } else if (pw.lastStatus === "failed") {
            state = "failed";
        } else if (pw.lastStatus === "stopped") {
            state = "stopped";
        } else {
            state = "done";
        }
    } else if (
        !pw.controlledRunActive &&
        !hasTerminalError &&
        !hasOfflineSince &&
        (pw.lastStatus === "idle" || pw.lastStatus === "stopped" || pw.lastStatus === "failed")
    ) {
        state = pw.lastStatus === "idle" ? "done" : pw.lastStatus;
    } else {
        state = "stale";
        staleReason = peerStaleReason(pw, linkState, peerName, hasOfflineSince);
    }

    const canStop = Boolean(
        pw.canStop &&
        liveReachable &&
        linkState === "ready" &&
        (group === undefined || initialSeed || group.ok === true) &&
        freshLive?.actions?.canStop !== false,
    );
    const canOpen = Boolean(pw.canOpen && linkState !== "unlinked");
    // Cap remote peer B timestamps once per observed remote state change so clock-ahead peers neither drift on refresh nor poison CLEARED_KEY.
    const aSideBase = Math.max(pw.updatedAt ?? 0, pw.createdAt ?? 0, pw.report?.receivedAt ?? 0);
    const prevObs = peerObservations.get(scopeKey);
    let changed;
    let endedAt;

    if (liveReachable && freshLive !== undefined) {
        const remoteSig = JSON.stringify([
            freshLive.status ?? null,
            freshLive.busy === true,
            freshLive.waiting === true,
            freshLive.endedAt ?? null,
            freshLive.updatedAt ?? null,
            freshLive.failure ?? null,
            freshLive.stopBy ?? null,
        ]);

        if (prevObs !== undefined && prevObs.sig === remoteSig) {
            changed = Math.max(aSideBase, prevObs.observedAt);
            endedAt = prevObs.endedAt || changed;
        } else {
            const nowA = Math.max(aSideBase, Date.now() + serverClockOffset());
            const clampOnce = (ms) => (typeof ms === "number" && ms > 0 ? Math.min(ms, nowA) : 0);
            const obsEnded = clampOnce(freshLive.endedAt);
            const obsUpdated = clampOnce(freshLive.updatedAt);
            let observedAt = Math.max(aSideBase, obsEnded, obsUpdated);

            if (prevObs !== undefined && prevObs.sig !== remoteSig) {
                observedAt = Math.max(observedAt, nowA, prevObs.observedAt + 1);
            }

            const nextEndedAt = obsEnded > 0 ? Math.min(obsEnded, observedAt) : observedAt;

            setPeerObservation(scopeKey, {
                accountId,
                sig: remoteSig,
                observedAt,
                endedAt: nextEndedAt,
            });
            changed = Math.max(aSideBase, observedAt);
            endedAt = nextEndedAt || changed;
        }
    } else {
        changed = Math.max(aSideBase, prevObs?.observedAt ?? 0);
        endedAt = prevObs?.endedAt || changed;
    }

    const dismissKey = `${conversationId}:${pw.address}`;
    const dismissedAt = dismissedMarks[dismissKey] ?? 0;
    const deadLink = linkState === "rejected" || linkState === "unlinked";
    const deadDismissed = deadLink && (dismissedMarks[`${dismissKey}:dead`] ?? 0) > 0;
    const terminalStale = state === "stale" && (deadLink || hasTerminalError);
    const dismissed =
        (state === "failed" && changed <= dismissedAt) ||
        (terminalStale && (changed <= dismissedAt || deadDismissed));
    const trouble = (state === "failed" || terminalStale) && !dismissed;
    const spendUsd = Math.max(freshLive?.spendUsd ?? 0, pw.countedSpendUsd ?? 0);
    const offlineStale =
        state === "stale" &&
        (linkState === "offline" || (linkState === "ready" && hasOfflineSince));
    const item = {
        kind: "peer",
        key: `p:${pw.address}`,
        address: pw.address,
        linkId: pw.linkId,
        peerId: pw.peerId,
        peerName,
        remoteSessionId: pw.remoteSessionId,
        title: freshLive?.title || pw.title || `Session #${pw.remoteSessionId}`,
        state,
        linkState,
        offlineStale,
        peerWorker: pw,
        liveSession: freshLive,
        peerStep:
            typeof freshLive?.step === "string" && freshLive.step !== "" ? freshLive.step : null,
        staleReason,
        failure: freshLive?.failure ?? null,
        worktreeBranch: freshLive?.worktreeBranch ?? pw.worktreeBranch ?? null,
        sandboxed: freshLive !== undefined ? freshLive.sandboxed === true : pw.sandboxed === true,
        canStop,
        canOpen,
        spendUsd,
        started:
            state === "working" && typeof pw.updatedAt === "number" && pw.updatedAt > 0
                ? pw.updatedAt
                : undefined,
        changed,
        endedAt,
        dismissKey,
        dismissed,
        trouble,
        running: false,
        pendingStop: null,
    };

    item.pendingStop = readPendingPeerStop(item, conversationId);

    return item;
}

/** In the list: what runs, waits, is stale (unless dismissed), failed with nobody dealing with it yet, has jobs, or awaits stop reconciliation. */
const listed = (item) =>
    LIVE.has(item.state) ||
    (item.state === "stale" && !item.dismissed) ||
    item.trouble ||
    item.running ||
    item.pendingStop != null;

const stopJobs = (session, jobs) =>
    Promise.all(
        liveJobs(jobs).map((job) => api(`c/${session.id}/background/${job.taskId}/stop`, {})),
    );

/** Whether a Stop has something to stop: the run, or a worker's jobs. */
const busyOf = (item) =>
    item.kind === "session"
        ? item.session.busy === true
        : item.state === "working" || item.state === "waiting";

/**
 * The confirm in the row: stop the run (and a worker's jobs when ticked), or only the jobs of an idle worker. A
 * subagent or peer worker has no local jobs of its own. Fetches `c/:id/background` lazily once when opened (zero
 * background polling). Peer stops carry a stable operationKey for explicit same-key retry on ambiguous transport errors.
 */
function StopConfirm({ item, conversationId, pendingStop, onClose }) {
    const isPeer = item.kind === "peer";
    const idle = !busyOf(item);
    const hasJobs = item.kind === "session" && (item.session.background ?? 0) > 0;
    const [running, setRunning] = useState([]);
    const [loadingJobs, setLoadingJobs] = useState(hasJobs);
    const [alsoJobs, setAlsoJobs] = useState(false);
    const [localBusy, setLocalBusy] = useState(false);
    const keep = useRef(null);
    const busy = isPeer ? pendingStop?.status === "in_flight" : localBusy;
    const reconcileError =
        isPeer && pendingStop?.status === "uncertain" ? pendingStop.errorMessage : null;

    useEffect(() => {
        keep.current?.focus();
    }, []);

    useEffect(() => {
        if (!hasJobs) {
            setRunning([]);
            setLoadingJobs(false);

            return;
        }

        let gone = false;

        setLoadingJobs(true);
        void api(`c/${item.id}/background`)
            .then((data) => {
                if (!gone) {
                    setRunning(liveJobs(data.tasks));
                    setLoadingJobs(false);
                }
            })
            .catch(() => {
                if (!gone) {
                    setLoadingJobs(false);
                }
            });

        return () => {
            gone = true;
        };
    }, [item.id, hasJobs, item.session?.background]);

    const discard = () => {
        if (isPeer && conversationId != null) {
            pendingPeerStops.delete(peerScopeKey(conversationId, item.address));
            onClose();
            store.set({});

            return;
        }

        onClose();
    };

    const stop = async () => {
        if (isPeer) {
            if (conversationId == null) {
                return;
            }

            const stopKey = peerScopeKey(conversationId, item.address);

            onClose();
            void executePeerStop(stopKey, conversationId, item);

            return;
        }

        setLocalBusy(true);
        const done = await attempt(async () => {
            if (!idle) {
                await api(`c/${item.id}/abort`, {});
            }

            if (idle || alsoJobs) {
                const jobsToStop =
                    running.length > 0
                        ? running
                        : hasJobs
                          ? liveJobs((await api(`c/${item.id}/background`)).tasks)
                          : [];

                await stopJobs(item.session, jobsToStop);
            }

            return true;
        });

        setLocalBusy(false);

        if (done) {
            onClose();
        }
    };

    const jobCount = running.length > 0 ? running.length : (item.session?.background ?? 0);
    const jobWords =
        running.length === 1 ? `its job ${running[0].command}` : `its ${plural(jobCount, "job")}`;
    const question = isPeer
        ? `Stop “${item.title}” on ${item.peerName}?`
        : idle
          ? `Stop ${jobWords}? The worker hears that you stopped it.`
          : item.kind === "session"
            ? `Stop “${item.title}”? Pi will be notified and won’t retry it.`
            : `Stop ${item.title}? Pi hears that you stopped it.`;

    return html`<div class="team-confirm" role="group" aria-label=${`Stop ${item.title}`}>
        <p>${question}</p>
        ${reconcileError && html`<p class="team-why">Stop status uncertain: ${reconcileError}</p>`}
        ${
            !isPeer &&
            !idle &&
            (running.length > 0 || (hasJobs && !loadingJobs)) &&
            jobCount > 0 &&
            html`<label class="team-check">
                <input
                    type="checkbox"
                    checked=${alsoJobs}
                    onChange=${(event) => setAlsoJobs(event.currentTarget.checked)}
                />
                <span>Also stop ${jobWords}</span>
            </label>`
        }
        <div class="team-confirm-actions">
            ${
                reconcileError
                    ? html`<button
                              class="button small"
                              ref=${keep}
                              disabled=${busy}
                              onClick=${discard}
                          >
                              Discard
                          </button>
                          <button class="button small danger" disabled=${busy} onClick=${stop}>
                              Retry same request
                          </button>`
                    : html`<button
                              class="button small"
                              ref=${keep}
                              disabled=${busy}
                              onClick=${discard}
                          >
                              Keep
                          </button>
                          <button class="button small danger" disabled=${busy} onClick=${stop}>
                              <${Icon} name="stop" size=${12} /> ${idle ? "Stop jobs" : "Stop"}
                          </button>`
            }
        </div>
    </div>`;
}

/** Allow or deny a call from its row, as from its tile: a command that does not show whole opens instead. */
function Approval({ approval }) {
    const [busy, setBusy] = useState(false);
    const { me, server } = store.state;
    const own =
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        approval.requestedBy === me?.id;

    const answer = (allow) => {
        setBusy(true);
        attempt(() => actions.approve(approval.id, allow)).finally(() => setBusy(false));
    };

    const open = html`<button
        class="button small primary"
        title="See it where it waits"
        onClick=${() => navigate(approval.conversationId)}
    >
        Open
    </button>`;

    if (approval.form) {
        return html`<div class="team-acts">
            <button class="button small" disabled=${busy} onClick=${() => answer(false)}>
                Decline
            </button>
            ${open}
        </div>`;
    }

    return html`<div class="team-acts">
        <button class="button small" disabled=${busy} onClick=${() => answer(false)}>Deny</button>
        ${
            wholeOnTile(approval)
                ? !own &&
                  html`<button
                      class="button small primary"
                      disabled=${busy}
                      onClick=${() => answer(true)}
                  >
                      Allow
                  </button>`
                : open
        }
    </div>`;
}

/** Open what a row names: a worker's session, a relayed peer session, or a subagent (marking a failure seen). */
function openItem(item, onOpenPeer) {
    if (item.kind === "peer") {
        if (!item.canOpen) {
            return;
        }

        if (item.state === "failed" && item.trouble) {
            writePeerDismissedMark(item.dismissKey, Math.max(item.changed, 1));
        }

        openPeerSession(item.linkId, item.remoteSessionId);
        onOpenPeer?.(item);

        return;
    }

    if (item.kind === "session") {
        navigate(item.id);
    } else {
        openSubagent(item.id);
    }
}

/** What a row's head says of its time and state (leaf ticking for live states). */
function WhenOf({ item }) {
    const { state, session, agent } = item;

    if (state === "working") {
        return item.started === undefined
            ? "works"
            : html`<${Elapsed} since=${item.started} prefix="works " />`;
    }

    if (state === "waiting") {
        const at = session?.approval?.at ?? session?.card?.at;

        return at === undefined ? "waits" : html`<${Elapsed} since=${at} prefix="waits " />`;
    }

    if (state === "queued") {
        return "queued";
    }

    if (state === "stale") {
        return item.offlineStale ? "offline" : "stale";
    }

    if (state === "stopped" && session?.stopped) {
        return `stopped ${clockTime(new Date(fromServer(session.stopped.at)))}`;
    }

    const rawEnded =
        item.kind === "peer"
            ? item.endedAt
            : session
              ? (session.endedAt ?? session.updatedAt)
              : agent.answeredAt;
    const ended = typeof rawEnded === "number" && rawEnded > 0 ? rawEnded : undefined;

    return `${state} ${ago(ended)}`.trim();
}

function ItemRow({ item, conversationId, onOpenPeer }) {
    const { kind, state, session, agent, step } = item;
    const isPeer = kind === "peer";
    const pendingStop = isPeer ? (item.pendingStop ?? null) : null;
    const [confirming, setConfirming] = useState(false);
    const steer = canSteer();
    const runningCount = kind === "session" ? (session.background ?? 0) : 0;
    const queuedCount = kind === "session" ? (session.backgroundQueued ?? 0) : 0;
    const activeJobs = Math.max(0, runningCount - queuedCount);
    const stoppable = isPeer
        ? steer &&
          item.canStop &&
          item.linkState === "ready" &&
          (state === "working" || state === "waiting")
        : steer && (busyOf(item) || runningCount > 0);
    const stopLabel = isPeer
        ? `Stop ${item.title} on ${item.peerName}`
        : busyOf(item)
          ? `Stop ${item.title}`
          : `Stop the jobs of ${item.title}`;
    const call =
        kind === "session"
            ? session.approval
            : kind === "subagent"
              ? subagentCall(agent)
              : undefined;
    // A call that may be allowed from the row shows whole, never cut.
    const whole = call !== undefined && wholeOnTile(call);
    const tags =
        kind === "session"
            ? [
                  session.queued > 0 && plural(session.queued, "message waits", "messages wait"),
                  activeJobs > 0 && plural(activeJobs, "job runs", "jobs run"),
                  queuedCount > 0 && plural(queuedCount, "heavy job queued", "heavy jobs queued"),
                  session.spend >= 0.01 && formatSpend(session.spend),
              ].filter(Boolean)
            : isPeer
              ? [
                    item.sandboxed && "Sandbox",
                    item.spendUsd >= 0.01 && formatSpend(item.spendUsd),
                ].filter(Boolean)
              : [];
    const worktreeBranch = kind === "session" ? session.worktree?.branch : item.worktreeBranch;
    // A worker that waits on a card, not on a call.
    const card = kind === "session" && !session.approval && session.card !== undefined;
    // What a row shows is what Allow and Deny answer: a subagent's call from the session list when it has it.
    const what =
        kind === "session"
            ? waitWords(session)
            : isPeer
              ? `Waiting for approval on ${item.peerName}`
              : call
                ? `${call.tool} ${call.subject}`.trim()
                : agent.approval
                  ? `${agent.approval.tool} ${agent.approval.subject}`.trim()
                  : "needs approval";

    const [dismissing, setDismissing] = useState(false);

    // A subagent's failure dealt with: the one this row shows; a newer one stays, and the notice says so.
    const dismissAgent = async () => {
        setDismissing(true);
        const answer = await attempt(() => dismiss(agent));

        setDismissing(false);

        if (answer?.newer === true) {
            notify("info", `Not dismissed: ${agent.name} failed again since.`);
        }
    };

    const dismissPeer = () => {
        writePeerDismissedMark(item.dismissKey, Math.max(item.changed, 1));

        if (item.linkState === "rejected" || item.linkState === "unlinked") {
            writePeerDismissedMark(`${item.dismissKey}:dead`, Date.now());
        }

        store.set({});
    };

    // What it would stop ended meanwhile: the confirm goes, unless an ambiguous peer stop awaits retry/discard.
    useEffect(() => {
        if (state === "stopped" || state === "done" || state === "failed" || !stoppable) {
            setConfirming(false);
        }
    }, [stoppable, state]);

    return html`<div
        class=${`agent-row team-row ${isPeer ? "peer-worker " : ""}${look(state)}`}
        data-peek=${isPeer ? undefined : item.id}
        data-peer-worker=${isPeer ? item.address : undefined}
        data-peer-link=${isPeer ? item.linkId : undefined}
        data-peer-session=${isPeer ? item.remoteSessionId : undefined}
    >
        <div class="team-line">
            <button
                class="agent-open"
                disabled=${isPeer && !item.canOpen}
                aria-label=${
                    isPeer
                        ? `Open ${item.title} on ${item.peerName}: ${state}`
                        : `Open ${item.title}: ${state}`
                }
                onClick=${() => openItem(item, onOpenPeer)}
            >
                <span class="agent-mark" aria-hidden="true">
                    ${
                        state === "working"
                            ? html`<${Spinner} hidden=${true} />`
                            : state === "queued"
                              ? html`<${Icon} name="clock" size=${12} />`
                              : MARKS[state]
                    }
                </span>
                <span class="agent-main">
                    <span class="agent-head">
                        ${
                            kind === "session" &&
                            html`<span class="team-kind" title="Linked session">
                                <${Icon} name="fork" size=${11} />
                            </span>`
                        }
                        <span class=${`agent-name ${kind === "subagent" ? "mono" : ""}`}>
                            ${item.title}
                        </span>
                        ${
                            isPeer &&
                            html`<span
                                class="team-peer-host"
                                data-peer-host=${item.peerName}
                                title=${`Peer: ${item.peerName}`}
                            >
                                ${item.peerName}
                            </span>`
                        }
                        ${kind === "subagent" && html`<${SubagentModel} agent=${agent} />`}
                        <span class="agent-when"><${WhenOf} item=${item} /></span>
                    </span>
                    ${
                        step &&
                        html`<span class="team-step">
                            <span class="team-step-text">${step.text}</span>
                            <${StepEta} step=${step} />
                        </span>`
                    }
                    ${
                        state === "working" &&
                        (!isPeer || item.peerStep) &&
                        html`<span class="agent-now">
                            ${
                                kind === "session"
                                    ? doing(session)
                                    : isPeer
                                      ? item.peerStep
                                      : nowDoing(agent)
                            }
                        </span>`
                    }
                    ${
                        state === "waiting" &&
                        html`<span class="team-ask">
                            <code class=${whole ? "whole" : ""}>
                                <${Icon}
                                    name=${card ? "artifact" : "shield"}
                                    size=${11}
                                />${what}
                            </code>
                            ${
                                call?.reason &&
                                html`<span class="team-ask-why">${call.reason}</span>`
                            }
                        </span>`
                    }
                    ${
                        state === "stale" &&
                        item.staleReason &&
                        html`<span class="team-why">${item.staleReason}</span>`
                    }
                    ${
                        state === "queued" &&
                        html`<span class="agent-now">
                            ${plural(queuedCount || 1, "heavy job")} queued
                        </span>`
                    }
                    ${
                        state === "failed" &&
                        html`<span class="agent-error">
                            ${
                                (kind === "session"
                                    ? session.failure
                                    : isPeer
                                      ? item.failure
                                      : agent.error) ?? "It failed."
                            }
                        </span>`
                    }
                    ${
                        state === "stopped" &&
                        kind === "session" &&
                        session.stopped &&
                        html`<span class="team-why">${stopWords(session.stopped)}</span>`
                    }
                    ${
                        kind === "subagent" &&
                        agent.asked &&
                        html`<span class="agent-asked">${agent.asked}</span>`
                    }
                    ${
                        (tags.length > 0 || worktreeBranch) &&
                        html`<span class="team-tags">
                            ${tags.map(
                                (tag) => html`<span class="team-tag" key=${tag}>${tag}</span>`,
                            )}
                            ${
                                worktreeBranch &&
                                html`<span class="team-tag mono" title="Its git worktree">
                                    <${Icon} name="fork" size=${10} />${worktreeBranch}
                                </span>`
                            }
                        </span>`
                    }
                </span>
            </button>
            ${
                stoppable &&
                html`<button
                    class="icon-button agent-stop"
                    aria-label=${stopLabel}
                    aria-expanded=${confirming || pendingStop !== null}
                    title="Stop"
                    onClick=${() => {
                        if (pendingStop !== null) {
                            return;
                        }

                        setConfirming(!confirming);
                    }}
                >
                    <${Icon} name="stop" size=${13} />
                </button>`
            }
        </div>
        ${state === "waiting" && !isPeer && steer && call && html`<${Approval} approval=${call} />`}
        ${
            state === "waiting" &&
            !call &&
            html`<div class="team-acts">
                ${
                    kind === "session" && session.card
                        ? html`<button
                              class="button small primary"
                              onClick=${() => navigate(session.card.conversationId)}
                          >
                              Open card
                          </button>`
                        : html`<button
                              class="button small primary"
                              disabled=${isPeer && !item.canOpen}
                              onClick=${() => openItem(item, onOpenPeer)}
                          >
                              Open
                          </button>`
                }
            </div>`
        }
        ${
            item.trouble &&
            (kind === "session" || isPeer || steer) &&
            html`<div class="team-acts">
                <button
                    class="button small"
                    disabled=${dismissing}
                    onClick=${() =>
                        kind === "session"
                            ? dismissFailures([session])
                            : isPeer
                              ? dismissPeer()
                              : dismissAgent()}
                >
                    Dismiss
                </button>
            </div>`
        }
        ${
            ((confirming && stoppable) || pendingStop !== null) &&
            html`<${StopConfirm}
                item=${item}
                conversationId=${conversationId}
                pendingStop=${pendingStop}
                onClose=${() => setConfirming(false)}
            />`
        }
    </div>`;
}

/** A finished one, in a line: its mark, its name, and when it ended. */
function FinishedRow({ item, onOpenPeer }) {
    const isPeer = item.kind === "peer";
    const stop = item.session?.stopped;
    const who =
        stop?.by === "person" && stop.who
            ? ` · stopped by ${stop.who}`
            : stop?.by === "lead"
              ? " · stopped by its lead"
              : "";

    return html`<button
        class=${`team-fin-row ${isPeer ? "peer-worker " : ""}${item.state}`}
        data-peek=${isPeer ? undefined : item.id}
        data-peer-worker=${isPeer ? item.address : undefined}
        data-peer-link=${isPeer ? item.linkId : undefined}
        data-peer-session=${isPeer ? item.remoteSessionId : undefined}
        disabled=${isPeer && !item.canOpen}
        onClick=${() => openItem(item, onOpenPeer)}
    >
        <span class="agent-mark" aria-hidden="true">${MARKS[item.state]}</span>
        ${
            item.kind === "session" &&
            html`<span class="team-kind" title="Linked session">
                <${Icon} name="fork" size=${11} />
            </span>`
        }
        <span class=${`team-fin-name ${item.kind === "subagent" ? "mono" : ""}`}>
            ${item.title}${who}
        </span>
        ${
            isPeer &&
            html`<span
                class="team-peer-host"
                data-peer-host=${item.peerName}
                title=${`Peer: ${item.peerName}`}
            >
                ${item.peerName}
            </span>`
        }
        <span class="team-fin-when"><${WhenOf} item=${item} /></span>
    </button>`;
}

const openBoard = () => store.set({ board: "subagents", boardAgents: null });

/** The line for finished work: how much, Show for the newest, and Clear for this browser. */
function Finished({ items, onClear, onOpenPeer }) {
    const [shown, setShown] = useState(false);
    const count = (state) => items.filter((item) => item.state === state).length;
    const words = ["done", "stopped", "failed"]
        .filter((state) => count(state) > 0)
        .map((state) => COUNTS[state](count(state)))
        .join(" · ");
    const newestFirst = [...items].sort((a, b) => b.changed - a.changed);
    const rest = items.length - FINISHED_SHOWN;

    return html`<div class="team-finished" data-part="work-finished">
        <div class="team-finished-line">
            <span class="team-finished-words"><b>Finished:</b> ${words}</span>
            <button
                class="team-link"
                aria-expanded=${shown}
                onClick=${() => setShown(!shown)}
            >
                ${shown ? "Hide" : "Show"}
            </button>
            <button
                class="team-link"
                title="Put finished work away (this browser)"
                onClick=${onClear}
            >
                Clear
            </button>
        </div>
        ${
            shown &&
            html`<div class="team-fin-list">
                ${newestFirst.slice(0, FINISHED_SHOWN).map(
                    (item) =>
                        html`<${FinishedRow}
                                key=${item.key}
                                item=${item}
                                onOpenPeer=${onOpenPeer}
                            />`,
                )}
                ${
                    rest > 0 &&
                    html`<div class="team-fin-more">
                        <span>${rest} more</span>
                        ${
                            items.some((item) => item.kind === "subagent") &&
                            html`<button
                                class="team-link"
                                onClick=${openBoard}
                            >
                                Subagents board →
                            </button>`
                        }
                    </div>`
                }
            </div>`
        }
    </div>`;
}

/**
 * Reports a spend limit holds back: why they wait, and for the owner the way to raise it. They go once it is raised.
 */
function Held({ why }) {
    const owner = store.state.me?.role === "owner";

    return html`<div class="agents-held" role="status">
        <span>Reports wait: ${why}.</span>
        ${
            owner
                ? html`<button class="link" onClick=${() => openSheet({ type: "spend" })}>
                      Raise it
                  </button>`
                : html`<span>They go once the owner raises it.</span>`
        }
    </div>`;
}

/** Leaf summary button: refreshes its accessible elapsed label every 15s without re-rendering any rows. */
function BarSummary({
    rows,
    kindOf,
    summary,
    waiting,
    named,
    namedWords,
    oldest,
    hasOldest,
    teamSpend,
    open,
    openKey,
}) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (!hasOldest) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 15_000);

        return () => clearInterval(timer);
    }, [hasOldest, oldest]);

    const time = hasOldest ? brief(oldest) : undefined;
    const label = `Work: ${summary || "reports wait"}${time ? `, at work ${time}` : ""}${namedWords && !open ? `. ${namedWords}` : ""}`;

    return html`<button
        class="agents-summary"
        aria-label=${label}
        aria-expanded=${open}
        onClick=${() => store.set({ teamOpen: open ? null : openKey })}
    >
        <span class="agents-dots" aria-hidden="true">
            ${rows.slice(0, 6).map(
                (row) =>
                    html`<span
                        class=${`agents-dot ${kindOf(row) === "jobs" ? "working" : look(row.state)}`}
                    ></span>`,
            )}
            ${rows.length > 6 && html`<span class="agents-more">+${rows.length - 6}</span>`}
        </span>
        <span class=${`agents-count ${waiting ? "waiting" : ""}`}>
            ${summary || "Reports wait"}
        </span>
        ${
            named &&
            !open &&
            html`<span
                class=${`agents-lead ${named.state === "waiting" ? "waiting" : ""}`}
                data-peek=${named.kind === "peer" ? undefined : named.id}
            >
                ${namedWords}
            </span>`
        }
        ${teamSpend >= 0.01 && html`<span class="team-spend">${formatSpend(teamSpend)}</span>`}
        ${hasOldest && html`<span class="team-time"><${Elapsed} since=${oldest} /></span>`}
        <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
    </button>`;
}

/** The bar, while it shows: watches its rows for peeks; leaf components tick their own elapsed clocks. */
function Bar({
    rows,
    finished,
    open,
    held,
    teamSpend,
    openKey,
    conversationId,
    onClear,
    onOpenPeer,
}) {
    const box = useRef(null);
    const [showAll, setShowAll] = useState(false);
    const live = rows.filter((row) => LIVE.has(row.state));

    // A worker that ended while its jobs run counts as running a job; offline and non-offline stale rows count separately.
    const kindOf = (row) => {
        if (row.state === "stale") {
            return row.offlineStale ? "offline" : "stale";
        }

        return !LIVE.has(row.state) && row.state !== "failed" && row.running ? "jobs" : row.state;
    };

    const count = (kind) => rows.filter((row) => kindOf(row) === kind).length;
    const summary = ["waiting", "working", "queued", "jobs", "offline", "stale", "failed"]
        .filter((kind) => count(kind) > 0)
        .map((kind) => COUNTS[kind](count(kind)))
        .join(" · ");
    const waiting = count("waiting") > 0;
    const working = rows.filter((row) => row.state === "working");
    const newestFirst = [...working].sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
    // What the folded line names: what waits first, else the newest step, else the newest at work, else stale.
    const stepped = working
        .filter((row) => row.step !== undefined)
        .sort((a, b) => (b.step.at ?? 0) - (a.step.at ?? 0));
    const named =
        rows.find((row) => row.state === "waiting") ??
        stepped[0] ??
        newestFirst[0] ??
        rows.find((row) => row.state === "stale");
    const oldest = Math.min(...working.map((row) => row.started).filter((at) => at !== undefined));
    const hasOldest = Number.isFinite(oldest);
    const visibleRows = showAll || rows.length <= ROW_CAP ? rows : rows.slice(0, ROW_CAP);

    useOnScreen(box);

    const tool = named?.agent?.approval?.tool;
    const namedTitle = named?.kind === "peer" ? `${named.title} · ${named.peerName}` : named?.title;
    const namedDetail =
        named &&
        (named.state === "waiting"
            ? named.kind === "session"
                ? waitWords(named.session)
                : named.kind === "peer"
                  ? "needs approval"
                  : `needs approval${tool ? ` · ${tool}` : ""}`
            : named.state === "stale"
              ? named.staleReason
              : (named.step?.text ??
                (named.kind === "session"
                    ? doing(named.session)
                    : named.kind === "peer"
                      ? (named.peerStep ?? "working")
                      : nowDoing(named.agent))));
    const namedWords = named && `${namedTitle}: ${namedDetail}`;

    return html`<div
        class=${`agents-bar team-bar ${open ? "open" : ""} ${live.length > 0 ? "busy" : ""} ${waiting ? "waiting" : ""}`}
        data-part="subagents-bar"
        ref=${box}
    >
        <div class="agents-top">
            <${BarSummary}
                rows=${rows}
                kindOf=${kindOf}
                summary=${summary}
                waiting=${waiting}
                named=${named}
                namedWords=${namedWords}
                oldest=${oldest}
                hasOldest=${hasOldest}
                teamSpend=${teamSpend}
                open=${open}
                openKey=${openKey}
            />
        </div>
        ${held && html`<${Held} why=${held} />`}
        ${
            open &&
            (rows.length > 0 || finished.length > 0) &&
            html`<div class="agents-list">
                ${visibleRows.map(
                    (row) =>
                        html`<${ItemRow}
                            key=${row.key}
                            item=${row}
                            conversationId=${conversationId}
                            onOpenPeer=${onOpenPeer}
                        />`,
                )}
                ${
                    rows.length > ROW_CAP &&
                    html`<div class="team-fin-more">
                        <button
                            class="team-link"
                            onClick=${() => setShowAll(!showAll)}
                        >
                            ${showAll ? `Show fewer` : `Show all ${rows.length} rows`}
                        </button>
                    </div>`
                }
                ${
                    finished.length > 0 &&
                    html`<${Finished}
                        items=${finished}
                        onClear=${onClear}
                        onOpenPeer=${onOpenPeer}
                    />`
                }
            </div>`
        }
    </div>`;
}

/**
 * This session's workers, remote peer workers, and subagents, while one runs, waits for a person, is stale, failed
 * with nobody dealing with it, or a worker's jobs run, and while a spend limit holds reports back. Finished work rides
 * along as one line until cleared.
 */
export function TeamBar({ conversationId: propId, view: propView, surface, onOpenPeer } = {}) {
    const { sessions, teamOpen, peersData } = store.state;
    const conversationId = propId ?? store.state.conversationId;
    const view = propView ?? store.state.view;
    const openKey = surface === "pip" ? `pip:${conversationId}` : conversationId;
    const relayOn = peersRelayActive(store.state);
    const rawPeerWorkers = relayOn && Array.isArray(view?.peerWorkers) ? view.peerWorkers : [];
    const lastPeerRefreshRef = useRef(0);

    const peerRefreshSig = (() => {
        if (!relayOn || rawPeerWorkers.length === 0 || peersData?.loading === true) {
            return "";
        }

        const groups = Array.isArray(peersData?.groups) ? peersData.groups : [];
        const fetchedAt = peersData?.fetchedAt ?? 0;
        const parts = [];

        for (const pw of rawPeerWorkers) {
            if (
                pw.archived === true ||
                pw.linkState === "unlinked" ||
                pw.linkState === "rejected"
            ) {
                continue;
            }

            if (!peersData?.loaded) {
                parts.push(`${pw.address}:init`);

                continue;
            }

            const group = groups.find(
                (each) => each.linkId === pw.linkId && each.peerId === pw.peerId,
            );
            const cachedLive =
                group?.ok === true
                    ? (group.sessions ?? []).find(
                          (each) =>
                              each.id === pw.remoteSessionId &&
                              each.linkId === pw.linkId &&
                              each.peerId === pw.peerId,
                      )
                    : undefined;
            const missingLive = !group || (group.ok === true && !group.truncated && !cachedLive);
            const groupFetchedAt = group?.fetchedAt ?? fetchedAt;

            if (
                missingLive ||
                (pw.linkState === "ready" && group?.ok === false) ||
                ((pw.controlledRunActive ||
                    cachedLive?.busy === true ||
                    cachedLive?.waiting === true) &&
                    typeof pw.updatedAt === "number" &&
                    pw.updatedAt > groupFetchedAt)
            ) {
                parts.push(
                    `${pw.address}:${pw.updatedAt ?? 0}:${pw.controlledRunActive ? 1 : 0}:${pw.linkState ?? ""}:${group?.ok === false ? 0 : 1}`,
                );
            }
        }

        return parts.join("|");
    })();

    const canPruneStops =
        relayOn &&
        conversationId != null &&
        (propView !== undefined
            ? view?.conversation?.id === conversationId
            : viewSynced(conversationId));

    if (canPruneStops) {
        const accountId = store.state.me?.id ?? "";
        const activeAddresses = new Set(
            rawPeerWorkers.filter((pw) => pw.archived !== true).map((pw) => pw.address),
        );

        for (const [key, entry] of pendingPeerStops) {
            if (
                entry.accountId === accountId &&
                entry.conversationId === conversationId &&
                !activeAddresses.has(entry.address)
            ) {
                pendingPeerStops.delete(key);
            }
        }
    }

    useEffect(() => {
        if (!peerRefreshSig) {
            return;
        }

        const nowMs = Date.now();
        const elapsed = nowMs - lastPeerRefreshRef.current;

        if (elapsed < 2000) {
            const timer = setTimeout(() => {
                lastPeerRefreshRef.current = Date.now();
                void refreshPeerSessions({ force: true });
            }, 2000 - elapsed);

            return () => clearTimeout(timer);
        }

        lastPeerRefreshRef.current = nowMs;
        void refreshPeerSessions({ force: true });
    }, [peerRefreshSig]);

    const workers =
        conversationId != null
            ? (sessions ?? []).filter(
                  (session) => session.linkedFrom?.id === conversationId && !session.archived,
              )
            : [];
    const cleared = conversationId != null ? (readMarks(CLEARED_KEY)[conversationId] ?? 0) : 0;
    const dismissedMarks = rawPeerWorkers.length > 0 ? readPeerDismissedMarks() : {};
    const now = Date.now();
    const peerItems = rawPeerWorkers
        .map((pw) => peerWorkerItem(pw, peersData, conversationId, dismissedMarks))
        .filter((item) => item !== null);
    const items = [
        ...workers.map((session) => workerItem(session, undefined)),
        ...peerItems,
        ...(view?.subagents ?? []).map(subagentItem),
    ];
    const teamSpend =
        workers.reduce((sum, session) => sum + (session.spend ?? 0), 0) +
        peerItems.reduce((sum, item) => sum + item.spendUsd, 0);
    // Newest first in each state: at work by when it started, the rest by when they changed (an idle worker has no run).
    const when = (item) => (LIVE.has(item.state) ? (item.started ?? item.changed) : item.changed);
    const rows = items
        .filter(listed)
        .sort((a, b) => RANK[a.state] - RANK[b.state] || when(b) - when(a));
    const finished = items.filter(
        (item) =>
            !listed(item) &&
            item.state !== "stale" &&
            item.agent?.hidden !== true &&
            item.changed > cleared &&
            now - fromServer(item.changed) < ENDED_MS,
    );
    const held = view?.subagentsHeld ?? view?.linkedReportsHeld;

    if (rows.length === 0 && !held) {
        return null;
    }

    return html`<${Bar}
        rows=${rows}
        finished=${finished}
        held=${held}
        teamSpend=${teamSpend}
        open=${teamOpen === openKey}
        openKey=${openKey}
        conversationId=${conversationId}
        onOpenPeer=${onOpenPeer}
        onClear=${() => {
            writeMark(
                CLEARED_KEY,
                conversationId,
                Math.max(0, ...finished.map((item) => item.changed)),
            );
            store.set({});
            notify("info", "Finished work put away here.");
        }}
    />`;
}
