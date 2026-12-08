// Owner-only subview for allowlisted detached named jobs (Linux systemctl --user .service units).
// Zero SSH on mount, no auto-retry, no browser storage, strictly inert plain text (rule 24).
import { errorMessage, formatFullTimestamp, formatTimestamp, isAbortError } from "./api.js";

const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const JOB_UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.service$/;
const PREREQUISITES_BANNER =
    "Controls only existing owner-allowlisted Linux systemctl --user .service units. Pi Pocket does not install services, edit unit files, configure run-at-login or restart policy, touch system services, or run arbitrary commands. Detached jobs keep running if SSH drops, and may still stop on remote user logout or reboot unless configured separately on the machine.";
const CONTEXT_NOTICE =
    "Machine settings, host-key trust, or access changed. Reloaded allowlisted jobs and cleared pending confirmations.";
const DEFAULT_UNAVAILABLE =
    "Detached jobs are unavailable on this machine (Linux systemd --user remotes only).";
const UNCERTAIN_NOTE =
    "Pi Pocket did not retry this action and did not assume success. Use Check status before trying again.";
const LAST_KNOWN_NOTE = "Cached state only — not a live check.";
const UNKNOWN_NOTE = "No status observed yet. Use Check status for a live check.";
const FAILURE_HEADINGS = {
    unavailable: "Unavailable",
    "not-found": "Unit not found",
    "alias-rejected": "Alias rejected",
    "invalid-unit": "Invalid unit",
    timeout: "Request timed out",
    network: "Connection error",
    uncertain: "Uncertain — check status",
};
const EMPTY_LIST = { loading: true, error: "", supported: true, reason: "", jobs: [] };
const EMPTY_UI = { results: {}, pending: null, checked: false, busy: null, error: "", notice: "" };
const EMPTY_FORM = { id: "", name: "", unit: "", adding: false, error: "" };
const ADD_FIELDS = [
    ["id", "rm-job-id", "Job ID", "worker", true],
    ["name", "rm-job-name", "Display name (optional)", "Worker", false],
    ["unit", "rm-job-unit", "Existing .service unit", "worker.service", true],
];

/** Validate an existing non-template `.service` unit name (`*.service`, no `@` or `..`). */
export function validateDetachedJobUnitInput(unit) {
    const trimmed = String(unit ?? "").trim();

    if (trimmed === "") {
        return { ok: false, error: "Enter an existing .service unit name (e.g. worker.service)." };
    }

    if (trimmed.includes("@") || trimmed.includes("..") || !JOB_UNIT_RE.test(trimmed)) {
        return {
            ok: false,
            error: "Unit must name an existing non-template .service unit (letters, digits, dots, underscores, hyphens; no @ templates, paths, spaces, or ..).",
        };
    }

    return { ok: true, unit: trimmed };
}

/** Format a concise plain-text summary count for a machine's allowlisted detached jobs. */
export function formatDetachedJobCount(jobs) {
    if (!Array.isArray(jobs) || jobs.length === 0) {
        return "0 jobs";
    }

    return jobs.length === 1 ? "1 job" : `${jobs.length} jobs`;
}

function fallbackContextKey(machine, pocket) {
    const fps = Array.isArray(machine?.fingerprints)
        ? machine.fingerprints
              .map((fp) =>
                  fp && typeof fp === "object"
                      ? `${fp.type ?? ""}:${fp.sha256 ?? ""}`
                      : String(fp ?? ""),
              )
              .sort()
        : [];

    return JSON.stringify([
        machine?.id ?? null,
        machine?.enabled !== false,
        machine?.key ?? null,
        machine?.unavailable ?? null,
        machine?.platform?.platform ?? null,
        fps,
        pocket?.user?.id ?? null,
        pocket?.user?.role ?? null,
    ]);
}

function callJobApi(api, machineId, job, action, signal) {
    if (action === "remove") {
        return api.removeDetachedJob(machineId, job.id, signal);
    }

    if (action === "status") {
        return api.checkDetachedJobStatus(machineId, job.id, { machineId, unit: job.unit }, signal);
    }

    const body = { confirmed: true, machineId, unit: job.unit, action };

    return action === "start"
        ? api.startDetachedJob(machineId, job.id, body, signal)
        : api.stopDetachedJob(machineId, job.id, body, signal);
}

