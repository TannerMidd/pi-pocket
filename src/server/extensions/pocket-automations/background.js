// Background: what the session's commands print as they run, one task at a time.
export function createBackground(
    { html, Icon, Loader, Spinner, formatDuration, useState, useRef, useEffect, notify },
    { Sheet, focusLost, attempt },
) {
    const DESKTOP = matchMedia("(min-width: 960px) and (pointer: fine)");

    /** How often the sheet asks again what the session's tasks are, and what the open one printed. */
    const LIST_EVERY_MS = 3000;
    const OUTPUT_EVERY_MS = 1000;
    /** How much of a task's output the sheet holds and asks for at most, in characters. */
    const CHARS = 20_000;
    /** How near the end of its log the sheet counts as following it, in pixels. */
    const AT_END = 24;

    const isLive = (task) => task?.status === "running" || task?.status === "starting";

    /** Visual tone for a finished background task tab: ok, warn, or err. */
    function taskTone(task) {
        if (isLive(task)) {
            return "";
        }

        if (task.status === "exited") {
            return task.code === 0 ? "ok" : "err";
        }

        if (task.status === "stopped") {
            return "warn";
        }

        return "err";
    }

    /** How long a task ran, in words: while it runs, so far. */
    function took(task) {
        return formatDuration((task.endedAt ?? Date.now()) - task.startedAt);
    }

    const stamp = (at) => new Date(at).toLocaleString();

    function JobAttempt({ item }) {
        const observed = item.processObservedAt;
        const process =
            item.processFreshness === "unknown" || typeof item.processAlive !== "boolean"
                ? "Process state unknown"
                : `Last saw process ${item.processAlive ? "alive" : "absent"} at ${stamp(observed)}${item.processFreshness === "stale" ? " (stale observation)" : ""}`;
        const output =
            item.lastOutputAt == null
                ? "No output observed"
                : `Output last seen at ${stamp(item.lastOutputAt)}`;
        const labels = {
            timeout: "Timed out",
            failure: "Failed",
            lost: "Lost",
            stopped: "Stopped",
            exited: "Command exited",
        };
        const state =
            labels[item.outcome] ?? (item.status === "starting" ? "Starting" : "No recorded end");

        return html`<li>
            <strong>${state}${item.code == null ? "" : ` · exit ${item.code}`}</strong>
            <div>
                ${item.worker === "self" ? "This session" : item.worker} · Job
                <code>${item.jobId}</code>
            </div>
            <div>
                Attempt ${item.attempt}:
                <code>${item.attemptId}</code
                >${item.resumedFrom ? ` (resumed from ${item.resumedFrom})` : ""}
            </div>
            <div class="small muted">${process} · ${output}</div>
            ${item.endedAt != null && html`<div class="small muted">End recorded at ${stamp(item.endedAt)}</div>`}
        </li>`;
    }

    function JobStatus({ conversationId, actions }) {
        const [open, setOpen] = useState(false);
        const [after, setAfter] = useState("");
        const [page, setPage] = useState(null);
        const [error, setError] = useState("");
        // The page's first heading takes the focus its button had.
        const moved = useRef(false);
        const top = useRef(null);

        const turn = (to) => {
            moved.current = true;
            setAfter(to);
        };

        useEffect(() => {
            const heading = top.current;

            if (!moved.current || heading === null) {
                return;
            }

            moved.current = false;
            heading.scrollIntoView({ block: "start" });

            if (focusLost()) {
                heading.focus({ preventScroll: true });
            }
        }, [page]);

        useEffect(() => {
            if (!open) {
                return undefined;
            }

            let active = true;
            let timer;

            const load = async () => {
                try {
                    const data = await actions.jobs(after);

                    if (active) {
                        setPage(data);
                        setError("");
                    }
                } catch (failure) {
                    if (active) {
                        setPage(null);
                        setError(failure.message);
                    }
                } finally {
                    if (active) {
                        timer = setTimeout(load, LIST_EVERY_MS);
                    }
                }
            };

            setPage(null);
            setError("");
            load();

            return () => {
                active = false;
                clearTimeout(timer);
            };
        }, [conversationId, after, open]);

        const rows = (items, empty) =>
            items.length === 0
                ? html`<p class="muted small">${empty}</p>`
                : html`<ul>
                      ${items.map(
                          (item) =>
                              html`<${JobAttempt}
                                  key=${`${item.worker}:${item.attemptId}`}
                                  item=${item}
                              />`,
                      )}
                  </ul>`;

        return html`<details
            class="job-status"
            onToggle=${(event) => setOpen(event.currentTarget.open)}
        >
            <summary>Job status and recent outcomes</summary>
            ${open && error && html`<p role="alert">${error}</p>`}
            ${open && !error && !page && html`<${Loader} label="Looking" />`}
            ${
                open &&
                page &&
                html`<div>
                    <h3 ref=${top} tabindex="-1">Recent timeouts, failures, stops and losses</h3>
                    ${rows(page.failures, "None recorded on this page.")}
                    <h3>Current attempts</h3>
                    ${rows(page.current, "No current attempts on this page.")}
                    ${page.truncated && html`<p class="muted small">Showing a limited set of recent records.</p>`}
                    ${
                        page.next &&
                        html`<button class="button small" onClick=${() => turn(page.next)}>
                            More workers
                        </button>`
                    }
                </div>`
            }
            ${
                open &&
                after &&
                html`<button class="button small" onClick=${() => turn("")}>First page</button>`
            }
        </details>`;
    }

    /** One command and what it prints, or a row to pick one of the session's commands. */
    return function BackgroundSheet({ model, actions }) {
        const { conversationId, task: opened, job, steer } = model;
        const closeSheet = actions.close;
        const [error, setError] = useState("");
        const [tasks, setTasks] = useState(null);
        const [selected, setSelected] = useState(opened ?? null);
        const [received, setLog] = useState(null);
        const log =
            received?.attempt === selected ? received : { text: "", skipped: 0, item: null };
        const [follow, setFollow] = useState(true);
        const box = useRef(null);
        const row = useRef(null);
        const from = useRef(undefined);
        const fail = (failure) =>
            job ? setError(failure.message) : notify("error", failure.message);

        useEffect(() => {
            let open = true;
            const load = () =>
                actions.list().then(
                    (data) => {
                        if (!open) {
                            return;
                        }

                        // Running now knows a durable task, not the attempt ID used by output.
                        // Resolve it once. Never fall back to another command if this one is gone.
                        if (job) {
                            const matches = data.tasks.filter((item) => item.taskId === job);

                            if (matches.length === 1) {
                                setTasks(matches);
                                setSelected(matches[0].id);
                            } else {
                                setError("This job log is no longer available.");
                            }

                            return;
                        }

                        setTasks(data.tasks);
                        setSelected((now) =>
                            now !== null && data.tasks.some((task) => task.id === now)
                                ? now
                                : (data.tasks[0]?.id ?? null),
                        );
                    },
                    (failure) => open && fail(failure),
                );

            load();
            const timer = job ? undefined : setInterval(load, LIST_EVERY_MS);

            return () => {
                open = false;
                clearInterval(timer);
            };
        }, [conversationId, job]);

        // What the open task printed: what came since the last look, while it runs; once it ends, its end.
        useEffect(() => {
            if (selected === null) {
                return undefined;
            }

            let open = true;
            let ended = false;
            // One look at a time: a look still on its way has not moved `from` yet, so another would get the same part.
            let looking = false;

            from.current = undefined;
            setLog(null);
            setFollow(true);

            const load = () => {
                if (ended || looking) {
                    return;
                }

                looking = true;
                actions
                    .output(selected, from.current)
                    .finally(() => {
                        looking = false;
                    })
                    .then(
                        (data) => {
                            if (!open) {
                                return;
                            }

                            ended = !isLive(data.item);
                            from.current = data.to;
                            setLog((was) => ({
                                attempt: selected,
                                text: (
                                    (was?.attempt === selected ? was.text : "") + data.text
                                ).slice(-CHARS),
                                skipped:
                                    (was?.attempt === selected ? was.skipped : 0) + data.skipped,
                                item: data.item,
                            }));

                            if (data.item) {
                                setTasks((list) => {
                                    if (!list) {
                                        return list;
                                    }

                                    const index = list.findIndex((each) => each.id === selected);

                                    if (index === -1) {
                                        return list;
                                    }

                                    const prev = list[index];

                                    if (
                                        prev.status === data.item.status &&
                                        prev.code === data.item.code &&
                                        prev.outcome === data.item.outcome &&
                                        prev.endedAt === data.item.endedAt
                                    ) {
                                        return list;
                                    }

                                    const next = [...list];

                                    next[index] = { ...prev, ...data.item };

                                    return next;
                                });
                            }
                        },
                        (failure) => {
                            if (open) {
                                ended = Boolean(job);
                                fail(failure);
                            }
                        },
                    );
            };

            load();
            const timer = setInterval(load, OUTPUT_EVERY_MS);

            return () => {
                open = false;
                clearInterval(timer);
            };
        }, [conversationId, selected, job]);

        // Keep the active command in view in both the desktop list and the phone strip.
        useEffect(() => {
            const strip = row.current;
            const chip = strip?.querySelector('[aria-selected="true"]');

            if (strip === null || strip === undefined || chip === null || chip === undefined) {
                return;
            }

            if (DESKTOP.matches) {
                chip.scrollIntoView({ block: "nearest" });
            } else {
                const stripAt = strip.getBoundingClientRect();
                const chipAt = chip.getBoundingClientRect();

                if (chipAt.right > stripAt.right) {
                    strip.scrollLeft += chipAt.right - stripAt.right;
                } else if (chipAt.left < stripAt.left) {
                    strip.scrollLeft -= stripAt.left - chipAt.left;
                }
            }
        }, [selected, tasks?.length]);

        const chips = !job && (tasks?.length ?? 0) > (DESKTOP.matches ? 1 : 0);

        useEffect(() => {
            const strip = row.current;

            if (!chips || strip === null) {
                return undefined;
            }

            const mark = () => {
                const more = strip.scrollWidth - strip.clientWidth;

                strip.toggleAttribute("data-more-start", more > 1 && strip.scrollLeft > 1);
                strip.toggleAttribute("data-more-end", more > 1 && strip.scrollLeft < more - 1);
            };

            const sized = new ResizeObserver(mark);

            mark();
            sized.observe(strip);
            strip.addEventListener("scroll", mark, { passive: true });

            return () => {
                sized.disconnect();
                strip.removeEventListener("scroll", mark);
            };
        }, [chips, tasks]);

        // Its end stays in view while the sheet follows it.
        useEffect(() => {
            if (follow && box.current !== null) {
                box.current.scrollTop = box.current.scrollHeight;
            }
        }, [log.text, follow]);

        const task = tasks?.find((each) => each.id === selected) ?? null;
        const current = log.item ?? task;
        const live = isLive(current ?? {});
        const currentTone = current ? taskTone(current) : "";
        const loadingLog = selected !== null && received?.attempt !== selected;

        const onScroll = (event) => {
            const node = event.currentTarget;

            setFollow(node.scrollHeight - node.scrollTop - node.clientHeight < AT_END);
        };

        const stop = () =>
            attempt(async () => {
                await actions.stop(task.id);
            });

        return html`<${Sheet}
            title=${job ? "Background log" : "Background"}
            wide=${true}
            size=${error || tasks?.length === 0 ? "form" : "wide"}
            onClose=${closeSheet}
            actions=${
                !job && live && steer
                    ? html`<button class="button small" onClick=${stop}>Stop</button>`
                    : null
            }
        >
            ${!job && html`<${JobStatus} conversationId=${conversationId} actions=${actions} />`}
            ${error && html`<p role="alert">${error}</p>`}
            ${!error && tasks === null && html`<${Loader} label="Looking" />`}
            ${
                tasks?.length === 0 &&
                html`<div class="background-empty">
                    <${Icon} name="terminal" size=${22} />
                    <p>No background commands in this session.</p>
                </div>`
            }
            ${
                chips &&
                html`<div
                    class="background-tasks"
                    role="tablist"
                    aria-label="Background commands"
                    aria-orientation=${DESKTOP.matches ? "vertical" : "horizontal"}
                    ref=${row}
                >
                    ${tasks.map((each) => {
                        const tone = taskTone(each);
                        const exitLabel = isLive(each)
                            ? ""
                            : each.status === "exited" && each.code !== null
                              ? `exit ${each.code}`
                              : each.status;

                        return html`<button
                            type="button"
                            role="tab"
                            key=${each.id}
                            class=${`background-task ${each.id === selected ? "on" : ""} ${tone}`}
                            aria-selected=${each.id === selected}
                            tabindex=${DESKTOP.matches && each.id !== selected ? -1 : 0}
                            title=${`${each.command} — ${each.outcome}`}
                            onClick=${() => setSelected(each.id)}
                            onKeyDown=${(event) => {
                                const next = (
                                    DESKTOP.matches
                                        ? { ArrowDown: 1, ArrowUp: -1 }
                                        : { ArrowRight: 1, ArrowLeft: -1 }
                                )[event.key];

                                if (next) {
                                    event.preventDefault();
                                    const at = tasks.indexOf(each);
                                    const target = (at + next + tasks.length) % tasks.length;

                                    row.current.children[target].focus();
                                    setSelected(tasks[target].id);
                                }
                            }}
                        >
                            ${
                                isLive(each)
                                    ? html`<${Spinner} hidden=${true} />`
                                    : html`<span class=${`mark ${tone}`} aria-hidden="true"></span>`
                            }
                            <span class="mono">${each.id}</span>
                            <span class="what">${each.command}</span>
                            ${exitLabel && html`<span class=${`background-code ${tone}`}>${exitLabel}</span>`}
                        </button>`;
                    })}
                </div>`
            }
            ${
                !error &&
                task !== null &&
                html`<div class="background-view">
                    <div class="background-head">
                        <${Icon} name="terminal" size=${14} />
                        ${!job && !chips && html`<span class="mono">${task.id}</span>`}
                        <span class="mono grow">${task.command}</span>
                    </div>
                    ${
                        !job &&
                        task.antigravity &&
                        model.viewer &&
                        html`<div class="background-agy">
                            <button
                                class="button small"
                                data-part="open-agy-run"
                                onClick=${() => actions.openRun(task.id, !live)}
                            >
                                <${Icon} name="terminal" size=${14} />
                                Open Antigravity run
                            </button>
                        </div>`
                    }
                    <div class=${`muted small background-said ${currentTone}`}>
                        ${
                            live
                                ? html`<${Spinner} hidden=${true} />`
                                : html`<span
                                      class=${`mark ${currentTone}`}
                                      aria-hidden="true"
                                  ></span>`
                        }
                        <span>${current.outcome}</span>
                        <span aria-hidden="true">·</span>
                        <span class="mono">${took(current)}</span>
                    </div>
                    <div class="background-log" ref=${box} onScroll=${onScroll} tabindex="0">
                        ${
                            log.skipped > 0 &&
                            html`<p class="muted small background-cut">
                                ${`${log.skipped} earlier bytes omitted.`}
                            </p>`
                        }
                        ${
                            loadingLog
                                ? html`<${Loader} label="Loading output" />`
                                : log.text === ""
                                  ? html`<p class="muted small">No output yet.</p>`
                                  : html`<pre>${log.text}</pre>`
                        }
                    </div>
                    ${
                        !follow &&
                        html`<button
                            type="button"
                            class="button small ghost background-end"
                            onClick=${() => setFollow(true)}
                        >
                            Jump to the end
                        </button>`
                    }
                </div>`
            }
        <//>`;
    };
}
