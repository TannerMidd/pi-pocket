export function BackgroundPill({ pocket: { html }, model: { count, title }, actions }) {
    return html`<button
        class="background-now"
        aria-label=${title}
        title=${title}
        onClick=${actions.open}
    >
        <span class="dot" aria-hidden="true"></span>
        <span class="num">${count}</span>
        <span class="word long">${" "}in background</span>
        <span class="word short">${count === 1 ? "job" : "jobs"}</span>
    </button>`;
}

export function createSchedulesPill(
    { html, Icon, useState },
    { countdown, formatWhen, useSecond, serverClockOffset },
) {
    /**
     * The session's scheduled messages: a pill on the left of the status line, across from the background one. Hovered, it
     * counts down to the next; clicked, it opens the Schedules sheet.
     */
    return function SchedulesPill({ model: { schedules, title }, actions }) {
        const [hover, setHover] = useState(false);
        const active = schedules.filter((each) => each.paused === undefined);
        const paused = schedules.length - active.length;
        // All paused: it says so, and has nothing to count down to.
        const idle = active.length === 0;
        const now = useSecond(hover && !idle);
        const next = active[0];
        const repeats = active.filter((each) => each.repeat !== undefined).length;

        return html`<button
            class=${`schedules-now ${idle ? "paused" : ""}`}
            data-part="schedules-now"
            aria-label=${title}
            onPointerEnter=${(event) => event.pointerType === "mouse" && setHover(true)}
            onPointerLeave=${() => setHover(false)}
            onFocus=${(event) => event.currentTarget.matches(":focus-visible") && setHover(true)}
            onBlur=${() => setHover(false)}
            onClick=${() => {
                setHover(false);
                actions.open();
            }}
        >
            <${Icon} name=${idle ? "pause" : "clock"} size=${11} />
            <span class="num">${idle ? paused : active.length}</span>
            <span class="word">${idle ? " paused" : " scheduled"}</span>
            ${
                hover &&
                !idle &&
                html`<span class="schedules-tip" role="tooltip">
                    <span class="row">
                        <span>Next in</span>
                        <span class="countdown"
                            >${countdown(next.next - serverClockOffset(), now)}</span
                        >
                    </span>
                    <span class="what">${next.text}</span>
                    <span class="muted">
                        ${formatWhen(next.next)} · ${active.length}
                        scheduled${repeats > 0 ? ` · ${repeats} repeating` : ""}${paused > 0 ? ` · ${paused} paused` : ""}
                    </span>
                </span>`
            }
        </button>`;
    };
}

export function createWatchBar({ html }) {
    /** How a watch's last look found the PR's checks, and why a watch ended. */
    const WATCH_CHECKS = {
        pending: "checks running",
        passed: "checks pass",
        failed: "checks failed",
    };

    function watchEnded(watch) {
        switch (watch.status) {
            case "merged":
                return "was merged.";
            case "closed":
                return "was closed.";
            case "gave-up":
                return `had more to tell than ${watch.max} messages: watch stopped.`;
            case "expired":
                return "had nothing new for two weeks: watch stopped.";
            default:
                return `could not be watched: ${watch.note ?? "something went wrong"}.`;
        }
    }

    /** A PR watch: which PR, its checks, what it sent Pi; stop it, or dismiss one that ended. */
    return function WatchBar({ model: { watch, editable }, actions }) {
        const pr = html`<a href=${watch.url} target="_blank" rel="noopener"
            >PR #${watch.number}</a
        >`;
        const checks = WATCH_CHECKS[watch.checks];
        const text =
            watch.status === "watching"
                ? html`<strong>Watching</strong>
                      ${pr}${checks ? ` · ${checks}` : ""}${watch.sent > 0 ? ` · ${watch.sent} of ${watch.max} sent` : ""}${watch.unchecked ? " · owner's comments only" : ""}${watch.errors > 0 ? " · last look failed" : watch.note ? " · waiting" : ""}`
                : html`${pr} ${watchEnded(watch)}`;

        return html`<div
            class=${`watch-bar ${watch.status}`}
            title=${[
                watch.title,
                watch.unchecked &&
                    "Only the repository owner's comments count (write access cannot be verified).",
                watch.note,
            ]
                .filter(Boolean)
                .join("\n")}
        >
            <span class="grow">${text}</span>
            ${
                editable &&
                html`<button class="link small" onClick=${actions.stop}>
                    ${watch.status === "watching" ? "Stop" : "Dismiss"}
                </button>`
            }
        </div>`;
    };
}
