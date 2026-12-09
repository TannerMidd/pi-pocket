// The status line under the message box: the `status` slot's items (slots.js) on one row, a narrow line taking their
// shorter forms. The app's own items are here: the connection, people here, reply speed, context, cache, provider usage,
// spend, background tasks, scheduled messages, and Lancet Guard. The message box (composer.js) draws it.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { schedulesAvailable } from "./commands.js";
import { fromServer } from "./seen.js";
import { openUsage, serverNow, sessionUsage, UsageMeter } from "./sheets/usage.js";
import { formatIdleWarmMode, formatIdleWarmState } from "./sheets/idle-warm.js";
import { defineItem, slotItems } from "./slots.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    closeSheet,
    collab,
    notify,
    openSheet,
    showsPip,
    store,
} from "./store.js";
import { prefs } from "./theme.js";
import { hoursMinutes, percent, summary, usedShare, USAGE_ICONS } from "./usage.js";
import {
    anchorStyle,
    contextLevel,
    countdown,
    formatTokens,
    formatWhen,
    html,
    Icon,
    popAnchor,
    useMinute,
    useSecond,
} from "./ui.js";

const coarse = matchMedia("(pointer: coarse)").matches;

/**
 * The status line's shorter forms, in the order a narrow line takes them until it fits on one row: shorter words and
 * gaps, no "1 here" while you are alone, extensions' items' short forms, the guard's and the context's labels, the
 * usage's window ("7d"), then the cache, the usage's "used" and word, the wait for the first token, and last the
 * usage's meter ("41%" alone).
 */
const SHORTER = [
    ...["words", "here", "ext", "guard", "context", "window", "cache"],
    ...["used", "wait", "bare"],
];
/** What each status line was last fitted for: its text. Its width is the observer's to watch. */
const fitted = new WeakMap();

/** Whether the items that show sit on one row: their middles line up. */
function oneRow(line) {
    const middles = [...line.children]
        .map((child) => child.getBoundingClientRect())
        .filter((box) => box.width > 0)
        .map((box) => box.top + box.height / 2);

    return middles.every((middle) => Math.abs(middle - middles[0]) < 2);
}

/**
 * The whole line where it fits on one row; otherwise each shorter form in turn, until one does. Only when its text
 * changed, or `again`: a render that changed nothing measures nothing.
 */
function fitStatus(line, again = false) {
    if (!line) {
        return;
    }

    // A tip shown above an item (the schedules' countdown) changes every second, but not the line's width.
    const key = [...line.childNodes]
        .map((node) =>
            node instanceof Element
                ? [...node.querySelectorAll("[role=tooltip]")].reduce(
                      (text, tip) => text.replace(tip.textContent, ""),
                      node.textContent,
                  )
                : node.textContent,
        )
        .join("");

    // Hidden, it has no width to fit: the observer hears it show.
    if ((!again && fitted.get(line) === key) || line.clientWidth === 0) {
        return;
    }

    fitted.set(line, key);

    for (let step = 0; step <= SHORTER.length; step++) {
        line.dataset.short = SHORTER.slice(0, step).join(" ");

        if (oneRow(line)) {
            return;
        }
    }
}

/** Keep the status line in `ref` on one row: after every render, when its width changes, and once the font loads. */
function useStatusFit(ref) {
    useLayoutEffect(() => fitStatus(ref.current));
    useEffect(() => {
        const line = ref.current;

        if (!line) {
            return;
        }

        let frame = 0;
        let gone = false;
        let width = -1;
        // A new width only (fitting changes the line's height, which this hears too), fitted a frame later.
        const observer = new ResizeObserver(([entry]) => {
            if (entry.contentRect.width === width) {
                return;
            }

            width = entry.contentRect.width;
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => fitStatus(line, true));
        });

        // Fitted again once a font loads, and when a theme (with fonts of its own) has: its text measures another width.
        const again = () => !gone && fitStatus(line, true);

        observer.observe(line);
        document.fonts?.ready.then(again);
        document.fonts?.addEventListener("loadingdone", again);
        document.addEventListener("pocket:theme", again);

        return () => {
            gone = true;
            cancelAnimationFrame(frame);
            observer.disconnect();
            document.fonts?.removeEventListener("loadingdone", again);
            document.removeEventListener("pocket:theme", again);
        };
    }, []);
}

