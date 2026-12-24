// The owner's alone. It uses only `pocket`.
export const pocketApi = 2;

/** Lucide's archive-x icon. */
const ICON_PATH =
    "M3 3h18v5H3z M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8 M9.5 12.5l5 5 M14.5 12.5l-5 5";
const AGES = [
    { days: 0, label: "Any age" },
    { days: 7, label: "7 days" },
    { days: 30, label: "30 days" },
    { days: 90, label: "90 days" },
];
const AUTO_AGES = [
    { days: 14, label: "14 days" },
    { days: 30, label: "30 days" },
    { days: 60, label: "60 days" },
    { days: 90, label: "90 days" },
];
const ROOT_KIND_LABELS = {
    "data-dir": "Data folder",
    "project-volume": "Project drive",
    override: "Configured override",
};
const ROOT_STATE_LABELS = {
    verified: "Verified",
    unavailable: "Unavailable",
    untrusted: "Untrusted",
};
const GIT_STATE_LABELS = {
    clean: "Clean",
    changes: "Uncommitted changes",
    untracked: "Untracked files",
    ignored: "Ignored files",
    "ignored-env": "Ignored .env file",
    locked: "Locked in Git",
    detached: "Detached HEAD",
    missing: "Missing on disk",
    "not-checked": "Not checked",
    unknown: "Unknown",
};
const stays = (count) =>
    count === 1
        ? "Its files and artifact versions are deleted right away; its durable transcript rows stay in pocket.sqlite until you schedule a purge and restart the server to erase them and reclaim space (rows needed by a live fork stay until that fork is removed too). This cannot be undone."
        : "Their files and artifact versions are deleted right away; their durable transcript rows stay in pocket.sqlite until you schedule a purge and restart the server to erase them and reclaim space (rows needed by live forks stay until those forks are removed too). This cannot be undone.";

/** The one state and sentence of a released worktree; undefined for any other. */
function releaseOf(release) {
    if (typeof release?.stays === "string") {
        return { state: "Stays", text: `Stays: ${release.stays}` };
    }

    if (typeof release?.goesAt !== "number") {
        return undefined;
    }

    const at = new Date(release.goesAt);
    const time = at.toLocaleString([], {
        ...(at.toDateString() === new Date().toDateString() ? {} : { weekday: "long" }),
        hour: "2-digit",
        minute: "2-digit",
    });

    return { state: "Goes", text: at.getTime() <= Date.now() ? "Goes now." : `Goes at ${time}.` };
}

function bytes(count) {
    if (count < 1024) {
        return `${count} B`;
    }

    const units = ["KB", "MB", "GB", "TB"];
    let value = count / 1024;
    let unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function formatAge(timestamp) {
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
        return "Unknown";
    }

    const diff = Math.max(0, Date.now() - timestamp);
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;

    if (diff < minute) {
        return "just now";
    }

    if (diff < hour) {
        return `${Math.floor(diff / minute)}m ago`;
    }

    if (diff < day) {
        return `${Math.floor(diff / hour)}h ago`;
    }

    return `${Math.floor(diff / day)}d ago`;
}

function formatSize(count, truncated = false) {
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
        return "Unknown";
    }

    return `${truncated ? "≥ " : ""}${bytes(count)}`;
}

function ownershipLabel(ownership) {
    if (!ownership) {
        return "Ownership: unknown";
    }

    if (ownership.status === "session") {
        const who = ownership.ownerName ? ` · ${ownership.ownerName}` : " · owner unknown";
        const state = ownership.archived ? "archived" : "active";

        return `Session #${ownership.sessionId} (${state}${who})`;
    }

    if (ownership.status === "incomplete-removal") {
        return `Incomplete removal (session #${ownership.sessionId}${ownership.title ? `: ${ownership.title}` : ""})`;
    }

    if (ownership.status === "pending-creation") {
        return "Pending creation record";
    }

    return ownership.hint ? `Ownership: unknown (${ownership.hint})` : "Ownership: unknown";
}

function branchOwnershipLabel(ownership) {
    if (!ownership || ownership.status === "unknown") {
        return "Ownership: unknown";
    }

    if (ownership.status === "session") {
        return `Session #${ownership.sessionId}: ${ownership.title} (${ownership.archived ? "archived" : "active"})`;
    }

    return `Removed session #${ownership.sessionId}${ownership.title ? `: ${ownership.title}` : ""}`;
}

/** What a removal frees: the clean worktree, the uploads no fork reads, the logs, and its database rows. */
function freed(plan) {
    return (
        (plan.worktree?.state === "clean" || plan.worktree?.state === "background"
            ? plan.worktree.bytes
            : 0) +
        (plan.uploads.removableBytes ?? (plan.uploads.kept ? 0 : plan.uploads.bytes)) +
        plan.logs +
        (plan.dbBytes ?? 0)
    );
}

/** What a removal of these sessions ends, in one line; "" for nothing. */
function endsLine(plans) {
    const sum = (key) => plans.reduce((total, plan) => total + Number(plan.ends[key]), 0);
    const parts = [
        [sum("schedules"), "schedule"],
        [sum("background"), "background task"],
        [sum("prWatch"), "PR watch", "PR watches"],
        [sum("hooks"), "webhook"],
        [sum("repoWatches"), "repository watch", "repository watches"],
        [sum("shares"), "published artifact link"],
        [sum("links"), "public page link"],
        [sum("lessons"), "session lesson"],
    ]
        .filter(([count]) => count > 0)
        .map(([count, one, many]) => plural(count, one, many));

    return parts.length === 0 ? "" : `These end too: ${parts.join(", ")}.`;
}

function autoPreviewIncompleteNote(preview) {
    if (!preview || (!preview.truncated && !preview.timedOut)) {
        return "";
    }

    const checked =
        typeof preview.evaluatedCount === "number" && typeof preview.totalCandidates === "number"
            ? `${preview.evaluatedCount} of ${preview.totalCandidates} archived worktrees`
            : "part of the archived worktrees";

    return preview.timedOut
        ? `Preview reached its time budget after checking ${checked}; results are incomplete.`
        : `Preview checked the first ${checked}; remaining worktrees were not inspected.`;
}

function autoOutcomeSummary(last, status) {
    if (last.error) {
        return `Error: ${last.error}`;
    }

    const parts = [
        `removed ${plural(last.removed.length, "worktree")}${last.bytesFreed > 0 ? ` (${bytes(last.bytesFreed)})` : ""}, skipped ${last.skippedTotal}.`,
    ];

    if (last.cancelled) {
        parts.push("Stopped early.");
    }

    const hasCounts =
        typeof last.evaluatedCount === "number" && typeof last.totalCandidates === "number";

    if (last.timedOut) {
        parts.push(
            hasCounts
                ? `Reached time budget after checking ${last.evaluatedCount} of ${last.totalCandidates} archived worktrees; later runs continue from here.`
                : "Reached time budget; later runs continue from here.",
        );
    } else if (last.truncated) {
        if (last.removed.length >= status.maxRemovalsPerSweep) {
            parts.push(
                `Reached per-run removal cap (${status.maxRemovalsPerSweep}); later runs continue from here.`,
            );
        } else if (hasCounts) {
            parts.push(
                `Checked ${last.evaluatedCount} of ${last.totalCandidates} archived worktrees; later runs continue from here.`,
            );
        } else {
            parts.push("Reached per-run limit.");
        }
    }

    return parts.join(" ");
}

