// Scheduled messages of this session: what is coming, and an editor to set one up or change it.
export function createSchedules(
    { html, Icon, Switch, useState, useEffect, useRef, useMemo, me },
    {
        Sheet,
        Confirm,
        attempt,
        countdown,
        focusLost,
        formatClock,
        formatWhen,
        repeatText,
        useSecond,
        serverClockOffset,
    },
) {
    const WEEKDAYS = [1, 2, 3, 4, 5];
    const WEEKENDS = [0, 6];
    const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
    const DAY_NAMES = [
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
    ];
    const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
    const UNITS = { minutes: 1, hours: 60, days: 1440 };
    const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
    const pad = (number) => String(number).padStart(2, "0");

    /** The server's time now: schedules hold the server's clock, which each hello gives (`serverClockOffset`). */
    const serverNow = () => Date.now() + serverClockOffset();

    /** `useSecond` on the server's clock: a countdown to a server time stays right on a device whose clock is off. */
    const useServerSecond = (on) => useSecond(on) + serverClockOffset();

    /** A moment as a date field's value, on this device's clock: `2026-11-08`. */
    const dateValue = (ms) => {
        const at = new Date(ms);

        return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    };

    /** A moment as a time field's value, on this device's clock: `09:30`. */
    const timeValue = (ms) => {
        const at = new Date(ms);

        return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
    };

    /** The moment a date and a time field show together, on this device's clock; NaN while either is empty. */
    const fromFields = (date, time) =>
        date === "" || time === "" ? Number.NaN : new Date(`${date}T${time}`).getTime();

    /** The wall clock of `zone`: for a moment, its time as UTC, its day of the week, and its date (month from 0). */
    function wallOf(zone) {
        const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: zone,
            hourCycle: "h23",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            weekday: "short",
        });

        return (ms) => {
            const of = Object.fromEntries(
                parts.formatToParts(ms).map((part) => [part.type, part.value]),
            );

            return {
                utc: Date.UTC(of.year, of.month - 1, of.day, of.hour, of.minute),
                day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(of.weekday),
                date: [Number(of.year), Number(of.month) - 1, Number(of.day)],
            };
        };
    }

    /** The moment `wall`'s clock shows a date (month from 0) and a time: its offset read twice, to find a change of clocks. */
    function zoned(wall, year, month, date, time) {
        // A time field the person cleared is "": no moment, not an error (`Intl` throws on an invalid time).
        if (!/^\d{2}:\d{2}$/.test(time)) {
            return Number.NaN;
        }

        const [hour, minute] = time.split(":").map(Number);
        const target = Date.UTC(year, month, date, hour, minute);
        const at = target - (wall(target).utc - target);

        return target - (wall(at).utc - at);
    }

    /** The next moment after `now` that the clock of `zone` shows `at` on one of `days`: the preview of a repeat. */
    function nextClock(at, days, now, zone = deviceZone()) {
        const wall = wallOf(zone);

        for (let ahead = 0; ahead <= 8; ahead++) {
            const [year, month, date] = wall(now + ahead * 86_400_000).date;
            const moment = zoned(wall, year, month, date, at);

            if (moment > now && days.includes(wall(moment).day)) {
                return moment;
            }
        }

        return Number.NaN;
    }

    /** The next run after `now` of a repeat every `minutes` in `window`: the server's `nextRepeat`, in this browser. */
    function nextInWindow(minutes, window, now, zone) {
        const wall = wallOf(zone);
        const [year, month, today] = wall(now).date;
        const step = minutes * 60_000;
        let best = Number.NaN;

        // From yesterday, whose window may run into today, to eight days ahead, which always reaches an open day.
        for (let ahead = -1; ahead <= 8; ahead++) {
            const date = today + ahead;
            const day = new Date(Date.UTC(year, month, date)).getUTCDay();

            if (window.days !== undefined && !window.days.includes(day)) {
                continue;
            }

            const start = zoned(wall, year, month, date, window.from);

            if (start >= best) {
                break;
            }

            const end = zoned(
                wall,
                year,
                month,
                date + (window.to <= window.from ? 1 : 0),
                window.to,
            );
            const run = start > now ? start : start + (Math.floor((now - start) / step) + 1) * step;

            if (run < end && (Number.isNaN(best) || run < best)) {
                best = run;
            }
        }

        return best;
    }

    /** A while from now, rounded up to the next five minutes: where a new one-time message starts. */
    const soon = () => Math.ceil((serverNow() + 60 * 60_000) / 300_000) * 300_000;

    /** Days of the week in words: "Weekdays", "Mon, Wed, Fri". */
    function daysText(days) {
        const list = days.join();

        if (list === EVERY_DAY.join()) {
            return "Every day";
        }

        if (list === WEEKDAYS.join()) {
            return "Weekdays";
        }

        if (list === WEEKENDS.join()) {
            return "Weekends";
        }

        return days.map((day) => DAY_NAMES[day].slice(0, 3)).join(", ");
    }

    /** What the editor starts from: a schedule's own fields, or a new one-time message an hour from now. */
    function draftOf(schedule) {
        const every = schedule?.every;
        const window = every?.window;
        const next = schedule?.next ?? soon();
        const minutes = every !== undefined && "minutes" in every ? every.minutes : 60;
        const unit = minutes % 1440 === 0 ? "days" : minutes % 60 === 0 ? "hours" : "minutes";

        return {
            kind: every === undefined ? "once" : "minutes" in every ? "interval" : "days",
            text: schedule?.text ?? "",
            compactBefore: schedule?.compactBefore === true,
            date: dateValue(next),
            time: timeValue(next),
            amount: String(minutes / UNITS[unit]),
            unit,
            at: every?.at ?? timeValue(next),
            windowOn: window !== undefined,
            from: window?.from ?? "09:00",
            to: window?.to ?? "17:00",
            days:
                every?.days ??
                (window !== undefined
                    ? (window.days ?? EVERY_DAY)
                    : every?.at === undefined
                      ? WEEKDAYS
                      : EVERY_DAY),
        };
    }

    /** When a draft goes out next, as the server will work it out (on this device's clock), and its repeat as data. */
    function timing(draft, schedule, now) {
        if (draft.kind === "once") {
            // Fields left as they were keep the exact time: "in 30m" set one to the second, the fields show the minute.
            const same =
                schedule !== undefined &&
                schedule.every === undefined &&
                dateValue(schedule.next) === draft.date &&
                timeValue(schedule.next) === draft.time;
            const next = same ? schedule.next : fromFields(draft.date, draft.time);

            return { next, send: { next } };
        }

        if (draft.kind === "interval") {
            const minutes = Math.round(Number(draft.amount) * UNITS[draft.unit]);
            const old = schedule?.every;

            if (draft.windowOn) {
                const window = { from: draft.from, to: draft.to };

                if (draft.days.length < 7) {
                    window.days = [...draft.days];
                }

                const every = { minutes, window };
                // The same window keeps the zone it was set in; a new one is on this device's clock.
                const same =
                    old?.window !== undefined &&
                    old.window.from === window.from &&
                    old.window.to === window.to &&
                    (old.window.days ?? []).join() === (window.days ?? []).join();
                const zone = same ? schedule.zone : deviceZone();

                return {
                    next: nextInWindow(minutes, window, now, zone),
                    send: same ? { every } : { every, zone },
                };
            }

            const every = { minutes };
            // The same interval keeps its next time; a new one starts counting now.
            const keeps =
                old !== undefined &&
                old.minutes === minutes &&
                old.window === undefined &&
                schedule.next > now;
            const next = keeps ? schedule.next : now + minutes * 60_000;

            return { next, send: keeps ? { every, next } : { every } };
        }

        const every =
            draft.days.length === 7 ? { at: draft.at } : { at: draft.at, days: [...draft.days] };
        const old = schedule?.every;
        // The same days at the same time keep the zone they were set in; a new time of day is on this device's clock.
        const same =
            old !== undefined &&
            old.at === every.at &&
            (old.days ?? []).join() === (every.days ?? []).join();
        // A paused one keeps its old next time, maybe past: the preview then counts on, in the zone it keeps.
        const next =
            same && schedule.next > now
                ? schedule.next
                : nextClock(draft.at, draft.days, now, same ? schedule.zone : deviceZone());

        return { next, send: same ? { every } : { every, zone: deviceZone() } };
    }

    /** What is wrong with a draft before it goes to the server, in a few words; undefined when nothing is. */
    function problem(draft, next, now, shortest) {
        if (draft.text.trim() === "") {
            return "Say what Pi should get.";
        }

        if (draft.kind === "once" && !(next > now)) {
            return Number.isNaN(next) ? "Pick a date and a time." : "That time has passed.";
        }

        if (draft.kind === "interval") {
            const minutes = Math.round(Number(draft.amount) * UNITS[draft.unit]);

            if (!(minutes >= 1)) {
                return "Say how often.";
            }

            if (minutes < shortest) {
                return `It can repeat at most every ${shortest} ${shortest === 1 ? "minute" : "minutes"}.`;
            }

            if (draft.windowOn && (draft.from === "" || draft.to === "")) {
                return "Pick when the window starts and ends.";
            }

            if (draft.windowOn && draft.from === draft.to) {
                return "The window must end at another time than it starts.";
            }

            if (draft.windowOn && draft.days.length === 0) {
                return "Pick at least one day.";
            }
        }

        if (draft.kind === "days" && (draft.at === "" || draft.days.length === 0)) {
            return draft.at === "" ? "Pick a time of day." : "Pick at least one day.";
        }

        return undefined;
    }

    /** One schedule set up, or changed: its message, and when it goes out, once or on repeat. */
    function ScheduleEditor({ schedule, onDone, actions, model }) {
        const [draft, setDraft] = useState(() => draftOf(schedule));
        const [start] = useState(draft);
        const box = useRef(null);
        // The version the draft started from: one edited since (by someone else) is not overwritten. A pause is no edit.
        const [version] = useState(schedule?.version);
        const [saving, setSaving] = useState(false);
        const [pausing, setPausing] = useState(false);
        const [confirmDelete, setConfirmDelete] = useState(false);
        const changed = schedule !== undefined && version !== schedule.version;
        const now = useServerSecond(true);
        const set = (change) => setDraft((old) => ({ ...old, ...change }));
        const { next, send } = timing(draft, schedule, now);
        const wrong = problem(draft, next, now, model.repeatMinutes);
        // An empty message only keeps Save off: the preview shows a warning for the time alone, not before anything is typed.
        const timeWrong = problem({ ...draft, text: "-" }, next, now, model.repeatMinutes);
        const otherZone = schedule !== undefined && schedule.zone !== deviceZone();
        const one = Number(draft.amount) === 1;
        const whyId = `sched-why-${schedule?.id ?? "new"}`;
        const dirty = JSON.stringify(draft) !== JSON.stringify(start);

        // On a touch screen the editor itself takes the focus, so no keyboard pops up over it.
        useEffect(() => {
            const editor = box.current;
            const field = matchMedia("(pointer: coarse)").matches
                ? editor
                : editor?.querySelector("textarea");

            field?.focus({ preventScroll: true });
        }, []);

        const onKeyDown = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented
            ) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();

            if (confirmDelete) {
                setConfirmDelete(false);
            } else if (!dirty || confirm("Discard the changes to this schedule?")) {
                onDone();
            }
        };

        const save = () =>
            attempt(async () => {
                setSaving(true);

                try {
                    const body = {
                        text: draft.text.trim(),
                        ...send,
                        // Only a repeat has a run before: one that goes out once has nothing to compact.
                        compactBefore: draft.kind !== "once" && draft.compactBefore,
                        ...(version === undefined ? {} : { version }),
                    };

                    await (schedule === undefined
                        ? actions.addSchedule(body)
                        : actions.updateSchedule(schedule.id, body));
                    onDone();
                } finally {
                    setSaving(false);
                }
            });
        const remove = () =>
            attempt(async () => {
                await actions.cancelSchedule(schedule.id);
                onDone();
            });
        const quick = (ms) => set({ kind: "once", date: dateValue(ms), time: timeValue(ms) });

        const tomorrowNine = () => {
            const at = new Date(serverNow());

            at.setDate(at.getDate() + 1);
            at.setHours(9, 0, 0, 0);

            return at.getTime();
        };

        const toggleDay = (day) =>
            set({
                days: draft.days.includes(day)
                    ? draft.days.filter((each) => each !== day)
                    : [...draft.days, day].sort((a, b) => a - b),
            });

        const dayPicker = html`<div class="sched-days" role="group" aria-label="Days">
                ${DAY_LETTERS.map(
                    (letter, day) =>
                        html`<button
                            class=${`sched-day ${draft.days.includes(day) ? "on" : ""}`}
                            aria-pressed=${draft.days.includes(day)}
                            aria-label=${DAY_NAMES[day]}
                            title=${DAY_NAMES[day]}
                            onClick=${() => toggleDay(day)}
                        >
                            ${letter}
                        </button>`,
                )}
            </div>
            <div class="sched-chips">
                ${[
                    ["Every day", EVERY_DAY],
                    ["Weekdays", WEEKDAYS],
                    ["Weekends", WEEKENDS],
                ].map(
                    ([label, days]) =>
                        html`<button
                            class=${`chip toggle ${draft.days.join() === days.join() ? "on" : ""}`}
                            onClick=${() => set({ days })}
                        >
                            ${label}
                        </button>`,
                )}
            </div>`;

        const when = html`<div class="sched-when">
            <div class="field">
                <span class="label">When</span>
                <div class="segmented sched-kinds" role="group" aria-label="When">
                    ${[
                        ["once", "Once"],
                        ["days", "On days"],
                        ["interval", "Every…"],
                    ].map(
                        ([kind, label]) =>
                            html`<button
                                aria-pressed=${draft.kind === kind}
                                class=${draft.kind === kind ? "on" : ""}
                                onClick=${() =>
                                    set({
                                        kind,
                                        // Days left empty under On days would greet the window with a warning.
                                        ...(kind === "interval" &&
                                        draft.windowOn &&
                                        draft.days.length === 0
                                            ? { days: EVERY_DAY }
                                            : {}),
                                    })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            </div>
            ${
                draft.kind === "once" &&
                html`<div class="sched-row">
                        <input
                            type="date"
                            aria-label="Date"
                            value=${draft.date}
                            min=${dateValue(now)}
                            onInput=${(event) => set({ date: event.currentTarget.value })}
                        />
                        <input
                            type="time"
                            aria-label="Time"
                            value=${draft.time}
                            onInput=${(event) => set({ time: event.currentTarget.value })}
                        />
                    </div>
                    <div class="sched-chips">
                        <button class="chip" onClick=${() => quick(serverNow() + 30 * 60_000)}>
                            in 30m
                        </button>
                        <button class="chip" onClick=${() => quick(serverNow() + 2 * 60 * 60_000)}>
                            in 2h
                        </button>
                        <button class="chip" onClick=${() => quick(tomorrowNine())}>
                            tomorrow ${formatClock("09:00")}
                        </button>
                    </div>`
            }
            ${
                draft.kind === "days" &&
                html`<div class="sched-row">
                        <input
                            type="time"
                            aria-label="Time of day"
                            value=${draft.at}
                            onInput=${(event) => set({ at: event.currentTarget.value })}
                        />
                    </div>
                    ${dayPicker}`
            }
            ${
                draft.kind === "interval" &&
                html`<div class="sched-row">
                        <span class="sched-word">Every</span>
                        <input
                            type="number"
                            inputmode="numeric"
                            min="1"
                            step="1"
                            aria-label="How often"
                            class="sched-amount"
                            value=${draft.amount}
                            onInput=${(event) => set({ amount: event.currentTarget.value })}
                        />
                        <select
                            aria-label="Unit"
                            value=${draft.unit}
                            onChange=${(event) => set({ unit: event.currentTarget.value })}
                        >
                            <option value="minutes">${one ? "minute" : "minutes"}</option>
                            <option value="hours">${one ? "hour" : "hours"}</option>
                            <option value="days">${one ? "day" : "days"}</option>
                        </select>
                    </div>
                    <div class="sched-row">
                        <span class="sched-word grow">Only between</span>
                        <${Switch}
                            on=${draft.windowOn}
                            label="Only between"
                            onChange=${() =>
                                set({
                                    windowOn: !draft.windowOn,
                                    ...(!draft.windowOn && draft.days.length === 0
                                        ? { days: EVERY_DAY }
                                        : {}),
                                })}
                        />
                    </div>
                    ${
                        draft.windowOn &&
                        html`<div class="sched-row" data-part="schedule-window">
                                <input
                                    type="time"
                                    aria-label="From"
                                    value=${draft.from}
                                    onInput=${(event) => set({ from: event.currentTarget.value })}
                                />
                                <span class="sched-word">and</span>
                                <input
                                    type="time"
                                    aria-label="To"
                                    value=${draft.to}
                                    onInput=${(event) => set({ to: event.currentTarget.value })}
                                />
                            </div>
                            ${dayPicker}`
                    }`
            }
            ${
                draft.kind !== "once" &&
                html`<label class="check" data-part="schedule-compact-before">
                        <input
                            type="checkbox"
                            checked=${draft.compactBefore}
                            onChange=${(event) => set({ compactBefore: event.currentTarget.checked })}
                        />
                        Compact before each run
                    </label>
                    <p class="muted small">${"Summarizes older messages before each run."}</p>`
            }
        </div>`;

        return html`<div
            class="sched-editor"
            data-part="schedule-editor"
            ref=${box}
            tabindex="-1"
            role="group"
            aria-label=${schedule === undefined ? "New schedule" : "Edit schedule"}
            onKeyDown=${onKeyDown}
        >
            ${
                changed &&
                html`<p class="sched-changed" role="alert">
                    <${Icon} name="reload" size=${13} />
                    <span
                        >Someone else edited this schedule while you did. Cancel and open it again
                        to see it.</span
                    >
                </p>`
            }
            <div class="sched-fields">
                <label class="field">
                    <span class="label">Message to Pi</span>
                    <textarea
                        rows="6"
                        placeholder="What should Pi do then?"
                        value=${draft.text}
                        onInput=${(event) => set({ text: event.currentTarget.value })}
                    ></textarea>
                </label>
                ${when}
            </div>
            <div class=${`sched-preview ${timeWrong ? "wrong" : ""}`} data-part="schedule-preview">
                ${
                    timeWrong ??
                    html`<${Icon} name="clock" size=${13} />
                        <span>
                            ${draft.kind === "days" ? `${daysText(draft.days)} at ${formatClock(draft.at)} · ` : ""}
                            ${
                                draft.kind === "interval" && draft.windowOn
                                    ? `${daysText(draft.days)}, ${formatClock(draft.from)} to ${formatClock(draft.to)} · `
                                    : ""
                            }
                            Next ${formatWhen(next)}
                        </span>
                        <span class="sched-countdown">in ${countdown(next, now)}</span>`
                }
            </div>
            ${
                schedule?.paused !== undefined &&
                html`<p class="muted small">${"Paused: stays paused after saving."}</p>`
            }
            ${
                schedule?.held &&
                html`<p
                    class="sched-changed sched-held-banner"
                    role="status"
                    data-part="schedule-held"
                >
                    <${Icon} name="shield" size=${13} />
                    <span>Held: ${schedule.held}. Cancelled at run time unless cleared.</span>
                </p>`
            }
            ${
                otherZone &&
                html`<p class="muted small">
                    Set in ${schedule.zone}. Changing the time uses ${deviceZone()}.
                </p>`
            }
            <${Confirm}
                open=${confirmDelete}
                title="Delete this schedule?"
                text="It will not go out again."
                yes="Delete"
                onYes=${remove}
                onNo=${() => setConfirmDelete(false)}
            />
            <div class="sched-actions" hidden=${confirmDelete}>
                ${
                    schedule !== undefined &&
                    html`<button
                            class="button ghost danger"
                            onClick=${() => setConfirmDelete(true)}
                        >
                            Delete
                        </button>
                        <button
                            class="button ghost"
                            data-part="schedule-editor-pause"
                            disabled=${pausing}
                            onClick=${() =>
                                attempt(async () => {
                                    setPausing(true);

                                    // It stays open, with what was typed: a pause changes nothing in the draft.
                                    try {
                                        await actions.pauseSchedule(
                                            schedule.id,
                                            schedule.paused === undefined,
                                        );
                                    } finally {
                                        setPausing(false);
                                    }
                                })}
                        >
                            ${schedule.paused === undefined ? "Pause" : "Resume"}
                        </button>`
                }
                <span class="grow sched-why" id=${whyId}>
                    ${wrong !== undefined && timeWrong === undefined ? wrong : ""}
                </span>
                <button class="button ghost" onClick=${onDone}>Cancel</button>
                <button
                    class="button primary"
                    aria-describedby=${wrong !== undefined ? whyId : undefined}
                    disabled=${wrong !== undefined || saving || changed}
                    onClick=${save}
                >
                    ${schedule === undefined ? "Schedule" : "Save"}
                </button>
            </div>
        </div>`;
    }

    /** Pause a schedule, or resume it; a tap while one is on its way does nothing, so a double tap is one change. */
    const pausing = new Set();

    const togglePause = (schedule, actions) => {
        if (pausing.has(schedule.id)) {
            return undefined;
        }

        pausing.add(schedule.id);

        return attempt(() =>
            actions.pauseSchedule(schedule.id, schedule.paused === undefined),
        ).finally(() => pausing.delete(schedule.id));
    };

    /**
     * One scheduled message in the list: its message, when it goes out, and a countdown; a tap edits it. Beside it, a
     * button pauses it or resumes it, so stopping one takes a tap and asks Pi nothing.
     */
    function ScheduleRow({ schedule, now, setBy, steer, onEdit, actions }) {
        const [busy, setBusy] = useState(false);
        const repeat = schedule.repeat !== undefined;
        const repeatWords = repeat ? repeatText(schedule) : undefined;
        const paused = schedule.paused !== undefined;
        const held = !paused && Boolean(schedule.held);
        const due = schedule.next <= now;
        const when = repeat ? repeatWords : formatWhen(schedule.next);
        const next = repeat && !paused ? ` · next ${formatWhen(schedule.next)}` : "";
        const by = ` · set by ${setBy(schedule.by)}`;
        const extra = `${repeat && schedule.runs > 0 ? ` · sent ${schedule.runs}×` : ""}${schedule.compactBefore ? " · compacts first" : ""}`;
        const lead = paused ? `Paused by ${setBy(schedule.pausedBy)} · ${when}` : when;

        return html`<div
            class=${`sched-item ${paused ? "paused" : ""} ${held ? "held" : ""}`}
            data-part="schedule"
            data-schedule=${schedule.id}
        >
            <button
                class="sched-card dialog-row"
                disabled=${!steer}
                onClick=${onEdit}
                aria-label=${`${schedule.text}, ${paused ? "paused" : held ? `held: ${schedule.held}` : repeat ? repeatWords : formatWhen(schedule.next)}${steer ? ". Edit" : ""}`}
            >
                <span
                    class=${`sched-mark ${repeat ? "repeat" : ""} ${held ? "held" : ""}`}
                    aria-hidden="true"
                >
                    <${Icon}
                        name=${paused ? "pause" : held ? "shield" : repeat ? "reload" : "clock"}
                        size=${14}
                    />
                </span>
                <span class="sched-main">
                    <span class="sched-text">${schedule.text}</span>
                    <span class="sched-meta" title=${lead + next + by + extra}>
                        ${lead}<span class="sched-aside">${next}</span
                        ><span class=${schedule.by === me()?.id ? "sched-aside" : ""}>${by}</span
                        ><span class="sched-aside">${extra}</span>
                    </span>
                    ${
                        held &&
                        html`<span class="sched-held" data-part="schedule-held">
                            Held: ${schedule.held}. Cancelled at run time unless cleared.
                        </span>`
                    }
                    ${
                        schedule.skipped > 0 &&
                        html`<span class="sched-meta" data-part="schedule-skipped">
                            Skipped
                            ${schedule.skipped === 1 ? "once" : `${schedule.skipped} times`}, last
                            ${formatWhen(schedule.skippedAt)}: its last message still waits in the
                            queue
                        </span>`
                    }
                </span>
                <span class="sched-side">
                    <span class=${`sched-countdown ${held ? "held" : ""}`}>
                        ${paused ? "paused" : held ? "held" : due ? "due now" : `in ${countdown(schedule.next, now)}`}
                    </span>
                    ${steer && html`<span class="sched-edit">Edit</span>`}
                </span>
            </button>
            ${
                steer &&
                html`<button
                    class="sched-pause"
                    data-part="schedule-pause"
                    aria-label=${paused ? `Resume “${schedule.text}”` : `Pause “${schedule.text}”`}
                    title=${paused ? "Resume" : "Pause"}
                    disabled=${busy}
                    aria-busy=${busy || undefined}
                    onClick=${() => {
                        const pending = togglePause(schedule, actions);

                        if (!pending) {
                            return;
                        }

                        setBusy(true);
                        pending.finally(() => setBusy(false));
                    }}
                >
                    <${Icon} name=${paused ? "play" : "pause"} size=${15} />
                    <span>${paused ? "Resume" : "Pause"}</span>
                </button>`
            }
        </div>`;
    }

    /** Messages that go to Pi later or on repeat: what is coming, an editor to set one up or change one, and quick add. */
    return function SchedulesSheet({ model, actions }) {
        const { schedules, archived, available } = model;
        const closeSheet = actions.close;
        const [quickText, setQuickText] = useState("");
        // The schedule open in the editor: its id, "new", or none.
        const [editing, setEditing] = useState(null);
        const now = useServerSecond(schedules.length > 0);
        const steer = model.editable && available;
        const setBy = (id) =>
            id === undefined
                ? "Pi"
                : id === me()?.id
                  ? "you"
                  : (model.authors.find((item) => item.id === id)?.name ?? "someone");
        const open = useMemo(
            () => (editing === "new" ? undefined : schedules.find((each) => each.id === editing)),
            [editing, schedules],
        );
        const add = () =>
            attempt(async () => {
                await actions.schedule(quickText);
                setQuickText("");
            });
        const active = schedules.filter((each) => each.paused === undefined);
        const repeats = active.filter((each) => each.repeat !== undefined).length;
        const pausedCount = schedules.length - active.length;
        const next = active[0];

        const lastEditing = useRef(null);

        useEffect(() => {
            const was = lastEditing.current;

            lastEditing.current = editing;

            if (editing === null && was !== null && focusLost()) {
                document
                    .querySelector(
                        was === "new"
                            ? '.sched-sheet [data-part="schedule-new"]'
                            : `.sched-sheet [data-schedule="${CSS.escape(was)}"] .sched-card`,
                    )
                    ?.focus({ preventScroll: true });
            }
        }, [editing]);

        // One that went away while open (sent, or cancelled elsewhere) closes the editor.
        useEffect(() => {
            if (editing !== null && editing !== "new" && open === undefined) {
                setEditing(null);
            }
        }, [editing, open]);

        return html`<${Sheet}
            title="Schedules"
            onClose=${closeSheet}
            className="sched-sheet"
            wide=${true}
            size="list"
        >
            <div class="sched-summary" data-part="schedules-summary">
                <div class="sched-counts">
                    <span class="sched-phrase"><b>${active.length}</b>${" scheduled"}</span>
                    ${repeats > 0 ? html`<span class="muted sched-phrase">${repeats} repeating</span>` : ""}
                    ${pausedCount > 0 ? html`<span class="muted sched-phrase">${pausedCount} paused</span>` : ""}
                </div>
                ${
                    next !== undefined &&
                    html`<div class="sched-next">
                        ${
                            next.next <= now
                                ? html`<span class="sched-big">Due now</span>`
                                : html`<span class="muted">Next in</span>
                                      <span class="sched-big">${countdown(next.next, now)}</span>`
                        }
                    </div>`
                }
            </div>
            ${
                steer &&
                editing === "new" &&
                html`<${ScheduleEditor}
                    actions=${actions}
                    model=${model}
                    key="new"
                    onDone=${() => setEditing(null)}
                />`
            }
            ${
                steer &&
                editing !== "new" &&
                html`<div class="sched-add">
                    <button
                        class="button primary"
                        data-part="schedule-new"
                        onClick=${() => setEditing("new")}
                    >
                        <${Icon} name="plus" size=${14} />
                        New schedule
                    </button>
                    <input
                        class="sched-quick"
                        placeholder="or type: in 2h check the deploy"
                        aria-label="Quick add: when, then the message"
                        value=${quickText}
                        onInput=${(event) => setQuickText(event.currentTarget.value)}
                        onKeyDown=${(event) =>
                            event.key === "Enter" && quickText.trim() !== "" && add()}
                    />
                    ${
                        quickText.trim() !== "" &&
                        html`<button
                            type="button"
                            class="button primary sched-quick-add"
                            onClick=${add}
                        >
                            Add
                        </button>`
                    }
                </div>`
            }
            ${!available && html`<p class="muted small">Scheduled messages are turned off.</p>`}
            ${
                available &&
                archived &&
                schedules.length > 0 &&
                html`<p class="sched-archived muted small" data-part="schedules-archived">
                    This session is archived. Its schedules still run.
                </p>`
            }
            ${
                schedules.length === 0 &&
                editing !== "new" &&
                html`<div class="sched-empty">
                    <${Icon} name="clock" size=${22} />
                    <p>Nothing is scheduled.</p>
                    <p class="muted small">${"Scheduled messages run even when nobody is here."}</p>
                </div>`
            }
            ${
                schedules.length > 0 &&
                html`<div class="sched-list">
                    ${schedules.map((schedule) =>
                        steer && schedule.id === editing
                            ? html`<${ScheduleEditor}
                                  model=${model}
                                  actions=${actions}
                                  key=${schedule.id}
                                  schedule=${schedule}
                                  onDone=${() => setEditing(null)}
                              />`
                            : html`<${ScheduleRow}
                                  actions=${actions}
                                  key=${schedule.id}
                                  schedule=${schedule}
                                  now=${now}
                                  setBy=${setBy}
                                  steer=${steer}
                                  onEdit=${() => setEditing(schedule.id)}
                              />`,
                    )}
                </div>`
            }
            <button class="sched-board" onClick=${actions.running}>
                All schedules (Running now)
                <${Icon} name="chevron" size=${14} />
            </button>
        <//>`;
    };
}