/** Seconds, as the status line says them: 0.4s, 3.2s, 14s. */
const seconds = (ms) => (ms >= 10_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);

/**
 * How fast the newest answer came, once Appearance turns it on: its tokens a second, and how long its first token
 * took. Narrow, "42 tok/s · 1.2s"; an answer that came in one flush has no speed, only its wait.
 */
function SpeedPart({ stats }) {
    const rate = stats.tokensPerSec;
    const wait = stats.ttftMs;

    if (rate === undefined && wait === undefined) {
        return null;
    }

    const title = [
        rate !== undefined && `${rate.toFixed(1)} tokens a second`,
        wait !== undefined && `its first token after ${(wait / 1000).toFixed(2)}s`,
    ]
        .filter(Boolean)
        .join(", ");

    return html`<span
        class=${`speed ${rate === undefined ? "wait-only" : ""}`}
        title=${`How fast the last answer came: ${title}`}
    >
        ${
            rate !== undefined &&
            html`<span class="rate">
                <span class="num">${rate < 9.95 ? rate.toFixed(1) : Math.round(rate)}</span>${" "}
                <span class="long">tokens/s</span>
                <span class="short">tok/s</span>
            </span>`
        }
        ${
            wait !== undefined &&
            html`<span class="wait">
                <span class="word">first token${" "}</span>
                <span class="num">${seconds(wait)}</span>
            </span>`
        }
    </span>`;
}

// The status line's items: the app's own items of the `status` slot (slots.js), which a person can hide and reorder in
// Appearance, with extensions' before the spend. The connection's warning leads and Lancet Guard ends it, always.
defineItem("status", {
    id: "core:connection",
    label: "Connection",
    order: 0,
    fixed: true,
    render() {
        const { connection } = store.state;

        if (connection === "open") {
            return null;
        }

        const closed = connection === "closed";

        return html`<button
            type="button"
            class="warn status-reconnect"
            data-part="status-connection"
            title="Try reconnecting now"
            onClick=${() => store.reconnectNow?.()}
        >
            ${closed ? "Offline · Reconnect" : "Reconnecting…"}
        </button>`;
    },
});
defineItem("status", {
    id: "core:here",
    label: "People here",
    order: 100,
    render() {
        const { view, presence } = store.state;
        // People, not tabs: one person with a phone and a laptop open is one here (presence has a row per person).
        const here = presence.length || view.viewers?.length || 1;

        return html`<span
            class=${`here ${here === 1 ? "alone" : ""}`}
            title=${`${(view.viewers ?? []).join(", ")}${view.clients > here ? ` · ${view.clients} tabs` : ""}`}
        >
            ${here} here
        </span>`;
    },
});
defineItem("status", {
    id: "core:speed",
    label: "Reply speed",
    order: 200,
    render: () =>
        prefs().speed === true && html`<${SpeedPart} stats=${store.state.view.stats ?? {}} />`,
});

/** How full the context is: `{ used, window, percent, about }`, or null with no context window known. */
function contextFill() {
    const { view } = store.state;
    const window = view.agent?.contextWindow;

    if (!window) {
        return null;
    }

    const used = view.stats?.contextTokens ?? 0;

    return {
        used,
        window,
        percent: Math.min(100, Math.round((used / window) * 100)),
        // Compacted since the last answer: what is left, estimated until the next answer measures it.
        about: view.stats?.contextEstimated ? "~" : "",
    };
}