const WORKTREE_STAYS = {
    changes: "it has uncommitted changes",
    shared: "another session works in it",
    busy: "Pi works in it now",
    background: "it has active background tasks",
    env: "it has an env file that git ignores",
};

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;

    // An app older than 0.20.0 has no session actions.
    if (typeof pocket.sessionAction !== "function") {
        return;
    }

    /** Loaded as the sheet opens, and again when `body` or `round` changes. */
    function usePlan(body, round = 0) {
        const [state, setState] = useState({ loading: true });
        const key = `${JSON.stringify(body)} ${round}`;

        useEffect(() => {
            let live = true;

            setState({ loading: true });
            pocket
                .api("plan", body)
                .then(
                    (answer) =>
                        live &&
                        setState({
                            plans: answer.sessions,
                            storage: answer.storage,
                            job: answer.job ?? null,
                            autoCleanup: answer.autoCleanup ?? null,
                        }),
                )
                .catch((failure) => live && setState({ error: failure.message }));

            return () => {
                live = false;
            };
        }, [key]);

        return state;
    }

    function Stays({ plans, open = false }) {
        if (plans.length === 0) {
            return null;
        }

        return html`<details class="cleanup-stays" open=${open}>
            <summary>
                ${plural(plans.length, "session")} ${plans.length === 1 ? "stays" : "stay"}
            </summary>
            <ul>
                ${plans.map(
                    (plan) =>
                        html`<li key=${plan.id}>
                            <span class="cleanup-title">${plan.title}</span>
                            <span class="muted small">${plan.blocked}</span>
                        </li>`,
                )}
            </ul>
        </details>`;
    }

    function nothingGoes(staying) {
        const active = staying.filter((plan) => !plan.archived).length;

        if (active > 0 && active === staying.length) {
            return `Only archived sessions can be removed. Archive ${active === 1 ? "this session" : "these sessions"} first, then remove ${active === 1 ? "it" : "them"} from the Archived tab.`;
        }

        return "Nothing can be removed now. Each session below says why.";
    }

    const isRunningJob = (job) => Boolean(job && job.phase !== "done" && job.phase !== "failed");

    function notifyJobDone(job) {
        const totalBytes = job.fileBytesFreed ?? 0;

        pocket.notify(
            job.failedCount === 0 ? "info" : "warning",
            job.failedCount === 0
                ? `Removed ${plural(job.removedCount, "session")}${totalBytes > 0 ? ` and deleted ${bytes(totalBytes)} of files` : ""}. Schedule a purge on restart to erase eligible transcript rows from pocket.sqlite (rows needed by live forks stay until those forks are removed).`
                : `Removed ${plural(job.removedCount, "session")}. ${plural(job.failedCount, "session")} stayed: ${job.firstError ?? "see details"}`,
        );
    }

    function JobProgress({ initialJob, close, onFinish }) {
        const [job, setJob] = useState(initialJob);

        useEffect(() => {
            if (!isRunningJob(job)) {
                return;
            }

            let live = true;
            let timer;

            const poll = async () => {
                try {
                    const { job: next } = await pocket.api("job");

                    if (!live) {
                        return;
                    }

                    if (!next) {
                        onFinish?.();

                        return;
                    }

                    setJob(next);

                    if (next.phase === "done") {
                        notifyJobDone(next);
                        onFinish?.();

                        return;
                    }

                    if (next.phase === "failed") {
                        return;
                    }
                } catch {
                    // Tolerate transient proxy/timeout hiccups while VACUUM runs; keep polling.
                }

                if (live) {
                    timer = setTimeout(poll, 600);
                }
            };

            timer = setTimeout(poll, 400);

            return () => {
                live = false;
                clearTimeout(timer);
            };
        }, [job?.id, job?.phase]);

        const determinate = job.phase === "removing" && job.total > 0;
        const pct = determinate ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0;
        const heading = "Removing archived sessions…";

        return html`<div class="cleanup-sheet">
            <div class="cleanup-progress">
                <strong>${job.phase === "failed" ? "Cleanup failed" : heading}</strong>
                <p class="muted small">${job.detail}</p>
                ${
                    job.phase !== "failed" &&
                    html`<div
                        class=${`cleanup-bar${determinate ? "" : " indeterminate"}`}
                        role="progressbar"
                        aria-valuemin="0"
                        aria-valuemax="100"
                        aria-valuenow=${determinate ? pct : undefined}
                    >
                        <div
                            class="cleanup-bar-fill"
                            style=${determinate ? `width: ${pct}%` : undefined}
                        ></div>
                    </div>`
                }
                ${
                    job.kind === "remove" &&
                    job.total > 0 &&
                    html`<p class="muted small">
                        ${`${job.completed} / ${job.total} sessions${job.fileBytesFreed > 0 ? ` · ${bytes(job.fileBytesFreed)} files freed` : ""}`}
                    </p>`
                }
                ${
                    job.phase === "failed"
                        ? html`<div class="error-box">${job.error ?? "Cleanup failed."}</div>`
                        : html`<p class="muted small">
                              Runs in the background; you can close this sheet.
                          </p>`
                }
            </div>
            <div class="cleanup-buttons dialog-bar">
                <button class="button" onClick=${job.phase === "failed" ? onFinish : close}>
                    ${job.phase === "failed" ? "Back" : "Close"}
                </button>
            </div>
        </div>`;
    }

    function RemoveConfirm({ plans, close, onDone }) {
        const going = plans.filter((plan) => plan.blocked === undefined);
        const staying = plans.filter((plan) => plan.blocked !== undefined);
        const [working, setWorking] = useState(false);
        const [job, setJob] = useState(null);
        const [error, setError] = useState(null);
        const size = going.reduce((total, plan) => total + freed(plan), 0);
        const ends = endsLine(going);
        const kept = going.filter((plan) => plan.uploads.kept).length;
        // Cancel comes first and has the focus, so Enter keeps the sessions.
        const keepRef = useRef(null);

        useEffect(() => keepRef.current?.focus(), []);

        if (job !== null) {
            return html`<${JobProgress}
                initialJob=${job}
                close=${close}
                onFinish=${() => {
                    onDone?.();
                    close();
                }}
            />`;
        }

        const remove = async () => {
            setWorking(true);
            setError(null);

            try {
                const answer = await pocket.api("remove", {
                    ids: going.map((plan) => plan.id),
                    async: true,
                });

                if (answer.job) {
                    setJob(answer.job);

                    return;
                }

                const { outcomes = [], dbFreedBytes = 0 } = answer;
                const done = outcomes.filter((outcome) => outcome.done);
                const failed = outcomes.filter((outcome) => !outcome.done);
                const totalBytes =
                    done.reduce((total, outcome) => total + (outcome.bytes ?? 0), 0) + dbFreedBytes;

                pocket.notify(
                    failed.length === 0 ? "info" : "warning",
                    failed.length === 0
                        ? `Removed ${plural(done.length, "session")} and freed ${bytes(totalBytes)}.`
                        : `Removed ${plural(done.length, "session")}. ${plural(failed.length, "session")} stayed: ${failed[0].why}`,
                );
                onDone?.();
                close();
            } catch (failure) {
                setError(failure.message);
                setWorking(false);
            }
        };

        return html`<div class="cleanup-sheet">
            ${
                going.length === 0
                    ? html`<p>${nothingGoes(staying)}</p>`
                    : html`<p>
                              <strong>
                                  ${going.length === 1 ? "1 session leaves" : `${going.length} sessions leave`}
                              </strong>
                              ${" the app right away ("}
                              <strong>${bytes(size)}</strong>
                              ${" total across worktrees, uploads, background logs, and database rows)."}
                          </p>
                          <p class="muted">${stays(going.length)}</p>
                          ${ends && html`<p class="muted small">${ends}</p>`}
                          ${
                              kept > 0 &&
                              html`<p class="muted small">
                                  ${"Uploads shared with forks stay on disk and are excluded from freed space."}
                              </p>`
                          }`
            }
            ${
                going.length > 0 &&
                going.length <= 12 &&
                html`<ul class="cleanup-list" aria-label="Sessions that leave">
                    ${going.map(
                        (plan) =>
                            html`<li key=${plan.id}>
                                <span class="cleanup-title">${plan.title}</span>
                                <span class="muted small">${bytes(freed(plan))}</span>
                            </li>`,
                    )}
                </ul>`
            }
            <${Stays} plans=${staying} open=${going.length === 0} />
            ${error && html`<div class="error-box">${error}</div>`}
            <div class="cleanup-buttons dialog-bar">
                <button class="button" ref=${keepRef} onClick=${close}>
                    ${going.length === 0 ? "Close" : "Cancel"}
                </button>
                ${
                    going.length > 0 &&
                    html`<button class="button danger" disabled=${working} onClick=${remove}>
                        ${working ? "Removing…" : `Remove ${plural(going.length, "session")}`}
                    </button>`
                }
            </div>
        </div>`;
    }

    function RemoveSheet({ close, sessions }) {
        const ids = Array.isArray(sessions) ? sessions : [];
        const state = usePlan({ ids });

        if (state.loading) {
            return html`<p class="muted cleanup-sheet">Looking at what goes…</p>`;
        }

        if (state.error !== undefined) {
            return html`<div class="cleanup-sheet">
                <div class="error-box">${state.error}</div>
                <div class="cleanup-buttons">
                    <button class="button" onClick=${close}>Close</button>
                </div>
            </div>`;
        }

        if (isRunningJob(state.job)) {
            return html`<${JobProgress}
                initialJob=${state.job}
                close=${close}
                onFinish=${close}
            />`;
        }

        return html`<${RemoveConfirm} plans=${state.plans} close=${close} />`;
    }

    function WorktreeInventorySection({ onRemoved, close, scanNow }) {
        const section = useRef(null);
        const [scanning, setScanning] = useState(false);
        const [removingId, setRemovingId] = useState(null);
        const [asking, setAsking] = useState(null);
        const [inventory, setInventory] = useState(null);
        const [error, setError] = useState(null);

        const scan = async () => {
            setScanning(true);
            setError(null);

            try {
                const { inventory: next } = await pocket.api("worktree-inventory", {});

                setInventory(next);
            } catch (failure) {
                setError(failure.message);
            }

            setScanning(false);
        };

        useEffect(() => {
            if (scanNow) {
                void scan().then(() => section.current?.scrollIntoView({ block: "start" }));
            }
        }, []);

        const deleteBranch = async (entry) => {
            setRemovingId(entry.branch);
            setError(null);

            try {
                await pocket.api("delete-kept-branch", {
                    sessionId: entry.ownership.sessionId,
                    commit: entry.commit,
                });
                pocket.notify("info", `Deleted the branch ${entry.branch}.`);
                await scan();
            } catch (failure) {
                setError(failure.message);
            }

            setAsking(null);
            setRemovingId(null);
        };

        const removeEligible = async (ids, label) => {
            if (ids.length === 0) {
                return;
            }

            setRemovingId(label);
            setError(null);

            try {
                const { outcomes } = await pocket.api("clean-up", { ids });
                const done = outcomes.filter((outcome) => outcome.done);
                const failed = outcomes.filter((outcome) => !outcome.done);

                pocket.notify(
                    failed.length === 0 ? "info" : "warning",
                    failed.length === 0
                        ? `Removed ${plural(done.length, "worktree")}, ${bytes(
                              done.reduce((total, outcome) => total + (outcome.bytes ?? 0), 0),
                          )}. Sessions and branches stay.`
                        : `Removed ${plural(done.length, "worktree")}. ${plural(failed.length, "worktree")} stayed: ${failed[0].why}`,
                );
                onRemoved?.();
                await scan();
            } catch (failure) {
                setError(failure.message);
            }

            setRemovingId(null);
        };

        const eligibleFolders =
            inventory?.folders.filter(
                (item) => item.eligibleForRemoval && item.ownership?.status === "session",
            ) ?? [];
        // Those that say Goes or Stays, and not Protected.
        const releasedCount =
            inventory?.folders.filter((item) => !item.eligibleForRemoval && releaseOf(item.release))
                .length ?? 0;
        const keptBranches = inventory?.branches.filter((entry) => entry.kept) ?? [];
        const limitNotes = [];

        if (inventory?.limits) {
            const { limits } = inventory;

            if (limits.timedOut) {
                limitNotes.push("Scan reached its time budget; some items may be incomplete.");
            }

            if (limits.truncatedEntries) {
                limitNotes.push(
                    `Listed the first ${limits.maxEntries} entries across managed worktree roots.`,
                );
            }

            if (limits.truncatedRepos) {
                limitNotes.push(`Inspected the first ${limits.maxRepos} known local repositories.`);
            }

            if (limits.truncatedBranches) {
                limitNotes.push(
                    `Listed up to ${limits.maxBranchesPerRepo} Pocket branches per repository.`,
                );
            }

            if (limits.truncatedSizes) {
                limitNotes.push(
                    "One or more size estimates hit the file-count or time limit (marked with ≥).",
                );
            }
        }

        const roots = Array.isArray(inventory?.roots) ? inventory.roots : [];
        const unavailableRoots = roots.filter((root) => root.state === "unavailable").length;
        const untrustedRoots = roots.filter((root) => root.state === "untrusted").length;
        const busy = scanning || removingId !== null;

        return html`<section
            ref=${section}
            class="cleanup-part cleanup-inventory"
            data-section="worktree-inventory"
        >
            <div class="cleanup-section-head">
                <h3>Worktree inventory</h3>
                <button
                    class="button"
                    data-action="scan-worktree-inventory"
                    disabled=${busy}
                    onClick=${scan}
                >
                    ${scanning ? "Scanning…" : inventory ? "Refresh inventory" : "Scan worktrees"}
                </button>
            </div>
            <p class="muted small">
                ${"Reconciles Pocket's managed worktree roots, session records, stale Git registrations, and retained Pocket branches across known local repositories on demand. Orphans, ambiguous entries, and Git records are read-only and never deleted here. A branch goes only when you delete it."}
            </p>
            ${error && html`<div class="error-box small">${error}</div>`}
            ${
                inventory !== null &&
                html`<div class="cleanup-inv-body">
                    <p class="small">
                        <strong
                            >${plural(inventory.summary.folderCount, "worktree entry", "worktree entries")}</strong
                        >
                        ${` (${formatSize(inventory.summary.totalDiskBytes, inventory.summary.totalDiskBytesTruncated)} on disk) · `}
                        <strong>${`${inventory.summary.eligibleCount} eligible`}</strong>
                        ${inventory.summary.eligibleCount > 0 ? ` (${formatSize(inventory.summary.eligibleBytes, inventory.summary.eligibleBytesTruncated)})` : ""}
                        ${` · ${inventory.summary.protectedCount - releasedCount} protected`}
                        ${releasedCount > 0 ? ` · ${releasedCount} released` : ""}
                        ${
                            inventory.summary.orphanCount + inventory.summary.ambiguousCount > 0
                                ? ` · ${inventory.summary.orphanCount + inventory.summary.ambiguousCount} unowned/ambiguous`
                                : ""
                        }
                        ${
                            unavailableRoots > 0
                                ? ` · ${plural(unavailableRoots, "unavailable root")}`
                                : ""
                        }
                        ${
                            untrustedRoots > 0
                                ? ` · ${plural(untrustedRoots, "untrusted root")}`
                                : ""
                        }
                        ${
                            inventory.summary.staleRegistrationCount > 0
                                ? ` · ${plural(inventory.summary.staleRegistrationCount, "stale Git record")}`
                                : ""
                        }
                        ${
                            inventory.summary.leftoverBranchCount > 0
                                ? ` · ${plural(inventory.summary.leftoverBranchCount, "leftover branch", "leftover branches")}`
                                : ""
                        }
                    </p>
                    ${
                        roots.length > 0 &&
                        html`<details
                            class="cleanup-stays"
                            data-section="worktree-roots"
                            open=${unavailableRoots > 0 || untrustedRoots > 0 || roots.length > 1}
                        >
                            <summary>
                                ${`Managed worktree roots (${roots.length}${unavailableRoots > 0 ? ` · ${unavailableRoots} unavailable` : ""}${untrustedRoots > 0 ? ` · ${untrustedRoots} untrusted` : ""})`}
                            </summary>
                            <ul>
                                ${roots.map(
                                    (root) =>
                                        html`<li
                                            key=${`${root.kind}:${root.path}`}
                                            data-root-state=${root.state}
                                        >
                                            <div class="cleanup-inv-top">
                                                <span class="cleanup-inv-name">
                                                    ${ROOT_KIND_LABELS[root.kind] ?? root.kind}
                                                </span>
                                                <span
                                                    class=${`cleanup-pill${root.state === "verified" ? " on" : root.state === "unavailable" ? " warn" : " err"}`}
                                                >
                                                    ${ROOT_STATE_LABELS[root.state] ?? root.state}
                                                </span>
                                            </div>
                                            <span class="cleanup-inv-path muted small mono">
                                                ${root.path}
                                            </span>
                                            <span class="muted small">
                                                ${
                                                    root.state === "verified"
                                                        ? plural(
                                                              root.folderCount,
                                                              "entry",
                                                              "entries",
                                                          )
                                                        : (root.reason ??
                                                          "Drive or folder is currently unavailable.")
                                                }
                                            </span>
                                        </li>`,
                                )}
                            </ul>
                        </details>`
                    }
                    ${
                        (limitNotes.length > 0 || inventory.errors.length > 0) &&
                        html`<div class="cleanup-note small" role="status">
                            ${limitNotes.map((note, index) => html`<p key=${`lim-${index}`}>${note}</p>`)}
                            ${inventory.errors.map(
                                (item, index) =>
                                    html`<p key=${`err-${index}`} class="cleanup-err-line">
                                        ${item}
                                    </p>`,
                            )}
                        </div>`
                    }
                    ${
                        eligibleFolders.length > 1 &&
                        html`<div class="cleanup-buttons">
                            <button
                                class="button"
                                data-action="remove-all-eligible"
                                disabled=${busy}
                                onClick=${() =>
                                    removeEligible(
                                        eligibleFolders.map((item) => item.ownership.sessionId),
                                        "all",
                                    )}
                            >
                                ${
                                    removingId === "all"
                                        ? "Removing…"
                                        : `Remove ${plural(eligibleFolders.length, "eligible worktree")}`
                                }
                            </button>
                        </div>`
                    }
                    ${
                        inventory.folders.length === 0
                            ? html`<p class="muted small">
                                  ${"No worktree folders found across available managed worktree roots."}
                              </p>`
                            : html`<ul class="cleanup-inv-list" aria-label="Worktree folders">
                                  ${inventory.folders.map((item) => {
                                      const isSession = item.ownership?.status === "session";
                                      const sessionId = isSession ? item.ownership.sessionId : null;
                                      const activitySuffix =
                                          item.lastActivitySource === "session"
                                              ? "session"
                                              : item.lastActivitySource === "folder-mtime"
                                                ? "folder"
                                                : "";

                                      // Of a worktree that goes by itself, or would: one state, and one sentence.
                                      const release = releaseOf(item.release);

                                      return html`<li
                                          key=${`${item.kind}:${item.path}`}
                                          class=${`cleanup-inv-item${item.eligibleForRemoval ? " eligible" : ""}`}
                                          data-kind=${item.kind}
                                          data-eligible=${String(item.eligibleForRemoval)}
                                      >
                                          <div class="cleanup-inv-top">
                                              <span class="cleanup-inv-name">
                                                  ${isSession ? item.ownership.title : item.name}
                                              </span>
                                              <span class="cleanup-pill">
                                                  ${
                                                      release
                                                          ? release.state
                                                          : item.eligibleForRemoval
                                                            ? "Eligible"
                                                            : item.kind === "orphan"
                                                              ? "Unowned"
                                                              : item.kind === "ambiguous"
                                                                ? "Ambiguous"
                                                                : item.kind === "scratch"
                                                                  ? "Scratch"
                                                                  : "Protected"
                                                  }
                                              </span>
                                          </div>
                                          <div class="cleanup-inv-meta muted small">
                                              <span>${ownershipLabel(item.ownership)}</span>
                                              <span>
                                                  ${`Activity: ${formatAge(item.lastActivityAt)}${activitySuffix ? ` (${activitySuffix})` : ""}`}
                                              </span>
                                              <span>
                                                  ${`Space: ${formatSize(item.bytes, item.bytesTruncated)}${item.scratchBytes > 0 && item.kind !== "scratch" ? ` (${bytes(item.scratchBytes)} scratch)` : ""}`}
                                              </span>
                                              <span>
                                                  ${`Git: ${GIT_STATE_LABELS[item.gitState] ?? item.gitState}`}
                                              </span>
                                          </div>
                                          ${
                                              item.branch &&
                                              html`<div class="cleanup-inv-path muted small mono">
                                                  ${item.branch}
                                              </div>`
                                          }
                                          ${
                                              release
                                                  ? html`<div
                                                        class="cleanup-inv-release muted small"
                                                    >
                                                        ${release.text}
                                                    </div>`
                                                  : html`<div
                                                        class="cleanup-inv-reason muted small"
                                                    >
                                                        ${
                                                            item.eligibleForRemoval
                                                                ? "Eligible for safe worktree removal (keeps session, history, and branch)."
                                                                : (item.protectedReason ??
                                                                  "Protected — manual review required.")
                                                        }
                                                    </div>`
                                          }
                                          ${
                                              item.release?.notReleased &&
                                              html`<div class="cleanup-inv-release muted small">
                                                  ${`Not released: ${item.release.notReleased}`}
                                              </div>`
                                          }
                                          ${
                                              (item.eligibleForRemoval ||
                                                  (isSession &&
                                                      typeof pocket.openConversation ===
                                                          "function")) &&
                                              html`<div class="cleanup-inv-actions">
                                                  ${
                                                      item.eligibleForRemoval &&
                                                      sessionId !== null &&
                                                      html`<button
                                                          class="button"
                                                          data-action="remove-worktree"
                                                          data-session-id=${sessionId}
                                                          disabled=${busy}
                                                          onClick=${() =>
                                                              removeEligible(
                                                                  [sessionId],
                                                                  String(sessionId),
                                                              )}
                                                      >
                                                          ${
                                                              removingId === String(sessionId)
                                                                  ? "Removing…"
                                                                  : "Remove worktree"
                                                          }
                                                      </button>`
                                                  }
                                                  ${
                                                      isSession &&
                                                      sessionId !== null &&
                                                      typeof pocket.openConversation ===
                                                          "function" &&
                                                      html`<button
                                                          class="button"
                                                          data-action="open-session"
                                                          disabled=${busy}
                                                          onClick=${() => {
                                                              close?.();
                                                              pocket.openConversation(sessionId);
                                                          }}
                                                      >
                                                          Open session
                                                      </button>`
                                                  }
                                              </div>`
                                          }
                                      </li>`;
                                  })}
                              </ul>`
                    }
                    ${
                        keptBranches.length > 0 &&
                        html`<ul
                            class="cleanup-inv-list"
                            data-section="kept-branches"
                            aria-label="Branches of finished workers"
                        >
                            ${keptBranches.map(
                                (entry) =>
                                    html`<li
                                        key=${`${entry.repoPath}:${entry.branch}`}
                                        class="cleanup-inv-item"
                                    >
                                        <div class="cleanup-inv-top">
                                            <span class="cleanup-inv-name">
                                                ${entry.ownership.title}
                                            </span>
                                            <span class="cleanup-pill">Branch only</span>
                                        </div>
                                        <div class="muted small mono">${entry.branch}</div>
                                        <div class="muted small">
                                            ${[
                                                "The folder is deleted.",
                                                entry.kept.why
                                                    ? `The branch stays. ${entry.kept.why}`
                                                    : "The branch stays, as it can have work that is nowhere else.",
                                                ...(entry.kept.saved
                                                    ? [
                                                          `All of its work is on ${entry.kept.saved.join(", ")}.`,
                                                      ]
                                                    : []),
                                                ...(entry.kept.envLeft
                                                    ? ["Its .env files are not on it."]
                                                    : []),
                                            ].join(" ")}
                                        </div>
                                        ${
                                            asking === entry.branch &&
                                            html`<div class="small">
                                                Delete this work for good?
                                            </div>`
                                        }
                                        <div class="cleanup-inv-actions">
                                            ${
                                                asking === entry.branch
                                                    ? html`<button
                                                              class="button"
                                                              disabled=${busy}
                                                              onClick=${() => setAsking(null)}
                                                          >
                                                              Cancel
                                                          </button>
                                                          <button
                                                              class="button danger"
                                                              data-action="confirm-delete-branch"
                                                              disabled=${busy}
                                                              onClick=${() => deleteBranch(entry)}
                                                          >
                                                              ${
                                                                  removingId === entry.branch
                                                                      ? "Deleting…"
                                                                      : "Delete branch"
                                                              }
                                                          </button>`
                                                    : html`<button
                                                          class="button"
                                                          data-action="delete-branch"
                                                          disabled=${busy}
                                                          onClick=${() => setAsking(entry.branch)}
                                                      >
                                                          Delete
                                                      </button>`
                                            }
                                        </div>
                                    </li>`,
                            )}
                        </ul>`
                    }
                    ${
                        inventory.staleRegistrations.length > 0 &&
                        html`<details class="cleanup-stays" data-section="stale-registrations">
                            <summary>
                                ${`Stale Git registrations (${inventory.staleRegistrations.length})`}
                            </summary>
                            <p class="muted small cleanup-subnote">
                                ${"Read-only Git metadata from known local repositories. Pocket never prunes Git worktree records automatically."}
                            </p>
                            <ul>
                                ${inventory.staleRegistrations.map(
                                    (entry, index) =>
                                        html`<li key=${`${entry.repoPath}:${entry.path}:${index}`}>
                                            <span class="cleanup-inv-path mono">${entry.path}</span>
                                            <span class="muted small">
                                                ${`${entry.repoPath}${entry.branch ? ` · ${entry.branch}` : ""} · ${entry.ownership === "unknown" ? "Ownership: unknown" : `Session #${entry.ownership.sessionId}${entry.ownership.title ? ` (${entry.ownership.title})` : ""}`}`}
                                            </span>
                                            <span class="muted small">${entry.detail}</span>
                                        </li>`,
                                )}
                            </ul>
                        </details>`
                    }
                    ${
                        inventory.branches.length > 0 &&
                        html`<details class="cleanup-stays" data-section="retained-branches">
                            <summary>
                                ${`Pocket branches in known repos (${inventory.branches.length} total · ${inventory.summary.leftoverBranchCount} without worktree)`}
                            </summary>
                            <p class="muted small cleanup-subnote">
                                ${"The branch of a finished worker goes when its work is in another branch. Other branches stay: delete them with git."}
                            </p>
                            <ul>
                                ${inventory.branches.map(
                                    (entry, index) =>
                                        html`<li
                                            key=${`${entry.repoPath}:${entry.branch}:${index}`}
                                        >
                                            <span class="cleanup-inv-path mono">
                                                ${entry.branch}
                                            </span>
                                            <span class="muted small">
                                                ${`${entry.repoPath} · ${entry.commit} · Commit: ${formatAge(entry.lastCommitAt)} · ${entry.state === "active-worktree" ? "Checked out" : entry.state === "retained" ? "Retained" : "Checkout status unknown"}`}
                                            </span>
                                            <span class="muted small">
                                                ${branchOwnershipLabel(entry.ownership)}
                                            </span>
                                        </li>`,
                                )}
                            </ul>
                        </details>`
                    }
                </div>`
            }
        </section>`;
    }

    function AutoWorktreeCleanupSection({ initialStatus, onUpdated }) {
        const [status, setStatus] = useState(initialStatus);
        const [selectedDays, setSelectedDays] = useState(initialStatus?.config?.idleDays ?? 30);
        const [preview, setPreview] = useState(null);
        const [confirmEnable, setConfirmEnable] = useState(false);
        const [loadingPreview, setLoadingPreview] = useState(false);
        const [saving, setSaving] = useState(false);
        const [error, setError] = useState(null);
        const cancelEnableRef = useRef(null);

        useEffect(() => {
            if (initialStatus) {
                setStatus(initialStatus);
                setSelectedDays(initialStatus.config?.idleDays ?? 30);
            }
        }, [initialStatus]);

        useEffect(() => {
            if (confirmEnable) {
                cancelEnableRef.current?.focus();
            }
        }, [confirmEnable]);

        if (!status) {
            return null;
        }

        const enabled = status.config?.enabled === true;
        const configuredDays = status.config?.idleDays ?? 30;

        const loadPreview = async (idleDays, openConfirm = false) => {
            setLoadingPreview(true);
            setError(null);

            try {
                const { preview: next } = await pocket.api("auto-cleanup-preview", { idleDays });

                setPreview(next);

                if (openConfirm) {
                    setConfirmEnable(true);
                }
            } catch (failure) {
                setError(failure.message);
            }

            setLoadingPreview(false);
        };

        const saveConfig = async (patch, noticeText) => {
            setSaving(true);
            setError(null);

            try {
                const { autoCleanup: next } = await pocket.api("auto-cleanup-config", patch);

                setStatus(next);
                setSelectedDays(next.config.idleDays);
                setConfirmEnable(false);
                pocket.notify("info", noticeText);
                onUpdated?.(next);
            } catch (failure) {
                setError(failure.message);
            }

            setSaving(false);
        };

        const busy = loadingPreview || saving;
        const last = status.lastOutcome;

        return html`<section class="cleanup-part cleanup-auto" data-section="auto-worktree-cleanup">
            <div class="cleanup-section-head">
                <h3>Automatic worktree cleanup</h3>
                <span
                    class=${`cleanup-pill${enabled ? " on" : ""}`}
                    data-auto-state=${enabled ? "on" : "off"}
                >
                    ${enabled ? `On · ${configuredDays}d` : "Off"}
                </span>
            </div>
            <p class="muted small">
                ${"Disabled by default. When enabled, Pocket periodically removes only clean, Pocket-owned worktrees of your archived sessions that have been idle for at least the chosen threshold, with no uncommitted, untracked, or ignored files, no Git locks, no shared sessions, and no live or linked activity. Sessions, transcripts, and Git branches stay. Orphans, other users' work, and Git records are never touched."}
            </p>
            <div class="cleanup-age">
                <span class="muted small">Idle threshold</span>
                <div class="segmented" role="group" aria-label="Automatic cleanup idle threshold">
                    ${AUTO_AGES.map(
                        (age) =>
                            html`<button
                                key=${age.days}
                                class=${selectedDays === age.days ? "on" : ""}
                                aria-pressed=${selectedDays === age.days}
                                disabled=${busy}
                                onClick=${() => {
                                    setSelectedDays(age.days);
                                    setPreview(null);
                                    setConfirmEnable(false);

                                    if (enabled) {
                                        void saveConfig(
                                            { idleDays: age.days },
                                            `Automatic worktree cleanup threshold updated to ${age.days} days.`,
                                        );
                                    }
                                }}
                            >
                                ${age.label}
                            </button>`,
                    )}
                </div>
            </div>
            ${
                enabled
                    ? html`<p class="muted small">
                              ${`Automatic cleanup is on (idle ≥ ${configuredDays} days, up to ${status.maxRemovalsPerSweep} worktrees per run). Disable anytime below or by turning off Session cleanup in Extensions.`}
                          </p>
                          <div class="cleanup-buttons">
                              <button
                                  class="button"
                                  data-action="preview-auto-cleanup"
                                  disabled=${busy}
                                  onClick=${() => loadPreview(selectedDays, false)}
                              >
                                  ${loadingPreview ? "Checking…" : "Preview scope"}
                              </button>
                              <button
                                  class="button"
                                  data-action="disable-auto-cleanup"
                                  disabled=${busy}
                                  onClick=${() =>
                                      saveConfig(
                                          { enabled: false },
                                          "Automatic worktree cleanup disabled.",
                                      )}
                              >
                                  ${saving ? "Saving…" : "Disable automatic cleanup"}
                              </button>
                          </div>`
                    : confirmEnable
                      ? html`<div class="cleanup-note small" data-section="auto-enable-confirm">
                            <p>
                                <strong>
                                    ${`Review scope before enabling (idle ≥ ${selectedDays} days):`}
                                </strong>
                            </p>
                            <p class="muted small">
                                ${"Only clean worktrees owned by your archived sessions will be removed. Sessions, transcripts, and Git branches stay. You can turn this off anytime in Clean up archived sessions or in Extensions."}
                            </p>
                            <div class="cleanup-buttons">
                                <button
                                    class="button"
                                    ref=${cancelEnableRef}
                                    disabled=${busy}
                                    onClick=${() => setConfirmEnable(false)}
                                >
                                    Cancel
                                </button>
                                <button
                                    class="button"
                                    data-action="confirm-enable-auto-cleanup"
                                    disabled=${busy}
                                    onClick=${() =>
                                        saveConfig(
                                            { enabled: true, idleDays: selectedDays },
                                            `Automatic worktree cleanup enabled (idle ≥ ${selectedDays} days).`,
                                        )}
                                >
                                    ${saving ? "Enabling…" : `Enable (${selectedDays} days)`}
                                </button>
                            </div>
                        </div>`
                      : html`<div class="cleanup-buttons">
                            <button
                                class="button"
                                data-action="preview-auto-cleanup"
                                disabled=${busy}
                                onClick=${() => loadPreview(selectedDays, false)}
                            >
                                ${loadingPreview ? "Checking…" : "Preview scope"}
                            </button>
                            <button
                                class="button"
                                data-action="start-enable-auto-cleanup"
                                disabled=${busy}
                                onClick=${() => loadPreview(selectedDays, true)}
                            >
                                ${loadingPreview ? "Loading preview…" : "Enable automatic cleanup…"}
                            </button>
                        </div>`
            }
            ${
                preview !== null &&
                html`<div class="cleanup-note small" data-section="auto-cleanup-preview">
                    <p>
                        <strong>
                            ${`Preview (${preview.idleDays}d): ${plural(preview.eligible.length, "archived worktree")} would qualify now`}
                        </strong>
                        ${preview.eligible.length > 0 ? ` (${formatSize(preview.estimatedBytes, preview.bytesTruncated)})` : ""}
                        ${` · ${preview.skippedTotal} skipped.`}
                    </p>
                    ${
                        (preview.truncated || preview.timedOut) &&
                        html`<p class="muted small" data-preview-incomplete="true" role="status">
                            ${autoPreviewIncompleteNote(preview)}
                        </p>`
                    }
                    ${
                        preview.eligible.length > 0 &&
                        html`<ul class="cleanup-list" aria-label="Eligible for automatic cleanup">
                            ${preview.eligible.slice(0, 12).map(
                                (item) =>
                                    html`<li key=${item.sessionId}>
                                        <span class="cleanup-title">${item.title}</span>
                                        <span class="muted small">
                                            ${`${formatAge(item.updatedAt)} · ${formatSize(item.bytes, item.bytesTruncated)}`}
                                        </span>
                                    </li>`,
                            )}
                        </ul>`
                    }
                    ${
                        preview.skipped.length > 0 &&
                        html`<details class="cleanup-stays">
                            <summary>
                                ${`Skipped archived worktrees (${preview.skippedTotal})`}
                            </summary>
                            <ul>
                                ${preview.skipped.map(
                                    (item) =>
                                        html`<li key=${item.sessionId}>
                                            <span class="cleanup-title">${item.title}</span>
                                            <span class="muted small">${item.reason}</span>
                                        </li>`,
                                )}
                            </ul>
                        </details>`
                    }
                </div>`
            }
            ${
                last !== null &&
                html`<div class="cleanup-note small" data-section="auto-cleanup-outcome">
                    <p>
                        <strong>${`Last automatic run (${formatAge(last.ranAt)}): `}</strong>
                        ${autoOutcomeSummary(last, status)}
                    </p>
                    ${
                        last.skipped.length > 0 &&
                        html`<details class="cleanup-stays">
                            <summary>${`Skipped reasons (${last.skippedTotal})`}</summary>
                            <ul>
                                ${last.skipped.map(
                                    (item) =>
                                        html`<li key=${item.sessionId}>
                                            <span class="cleanup-title">${item.title}</span>
                                            <span class="muted small">${item.reason}</span>
                                        </li>`,
                                )}
                            </ul>
                        </details>`
                    }
                </div>`
            }
            ${error && html`<div class="error-box small">${error}</div>`}
        </section>`;
    }

    function CleanupSheet({ close, scanNow }) {
        const [days, setDays] = useState(30);
        const [confirming, setConfirming] = useState(false);
        const [round, setRound] = useState(0);
        const state = usePlan({ olderThanDays: days }, round);
        const [working, setWorking] = useState(false);
        const [confirmCompact, setConfirmCompact] = useState(false);
        const [activeJob, setActiveJob] = useState(null);
        const [error, setError] = useState(null);
        const keepCompactRef = useRef(null);

        useEffect(() => keepCompactRef.current?.focus(), [confirmCompact]);

        const runningJob = activeJob ?? (isRunningJob(state.job) ? state.job : null);

        if (runningJob !== null) {
            return html`<${JobProgress}
                initialJob=${runningJob}
                close=${close}
                onFinish=${() => {
                    setActiveJob(null);
                    setWorking(false);
                    setRound(round + 1);
                }}
            />`;
        }

        if (confirming && state.plans !== undefined) {
            return html`<${RemoveConfirm}
                plans=${state.plans}
                close=${() => setConfirming(false)}
                onDone=${() => setRound(round + 1)}
            />`;
        }

        const plans = state.plans ?? [];
        const worktrees = plans.filter((plan) => plan.worktree !== undefined);
        const clean = worktrees.filter((plan) => plan.worktree.state === "clean");
        const stuck = worktrees.filter((plan) => plan.worktree.state !== "clean");
        const going = plans.filter((plan) => plan.blocked === undefined);
        const worktreeBytes = clean.reduce((total, plan) => total + plan.worktree.bytes, 0);

        const cleanUp = async () => {
            setWorking(true);
            setError(null);

            try {
                const { outcomes } = await pocket.api("clean-up", {
                    ids: clean.map((plan) => plan.id),
                });
                const done = outcomes.filter((outcome) => outcome.done);

                pocket.notify(
                    "info",
                    `Removed ${plural(done.length, "worktree")}, ${bytes(
                        done.reduce((total, outcome) => total + (outcome.bytes ?? 0), 0),
                    )}.${done.length < outcomes.length ? ` ${plural(outcomes.length - done.length, "worktree")} stayed.` : ""}`,
                );
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        const storage = state.storage;
        const lowSpace = Boolean(
            storage &&
            storage.availableBytes > 0 &&
            storage.estimatedCompactBytes > 0 &&
            storage.availableBytes < storage.estimatedCompactBytes,
        );

        const schedulePurge = async (compact) => {
            setConfirmCompact(false);
            setWorking(true);
            setError(null);

            try {
                const { scheduled } = await pocket.api("schedule-purge", { compact });

                pocket.notify(
                    "info",
                    `Scheduled database ${scheduled.compact ? "purge & compaction" : "purge"} for next restart (${plural(scheduled.sessions, "session")}). Restart the server from Menu → Restart server.`,
                );
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        const cancelPurge = async () => {
            setWorking(true);
            setError(null);

            try {
                await pocket.api("cancel-purge", {});
                pocket.notify("info", "Cancelled scheduled database purge.");
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        return html`<div class="cleanup-sheet">
            <div class="cleanup-age">
                <span class="muted small">Archived and not used for</span>
                <div class="segmented" role="group" aria-label="Not used for">
                    ${AGES.map(
                        (age) =>
                            html`<button
                                key=${age.days}
                                class=${days === age.days ? "on" : ""}
                                aria-pressed=${days === age.days}
                                onClick=${() => setDays(age.days)}
                            >
                                ${age.label}
                            </button>`,
                    )}
                </div>
            </div>
            ${state.loading && html`<p class="muted">Looking at archived sessions…</p>`}
            ${state.error !== undefined && html`<div class="error-box">${state.error}</div>`}
            ${
                state.plans !== undefined &&
                html`<p>
                    ${
                        plans.length === 0
                            ? "No archived sessions match."
                            : `${plural(plans.length, "archived session")} ${plans.length === 1 ? "matches" : "match"}.`
                    }
                </p>`
            }
            ${
                plans.length > 0 &&
                html`<section class="cleanup-part">
                        <h3>Worktrees</h3>
                        <p class="muted small">
                            ${
                                clean.length === 0
                                    ? "No worktree of these can go."
                                    : `${plural(clean.length, "worktree")} can go: ${bytes(worktreeBytes)}. Their branches, the sessions, and their transcripts stay.`
                            }
                            ${
                                stuck.length > 0 &&
                                ` ${plural(stuck.length, "worktree")} ${stuck.length === 1 ? "stays" : "stay"}: ${WORKTREE_STAYS[stuck[0].worktree.state]}${stuck.length > 1 ? ", or another reason" : ""}.`
                            }
                        </p>
                        <button
                            class="button"
                            disabled=${clean.length === 0 || working}
                            onClick=${cleanUp}
                        >
                            ${working ? "Removing…" : "Remove worktrees"}
                        </button>
                    </section>
                    <section class="cleanup-part">
                        <h3>Remove and clean up</h3>
                        <p class="muted small">
                            ${
                                going.length === 0
                                    ? "No session of these can be removed now."
                                    : `Removes ${going.length === 1 ? "this session" : "these sessions"} from the app (${bytes(going.reduce((total, plan) => total + freed(plan), 0))} total across files and database). ${stays(going.length)}`
                            }
                        </p>
                        <${Stays} plans=${plans.filter((plan) => plan.blocked !== undefined)} />
                        <button
                            class="button danger"
                            disabled=${going.length === 0 || working}
                            onClick=${() => setConfirming(true)}
                        >
                            ${`Remove ${going.length ? plural(going.length, "session") : "sessions"}…`}
                        </button>
                    </section>`
            }
            <${WorktreeInventorySection}
                onRemoved=${() => setRound(round + 1)}
                close=${close}
                scanNow=${scanNow}
            />
            <${AutoWorktreeCleanupSection} initialStatus=${state.autoCleanup} />
            ${
                storage !== undefined &&
                html`<section class="cleanup-part">
                    <h3>Database</h3>
                    <p class="muted small">
                        ${`Database size: ${bytes(storage.fileBytes)}.`}
                        ${
                            storage.pendingPurge > 0
                                ? ` ${plural(storage.pendingPurge, "removed session")} waiting to be purged.`
                                : ""
                        }
                        ${
                            storage.retainedByForks > 0
                                ? ` ${plural(storage.retainedByForks, "removed session")} kept for live forks.`
                                : ""
                        }
                        ${
                            storage.freeBytes > 0
                                ? ` ${bytes(storage.freeBytes)} of free space can be reclaimed.`
                                : ""
                        }
                    </p>
                    ${
                        storage.lastPurge &&
                        html`<p class="muted small">
                            ${
                                storage.lastPurge.error
                                    ? `Last startup purge reported an error: ${storage.lastPurge.error}`
                                    : `Last startup purge: ${plural(storage.lastPurge.purgedSessions, "session")} purged${storage.lastPurge.freedBytes > 0 ? `, ${bytes(storage.lastPurge.freedBytes)} freed` : ""}.`
                            }
                        </p>`
                    }
                    ${
                        storage.scheduledPurge
                            ? html`<p class="muted small">
                                      <strong>
                                          ${`Scheduled for next restart: ${plural(storage.scheduledPurge.sessions, "session")}${storage.scheduledPurge.compact ? " + database compaction" : ""}.`}
                                      </strong>
                                      ${" Open Menu → Restart server to run it."}
                                  </p>
                                  <button class="button" disabled=${working} onClick=${cancelPurge}>
                                      Cancel scheduled purge
                                  </button>`
                            : html`${
                                  storage.largeDatabase &&
                                  html`<p class="muted small">
                                      ${`Compacting needs ~${bytes(storage.estimatedCompactBytes)} free disk space${storage.availableBytes > 0 ? ` (${bytes(storage.availableBytes)} available)` : ""} and slows the next startup. Purging alone is fast and reuses space automatically.`}
                                  </p>`
                              }
                              ${
                                  lowSpace &&
                                  html`<p class="muted small">
                                      Not enough free disk space right now to run a full compaction
                                      safely.
                                  </p>`
                              }
                              ${
                                  confirmCompact
                                      ? html`<div class="cleanup-buttons">
                                            <button
                                                class="button"
                                                ref=${keepCompactRef}
                                                disabled=${working}
                                                onClick=${() => setConfirmCompact(false)}
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                class="button danger"
                                                disabled=${working || lowSpace}
                                                onClick=${() => schedulePurge(true)}
                                            >
                                                Schedule compaction on restart
                                            </button>
                                        </div>`
                                      : html`<div class="cleanup-buttons">
                                            ${
                                                storage.pendingPurge > 0 &&
                                                html`<button
                                                    class="button"
                                                    disabled=${working}
                                                    onClick=${() => schedulePurge(false)}
                                                >
                                                    Purge on next restart
                                                </button>`
                                            }
                                            <button
                                                class="button"
                                                disabled=${working || lowSpace}
                                                onClick=${() =>
                                                    storage.largeDatabase
                                                        ? setConfirmCompact(true)
                                                        : schedulePurge(true)}
                                            >
                                                ${
                                                    storage.pendingPurge > 0
                                                        ? "Purge & compact on next restart"
                                                        : "Compact on next restart"
                                                }
                                            </button>
                                        </div>`
                              }`
                    }
                </section>`
            }
            ${error && html`<div class="error-box">${error}</div>`}
            <div class="cleanup-buttons dialog-bar">
                <button class="button" onClick=${close}>Done</button>
            </div>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({
        id: "remove",
        title: "Remove and clean up",
        component: RemoveSheet,
        size: "form",
    });
    pocket.sheet({
        id: "cleanup",
        title: "Clean up archived sessions",
        component: CleanupSheet,
        size: "form",
    });
    pocket.sessionAction({ id: "remove", label: "Remove and clean up", sheet: "remove" });
    pocket.launcher({
        id: "cleanup",
        label: "Clean up archived sessions",
        iconPath: ICON_PATH,
        keywords: ["archive", "worktrees", "disk", "space", "remove"],
        sheet: "cleanup",
    });
    pocket.menu({ id: "cleanup", label: "Clean up archived sessions", sheet: "cleanup" });
}
