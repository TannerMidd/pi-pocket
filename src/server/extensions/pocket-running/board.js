// The Running now board: a timeline with one lane per session, the requests that need attention, and a row per session
// with its work and schedules. Phones get one column and a bar for the selected schedule. The app has the facts, and
// asks before something stops or goes: this names it, and gives the question its place.
import { clock, dollars, elapsed, formatter, HERE, relative, stepEta, zoneName } from "./words.js";

/** How long an answer may be old before the board says so. */
const STALE_MS = 15_000;
/** How many times of a repeat the server lists at most. */
const LISTED = 24;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NO_IDS = new Set();

/** The timeline's ranges: how much it shows, the step between its ticks, and how wide an hour is at the least. */
const RANGES = {
    day: { label: "24h", span: DAY, step: 3 * HOUR, hourPx: 22 },
    three: { label: "3d", span: 3 * DAY, step: 6 * HOUR, hourPx: 8 },
    week: { label: "7d", span: 7 * DAY, step: DAY, hourPx: 4.2 },
};

/** How far into the past a run's bar takes the pointer: a run that just began has a bar a pin's width wide. */
const REACH = 24;

/** How much of the timeline is the past: where work started, and what just went out. */
const PAST = 0.14;

const waiting = (row) => row.run?.approvals > 0 || Boolean(row.run?.card);

/** The filters count sessions. A session can be active and waiting, or have several schedules. */
const FILTERS = [
    { key: "all", label: "All", keep: () => true },
    { key: "running", label: "Running", keep: (row) => row.work === "working" },
    { key: "scheduled", label: "Scheduled", keep: (row) => row.schedules.length > 0 },
    { key: "approval", label: "Needs approval", keep: waiting },
    { key: "held", label: "Held", keep: (row) => row.schedules.some((each) => each.held) },
    {
        key: "paused",
        label: "Paused",
        keep: (row) => row.schedules.some((each) => each.paused !== null),
    },
];

/** Rows as the board lists them: what waits for a person, then what works, then what is planned first. */
const next = (row) => row.schedules.find((each) => each.paused === null)?.next ?? Infinity;
const sorted = (rows) =>
    [...rows].sort(
        (a, b) =>
            (b.run?.approvals ?? 0) - (a.run?.approvals ?? 0) ||
            Number(Boolean(b.run?.card)) - Number(Boolean(a.run?.card)) ||
            Number(b.run?.busy ?? false) - Number(a.run?.busy ?? false) ||
            Number((b.run?.tasks.length ?? 0) > 0) - Number((a.run?.tasks.length ?? 0) > 0) ||
            next(a) - next(b) ||
            a.id - b.id,
    );