function parseThreshold(text) {
    const clean = String(text ?? "")
        .trim()
        .replace(/[,_\s]+/g, "");

    if (clean === "") {
        return null;
    }

    const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(clean);

    if (!match) {
        return Number.NaN;
    }

    const value = Math.round(
        Number(match[1]) * (match[2] ? (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000) : 1),
    );

    return Number.isSafeInteger(value) && value > 0 ? value : Number.NaN;
}

const formatThreshold = (tokens) =>
    tokens >= 1_000_000 && tokens % 100_000 === 0
        ? `${tokens / 1_000_000}M`
        : tokens >= 1_000 && tokens % 1_000 === 0
          ? `${tokens / 1_000}k`
          : tokens.toLocaleString("en-US");

function thresholdOf(server, model) {
    const value =
        model?.provider && model?.modelId
            ? server?.modelAutoCompactAt?.[`${model.provider}/${model.modelId}`]
            : undefined;

    return typeof value === "number" && value > 0 ? value : undefined;
}

const contextTitle = ({ used, window, about }, threshold) =>
    `${about}${formatTokens(used)} of ${formatTokens(window)} tokens in context${
        threshold !== undefined ? ` · auto-compacts at ${formatThreshold(threshold)}` : ""
    }`;

/** Clickable context meter with a lightweight popover showing exact counts and Compact / New context actions. */
function ContextItem() {
    const fill = contextFill();
    const { view, me, server } = store.state;
    const [open, setOpen] = useState(false);
    const [anchor, setAnchor] = useState(null);
    const [draft, setDraft] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);
    const wrap = useRef(null);
    const isPip = showsPip();
    const model = view.agent?.model;
    const threshold = isPip ? undefined : thresholdOf(server, model);
    const canEditThreshold =
        !isPip && me?.role === "owner" && Boolean(model) && (view.agent?.contextWindow ?? 0) > 0;

    const close = () => setOpen(false);

    useBack(open, close);
    useEffect(() => {
        if (open) {
            setDraft(threshold === undefined ? "" : formatThreshold(threshold));
            setError(null);
        }
    }, [open, model?.provider, model?.modelId, threshold]);
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const place = () => setAnchor(popAnchor(".status-line .context"));

        place();

        const outside = (event) => !wrap.current?.contains(event.target) && close();

        const onKey = (event) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                close();
            }
        };

        addEventListener("pointerdown", outside, true);
        addEventListener("keydown", onKey, true);
        addEventListener("resize", place);

        return () => {
            removeEventListener("pointerdown", outside, true);
            removeEventListener("keydown", onKey, true);
            removeEventListener("resize", place);
        };
    }, [open]);

    if (!fill) {
        return null;
    }

    const busy = view.live?.busy === true;
    const blocked = collab() && view.turns?.on && view.turns.driver !== me?.id;
    const canAct = canSteer() && !busy && !blocked;

    const applyThreshold = async (tokens) => {
        setSaving(true);
        setError(null);

        try {
            const answer = await api("model-auto-compact", {
                model: `${model.provider}/${model.modelId}`,
                tokens,
            });

            if (answer?.modelAutoCompactAt) {
                store.set((state) => ({
                    server: { ...state.server, modelAutoCompactAt: answer.modelAutoCompactAt },
                }));
            }

            setDraft(tokens === null ? "" : formatThreshold(tokens));
        } catch (failure) {
            setError(failure?.message ?? "Could not save auto-compact threshold.");
        } finally {
            setSaving(false);
        }
    };

    const saveThreshold = (event) => {
        event.preventDefault();
        const parsed = parseThreshold(draft);

        if (parsed === null) {
            if (threshold !== undefined) {
                void applyThreshold(null);
            }
        } else if (Number.isNaN(parsed)) {
            setError("Enter a token count like 400k or 400000.");
        } else {
            void applyThreshold(parsed);
        }
    };

    return html`<span class="context-wrap" ref=${wrap}>
        <button
            type="button"
            class="context"
            data-part="status-context"
            aria-haspopup="dialog"
            aria-expanded=${open ? "true" : "false"}
            title=${contextTitle(fill, threshold)}
            onClick=${() => setOpen(!open)}
        >
            <span class="word">context</span>
            <span class=${`meter ${contextLevel(fill.percent)}`} aria-hidden="true">
                <span style=${`width:${fill.percent}%`}></span>
            </span>
            <span class="num">${fill.about}${fill.percent}%</span>
        </button>
        ${
            open &&
            html`<div
                class=${`pop-menu context-menu ${anchor ? (anchor.down ? "down" : "") : "free"}`}
                style=${anchorStyle(anchor && { ...anchor, width: Math.min(anchor.width, 300) })}
                role="dialog"
                aria-label="Context usage"
            >
                <div class="context-pop-body">
                    <div class="context-pop-head">
                        <span class="small">Context</span>
                        <span class="num small">${fill.about}${fill.percent}%</span>
                    </div>
                    <span class=${`meter big ${contextLevel(fill.percent)}`} aria-hidden="true">
                        <span style=${`width:${fill.percent}%`}></span>
                    </span>
                    <div class="muted small num">
                        ${fill.about}${fill.used.toLocaleString()} / ${fill.window.toLocaleString()} tokens
                    </div>
                    ${
                        !isPip &&
                        html`<div class="context-pop-compact">
                            <div class="muted small">
                                ${
                                    threshold !== undefined
                                        ? `Auto-compacts at ${formatThreshold(threshold)}`
                                        : "Auto-compact: model default"
                                }
                            </div>
                            ${
                                canEditThreshold &&
                                html`<form class="context-pop-compact-form" onSubmit=${saveThreshold}>
                                    <input
                                        type="text"
                                        class="context-pop-compact-input"
                                        aria-label="Auto-compact token threshold"
                                        placeholder="e.g. 400k"
                                        value=${draft}
                                        disabled=${saving}
                                        onInput=${(event) => {
                                            setDraft(event.currentTarget.value);
                                            setError(null);
                                        }}
                                    />
                                    <button type="submit" class="button small" disabled=${saving}>
                                        Save
                                    </button>
                                    ${
                                        threshold !== undefined &&
                                        html`<button
                                            type="button"
                                            class="button small ghost"
                                            disabled=${saving}
                                            onClick=${() => void applyThreshold(null)}
                                        >
                                            Reset
                                        </button>`
                                    }
                                </form>`
                            }
                            ${error && html`<div class="warn small">${error}</div>`}
                        </div>`
                    }
                    ${
                        canAct &&
                        html`<div class="context-pop-actions">
                            <button
                                type="button"
                                class="button small"
                                onClick=${() => {
                                    close();
                                    void attempt(() => actions.compact());
                                }}
                            >
                                Compact context
                            </button>
                            <button
                                type="button"
                                class="button small"
                                onClick=${() => {
                                    close();
                                    void attempt(() => actions.reset());
                                }}
                            >
                                New context
                            </button>
                        </div>`
                    }
                </div>
            </div>`
        }
    </span>`;
}