function renderSnapshot(pocket, s, label, note, testId) {
    if (!s || typeof s !== "object") {
        return null;
    }

    const { html } = pocket;
    const sub = typeof s.subState === "string" && s.subState !== "" ? ` (${s.subState})` : "";
    const res = typeof s.result === "string" && s.result !== "" ? ` · result: ${s.result}` : "";
    const summary = `${typeof s.activeState === "string" ? s.activeState : "unknown"}${sub}${res}`;
    const inv = typeof s.invocationId === "string" ? s.invocationId : "";
    const observed = formatTimestamp(s.observedAt, pocket);

    return html`<div class="small rm-wrap" data-testid=${testId}>
        <div><strong>${`${label}: `}</strong><span class="mono rm-wrap">${summary}</span></div>
        ${inv !== "" && html`<div class="muted"><span>Invocation: </span><code class="mono rm-wrap" data-testid="job-invocation-id">${inv}</code></div>`}
        ${observed !== "" && html`<div class="muted" title=${formatFullTimestamp(s.observedAt)}>${`Observed ${observed}`}</div>`}
        ${note !== "" && html`<div class="muted">${note}</div>`}
    </div>`;
}

function renderJobCard(ctx, job) {
    const { pocket, machineId, machineName, ui, supported } = ctx;
    const { html } = pocket;
    const res = ui.results[job.id];
    const isLive = res?.ok === true && res.freshness === "live" && res.status;
    const isUncertain = res?.ok === false && res.kind === "uncertain";
    const isFailure = res?.ok === false && !isUncertain;
    const isLastOnly =
        !isLive && !isUncertain && !isFailure && job.freshness === "last-known" && job.lastKnown;
    const lastKnown = res?.lastKnown ?? job.lastKnown ?? null;
    const badge = isLive
        ? ["Live", "small rm-status-ok"]
        : isUncertain
          ? ["Uncertain", "small rm-warn"]
          : isFailure
            ? ["Unknown", "small rm-err"]
            : [isLastOnly ? "Last known" : "Unknown", "small muted"];
    const disabled = !supported || ui.busy !== null;
    const isBusy = ui.busy?.jobId === job.id;
    const confirmAction = ui.pending?.jobId === job.id && ui.pending.type !== "remove";
    const confirmRemove = ui.pending?.jobId === job.id && ui.pending.type === "remove";
    const isStop = ui.pending?.type === "stop";
    const pinnedText = `${isStop ? "Stop" : "Start"} ${job.unit} on ${machineName} (${machineId}) via systemctl --user`;
    const removeNote = `Removing this entry removes it from Pi Pocket only. It does not stop or restart ${job.unit} on the remote machine.`;
    const actions = [
        ["status", "Check status", "Checking…", "button", disabled, () => ctx.onRun(job, "status")],
        [
            "start",
            "Start",
            "Starting…",
            "button primary",
            disabled,
            () => ctx.onPending(job.id, "start"),
        ],
        ["stop", "Stop", "Stopping…", "button", disabled, () => ctx.onPending(job.id, "stop")],
        [
            "remove",
            "Remove",
            "Removing…",
            "button",
            ui.busy !== null,
            () => ctx.onPending(job.id, "remove"),
        ],
    ];

    return html`<li key=${job.id} class="rm-card" data-testid=${`detached-job-${job.id}`}>
        <div class="rm-title-row">
            <span class="rm-name">${job.name || job.id}</span>
            <span class=${badge[1]} data-testid="job-freshness">${badge[0]}</span>
        </div>
        <div class="small muted rm-wrap">
            <code class="mono rm-wrap">${job.unit}</code><span> · systemd --user · id: </span
            ><span class="mono rm-wrap">${job.id}</span>
        </div>
        ${isLive && renderSnapshot(pocket, res.status, "Live status", typeof res.note === "string" ? res.note : "", "job-live-status")}
        ${
            isUncertain &&
            html`<div class="rm-warn-box small" role="alert" data-testid="job-uncertain-box">
                <div class="rm-card-title">Uncertain — check status</div>
                <p class="rm-wrap">${res.reason || "Remote outcome could not be confirmed."}</p>
                <p class="muted">${UNCERTAIN_NOTE}</p>
            </div>`
        }
        ${
            isFailure &&
            html`<div class="rm-warn-box small" role="alert" data-testid="job-failure-box">
                <div class="rm-card-title">${FAILURE_HEADINGS[res.kind] ?? "Action failed"}</div>
                <p class="rm-wrap">${res.reason || "The detached job request did not succeed."}</p>
            </div>`
        }
        ${(isLastOnly || ((isUncertain || isFailure) && lastKnown !== null)) && renderSnapshot(pocket, lastKnown, "Last known", LAST_KNOWN_NOTE, "job-last-known")}
        ${!isLive && !isUncertain && !isFailure && !isLastOnly && html`<p class="small muted">${UNKNOWN_NOTE}</p>`}
        <div class="rm-actions">
            ${actions.map(([act, label, busyLabel, cls, dis, click]) => html`<button key=${act} type="button" class=${cls} disabled=${dis} onClick=${click}>${isBusy && ui.busy.action === act ? busyLabel : label}</button>`)}
        </div>
        ${
            confirmAction &&
            html`<div class="rm-warn-box small" data-testid="job-action-confirm">
                <div class="rm-card-title rm-wrap">${pinnedText}</div>
                <label
                    class="small rm-wrap"
                    style="display: flex; align-items: flex-start; gap: 10px; min-height: 40px; min-width: 0; max-width: 100%;"
                >
                    <input
                        id="rm-job-confirm-check"
                        type="checkbox"
                        style="flex: 0 0 auto; width: 20px; height: 20px; margin-top: 2px;"
                        checked=${ui.checked}
                        disabled=${disabled}
                        onChange=${ctx.onCheck}
                    />
                    <span class="rm-wrap">${`I confirm: ${pinnedText}`}</span>
                </label>
                <div class="rm-actions">
                    <button
                        type="button"
                        class=${isStop ? "button danger" : "button primary"}
                        disabled=${!ui.checked || disabled}
                        onClick=${() => ctx.onRun(job, ui.pending.type)}
                    >
                        ${isStop ? "Confirm stop" : "Confirm start"}
                    </button>
                    <button type="button" class="button" onClick=${ctx.onCancel}>Cancel</button>
                </div>
            </div>`
        }
        ${
            confirmRemove &&
            html`<div class="rm-warn-box small" data-testid="job-remove-confirm">
                <p class="rm-wrap">${removeNote}</p>
                <div class="rm-actions">
                    <button
                        type="button"
                        class="button danger"
                        disabled=${ui.busy !== null}
                        onClick=${() => ctx.onRun(job, "remove")}
                    >
                        Confirm remove
                    </button>
                    <button type="button" class="button" onClick=${ctx.onCancel}>Cancel</button>
                </div>
            </div>`
        }
    </li>`;
}