export function createRunning(pocket) {
    const { html, Icon, Slide, Spinner, useBack, useEffect, useLayoutEffect, useMemo } = pocket;
    const { usePresence, useRef, useSlide, useState } = pocket;
    /** The timeline's width when it last showed: 0 until it has been measured once. */
    let lastWidth = 0;

    function RunningBoard({ model, actions, parts }) {
        const { phone, steer, asking } = model;
        const [filter, setFilter] = useState("all");
        const [query, setQuery] = useState("");
        const [range, setRange] = useState("day");
        const [selected, setSelected] = useState(null);
        const [row, setRow] = useState(null);
        const [, tick] = useState(0);
        const body = useRef(null);

        // Elapsed times and countdowns tick between the board's own updates.
        useEffect(() => {
            const timer = setInterval(() => tick((n) => n + 1), 1000);

            return () => clearInterval(timer);
        }, []);

        // Esc puts the selected schedule away first: the app's frame, which closes the board, hears it later, on `window`.
        useEffect(() => {
            const keys = (event) => {
                if (!event.defaultPrevented && active.current && event.key === "Escape") {
                    event.preventDefault();
                    setSelected(null);
                }
            };

            document.addEventListener("keydown", keys);

            return () => document.removeEventListener("keydown", keys);
        }, []);

        // The server's clock, moved on by how long ago it answered: what the timeline and countdowns count from.
        const { loaded, error, answeredAt } = model;
        const stale = loaded && (error !== null || Date.now() - answeredAt > STALE_MS);
        const now = (stale ? answeredAt : Date.now()) + model.offset;
        const staleWords = loaded
            ? stale &&
              `Not updated since ${clock(answeredAt, HERE, answeredAt, { day: "never" })}` +
                  `${error ? `: ${error}` : ""}. Its times stop there.`
            : model.problem;
        const rows = useMemo(() => sorted(model.rows), [model.rows]);

        const needle = query.trim().toLowerCase();
        const matches = (each) =>
            needle === "" ||
            [
                each.title,
                each.step?.text,
                each.question,
                each.run?.call?.subject,
                each.run?.card,
                ...each.schedules.map((s) => s.text),
                ...(each.run?.tasks ?? []).map((t) => `${t.label} ${t.agent ?? ""}`),
            ]
                .join(" ")
                .toLowerCase()
                .includes(needle);
        const shown = team(
            rows.filter(FILTERS.find((each) => each.key === filter).keep).filter(matches),
        );
        const { schedules } = model;
        const chosen = schedules.find((each) => each.key === selected) ?? null;
        const active = useRef(false);

        active.current = model.active && chosen !== null;
        const [barChosen, barLeaving] = usePresence(phone ? chosen : null, 180);
        const [detail, detailLeaving] = usePresence(phone ? null : chosen, 160);
        // Remember hidden and filtered rows too, or their arrival replays when they return.
        const seenRows = useRef(null);
        const arrival = useRef(null);

        if (loaded) {
            if (seenRows.current === null) {
                seenRows.current = new Set(rows.map((each) => each.id));
                arrival.current = { rows, filter, needle, ids: NO_IDS };
            } else if (arrival.current.filter !== filter || arrival.current.needle !== needle) {
                for (const each of rows) {
                    seenRows.current.add(each.id);
                }

                arrival.current = { rows, filter, needle, ids: NO_IDS };
            } else if (arrival.current.rows !== rows) {
                let ids = NO_IDS;
                const announce = filter === "all" && needle === "" && !document.hidden;

                for (const each of rows) {
                    if (!seenRows.current.has(each.id)) {
                        seenRows.current.add(each.id);

                        if (announce) {
                            if (ids === NO_IDS) {
                                ids = new Set();
                            }

                            ids.add(each.id);
                        }
                    }
                }

                arrival.current = { rows, filter, needle, ids };
            }
        }

        useEffect(() => {
            const onVisibility = () => {
                if (document.hidden && arrival.current && arrival.current.ids.size > 0) {
                    arrival.current = { ...arrival.current, ids: NO_IDS };
                }
            };

            document.addEventListener("visibilitychange", onVisibility);

            return () => document.removeEventListener("visibilitychange", onVisibility);
        }, []);

        useBack(chosen !== null, () => setSelected(null));
        const colors = new Map(rows.map((each) => [each.id, each.color]));
        const colorOf = (id) => colors.get(id);

        const pick = (schedule) => {
            const next = selected === schedule.key ? null : schedule.key;

            setSelected(next);
            setRow(next === null ? null : schedule.session);

            if (next !== null && !phone) {
                // A narrow board stacks the details over the rows, even beside a wide sidebar.
                requestAnimationFrame(() =>
                    body.current
                        ?.querySelector(
                            body.current.clientWidth < 1024
                                ? '[data-part="running-schedule"]'
                                : `[data-row="${schedule.session}"]`,
                        )
                        ?.scrollIntoView({
                            block: "nearest",
                            behavior:
                                document.documentElement.dataset.motion === "reduced"
                                    ? "instant"
                                    : "smooth",
                        }),
                );
            }
        };

        const detailOf = (schedule) =>
            html`<${Detail}
                schedule=${schedule}
                now=${now}
                steer=${steer}
                asking=${asking?.schedule === schedule.key ? parts.Question : null}
                onClose=${() => setSelected(null)}
                actions=${actions}
            />`;
        const { summary: work, tasks } = model;
        const BoardRow = pocket.usePoint(point);
        const rowParts = useMemo(() => Object.freeze({ ...parts }), [parts]);
        const visible = new Map(shown.map((each) => [each.id, each]));
        const upcoming = schedules.filter((each) => visible.has(each.session));
        const next = upcoming.find((each) => !each.held && each.paused === null);
        const waits = model.rows.filter((each) => visible.has(each.id));
        const needs = [
            ...waits
                .filter(({ run }) => run?.approvals > 0)
                .map(({ id, title, run, request, question }) => ({
                    key: `a${id}:${run.call?.since}`,
                    session: id,
                    title: run.call?.agent ? `${run.call.agent} · ${title}` : title,
                    status: request,
                    what: !run.call
                        ? `${run.approvals} waiting`
                        : run.call.tool === "ask"
                          ? question || run.call.subject
                          : `${run.call.tool}: ${run.call.subject}`,
                    more: run.approvals - 1,
                    open: (event) => actions.review(id, event),
                })),
            // A card Pi waits on needs a person too: it opens where the card is.
            ...waits
                .filter(({ run }) => run?.card)
                .map(({ id, title, run }) => ({
                    key: `c${id}`,
                    session: id,
                    title,
                    status: "Waiting",
                    what: run.card,
                    open: () => actions.card(id),
                })),
            ...upcoming
                .filter((each) => each.held)
                .map((each) => ({
                    key: `h${each.key}`,
                    session: each.session,
                    title: each.sessionTitle,
                    status: "Held",
                    what: each.held,
                    open: () => pick(each),
                })),
        ];

        return html`
            <header class="board-head">
                <div class="board-title">
                    <h2>Running now</h2>
                    <div class="board-sub">
                        ${
                            loaded
                                ? html`
                                      ${work || "Nothing at work"}
                                      ${
                                          tasks > 0 &&
                                          html`${" · "}<b>${tasks}</b>${tasks === 1 ? " task" : " tasks"}`
                                      }
                                      ${
                                          schedules.length > 0 &&
                                          html`${" · "}<b>${schedules.length}</b>
                                              ${schedules.length === 1 ? " schedule" : " schedules"}`
                                      }
                                  `
                                : model.problem
                                  ? "Not loaded"
                                  : "Looking"
                        }
                    </div>
                </div>
                ${!phone && html`<${Search} query=${query} setQuery=${setQuery} />`}
                <button
                    class="icon-button"
                    title="Back to the conversation (Esc)"
                    aria-label="Close"
                    onClick=${actions.close}
                >
                    <${Icon} name="close" />
                </button>
            </header>
            ${
                staleWords &&
                html`<div class="rb-stale" role="status">
                    <${Icon} name="clock" size=${15} />
                    <span>${staleWords}</span>
                    <button class="button" onClick=${actions.refresh}>Retry</button>
                </div>`
            }
            ${
                phone &&
                html`<div class="board-search-row">
                    <${Search} query=${query} setQuery=${setQuery} />
                </div>`
            }
            <div class=${`rb-scroll ${barChosen && phone ? "with-bar" : ""}`} ref=${body}>
                ${
                    !loaded
                        ? !model.problem &&
                          html`<div class="board-empty"><${Spinner} /> Looking…</div>`
                        : html`
                              ${
                                  rows.length > 0 &&
                                  html`<div
                                      class="board-legend rb-filters"
                                      role="group"
                                      aria-label="Filter sessions"
                                  >
                                      ${FILTERS.map((each) => {
                                          const count = rows.filter(each.keep).length;
                                          const active = filter === each.key;

                                          return html`<button
                                              class=${`board-filter ${active ? "on" : ""}`}
                                              data-zero=${count === 0 && !active ? "true" : undefined}
                                              aria-pressed=${active}
                                              onClick=${() => setFilter(active ? "all" : each.key)}
                                          >
                                              ${each.label}
                                              <span class="board-filter-count">${count}</span>
                                          </button>`;
                                      })}
                                  </div>`
                              }
                              <${Timeline}
                                  rows=${shown}
                                  range=${range}
                                  setRange=${setRange}
                                  now=${now}
                                  selected=${selected}
                                  row=${row}
                                  phone=${phone}
                                  next=${next}
                                  colorOf=${colorOf}
                                  onPick=${pick}
                                  onRow=${(id) => {
                                      setRow(row === id ? null : id);
                                      setSelected(null);
                                  }}
                              />
                              ${
                                  rows.length === 0
                                      ? html`<div class="board-empty rb-none board-empty-hero">
                                            <span class="board-empty-mark" aria-hidden="true">
                                                <${Icon} name="pulse" size=${20} />
                                            </span>
                                            <strong>All quiet</strong>
                                            <span>Nothing runs, and nothing is scheduled.</span>
                                        </div>`
                                      : html`<div class="rb-body">
                                            <aside class="rb-side">
                                                ${
                                                    detail &&
                                                    html`<div
                                                        class=${`inline-collapse ${detailLeaving ? "leaving" : ""} rb-detail-collapse`}
                                                        data-state=${detailLeaving ? "closing" : "open"}
                                                        inert=${detailLeaving || undefined}
                                                        aria-hidden=${detailLeaving ? "true" : undefined}
                                                    >
                                                        <div class="inline-collapse-clip">
                                                            <div
                                                                class="rb-panel"
                                                                data-part="running-schedule"
                                                            >
                                                                ${detailOf(detail)}
                                                            </div>
                                                        </div>
                                                    </div>`
                                                }
                                                <${Needs} needs=${needs} colorOf=${colorOf} />
                                                ${
                                                    !phone &&
                                                    html`<${NextUp}
                                                        schedules=${upcoming}
                                                        now=${now}
                                                        colorOf=${colorOf}
                                                        onPick=${pick}
                                                    />`
                                                }
                                            </aside>
                                            <div
                                                class="rb-matrix"
                                                role="table"
                                                aria-label="Sessions"
                                            >
                                                <div class="rb-thead" role="row">
                                                    <div role="columnheader">Session</div>
                                                    <div role="columnheader">Status</div>
                                                    <div role="columnheader">Now & schedule</div>
                                                </div>
                                                ${
                                                    shown.length === 0
                                                        ? html`<div class="board-empty rb-none">
                                                              Nothing matches.
                                                          </div>`
                                                        : shown.map(
                                                              (each) =>
                                                                  html`<${BoardRow}
                                                                      key=${each.id}
                                                                      row=${each}
                                                                      depth=${each.depth}
                                                                      team=${each.team}
                                                                      fresh=${Boolean(arrival.current?.ids.has(each.id))}
                                                                      lit=${row === each.id}
                                                                      selected=${selected}
                                                                      now=${now}
                                                                      steer=${steer}
                                                                      phone=${phone}
                                                                      asking=${
                                                                          asking?.session ===
                                                                              each.id &&
                                                                          asking.kind !== "schedule"
                                                                              ? asking
                                                                              : null
                                                                      }
                                                                      actions=${actions}
                                                                      onPick=${pick}
                                                                      parts=${rowParts}
                                                                  />`,
                                                          )
                                                }
                                            </div>
                                        </div>`
                              }
                          `
                }
            </div>
            ${
                phone &&
                barChosen &&
                html`<div
                    class=${`board-bar rb-bar ${barLeaving ? "leaving" : ""}`}
                    data-part="running-schedule"
                    data-state=${barLeaving ? "closing" : "open"}
                    inert=${barLeaving || undefined}
                    aria-hidden=${barLeaving ? "true" : undefined}
                >
                    ${detailOf(barChosen)}
                </div>`
            }
        `;
    }

    function Search({ query, setQuery }) {
        return html`<label class=${`board-search ${query ? "filled" : ""}`}>
            <${Icon} name="search" size=${14} />
            <input
                placeholder="Find a session, task, or schedule"
                value=${query}
                onInput=${(event) => setQuery(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Escape" && query !== "") {
                        event.preventDefault();
                        setQuery("");
                    }
                }}
            />
        </label>`;
    }

    /**
     * One lane per session: its scheduled messages as pins at their times (a diamond for a repeat, a ring for one that
     * goes out once, amber while held), how long it has been at work as a bar up to now, and a line at now.
     */
    function Timeline({
        rows,
        range,
        setRange,
        now,
        selected,
        row,
        phone,
        next,
        colorOf,
        onPick,
        onRow,
    }) {
        const scroller = useRef(null);
        const rangeRef = useRef(null);
        // The width it had when last shown: the first draw uses it rather than measuring, which would make the browser lay
        // the whole board out at once, then draw it again. The observer says when it differs, after the browser's layout.
        const [width, setWidth] = useState(lastWidth);
        const [tip, setTip] = useState(null);
        const [expanded, setExpanded] = useState(() => rows.length <= 4 && !!next);
        const [gridMounted, gridLeaving] = usePresence(expanded ? true : null, 200);
        const rangeSlide = useSlide(rangeRef, "button.on", "x", `${range}:${expanded}`);
        const r = RANGES[range];

        useEffect(() => {
            const box = scroller.current;

            if (!box) {
                return;
            }

            const watch = new ResizeObserver(([entry]) => {
                const nextWidth = Math.round(entry.contentRect.width);

                if (nextWidth > 0) {
                    lastWidth = nextWidth;
                    setWidth(lastWidth);
                }
            });

            watch.observe(box);

            return () => watch.disconnect();
        }, [Boolean(gridMounted)]);

        const full = Math.max(width, Math.round((r.span / HOUR) * r.hourPx * (phone ? 1.6 : 1)));
        const t0 = now - r.span * PAST;
        const t1 = t0 + r.span;
        const x = (t) => ((t - t0) / r.span) * full;

        // Scrolled so that now shows, a little in from the left, when the range changes or the board opens.
        useLayoutEffect(() => {
            const box = scroller.current;

            if (box && width > 0 && expanded) {
                box.scrollLeft = Math.max(0, x(now) - width * PAST);
            }
        }, [range, width > 0, expanded]);

        const ticks = [];

        for (let t = Math.ceil(t0 / r.step) * r.step; t < t1; t += r.step) {
            const local = new Date(t);
            const midnight = local.getHours() === 0 && local.getMinutes() === 0;

            if (!midnight && Math.abs(x(t) - x(now)) < 46) {
                continue;
            }

            ticks.push({
                at: t,
                day: midnight,
                label:
                    midnight || range === "week"
                        ? formatter(undefined, {
                              weekday: "short",
                              ...(range === "week" ? { day: "numeric" } : {}),
                          }).format(local)
                        : clock(t, HERE, t, { day: "never" }),
            });
        }

        const lanes = (gridMounted ? rows : []).map((each) => {
            const marks = [];
            const run = each.run;

            if (run && run.tasks.length > 0) {
                const { sent } = run;
                // A busy session's run began with its last message: that time outlasts a server restart, which the tasks'
                // own first-seen times do not.
                const start = Math.min(
                    ...run.tasks.map((task) => task.since ?? now),
                    run.busy && sent?.at ? sent.at : now,
                );
                const from = Math.max(0, x(start));

                const show = (event) => {
                    const box = event.currentTarget.getBoundingClientRect();
                    const who = sent?.by ? `${sent.by} · ` : "";
                    const when = sent?.at ? `sent ${relative(sent.at, now)} · ` : "";

                    setTip({
                        text: sent?.text ?? "No message found",
                        when: `${who}${when}at work for ${elapsed(now - start)}`,
                        x: Math.min(
                            box.right - 20,
                            Math.max(box.left, (event.clientX ?? box.left) - 20),
                        ),
                        y: box.bottom,
                        long: true,
                    });
                };

                // The bar is thin; a lane-tall area over it takes the pointer, and a tap on a phone, where nothing hovers.
                marks.push(
                    html`<button
                        key="run"
                        class="rb-runhit"
                        style=${`left:${Math.max(0, from - REACH)}px;width:${x(now) - Math.max(0, from - REACH)}px;--bar-from:${from - Math.max(0, from - REACH)}px`}
                        aria-label=${`At work for ${elapsed(now - start)}${sent ? `. Last message: ${sent.text}` : ""}`}
                        onPointerEnter=${(event) => event.pointerType === "mouse" && show(event)}
                        onPointerLeave=${(event) => event.pointerType === "mouse" && setTip(null)}
                        onClick=${(event) => (tip?.long ? setTip(null) : show(event))}
                    >
                        <span
                            class=${`rb-runbar ${run.tasks.some((task) => task.status === "running") ? "busy" : ""} ${run.approvals > 0 || run.card ? "waiting" : ""}`}
                        ></span>
                    </button>`,
                );
            }

            // A label for a lane's first pin, where there is room for it before the next.
            const all = each.schedules
                .flatMap((schedule) => schedule.upcoming.filter((t) => t <= t1).map(x))
                .sort((a, b) => a - b);

            // A label starts 12px after its pin, at about 6.5px a character, padded.
            const room = (at, text) => {
                const end = 12 + text.length * 6.5 + 6 + 10;

                return all.every((other) => other <= at || other - at > end);
            };

            let labelled = phone;

            for (const schedule of each.schedules) {
                // The server lists a repeat's next `LISTED` times at most: past the last one, a dashed line says it goes on.
                const last = schedule.upcoming[schedule.upcoming.length - 1];

                if (schedule.repeat && schedule.upcoming.length >= LISTED && last < t1) {
                    marks.push(
                        html`<span
                            key=${`${schedule.id}-tail`}
                            class=${`rb-pin-tail ${schedule.held ? "held" : ""}`}
                            style=${`left:${x(last)}px;width:${Math.max(0, full - x(last))}px`}
                            title=${`Goes on ${schedule.repeat}`}
                        ></span>`,
                    );
                }

                schedule.upcoming
                    .filter((t) => t <= t1)
                    .forEach((t, i) => {
                        const left = x(t);
                        const label = `${clock(t, schedule.zone, now)}${zoneName(schedule.zone, t) ? ` ${zoneName(schedule.zone, t)}` : ""}`;

                        marks.push(
                            html`<button
                                key=${`${schedule.id}-${t}`}
                                class=${`rb-pin ${schedule.repeat ? "repeat" : ""} ${i > 0 ? "later" : ""} ${schedule.held ? "held" : ""} ${selected === schedule.key ? "on" : ""}`}
                                style=${`left:${left}px`}
                                aria-label=${`${schedule.text}, ${label}`}
                                tabindex=${i > 0 ? -1 : 0}
                                onClick=${() => onPick(schedule)}
                                onPointerEnter=${(event) => {
                                    const box = event.currentTarget.getBoundingClientRect();

                                    setTip({
                                        text: schedule.text,
                                        when: `${label} · ${relative(t, now)}${schedule.held ? " · held" : ""}`,
                                        x: box.left,
                                        y: box.bottom,
                                    });
                                }}
                                onPointerLeave=${() => setTip(null)}
                            ></button>`,
                        );

                        const text = clock(t, HERE, now);

                        if (
                            !labelled &&
                            left < full - 60 &&
                            Math.abs(left - x(now)) > 24 &&
                            room(left, text)
                        ) {
                            marks.push(
                                html`<span
                                    key=${`${schedule.id}-label`}
                                    class="rb-pin-label"
                                    style=${`left:${left}px`}
                                >
                                    ${text}
                                </span>`,
                            );
                            labelled = true;
                        }
                    });
            }

            return { id: each.id, title: each.title, marks };
        });

        const legend = html`<span class="rb-legend" aria-hidden="true">
            <span><i class="rb-pin once"></i>once</span>
            <span><i class="rb-pin repeat"></i>repeats</span>
            <span><i class="rb-pin held"></i>held</span>
            <span><i class="rb-runbar busy"></i>at work</span>
            <span><i class="rb-runbar waiting"></i>waits for you</span>
        </span>`;

        return html`<section
            class=${`rb-timeline ${expanded ? "" : "folded"}`}
            hidden=${rows.length === 0}
            data-part="running-timeline"
            aria-label="Schedule timeline"
        >
            <div class="rb-tl-head">
                <button
                    class="rb-disclosure"
                    aria-expanded=${expanded}
                    onClick=${() => {
                        setExpanded(!expanded);
                        setTip(null);
                    }}
                >
                    <${Icon} name="chevron" size=${14} />
                    <span>${next ? "Coming up" : "Timeline"}</span>
                    <span class="rb-tl-next" title=${next?.text}>
                        ${next ? `${relative(next.next, now)} · ${next.text}` : "No upcoming runs"}
                    </span>
                </button>
                ${!phone && expanded && legend}
                ${
                    expanded &&
                    html`<div
                        class="segmented rb-range has-slide"
                        role="group"
                        aria-label="Range"
                        ref=${rangeRef}
                    >
                        <${Slide} box=${rangeSlide} axis="x" />
                        ${Object.entries(RANGES).map(
                            ([key, each]) =>
                                html`<button
                                    class=${range === key ? "on" : ""}
                                    aria-pressed=${range === key}
                                    onClick=${() => setRange(key)}
                                >
                                    ${each.label}
                                </button>`,
                        )}
                    </div>`
                }
            </div>
            ${
                gridMounted &&
                html`<div
                    class=${`inline-collapse ${gridLeaving ? "leaving" : ""}`}
                    inert=${gridLeaving || undefined}
                    aria-hidden=${gridLeaving ? "true" : undefined}
                >
                    <div class="inline-collapse-clip">
                        <div class="rb-tl-grid">
                            <div class="rb-tl-labels">
                                <div class="rb-axis"></div>
                                ${lanes.map(
                                    (lane) =>
                                        html`<button
                                            key=${lane.id}
                                            class=${`rb-lane-label ${row === lane.id ? "on" : ""}`}
                                            title=${lane.title}
                                            onClick=${() => onRow(lane.id)}
                                        >
                                            <span
                                                class="folder-mark"
                                                style=${`--folder:${colorOf(lane.id)}`}
                                            ></span>
                                            <span class="rb-ellipsis">${lane.title}</span>
                                        </button>`,
                                )}
                            </div>
                            <div
                                class="rb-tl-scroll"
                                ref=${scroller}
                                onScroll=${() => setTip(null)}
                            >
                                <div class="rb-tl-track" style=${`width:${full}px`}>
                                    <div class="rb-axis">
                                        ${ticks.map(
                                            (each) =>
                                                html`<span
                                                    key=${each.at}
                                                    class=${`rb-tick ${each.day ? "day" : ""}`}
                                                    style=${`left:${x(each.at)}px`}
                                                >
                                                    ${each.label}
                                                </span>`,
                                        )}
                                    </div>
                                    ${ticks.map(
                                        (each) =>
                                            html`<span
                                                key=${`g${each.at}`}
                                                class=${`rb-gridline ${each.day ? "day" : ""}`}
                                                style=${`left:${x(each.at)}px`}
                                            ></span>`,
                                    )}
                                    <div class="rb-past" style=${`width:${x(now)}px`}></div>
                                    ${lanes.map(
                                        (lane) =>
                                            html`<div
                                                key=${lane.id}
                                                class=${`rb-lane ${row === lane.id ? "on" : ""}`}
                                            >
                                                ${phone && html`<span class="rb-lane-name">${lane.title}</span>`}
                                                ${lane.marks}
                                            </div>`,
                                    )}
                                    <div class="rb-now" style=${`left:${x(now)}px`}>
                                        <span> ${clock(now, HERE, now, { day: "never" })} </span>
                                    </div>
                                    ${
                                        lanes.length === 0 &&
                                        html`<div class="rb-tl-empty">Nothing to show here.</div>`
                                    }
                                </div>
                            </div>
                        </div>
                        ${phone && legend}
                    </div>
                </div>`
            }
            ${
                tip &&
                html`<div
                    class=${`rb-tip ${tip.long ? "long" : ""}`}
                    role="tooltip"
                    style=${`left:${Math.min(innerWidth - (tip.long ? 370 : 270), Math.max(8, tip.x - 20))}px;top:${tip.y + 8}px`}
                >
                    <b>${tip.text}</b>${tip.when}
                </div>`
            }
        </section>`;
    }

    /** How many of a session's tasks a phone's card shows before "more". */
    const FOLDED = 5;

    /**
     * A lead's workers under it, in the order the board gave, when the lead is on the board too: each a level deeper, and the
     * lead counting those it shows. A team stands where its first member would, so an idle lead comes up with its workers.
     */
    function team(rows) {
        const byId = new Map(rows.map((each) => [each.id, each]));
        const shown = new Set(byId.keys());
        const kids = new Map();

        for (const each of rows) {
            const { lead } = each;

            if (lead !== null && lead !== each.id && shown.has(lead)) {
                kids.set(lead, [...(kids.get(lead) ?? []), each]);
            }
        }

        const placed = new Set();
        const out = [];

        const place = (each, depth) => {
            if (placed.has(each.id)) {
                return;
            }

            placed.add(each.id);
            out.push({ ...each, depth, team: kids.get(each.id)?.length ?? 0 });

            for (const kid of kids.get(each.id) ?? []) {
                place(kid, depth + 1);
            }
        };

        // The lead at the top of each row's team: it is placed with all of its own.
        const top = (each) => {
            const seen = new Set();
            let at = each;

            while (shown.has(at.lead) && !seen.has(at.id)) {
                seen.add(at.id);
                at = byId.get(at.lead);
            }

            return at;
        };

        for (const each of rows) {
            place(top(each), 0);
        }

        // A loop of leads, which the list should never hold, still shows every row.
        for (const each of rows) {
            place(each, 0);
        }

        return out;
    }

    function Row({
        row,
        depth = 0,
        team = 0,
        fresh = false,
        lit,
        selected,
        now,
        steer,
        phone,
        asking,
        actions,
        onPick,
        parts,
    }) {
        const run = row.run;
        const [unfolded, setUnfolded] = useState(false);
        const tasks = run?.tasks ?? [];
        const shownTasks =
            phone && !unfolded && tasks.length > FOLDED + 1 ? tasks.slice(0, FOLDED) : tasks;
        const held = row.schedules.some((each) => each.held);
        const requests = (run?.approvals ?? 0) + (run?.card ? 1 : 0);
        const stalled = tasks.some((task) => task.stalled);
        const working = tasks.some((task) => task.status === "running");
        const scheduled = row.schedules.some((each) => each.paused === null);
        const asks = (kind, id) => asking?.kind === kind && asking.task === id && !asking.closing;
        const eta = row.step ? stepEta(row.step.eta, now) : null;

        return html`<div
            class=${`rb-row ${lit ? "on" : ""} ${depth > 0 ? "rb-kid" : ""} ${fresh ? "rb-row-enter" : ""}`}
            role="row"
            data-row=${row.id}
            style=${depth > 0 ? `--rb-depth:${Math.min(depth, 3)}` : undefined}
        >
            <div class="rb-who" role="cell">
                <button
                    class="rb-who-title"
                    onClick=${() => actions.open(row.id)}
                    title=${row.title}
                >
                    <span class="folder-mark" style=${`--folder:${row.color}`}></span>
                    <span class="rb-ellipsis">${row.title}</span>
                    ${row.path && html`<span class="rb-who-path" title=${row.fullPath}>${row.path}</span>`}
                </button>
                ${
                    team > 0 &&
                    html`<span class="rb-lead" title="Linked sessions started by this session">
                        <${Icon} name="fork" size=${11} />
                        <span>leads ${team}</span>
                    </span>`
                }
            </div>
            <div class="rb-who-meta" role="cell">
                ${
                    requests > 0 &&
                    html`<span class="rb-wait">
                        ${requests > 1 ? `${requests} waiting` : row.request}
                    </span>`
                }
                ${held && html`<span class="rb-wait">Held</span>`}
                ${stalled && html`<span class="rb-wait">Stalled</span>`}
                ${
                    run &&
                    requests === 0 &&
                    !stalled &&
                    html`<span>${working ? "Working" : "Pending"}</span>`
                }
                ${
                    run?.busy &&
                    run.runAt !== null &&
                    html`<span class="rb-duration">Run ${elapsed(now - run.runAt)}</span>`
                }
                ${
                    !run &&
                    !held &&
                    html`<span>
                        ${
                            row.work === "working" && team > 0
                                ? "Workers working"
                                : row.work === "waiting"
                                  ? "Waiting"
                                  : scheduled
                                    ? "Scheduled"
                                    : row.schedules.length
                                      ? "Paused"
                                      : "Idle"
                        }
                    </span>`
                }
                ${
                    steer &&
                    run?.busy &&
                    (parts[`stop:${row.id}`]
                        ? html`<${parts[`stop:${row.id}`]} />`
                        : html`<button
                              class="rb-stop"
                              title="Stop the run"
                              aria-label=${`Stop the run in ${row.title}`}
                              aria-expanded=${asks("run", null)}
                              onClick=${() => actions.stop(row.id)}
                          >
                              <${Icon} name="stop" size=${14} />
                              <span>Stop</span>
                          </button>`)
                }
            </div>
            <div class="rb-cell" role="cell">
                ${
                    row.step &&
                    html`<div class="rb-step" title=${row.step.text}>
                        <span class="rb-step-badge" aria-hidden="true">Step</span>
                        <span class="rb-step-text">${row.step.text}</span>
                        ${
                            eta &&
                            html`<span class=${`rb-step-eta ${eta.over ? "over" : ""}`}>
                                ${eta.text}
                            </span>`
                        }
                    </div>`
                }
                ${
                    run && run.tasks.length > 0
                        ? html`${shownTasks.map((task) => {
                              const label = task.label;
                              const stoppable = steer && task.stoppable;

                              return html`<div class="rb-task" key=${task.id} title=${label}>
                                      ${
                                          task.status === "running"
                                              ? html`<${Spinner} hidden=${true} />`
                                              : html`<span class="rb-dot" aria-hidden="true"
                                                    >·</span
                                                >`
                                      }
                                      ${
                                          task.log
                                              ? html`<button
                                                    class="rb-task-label rb-log"
                                                    onClick=${() => actions.log(row.id, task.id)}
                                                >
                                                    View log: ${task.log}
                                                </button>`
                                              : html`<span class="rb-task-label">
                                                    ${
                                                        task.agent &&
                                                        html`<button
                                                                class="rb-agent"
                                                                title=${`Open ${task.agent}`}
                                                                onClick=${() => actions.open(task.conversationId)}
                                                            >
                                                                ${task.agent}</button
                                                            >${" "}`
                                                    }${label}
                                                </span>`
                                      }
                                      ${task.heavy && html`<span class="rb-heavy">heavy</span>`}
                                      <span
                                          class=${`rb-status ${task.stalled ? "warn" : ""} ${task.status === "queued" ? "in-queue" : task.status}`}
                                          title=${
                                              task.stalled
                                                  ? `No progress since ${clock(task.stalled, HERE, now)}`
                                                  : undefined
                                          }
                                      >
                                          ${task.stalled ? "stalled" : task.status}
                                      </span>
                                      <span class="rb-elapsed">
                                          ${task.since ? elapsed(now - task.since) : ""}
                                      </span>
                                      ${
                                          stoppable
                                              ? html`<button
                                                    class="rb-x"
                                                    title="Stop"
                                                    aria-label=${`Stop ${task.agent ?? task.label}`}
                                                    aria-expanded=${asks("task", task.id)}
                                                    onClick=${() => actions.stopTask(row.id, task.id)}
                                                >
                                                    <${Icon} name="stop" size=${16} />
                                                </button>`
                                              : html`<span class="rb-x-space"></span>`
                                      }
                                  </div>
                                  ${
                                      task.status === "queued" &&
                                      html`<div class="rb-task-note" key=${`${task.id}-note`}>
                                          ${
                                              task.waitsFor
                                                  ? `Waiting on “${task.waitsFor}”.`
                                                  : "Waiting on another heavy job."
                                          }
                                      </div>`
                                  }`;
                          })}
                          ${
                              shownTasks.length < tasks.length &&
                              html`<button class="rb-more" onClick=${() => setUnfolded(true)}>
                                  +${tasks.length - shownTasks.length} more
                              </button>`
                          }
                          ${
                              (run.model || run.spent > 0) &&
                              html`<div class="rb-foot">
                                  ${run.model && html`<span>${run.model}</span>`}
                                  ${run.spent > 0 && html`<span>${dollars(run.spent)} spent</span>`}
                              </div>`
                          }`
                        : null
                }
                ${
                    row.schedules.length > 0
                        ? row.schedules.map(
                              (schedule) =>
                                  html`<button
                                      key=${schedule.id}
                                      class=${`rb-sched ${schedule.held ? "held" : ""} ${schedule.paused !== null ? "paused" : ""} ${selected === schedule.key ? "on" : ""}`}
                                      onClick=${() => onPick(schedule)}
                                  >
                                      <span class="rb-sched-text">${schedule.text}</span>
                                      <span class="rb-sched-time" title=${schedule.zone}>
                                          ${
                                              schedule.paused !== null
                                                  ? "Paused"
                                                  : schedule.held
                                                    ? "Held"
                                                    : `${clock(schedule.next, schedule.zone, now)}${zoneName(schedule.zone, schedule.next) ? ` ${zoneName(schedule.zone, schedule.next)}` : ""}`
                                          }
                                      </span>
                                      <span class="rb-sched-rule rb-ellipsis">
                                          ${schedule.repeat ? `↻ ${schedule.repeat}` : "once"}
                                      </span>
                                      <span class="rb-sched-rel">
                                          ${
                                              schedule.paused === null
                                                  ? `${relative(schedule.next, now)}${schedule.repeat ? ` · ${schedule.runs}×` : ""}${schedule.skipped > 0 ? ` · skipped ${schedule.skipped}×` : ""}`
                                                  : ""
                                          }
                                      </span>
                                  </button>`,
                          )
                        : null
                }
            </div>
            ${
                asking &&
                html`<div class="rb-confirm" key=${`${asking.kind}:${asking.task}`}>
                    <${parts.Question} />
                </div>`
            }
        </div>`;
    }

    function Detail({ schedule, now, steer, asking: Question, actions, onClose }) {
        const zone = zoneName(schedule.zone, schedule.next);

        return html`<div class="rb-detail" key=${schedule.key}>
            <div class="rb-detail-head">
                <span class="folder-mark" style=${`--folder:${schedule.color}`}></span>
                <button
                    class="rb-detail-title rb-ellipsis"
                    onClick=${() => actions.open(schedule.session)}
                >
                    ${schedule.sessionTitle}
                </button>
                <button class="icon-button" aria-label="Close details" onClick=${onClose}>
                    <${Icon} name="close" size=${16} />
                </button>
            </div>
            ${
                schedule.paused !== null &&
                html`<div class="rb-held rb-paused">
                    ${`Paused at ${clock(schedule.paused, schedule.zone, now, { day: "always" })}.`}
                </div>`
            }
            ${
                schedule.held &&
                html`<div class="rb-held">
                    Held: ${schedule.held}. Cancels at run time unless resolved.
                </div>`
            }
            <div class="rb-detail-body">
                <pre class="rb-message">${schedule.text}</pre>
                <dl class="rb-facts">
                    <dt>${schedule.repeat ? "Repeats" : "Goes out"}</dt>
                    <dd>${schedule.repeat ?? "once"}</dd>
                    <dt>Next</dt>
                    <dd>
                        ${
                            schedule.paused !== null
                                ? "paused"
                                : html`${clock(schedule.next, schedule.zone, now, { day: "always" })}
                                  ${zone && ` ${zone}`} ${" · "} ${relative(schedule.next, now)}`
                        }
                    </dd>
                    <dt>Zone</dt>
                    <dd>${schedule.zone}</dd>
                    <dt>Set by</dt>
                    <dd>${schedule.by}</dd>
                    <dt>Set up</dt>
                    <dd>${relative(schedule.createdAt, now)}</dd>
                    ${
                        schedule.repeat &&
                        html`<dt>Went out</dt>
                            <dd>${schedule.runs} ${schedule.runs === 1 ? "time" : "times"}</dd>`
                    }
                    <dt>Id</dt>
                    <dd class="mono">${schedule.id}</dd>
                </dl>
                ${
                    schedule.upcoming.length > 1 &&
                    html`<div class="rb-sub">Coming up</div>
                        <div class="rb-upcoming">
                            ${schedule.upcoming
                                .slice(0, 5)
                                .map(
                                    (t) =>
                                        html`<span key=${t}>
                                            ${clock(t, schedule.zone, now, { day: "always" })}
                                            ${zone && ` ${zone}`}
                                        </span>`,
                                )}
                        </div>`
                }
            </div>
            <div class="rb-actions">
                ${
                    !Question &&
                    html`<button class="button" onClick=${() => actions.open(schedule.session)}>
                            Open session
                        </button>
                        ${
                            steer &&
                            html`<button
                                    class="button"
                                    onClick=${() => actions.pause(schedule.key)}
                                >
                                    ${schedule.paused === null ? "Pause" : "Resume"}
                                </button>
                                <button
                                    class="button danger"
                                    onClick=${() => actions.remove(schedule.key)}
                                >
                                    Delete
                                </button>`
                        }`
                }
                ${Question && html`<${Question} />`}
            </div>
        </div>`;
    }

    const NEEDS_SHOWN = 6;

    function Needs({ needs, colorOf }) {
        const [all, setAll] = useState(false);

        if (needs.length === 0) {
            return null;
        }

        // One more row costs the room of the button.
        const shown = all || needs.length <= NEEDS_SHOWN + 1 ? needs : needs.slice(0, NEEDS_SHOWN);

        const count = needs.reduce((sum, each) => sum + 1 + (each.more ?? 0), 0);

        return html`<div class="rb-panel board-needs" data-part="running-needs">
            <div class="label">Needs attention <span class="board-needs-count">${count}</span></div>
            ${shown.map(
                (each) =>
                    html`<button
                        key=${each.key}
                        class="board-need waiting"
                        onClick=${(event) => each.open(event)}
                    >
                        <span
                            class="folder-mark"
                            style=${`--folder:${colorOf(each.session)}`}
                        ></span>
                        <span class="board-need-main">
                            <span class="board-need-head">
                                <b>${each.title}</b>
                                <span class="board-need-what">
                                    ${each.status}${each.more > 0 ? ` +${each.more} more` : ""}
                                </span>
                            </span>
                            <span class="board-need-session">${each.what}</span>
                        </span>
                    </button>`,
            )}
            ${
                needs.length > NEEDS_SHOWN + 1 &&
                html`<button class="board-live-more rb-needs-more" onClick=${() => setAll(!all)}>
                    ${all ? "Show fewer" : `Show ${needs.length - shown.length} more`}
                </button>`
            }
        </div>`;
    }

    /** The next runs of all schedules, by moment: their times are this browser's, so the list reads in order. */
    function NextUp({ schedules, now, colorOf, onPick }) {
        const times = schedules
            .filter((each) => !each.held)
            .flatMap((each) => each.upcoming.slice(0, 4).map((at) => ({ at, schedule: each })))
            .sort((a, b) => a.at - b.at)
            .slice(0, 6)
            .map((each) => ({ ...each, label: clock(each.at, HERE, now) }));

        if (times.length === 0) {
            return null;
        }

        const longest = Math.max(...times.map(({ label }) => label.length));

        return html`<div
            class="rb-panel"
            data-part="running-next"
            style=${`--next-time: ${longest}ch`}
        >
            <div class="label">Next up</div>
            ${times.map(
                ({ at, schedule, label }) =>
                    html`<button
                        key=${`${schedule.key}-${at}`}
                        class="rb-next"
                        onClick=${() => onPick(schedule)}
                    >
                        <span class="rb-next-time">${label}</span>
                        <span
                            class="folder-mark"
                            style=${`--folder:${colorOf(schedule.session)}`}
                        ></span>
                        <span class="rb-ellipsis grow">${schedule.text}</span>
                        <span class="rb-next-rel">${relative(at, now)}</span>
                    </button>`,
            )}
        </div>`;
    }

    const point = pocket.definePoint("row", {
        mode: "slot",
        title: "Running now: a session",
        default: Row,
    }).id;

    return RunningBoard;
}