defineItem("status", {
    id: "core:context",
    label: "Context",
    order: 300,
    render: () => (contextFill() ? html`<${ContextItem} />` : null),
    detail() {
        const fill = contextFill();
        const threshold = showsPip()
            ? undefined
            : thresholdOf(store.state.server, store.state.view.agent?.model);

        return fill && contextTitle(fill, threshold);
    },
});

const cacheRate = () => store.state.view.stats?.cacheRate;
const idleWarmNow = () => (showsPip() ? null : (store.state.view.idleWarm ?? null));

function showCacheItem() {
    const idleWarm = idleWarmNow();

    return (
        cacheRate() !== undefined ||
        idleWarm?.state === "warming" ||
        (idleWarm?.warms ?? 0) > 0 ||
        idleWarm?.state === "ineligible"
    );
}

function cacheDetail() {
    const rate = cacheRate();
    const idleWarm = idleWarmNow();
    const parts = [];

    if (rate !== undefined) {
        parts.push(`${Math.round(rate * 100)}% of the input came from the cache`);
    }

    if (
        idleWarm &&
        (idleWarm.state === "warming" ||
            (idleWarm.warms ?? 0) > 0 ||
            idleWarm.state === "ineligible")
    ) {
        const warms = idleWarm.warms ?? 0;
        const spent = idleWarm.spent ?? 0;

        parts.push(
            `idle warming ${formatIdleWarmState(idleWarm.state).toLowerCase()} (${warms} ${warms === 1 ? "warm" : "warms"}, $${spent.toFixed(3)})`,
        );
    }

    return parts.length > 0 ? parts.join(" · ") : null;
}

