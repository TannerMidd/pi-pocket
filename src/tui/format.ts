/**
 * Pure text formatting and tiny layout components shared across pocket-tui views.
 */
import {
    type Component,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { safeHyperlink, sanitizeLine } from "./sanitize.ts";

/** Braille spinner frames for live work and running tool calls. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function spinnerFrame(tick: number): string {
    return SPINNER_FRAMES[Math.abs(tick) % SPINNER_FRAMES.length]!;
}

/** Strip `undefined` entries so optional-property objects stay exact without per-field conditional spreads. */
export function defined<T extends Record<string, unknown>>(
    obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
        if (value !== undefined) {
            out[key] = value;
        }
    }

    return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/** A folder with the home folder as `~`. */
export function tilde(path: string, home = homedir()): string {
    return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Truncate `text` to `maxWidth` visible columns using a single-character ellipsis (`…`). */
export function truncate(text: string, maxWidth: number): string {
    const out = truncateToWidth(text, maxWidth, "…");

    return text.includes("\x1b") ? out : out.replaceAll("\x1b[0m", "");
}

/**
 * Wrap `text` to `width` columns with `firstPrefix` on line 0 and `contPrefix` on every continuation line,
 * preserving hanging indentation cleanly at narrow widths.
 */
export function wrapIndented(
    text: string,
    firstPrefix: string,
    contPrefix: string,
    width: number,
): string[] {
    const firstWidth = visibleWidth(firstPrefix);
    const contWidth = visibleWidth(contPrefix);
    const inner = Math.max(8, width - Math.max(firstWidth, contWidth));
    const wrapped = wrapTextWithAnsi(text, inner);

    if (wrapped.length === 0) {
        return [firstPrefix];
    }

    return wrapped.map((line, index) => `${index === 0 ? firstPrefix : contPrefix}${line}`);
}

/** Shorten a folder path to fit `maxWidth` columns, preserving the basename and `~`. */
export function shortFolder(path: string, maxWidth: number, home = homedir()): string {
    const shown = tilde(path, home);

    if (visibleWidth(shown) <= maxWidth) {
        return shown;
    }

    if (maxWidth <= 3) {
        return truncate(shown, maxWidth);
    }

    const parts = shown.split("/").filter(Boolean);

    if (parts.length <= 1) {
        return truncate(shown, maxWidth);
    }

    const lead = shown.startsWith("~") ? "~/" : "/";
    const last = parts.at(-1)!;
    const compact = `${lead}…/${last}`;

    if (visibleWidth(compact) <= maxWidth) {
        return compact;
    }

    return truncate(last, maxWidth);
}

/**
 * Shorten a folder or worktree path from the start/middle so the last path segments stay visible
 * (e.g. `…/Development/pi-pocket` or `~/…/Development/pi-pocket`), using `~` for `home` when known.
 */
export function shortenPathTail(path: string, maxWidth: number, home = homedir()): string {
    const shown = tilde(path, home);

    if (visibleWidth(shown) <= maxWidth) {
        return shown;
    }

    if (maxWidth <= 3) {
        return truncate(shown, maxWidth);
    }

    const isHome = shown.startsWith("~/");
    const rest = isHome ? shown.slice(2) : shown.startsWith("/") ? shown.slice(1) : shown;
    const parts = rest.split("/").filter(Boolean);

    if (parts.length <= 1) {
        return truncate(shown, maxWidth);
    }

    if (isHome) {
        for (let keep = parts.length - 1; keep >= 1; keep--) {
            const withHome = `~/…/${parts.slice(-keep).join("/")}`;

            if (visibleWidth(withHome) <= maxWidth) {
                return withHome;
            }
        }
    }

    for (let keep = parts.length - 1; keep >= 1; keep--) {
        const compact = `…/${parts.slice(-keep).join("/")}`;

        if (visibleWidth(compact) <= maxWidth) {
            return compact;
        }
    }

    return truncate(parts.at(-1)!, maxWidth);
}

/** Shorten a model display name or id for tight header chips and narrow screens. */
export function shortModelName(name: string): string {
    return name
        .replace(/^claude-/i, "")
        .replace(/-\d{8}$/, "")
        .replace(/\s*\(latest\)$/i, "")
        .trim();
}

/** How long ago `at` was, in one short word. */
export function ago(at: number, now = Date.now()): string {
    const seconds = Math.max(0, Math.round((now - at) / 1000));

    if (seconds < 60) {
        return "now";
    }

    const minutes = Math.round(seconds / 60);

    if (minutes < 60) {
        return `${minutes}m`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** Quiet 24-hour clock timestamp (`HH:MM`). */
export function formatTime(at: number): string {
    const date = new Date(at);
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");

    return `${hours}:${minutes}`;
}

/** Short duration (`120ms`, `2.4s`, `1m12s`). */
export function formatDuration(ms: number): string {
    if (ms < 0 || !Number.isFinite(ms)) {
        return "";
    }

    if (ms < 1000) {
        return `${Math.round(ms)}ms`;
    }

    const seconds = ms / 1000;

    if (seconds < 60) {
        return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    }

    const mins = Math.floor(seconds / 60);
    const rem = Math.round(seconds % 60);

    return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
}

/** Compact dollar cost (`$0.04`, `$1.25`). */
export function formatCost(cost: number): string {
    if (!Number.isFinite(cost) || cost <= 0) {
        return "$0.00";
    }

    if (cost < 0.01) {
        return `$${cost.toFixed(3)}`;
    }

    return `$${cost.toFixed(2)}`;
}

/** Compact token count (`420`, `12k`, `1.2M`). */
export function formatTokens(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens < 0) {
        return "0";
    }

    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(1)}M`;
    }

    if (tokens >= 1_000) {
        return `${Math.round(tokens / 1_000)}k`;
    }

    return String(Math.round(tokens));
}

/** A line with `left` and `right` at the two ends of `width`. */
export function spread(left: string, right: string, width: number): string {
    const rightWidth = visibleWidth(right);

    if (rightWidth === 0) {
        return truncate(left, width);
    }

    const room = width - rightWidth - 1;

    if (room < 8) {
        return truncate(left, width);
    }

    const shown = truncate(left, room);
    const gap = Math.max(1, width - visibleWidth(shown) - rightWidth);

    return `${shown}${" ".repeat(gap)}${right}`;
}

/** Join priority-ordered segments with `sep`, keeping only what fits inside `width`. */
export function fitSegments(segments: readonly string[], sep: string, width: number): string {
    const sepWidth = visibleWidth(sep);
    let out = "";
    let used = 0;

    for (const part of segments) {
        if (part === "") {
            continue;
        }

        const partWidth = visibleWidth(part);

        if (used === 0) {
            if (partWidth <= width) {
                out = part;
                used = partWidth;
            } else {
                return truncate(part, width);
            }
        } else if (used + sepWidth + partWidth <= width) {
            out += sep + part;
            used += sepWidth + partWidth;
        }
    }

    return out;
}

/** Pad a styled line on the right with spaces to exactly `width` visible columns. */
export function padToWidth(line: string, width: number): string {
    const shown = truncate(line, width);
    const pad = Math.max(0, width - visibleWidth(shown));

    return `${shown}${" ".repeat(pad)}`;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\x00-\x1f\x7f]+/g;

/**
 * Sanitize untrusted single-line text and wrap bare `http://` and `https://` URLs in validated OSC 8 hyperlinks,
 * keeping trailing punctuation outside the link. Never passes through pre-existing terminal escape sequences.
 */
export function linkifyUrls(text: string): string {
    const clean = sanitizeLine(text);

    if (!clean.includes("http://") && !clean.includes("https://")) {
        return clean;
    }

    return clean.replace(URL_PATTERN, (raw) => {
        let url = raw;
        let trail = "";

        while (/[.,;:!?)]$/.test(url)) {
            if (
                url.endsWith(")") &&
                (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)
            ) {
                break;
            }

            trail = url.slice(-1) + trail;
            url = url.slice(0, -1);
        }

        return `${safeHyperlink(url, url)}${trail}`;
    });
}

/** One line, drawn for the width it gets, as a component. */
export class Line implements Component {
    draw: (width: number) => string = () => "";

    render(width: number): readonly string[] {
        return [truncate(this.draw(width), width)];
    }

    invalidate(): void {}
}

/** Lines of text, as a component: none when empty. */
export class Lines implements Component {
    lines: string[] = [];

    render(width: number): readonly string[] {
        return this.lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, width)));
    }

    invalidate(): void {}
}
