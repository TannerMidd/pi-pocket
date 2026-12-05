/**
 * User-message band renderer and mouse-selection cleanup: makes the person's message the unmistakable
 * anchor of a turn with a full-width tinted band (dark or light), falling back to a `You` label + bar
 * when the terminal color scheme is unknown, 256-color, or `NO_COLOR`.
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatTime, linkifyUrls, spread, truncate } from "./format.ts";
import type { Row, UserMessageStatus } from "./row-helpers.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

export interface UserRowRenderOptions {
    me: string;
    multiplayer: boolean;
    selected: boolean;
    /** Whether to emit a single blank spacer line above the message (default true). */
    leadingBlank?: boolean;
    /** Legacy alias for `leadingBlank: false`. */
    tightTop?: boolean;
    activeTheme?: TuiTheme;
}

/** Format a user message delivery-state badge (`queued`, `steered`, `failed to send`). */
function formatUserStatus(status: UserMessageStatus | undefined, t: TuiTheme): string {
    if (status === undefined) {
        return "";
    }

    switch (status) {
        case "queued":
            return t.accent("queued");

        case "steered":
            return t.warning("steered");

        case "failed":
            return t.danger("failed to send");
    }
}

/** Pad `content` to exactly `contentWidth` visible columns and apply the theme's band background. */
function padBandLine(content: string, contentWidth: number, t: TuiTheme): string {
    let shown = content;
    let w = visibleWidth(shown);

    if (w > contentWidth) {
        shown = truncateToWidth(shown, contentWidth, "");
        w = visibleWidth(shown);
    }

    const pad = Math.max(0, contentWidth - w);

    return t.band(`${shown}${" ".repeat(pad)}`);
}

/** Place `left` and right-aligned `meta` inside `inner` columns when both fit with at least 2 spaces between. */
function joinWithRightMeta(left: string, meta: string, inner: number): string | undefined {
    const leftW = visibleWidth(left);
    const metaW = visibleWidth(meta);

    if (metaW === 0) {
        return left;
    }

    const gap = inner - leftW - metaW;

    if (gap < 2) {
        return undefined;
    }

    return `${left}${" ".repeat(gap)}${meta}`;
}

/**
 * Render a user message row:
 * - When `activeTheme.userBandBg` is available (truecolor + known dark/light scheme): full-width tinted
 *   band across `contentWidth` (`width - 1`) with 1-column left/right padding, accent bar, bold text,
 *   right-aligned muted time (and author in shared sessions), and attachments/status inside the band.
 * - Fallback (`NO_COLOR`, unknown scheme, or 256-color): bar + bold `You` (or author) label line + bold
 *   text with no background paint.
 */