/** Clickable cache / idle-warm indicator with a lightweight popover for status, Stop, and Settings. */
function CacheItem() {
    const rate = cacheRate();
    const idleWarm = idleWarmNow();
    const { view, conversationId } = store.state;
    const [open, setOpen] = useState(false);
    const [anchor, setAnchor] = useState(null);
    const [stopping, setStopping] = useState(false);
    const wrap = useRef(null);
    const warming = idleWarm?.state === "warming";

    useSecond(open && warming);

    const close = () => setOpen(false);

    useBack(open, close);
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const place = () => setAnchor(popAnchor(".status-line .cache"));

        place();

        const outside = (event) => !wrap.current?.contains(event.target) && close();

        const onKey = (event) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                close();
            }
        };

        addEventListener("pointerdown", outside, true);
        addEventListener("keydown", onKey, true);
        addEventListener("resize", place);

        return () => {
            removeEventListener("pointerdown", outside, true);
            removeEventListener("keydown", onKey, true);
            removeEventListener("resize", place);
        };
    }, [open]);

    if (!showCacheItem()) {
        return null;
    }

    const warms = idleWarm?.warms ?? 0;
    const spent = idleWarm?.spent ?? 0;
    const now = serverNow();
    const sessionId = view.conversation?.kind === "session" ? view.conversation.id : null;
    const canOpenSettings = !showsPip() && sessionId !== null && idleWarm !== null;
    const canStop = warming && canSteer() && conversationId !== null;

    const stopWarming = async () => {
        setStopping(true);

        try {
            const answer = await attempt(() => api(`c/${conversationId}/cache-warm/stop`, {}));

            if (answer?.idleWarm && store.state.conversationId === conversationId) {
                store.set((state) => ({
                    view: { ...state.view, idleWarm: answer.idleWarm },
                }));
            }
        } finally {
            setStopping(false);
        }
    };

    return html`<span class="cache-wrap" ref=${wrap}>
        <button
            type="button"
            class=${`cache ${warming ? "warm-active" : ""}`}
            data-part="status-cache"
            aria-haspopup="dialog"
            aria-expanded=${open ? "true" : "false"}
            title=${cacheDetail() ?? "Cache status"}
            onClick=${() => setOpen(!open)}
        >
            ${rate !== undefined && html`cache <span class="num">${Math.round(rate * 100)}%</span>`}
            ${
                warming
                    ? html`${rate !== undefined ? " · " : ""}<span class="warm-dot" aria-hidden="true"></span>warm <span class="num">${warms}</span>`
                    : warms > 0
                      ? html`${rate !== undefined ? " · " : ""}warmed <span class="num">${warms}</span>`
                      : rate === undefined &&
                        idleWarm?.state === "ineligible" &&
                        html`warm ineligible`
            }
        </button>
        ${
            open &&
            html`<div
                class=${`pop-menu cache-menu ${anchor ? (anchor.down ? "down" : "") : "free"}`}
                style=${anchorStyle(anchor && { ...anchor, width: Math.min(anchor.width, 300) })}
                role="dialog"
                aria-label="Cache and idle warming"
            >
                <div class="context-pop-body">
                    <div class="context-pop-head">
                        <span class="small">Cache</span>
                        ${
                            rate !== undefined &&
                            html`<span class="num small">${Math.round(rate * 100)}% hit</span>`
                        }
                    </div>
                    ${
                        idleWarm &&
                        html`<div class="cache-pop-warm">
                            <div class="idle-warm-status-head">
                                <span class=${`idle-warm-badge state-${idleWarm.state}`}>
                                    ${formatIdleWarmState(idleWarm.state)}
                                </span>
                                <span class="small muted">
                                    ${formatIdleWarmMode(idleWarm.effective)}
                                </span>
                            </div>
                            <div class="muted small num">
                                ${warms} ${warms === 1 ? "warm" : "warms"} · $${spent.toFixed(3)}
                            </div>
                            ${
                                warming &&
                                (idleWarm.nextAt !== undefined || idleWarm.untilAt !== undefined) &&
                                html`<div class="muted small num">
                                    ${
                                        idleWarm.nextAt !== undefined
                                            ? `Next ping in ${countdown(idleWarm.nextAt, now)}`
                                            : ""
                                    }
                                    ${
                                        idleWarm.nextAt !== undefined &&
                                        idleWarm.untilAt !== undefined
                                            ? " · "
                                            : ""
                                    }
                                    ${
                                        idleWarm.untilAt !== undefined
                                            ? `Ends in ${countdown(idleWarm.untilAt, now)}`
                                            : ""
                                    }
                                </div>`
                            }
                            ${
                                idleWarm.reason &&
                                html`<div class="muted small">${idleWarm.reason}</div>`
                            }
                        </div>`
                    }
                    ${
                        (canStop || canOpenSettings) &&
                        html`<div class="context-pop-actions">
                            ${
                                canStop &&
                                html`<button
                                    type="button"
                                    class="button small"
                                    data-part="status-cache-stop"
                                    disabled=${stopping}
                                    onClick=${stopWarming}
                                >
                                    Stop warming
                                </button>`
                            }
                            ${
                                canOpenSettings &&
                                html`<button
                                    type="button"
                                    class="button small ghost"
                                    data-part="status-cache-settings"
                                    onClick=${() => {
                                        close();
                                        openSheet({ type: "idle-warm", id: sessionId });
                                    }}
                                >
                                    Settings…
                                </button>`
                            }
                        </div>`
                    }
                </div>
            </div>`
        }
    </span>`;
}