/** Owner-only subview for allowlisted detached Linux systemd --user jobs on a machine. */
export function DetachedJobsView({ pocket, api, machine, contextKey, onBack }) {
    const { html, useEffect, useLayoutEffect, useRef, useState } = pocket;
    const useUnmountEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;
    const [list, setList] = useState(EMPTY_LIST);
    const [ui, setUi] = useState(EMPTY_UI);
    const [form, setForm] = useState(EMPTY_FORM);
    const mountedRef = useRef(true);
    const abortsRef = useRef({ list: null, action: null, form: null });
    const seqRef = useRef({ list: 0, action: 0, form: 0 });
    const initCtxRef = useRef(null);
    const machineId = String(machine?.id ?? "");
    const machineName = String(machine?.name ?? machine?.id ?? "Machine");
    const effectiveKey =
        typeof contextKey === "string" ? contextKey : fallbackContextKey(machine, pocket);

    function abortAll() {
        for (const slot of ["list", "action", "form"]) {
            seqRef.current[slot] += 1;
            abortsRef.current[slot]?.abort();
            abortsRef.current[slot] = null;
        }
    }

    async function runSlot(slot, task, onOk, onErr, onDone) {
        abortsRef.current[slot]?.abort();
        const controller = new AbortController();
        const seq = ++seqRef.current[slot];

        abortsRef.current[slot] = controller;

        try {
            const answer = await task(controller.signal);

            if (mountedRef.current && !controller.signal.aborted && seqRef.current[slot] === seq) {
                onOk(answer);
            }
        } catch (error) {
            if (
                mountedRef.current &&
                !controller.signal.aborted &&
                seqRef.current[slot] === seq &&
                !isAbortError(error)
            ) {
                onErr(error);
            }
        } finally {
            if (abortsRef.current[slot] === controller) {
                abortsRef.current[slot] = null;
            }

            if (mountedRef.current && seqRef.current[slot] === seq) {
                onDone?.();
            }
        }
    }

    function loadJobs() {
        setList((p) => ({ ...p, loading: true, error: "" }));
        void runSlot(
            "list",
            (sig) => api.listDetachedJobs(machineId, sig),
            (ans) =>
                setList({
                    loading: false,
                    error: "",
                    supported: ans?.supported !== false,
                    reason: typeof ans?.unavailableReason === "string" ? ans.unavailableReason : "",
                    jobs: Array.isArray(ans?.jobs) ? ans.jobs : [],
                }),
            (err) => setList((p) => ({ ...p, loading: false, error: errorMessage(err) })),
        );
    }

    useUnmountEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
            abortAll();
        };
    }, []);

    useEffect(() => {
        const changed = initCtxRef.current !== null && initCtxRef.current !== effectiveKey;

        initCtxRef.current = effectiveKey;
        abortAll();
        setUi((p) => ({
            ...EMPTY_UI,
            results: changed ? {} : p.results,
            notice: changed ? CONTEXT_NOTICE : "",
        }));
        setForm((p) => (p.adding ? { ...p, adding: false } : p));
        loadJobs();
    }, [effectiveKey, machineId]);

    function runJobAction(job, action) {
        if (ui.busy !== null || (action !== "remove" && !list.supported)) {
            return;
        }

        // Clear confirmation immediately so errors/uncertain outcomes never auto-resubmit.
        setUi((p) => ({
            ...p,
            pending: null,
            checked: false,
            error: "",
            notice: "",
            busy: { jobId: job.id, action },
        }));
        void runSlot(
            "action",
            (sig) => callJobApi(api, machineId, job, action, sig),
            (ans) => {
                if (action === "remove") {
                    setList((p) => ({ ...p, jobs: p.jobs.filter((e) => e.id !== job.id) }));
                    setUi((p) => ({
                        ...p,
                        results: Object.fromEntries(
                            Object.entries(p.results).filter(([k]) => k !== job.id),
                        ),
                    }));

                    return;
                }

                if (!ans || typeof ans !== "object") {
                    setUi((p) => ({
                        ...p,
                        error: "Unexpected empty response from detached job request.",
                    }));

                    return;
                }

                setUi((p) => ({ ...p, results: { ...p.results, [job.id]: ans } }));

                if (ans.ok === true && ans.status) {
                    setList((p) => ({
                        ...p,
                        jobs: p.jobs.map((e) =>
                            e.id === job.id
                                ? { ...e, freshness: "last-known", lastKnown: ans.status }
                                : e,
                        ),
                    }));
                }
            },
            (err) => setUi((p) => ({ ...p, error: errorMessage(err) })),
            () => setUi((p) => ({ ...p, busy: null })),
        );
    }

    function handleAddJob(event) {
        event?.preventDefault?.();

        if (form.adding) {
            return;
        }

        const id = form.id.trim();

        if (!JOB_ID_RE.test(id)) {
            setForm((p) => ({
                ...p,
                error: "Job ID must be 1–32 lowercase letters, digits, or hyphens starting with a letter or digit.",
            }));

            return;
        }

        const unitCheck = validateDetachedJobUnitInput(form.unit);

        if (!unitCheck.ok) {
            setForm((p) => ({ ...p, error: unitCheck.error }));

            return;
        }

        setUi((p) => ({ ...p, error: "" }));
        setForm((p) => ({ ...p, adding: true, error: "" }));
        void runSlot(
            "form",
            (sig) =>
                api.addDetachedJob(
                    machineId,
                    {
                        id,
                        name: form.name.trim() || id,
                        manager: "systemd-user",
                        unit: unitCheck.unit,
                    },
                    sig,
                ),
            (ans) => {
                if (ans?.job && typeof ans.job === "object") {
                    const norm = {
                        ...ans.job,
                        freshness: ans.job.freshness === "last-known" ? "last-known" : "unknown",
                        lastKnown: ans.job.lastKnown ?? null,
                    };

                    setList((p) => ({
                        ...p,
                        jobs: [...p.jobs.filter((e) => e.id !== norm.id), norm],
                    }));
                }

                setForm(EMPTY_FORM);
            },
            (err) => setForm((p) => ({ ...p, adding: false, error: errorMessage(err) })),
        );
    }

    const cardCtx = {
        pocket,
        machineId,
        machineName,
        ui,
        supported: list.supported,
        onRun: runJobAction,
        onPending: (jobId, type) => {
            if (ui.busy === null && (type === "remove" || list.supported)) {
                setUi((p) => ({ ...p, error: "", checked: false, pending: { jobId, type } }));
            }
        },
        onCancel: () => setUi((p) => ({ ...p, pending: null, checked: false })),
        onCheck: (e) =>
            setUi((p) => ({
                ...p,
                checked: Boolean(e?.currentTarget?.checked ?? e?.target?.checked),
            })),
    };

    return html`<div class="rm-subview" data-testid="detached-jobs-view">
        <div class="rm-sub-head">
            <button type="button" class="button" onClick=${onBack}>Back</button>
            <h4 class="rm-subheading">${`Detached jobs · ${machineName}`}</h4>
        </div>
        <div class="rm-card"><p class="small muted">${PREREQUISITES_BANNER}</p></div>
        ${
            !list.loading &&
            !list.supported &&
            html`<div
                class="rm-warn-box small"
                role="alert"
                data-testid="detached-jobs-unavailable"
            >
                <div class="rm-card-title">Unavailable</div>
                <p class="rm-wrap">${list.reason || DEFAULT_UNAVAILABLE}</p>
            </div>`
        }
        ${ui.notice !== "" && html`<div class="rm-warn-box small" role="status">${ui.notice}</div>`}
        ${ui.error !== "" && html`<div class="error-box rm-wrap">${ui.error}</div>`}
        ${
            list.loading
                ? typeof pocket.Loader === "function"
                    ? html`<${pocket.Loader} label="Loading detached jobs" />`
                    : html`<p class="muted small">Loading detached jobs…</p>`
                : list.error !== ""
                  ? html`<div class="rm-error-row">
                        <div class="error-box rm-wrap">${list.error}</div>
                        <button type="button" class="button" onClick=${loadJobs}>Retry</button>
                    </div>`
                  : list.jobs.length === 0
                    ? html`<p class="muted small">No detached jobs allowlisted yet.</p>`
                    : html`<ul class="rm-list" data-testid="detached-jobs-list">
                          ${list.jobs.map((job) => renderJobCard(cardCtx, job))}
                      </ul>`
        }
        <form
            class="rm-card rm-form"
            data-testid="detached-job-add-form"
            onSubmit=${handleAddJob}
            novalidate
        >
            <div class="rm-card-title">Add named job</div>
            ${ADD_FIELDS.map(
                ([key, id, label, placeholder, mono]) =>
                    html`<label key=${key} class="rm-field" for=${id}>
                        <span class="small">${label}</span>
                        <input
                            id=${id}
                            class=${mono ? "rm-input mono" : "rm-input"}
                            type="text"
                            autocapitalize=${mono ? "none" : undefined}
                            autocorrect=${mono ? "off" : undefined}
                            autocomplete="off"
                            spellcheck=${false}
                            placeholder=${placeholder}
                            value=${form[key]}
                            onInput=${(e) => setForm((p) => ({ ...p, [key]: String(e?.currentTarget?.value ?? e?.target?.value ?? ""), error: "" }))}
                        />
                    </label>`,
            )}
            ${form.error !== "" && html`<div class="error-box rm-wrap">${form.error}</div>`}
            <div class="rm-actions">
                <button type="submit" class="button primary" disabled=${form.adding}>
                    ${form.adding ? "Adding…" : "Add job"}
                </button>
            </div>
        </form>
    </div>`;
}