export function renderUserRow(
    row: Extract<Row, { kind: "user" }>,
    width: number,
    options: UserRowRenderOptions,
): string[] {
    const t = options.activeTheme ?? theme;
    const isOther = row.from !== undefined && row.from !== "" && row.from !== options.me;
    const contentWidth = Math.max(12, width - 1);
    const gutter = options.selected ? t.accent("▎") : " ";
    const bar = isOther ? t.magenta("┃") : t.accent("┃");
    const prefix = `${gutter}${bar} `;
    // Reserve 3 columns for prefix (`gutter + bar + space`) and 1 column of right padding.
    const inner = Math.max(8, contentWidth - 4);
    const safeFrom = row.from === undefined ? "" : sanitizeLine(row.from);
    const showAuthor = isOther || (options.multiplayer && safeFrom !== "");
    const stamp = row.at !== undefined && contentWidth >= 48 ? t.muted(formatTime(row.at)) : "";
    const statusBadge = formatUserStatus(row.status, t);
    const wrapped = sanitizeMultiline(row.text)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(linkifyUrls(line), inner));
    const bodyLines = wrapped.length > 0 ? wrapped : [""];
    const hasLeadingBlank = options.leadingBlank ?? options.tightTop !== true;
    const out: string[] = hasLeadingBlank ? [""] : [];

    if (t.userBandBg !== undefined) {
        const metaParts = [statusBadge, showAuthor ? t.muted(safeFrom) : "", stamp].filter(
            (part) => part !== "",
        );
        const sep = t.faint(" · ");
        const meta = metaParts.join(sep);
        const styledBody = bodyLines.map((line) => t.bold(line));
        let metaPlaced = meta === "";

        if (!metaPlaced) {
            const onFirst = joinWithRightMeta(styledBody[0]!, meta, inner);

            if (onFirst !== undefined) {
                styledBody[0] = onFirst;
                metaPlaced = true;
            }
        }

        if (!metaPlaced && styledBody.length > 1) {
            const lastIdx = styledBody.length - 1;
            const onLast = joinWithRightMeta(styledBody[lastIdx]!, meta, inner);

            if (onLast !== undefined) {
                styledBody[lastIdx] = onLast;
                metaPlaced = true;
            }
        }

        for (let i = 0; i < styledBody.length; i++) {
            out.push(padBandLine(`${prefix}${styledBody[i]!}`, contentWidth, t));
        }

        if (!metaPlaced) {
            const shownMeta = visibleWidth(meta) > inner ? truncate(meta, inner) : meta;
            const padLeft = Math.max(0, inner - visibleWidth(shownMeta));

            out.push(padBandLine(`${prefix}${" ".repeat(padLeft)}${shownMeta}`, contentWidth, t));
        }

        if (row.extra !== undefined && row.extra !== "") {
            const extraLines = sanitizeMultiline(row.extra)
                .split("\n")
                .flatMap((line) => wrapTextWithAnsi(t.muted(linkifyUrls(line)), inner));

            for (let i = 0; i < extraLines.length; i++) {
                out.push(padBandLine(`${prefix}${extraLines[i]!}`, contentWidth, t));
            }
        }

        return out;
    }

    // Fallback (no band): bar + `You` (or shared author) label line + bold body + attachments.
    const labelText = showAuthor ? safeFrom : "You";
    const whoLabel = isOther ? t.magenta(t.bold(labelText)) : t.accent(t.bold(labelText));
    const headLeft =
        statusBadge === ""
            ? `${prefix}${whoLabel}`
            : `${prefix}${whoLabel} ${t.faint("·")} ${statusBadge}`;
    const headLine =
        stamp === "" ? truncate(headLeft, contentWidth) : spread(headLeft, stamp, contentWidth);

    out.push(headLine);

    for (let i = 0; i < bodyLines.length; i++) {
        out.push(truncate(`${prefix}${t.bold(bodyLines[i]!)}`, contentWidth));
    }

    if (row.extra !== undefined && row.extra !== "") {
        const extraLines = sanitizeMultiline(row.extra)
            .split("\n")
            .flatMap((line) => wrapTextWithAnsi(t.muted(linkifyUrls(line)), inner));

        for (let i = 0; i < extraLines.length; i++) {
            out.push(truncate(`${prefix}${extraLines[i]!}`, contentWidth));
        }
    }

    return out;
}

const BAND_LINE_PREFIX = /^(?:[ ▎])?┃(?: |$)/;
const BAND_RIGHT_META = /\s{2,}(?:[^\n]+ · )?\d{2}:\d{2}$/;

/**
 * Clean mouse-selected transcript text so dragging across a user-message band copies the message text
 * without leading bar characters, right-aligned band metadata, or trailing padding spaces.
 */
export function cleanSelectedTranscriptText(text: string): string {
    const rawLines = text.split("\n");
    const hadBandPrefix = rawLines.map((line) => BAND_LINE_PREFIX.test(line));
    const anyBand = hadBandPrefix.some(Boolean);

    return rawLines
        .map((line, index) => {
            let cleaned = hadBandPrefix[index] ? line.replace(BAND_LINE_PREFIX, "") : line;

            cleaned = cleaned.trimEnd();

            if (hadBandPrefix[index] || (anyBand && index === 0)) {
                cleaned = cleaned.replace(BAND_RIGHT_META, "").trimEnd();
            }

            return cleaned;
        })
        .join("\n");
}