defineItem("status", {
    id: "core:cache",
    label: "Cache",
    order: 400,
    render: () => (showCacheItem() ? html`<${CacheItem} />` : null),
    detail: () => cacheDetail(),
});

/** Whether the session's provider should show in the status line: live numbers/hold, or an on-demand subscription check. */
function canShowUsage(view, now) {
    if (view === null) {
        return false;
    }

    if (summary(view, now) !== null) {
        return true;
    }

    return (
        view.provider.refreshable === true && (view.state === "no-data" || view.state === "reset")
    );
}

/**
 * How much of the open session's provider's limits is left, from its last response or an on-demand subscription check
 * (the owner's, `usage.js`): the tightest window ("7d 41% used"), then "41% used", then "41%". Low and limited keep a
 * mark and a word. Refreshable subscriptions with no numbers yet still show a compact button that fetches on click.
 */
function UsageItem() {
    useMinute();

    const now = serverNow();
    const view = sessionUsage(now);

    if (!canShowUsage(view, now)) {
        return null;
    }

    const words = summary(view, now);
    const open = store.state.sheet?.type === "usage";

    if (!words) {
        const label = view.state === "reset" ? "Reset" : "Usage";
        const aria =
            view.state === "reset"
                ? `${view.provider.name} usage: window reset. Click to check latest usage.`
                : `${view.provider.name} usage: click to check latest usage.`;

        return html`<button
            class="usage-now usage-idle"
            data-part="status-usage"
            data-state=${view.state}
            aria-haspopup="dialog"
            aria-expanded=${open}
            aria-label=${aria}
            title=${aria}
            onClick=${() => (open ? closeSheet() : openUsage("item"))}
        >
            <${Icon} path=${USAGE_ICONS.gauge} size=${12} class="gauge" />
            <span class="val">${label}</span>
        </button>`;
    }

    const { window, state, until } = view;
    const limited = state === "limited";
    const countText = limited && until !== undefined ? hoursMinutes(until - now) : "";

    return html`<button
        class=${`usage-now ${limited && countText === "" ? "no-count" : ""}`}
        data-part="status-usage"
        data-state=${state}
        aria-haspopup="dialog"
        aria-expanded=${open}
        aria-label=${words.aria}
        title=${words.aria}
        onClick=${() => (open ? closeSheet() : openUsage("item"))}
    >
        ${limited && html`<${Icon} name="clock" size=${12} />`}
        ${state === "low" && html`<${Icon} path=${USAGE_ICONS.warn} size=${12} />`}
        ${state === "ok" && html`<${Icon} path=${USAGE_ICONS.gauge} size=${12} class="gauge" />`}
        ${
            limited
                ? html`<span class="word">Limited</span>`
                : state === "low" && html`<span class="word">Low</span>`
        }
        ${!limited && window.tag !== "" && html`<span class="tag">${window.tag}</span>`}
        ${!limited && html`<${UsageMeter} state=${state} used=${usedShare(window)} />`}
        <span class="val">
            <span class="num">${limited ? countText : percent(window)}</span>
            ${limited ? "" : html`<span class="used"> used</span>`}
        </span>
    </button>`;
}

