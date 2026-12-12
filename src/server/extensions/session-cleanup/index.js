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
const stays = (count) =>
    count === 1
        ? "Its files and artifact versions are deleted right away; its durable transcript rows stay in pocket.sqlite until you schedule a purge and restart the server to erase them and reclaim space (rows needed by a live fork stay until that fork is removed too). This cannot be undone."
        : "Their files and artifact versions are deleted right away; their durable transcript rows stay in pocket.sqlite until you schedule a purge and restart the server to erase them and reclaim space (rows needed by live forks stay until those forks are removed too). This cannot be undone.";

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

/** What a removal frees: the clean worktree, the uploads no fork reads, the logs, and its database rows. */
function freed(plan) {
    return (
        (plan.worktree?.state === "clean" ? plan.worktree.bytes : 0) +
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

const WORKTREE_STAYS = {
    changes: "it has uncommitted changes",
    shared: "another session works in it",
    busy: "Pi works in it now",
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

    /** Why nothing goes, and what to do: only an archived session can be removed. */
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
            <div class="cleanup-buttons">
                <button class="button" onClick=${job.phase === "failed" ? onFinish : close}>
                    ${job.phase === "failed" ? "Back" : "Close"}
                </button>
            </div>
        </div>`;
    }

    /** Gives the focus back to the button that asked, once its question closes. */
    function useReturnFocus(asking) {
        const ref = useRef(null);
        const was = useRef(asking);

        useEffect(() => {
            if (was.current && !asking) {
                ref.current?.focus();
            }

            was.current = asking;
        }, [asking]);

        return ref;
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
            <div class="cleanup-buttons">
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

    function CleanupSheet({ close }) {
        const [days, setDays] = useState(30);
        const [confirming, setConfirming] = useState(false);
        const [round, setRound] = useState(0);
        const state = usePlan({ olderThanDays: days }, round);
        const [working, setWorking] = useState(false);
        const [confirmCompact, setConfirmCompact] = useState(false);
        const [activeJob, setActiveJob] = useState(null);
        const [error, setError] = useState(null);
        const removeRef = useReturnFocus(confirming);
        const compactRef = useReturnFocus(confirmCompact);
        const keepCompactRef = useRef(null);

        useEffect(() => {
            if (confirmCompact) {
                keepCompactRef.current?.focus();
            }
        }, [confirmCompact]);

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
                            ref=${removeRef}
                            disabled=${going.length === 0 || working}
                            onClick=${() => setConfirming(true)}
                        >
                            ${
                                going.length === 0
                                    ? "Remove sessions…"
                                    : `Remove ${plural(going.length, "session")}…`
                            }
                        </button>
                    </section>`
            }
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
                                                ref=${compactRef}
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
            <div class="cleanup-buttons">
                <button class="button" onClick=${close}>Done</button>
            </div>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "remove", title: "Remove and clean up", component: RemoveSheet });
    pocket.sheet({ id: "cleanup", title: "Clean up archived sessions", component: CleanupSheet });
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
