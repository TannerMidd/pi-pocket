// Times and amounts as the Running now board says them. No imports, so Node tests it.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const pad = (n) => String(n).padStart(2, "0");

/**
 * A date formatter, made once for each locale and set of options: making one costs far more than using it, and the
 * board's timeline formats a time for each of its marks.
 */
const formatters = new Map();

/** This browser's time zone. */
export const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function formatter(locale, options) {
    const key = `${locale ?? ""} ${JSON.stringify(options)}`;
    let format = formatters.get(key);

    if (format === undefined) {
        format = new Intl.DateTimeFormat(locale, options);
        formatters.set(key, format);
    }

    return format;
}

/** "41s", "2m 14s", "1h 05m", "3d 4h". */
export function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));

    if (s < 60) {
        return `${s}s`;
    }

    const m = Math.floor(s / 60);

    if (m < 60) {
        return `${m}m ${pad(s % 60)}s`;
    }

    const h = Math.floor(m / 60);

    return h < 24 ? `${h}h ${pad(m % 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "45m", "1h 25m", "2d 16h". */
export function span(ms) {
    const m = Math.round(Math.abs(ms) / MINUTE);

    if (m < 60) {
        return `${m}m`;
    }

    const h = Math.floor(m / 60);

    if (h < 24) {
        return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
    }

    return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

export const relative = (at, now) => (at >= now ? `in ${span(at - now)}` : `${span(now - at)} ago`);

export function stepEta(eta, now) {
    if (eta === undefined) {
        return null;
    }

    const left = Math.round((eta - now) / MINUTE);

    if (left >= 1) {
        return { text: `~${left}m left`, over: false };
    }

    return left <= -2
        ? { text: `+${Math.abs(left)}m over`, over: true }
        : { text: "due now", over: false };
}

export function clock(at, zone, now, { day = "auto" } = {}) {
    const time = formatter(undefined, {
        timeZone: zone,
        hour: "numeric",
        minute: "2-digit",
    }).format(at);
    const sameDay =
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(at) ===
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(now);

    if (day === "never" || (day === "auto" && sameDay)) {
        return time;
    }

    const date = formatter(undefined, {
        timeZone: zone,
        ...(at - now < 6 * DAY ? { weekday: "short" } : { day: "numeric", month: "short" }),
    }).format(at);

    return `${date} ${time}`;
}

/** The time zone's short name, when it is not this browser's: "UTC", "CET". */
export function zoneName(zone, at) {
    if (zone === HERE) {
        return "";
    }

    return (
        formatter("en-US", { timeZone: zone, timeZoneName: "short" })
            .formatToParts(at)
            .find((part) => part.type === "timeZoneName")?.value ?? zone
    );
}

export const dollars = (amount) =>
    amount >= 100 ? `$${amount.toFixed(0)}` : `$${amount.toFixed(2)}`;

/** How long ago something ended: "14m ago", "just now", or the day, a month on. */
export function ago(at) {
    const seconds = Math.max(0, (Date.now() - at) / 1000);

    if (seconds < 45) {
        return "just now";
    }

    if (seconds < 3600) {
        return `${Math.round(seconds / 60)}m ago`;
    }

    if (seconds < 86_400) {
        return `${Math.round(seconds / 3600)}h ago`;
    }

    return seconds < 86_400 * 30
        ? `${Math.round(seconds / 86_400)}d ago`
        : `on ${new Date(at).toLocaleDateString()}`;
}

/** When something was: its time today, else its day too. */
export function clockTime(at) {
    const time = formatter(undefined, { hour: "numeric", minute: "2-digit" }).format(at);
    const today = new Date(at).toDateString() === new Date().toDateString();

    return today
        ? time
        : `${formatter(undefined, { month: "short", day: "numeric" }).format(at)} ${time}`;
}