defineItem("status", {
    id: "core:usage",
    label: "Provider usage",
    note: "Owner only; still shown in Model",
    order: 450,
    render: () => {
        const now = serverNow();
        const view = sessionUsage(now);

        return canShowUsage(view, now) ? html`<${UsageItem} />` : null;
    },
    detail: () => {
        const now = serverNow();
        const view = sessionUsage(now);

        if (!canShowUsage(view, now)) {
            return null;
        }

        return (
            summary(view, now)?.aria ?? `${view.provider.name} usage: click to check latest usage.`
        );
    },
});

/**
 * The session's spend, its subagents' included, and its limit; with a limit on a session that started others, the
 * team's spend, which is what counts against it.
 */
function spendNow() {
    const { view } = store.state;
    const spend = view.conversation?.spend;

    return { spent: spend?.spent ?? view.stats?.cost ?? 0, budget: spend?.budget };
}

defineItem("status", {
    id: "core:spend",
    label: "Spend",
    order: 600,
    render() {
        const { spent, budget } = spendNow();

        return html`<span class=${budget !== undefined && spent >= budget ? "warn" : ""}>
            <span class="num">
                $${spent.toFixed(2)} ${budget !== undefined ? `/$${budget.toFixed(2)}` : ""}
            </span>
        </span>`;
    },
    detail() {
        const { spent, budget } = spendNow();

        return `$${spent.toFixed(2)} spent${budget !== undefined ? ` of $${budget.toFixed(2)}` : ""}`;
    },
});

/** How many commands the open session runs in the background now (the server's session list counts them). */
function backgroundNow() {
    const { sessions, conversationId } = store.state;

    return sessions.find((session) => session.id === conversationId)?.background ?? 0;
}

const backgroundTitle = (count) =>
    `${count} ${count === 1 ? "command" : "commands"} running in background`;

defineItem("status", {
    id: "core:background",
    label: "Background tasks",
    order: 650,
    render() {
        const count = backgroundNow();

        return (
            count > 0 &&
            html`<button
                class="background-now"
                aria-label=${backgroundTitle(count)}
                title=${backgroundTitle(count)}
                onClick=${() => openSheet({ type: "background" })}
            >
                <span class="dot" aria-hidden="true"></span>
                <span class="num">${count}</span>
                <span class="word">${" "}in background</span>
            </button>`
        );
    },
    detail() {
        const count = backgroundNow();

        return count > 0 && backgroundTitle(count);
    },
});

/** The open session's scheduled messages, soonest first (the server sends them with the conversation). */
function schedulesNow() {
    return schedulesAvailable() ? (store.state.view.schedules ?? []) : [];
}

/** What the pill says in words: the schedules that go out, the next one's time, and how many are paused. */
function schedulesTitle(schedules) {
    const active = schedules.filter((each) => each.paused === undefined);
    const paused = schedules.length - active.length;
    const pausedText = paused > 0 ? `${paused} paused` : "";

    return active.length === 0
        ? pausedText
        : `${active.length} scheduled · next ${formatWhen(active[0].next)}${paused > 0 ? ` · ${pausedText}` : ""}`;
}

/**
 * The session's scheduled messages: a pill on the left of the status line, across from the background one. Hovered, it
 * counts down to the next; clicked, it opens the Schedules sheet.
 */
function SchedulesPill({ schedules }) {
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
        aria-label=${schedulesTitle(schedules)}
        onPointerEnter=${(event) => event.pointerType === "mouse" && setHover(true)}
        onPointerLeave=${() => setHover(false)}
        onFocus=${(event) => event.currentTarget.matches(":focus-visible") && setHover(true)}
        onBlur=${() => setHover(false)}
        onClick=${() => {
            setHover(false);
            openSheet({ type: "schedules" });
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
                    <span class="countdown">${countdown(fromServer(next.next), now)}</span>
                </span>
                <span class="what">${next.text}</span>
                <span class="muted">
                    ${formatWhen(next.next)} · ${active.length} scheduled${repeats > 0 ? ` · ${repeats} repeating` : ""}${paused > 0 ? ` · ${paused} paused` : ""}
                </span>
            </span>`
        }
    </button>`;
}

defineItem("status", {
    id: "core:schedules",
    label: "Scheduled messages",
    order: 50,
    render() {
        const schedules = schedulesNow();

        return schedules.length > 0 && html`<${SchedulesPill} schedules=${schedules} />`;
    },
    detail() {
        const schedules = schedulesNow();

        return schedules.length > 0 && schedulesTitle(schedules);
    },
});
defineItem("status", {
    id: "core:guard",
    label: "Lancet Guard",
    order: 700,
    fixed: true,
    render() {
        const { guard } = store.state;
        // On but not loaded: the guard blocks bash, background, write, and edit until it loads or is turned off.
        const failed = guard?.enabled && guard.available === false;

        if (!guard?.enabled && !guard?.available) {
            return null;
        }

        const state = failed ? "failed" : guard.enabled ? "on" : "off";

        return html`<button
            class=${`guard ${guard.enabled && !failed ? "" : "off"}`}
            aria-label=${`Lancet Guard ${state}`}
            title=${guard.detail}
            onClick=${() => openSheet({ type: "extensions", tab: "installed" })}
        >
            <${Icon} name="shield" size=${11} />
            <span><span class="word">guard${" "}</span>${state}</span>
        </button>`;
    },
});

/** Under the message box: the `status` slot's items, on one row: a narrow one takes shorter forms (`SHORTER`). */
export function StatusLine() {
    const line = useRef(null);
    const items = slotItems("status");
    const parts = items.map(({ node }) => node);
    // What each item says, for a tap on the line: a touch screen shows no tooltips.
    const details = items.map(({ detail }) => detail).filter(Boolean);

    useStatusFit(line);

    // A tap on the line says what it shows (the guard's pill has its own); with a mouse, the tooltips do.
    const explain = (event) => {
        if (coarse && !event.target.closest("button")) {
            notify("info", details.join(" · "));
        }
    };

    return html`<div class="status-line" data-part="status-line" ref=${line} onClick=${explain}>
        ${parts}
    </div>`;
}
