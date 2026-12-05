/**
 * Renderers for activity groups (folded 1-line summary, live group + single current step, open header, lone-thought
 * inline view) and indented step rows inside open groups.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration, spinnerFrame, truncate } from "./format.ts";
import { safeHyperlink, sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import type { ActivityStepRow, CallState, Row } from "./row-helpers.ts";
import { shortCallFailure } from "./step-describe.ts";
import { theme, type TuiTheme } from "./theme.ts";

export const MAX_EXPANDED_LINES = 24;
const MAX_ARG_VALUE_CHARS = 240;

/** Prefix a row's rendered lines with a subtle selection gutter, skipping leading/trailing blank spacer lines. */
export function withSelection(lines: string[], selected: boolean, t: TuiTheme): string[] {
    if (!selected) {
        return lines;
    }

    const mark = t.accent("▎");
    const last = lines.length - 1;

    return lines.map((line, index) => {
        if ((index === 0 || index === last) && line === "") {
            return "";
        }

        if (line.startsWith(" ")) {
            return `${mark}${line.slice(1)}`;
        }

        return `${mark}${line}`;
    });
}

/** Append wrapped lines inside a muted left rail, capped to `MAX_EXPANDED_LINES` with a `… N more` footer. */
export function pushCappedRailLines(
    lines: string[],
    text: string,
    inner: number,
    rail: string,
    style: (s: string) => string,
    t: TuiTheme,
    maxRawLines?: number,
): void {
    const rawLines = text.split("\n");
    const source = maxRawLines === undefined ? rawLines : rawLines.slice(0, maxRawLines);
    const wrapped = source.flatMap((line) => wrapTextWithAnsi(line, inner));

    for (const line of wrapped.slice(0, MAX_EXPANDED_LINES)) {
        lines.push(`${rail}${style(line)}`);
    }

    const hidden =
        Math.max(0, wrapped.length - MAX_EXPANDED_LINES) +
        (maxRawLines === undefined ? 0 : Math.max(0, rawLines.length - maxRawLines));

    if (hidden > 0) {
        lines.push(`${rail}${t.faint(`… ${hidden} more line${hidden === 1 ? "" : "s"}`)}`);
    }
}

/** Render a web-app link-out line under a web-only tool call (shown only inside open groups or detail view). */
export function renderLinkOut(
    url: string,
    width: number,
    activeTheme: TuiTheme = theme,
    indent = "    ",
): string[] {
    const cleanUrl = sanitizeLine(url);
    const contentWidth = Math.max(12, width - 1);
    const label = `${indent}↗ web:`;
    const link = safeHyperlink(cleanUrl, cleanUrl);

    if (visibleWidth(label) + 1 + visibleWidth(cleanUrl) <= contentWidth) {
        return [activeTheme.muted(`${label} ${activeTheme.accent(link)}`)];
    }

    const contIndent = `${indent}  `;
    const avail = Math.max(8, contentWidth - visibleWidth(contIndent));
    const shownUrl = truncate(cleanUrl, avail);

    return [
        activeTheme.muted(label),
        `${contIndent}${activeTheme.accent(safeHyperlink(cleanUrl, shownUrl))}`,
    ];
}

export function callIcon(
    state: CallState,
    tick: number,
    t: TuiTheme,
): [string, (text: string) => string, string] {
    switch (state) {
        case "pending":
            return ["·", t.muted, ""];

        case "running":
            return [spinnerFrame(tick), t.warning, "running"];

        case "approval":
            return ["!", t.warning, "approval"];

        case "question":
            return ["?", t.magenta, "asks"];

        case "done":
            return ["✓", t.success, ""];

        case "failed":
            return ["✗", t.danger, "failed"];

        case "stopped":
            return ["■", t.muted, "stopped"];
    }
}

/** Fit `prefix + styledSummary + optional · suffixes` cleanly inside `maxWidth`, keeping higher-priority suffixes. */
function fitInlineLine(
    prefix: string,
    bodyText: string,
    styleBody: (text: string) => string,
    suffixParts: readonly string[],
    maxWidth: number,
    t: TuiTheme,
): string {
    const sep = t.faint(" · ");
    const activeSuffixes = suffixParts.filter((part) => part !== "");
    const prefixW = visibleWidth(prefix);

    for (let keep = activeSuffixes.length; keep >= 0; keep--) {
        const tail = keep === 0 ? "" : `${sep}${activeSuffixes.slice(0, keep).join(sep)}`;
        const tailW = visibleWidth(tail);
        const room = maxWidth - prefixW - tailW;

        if (bodyText === "") {
            if (prefixW + tailW <= maxWidth) {
                return `${prefix}${tail}`;
            }

            continue;
        }

        if (room >= Math.min(visibleWidth(bodyText), 10)) {
            const shown = truncate(bodyText, room);

            return `${prefix}${styleBody(shown)}${tail}`;
        }
    }

    return truncate(`${prefix}${styleBody(bodyText)}`, maxWidth);
}

function thoughtLineCount(text: string): number {
    const trimmed = text.trim();

    return trimmed === "" ? 0 : trimmed.split("\n").length;
}

/** Render the single active step line shown under a folded live activity group (never prints web links). */
function renderLiveCurrentStep(
    step: ActivityStepRow,
    contentWidth: number,
    tick: number,
    t: TuiTheme,
): string {
    if (step.kind === "thinking") {
        return truncate(
            `    ${t.muted(spinnerFrame(tick))} ${t.muted(t.italic("thinking…"))}`,
            contentWidth,
        );
    }

    const [mark, color] = callIcon(step.state, tick, t);
    const safeName = sanitizeLine(step.name);
    const safeSummary = sanitizeLine(step.summary);
    const desc = safeSummary === "" ? "" : ` ${t.faint(safeSummary)}`;

    return truncate(`    ${color(mark)} ${t.muted(safeName)}${desc}`, contentWidth);
}

/** Render an `activity` group row (folded 1-line summary, live group + current step, open header, or lone thought). */
export function renderActivityRow(
    row: Extract<Row, { kind: "activity" }>,
    width: number,
    options: { selected: boolean; expanded: boolean; tick: number; activeTheme?: TuiTheme },
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const chevron = options.expanded ? "▾" : "▸";
    const safeSummary = sanitizeLine(row.summary);
    const prefix = row.live
        ? `  ${t.faint(chevron)} ${t.muted(spinnerFrame(options.tick))} `
        : `  ${t.faint(chevron)} `;
    const failedPart = row.failedCount > 0 ? t.danger(`${row.failedCount} failed`) : "";
    const loneStep = row.loneThought ? row.steps[0] : undefined;
    const loneLines = loneStep?.kind === "thinking" ? thoughtLineCount(loneStep.text) : 0;
    const metaPart =
        row.loneThought && !row.live && loneLines > 1
            ? t.faint(`${loneLines} lines`)
            : !row.live && row.durationMs !== undefined && row.durationMs > 0
              ? t.faint(formatDuration(row.durationMs))
              : "";
    const header = fitInlineLine(
        prefix,
        safeSummary,
        t.muted,
        [failedPart, metaPart],
        contentWidth,
        t,
    );
    const lines = [header];

    // Live folded group: show ONLY the single current step under the group line (skip redundant lone-thinking duplicate).
    if (
        !options.expanded &&
        row.live &&
        row.currentStep !== undefined &&
        !(row.loneThought && row.currentStep.kind === "thinking")
    ) {
        lines.push(renderLiveCurrentStep(row.currentStep, contentWidth, options.tick, t));
    }

    // Lone thought opened: render the thought's words directly under the group header.
    if (options.expanded && row.loneThought && loneStep?.kind === "thinking") {
        const bodyText = sanitizeMultiline(loneStep.text).trim();

        if (bodyText === "") {
            lines.push(t.muted(t.italic(loneStep.redacted ? "    (redacted)" : "    (loading…)")));
        } else {
            pushCappedRailLines(
                lines,
                bodyText,
                Math.max(10, contentWidth - 6),
                `    ${t.faint("│")} `,
                (s) => t.muted(t.italic(s)),
                t,
            );
        }
    }

    return withSelection(lines, options.selected, t);
}

/** Render a thinking step row (inside an open activity group, or standalone). */
export function renderThinkingStepRow(
    row: Extract<Row, { kind: "thinking" }>,
    width: number,
    options: { selected: boolean; expanded: boolean; tick: number; activeTheme?: TuiTheme },
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const inGroup = row.groupKey !== undefined;
    const indent = inGroup ? "    " : "  ";
    const railIndent = inGroup ? "      " : "    ";
    const count = thoughtLineCount(row.text);
    const label = row.live
        ? `${spinnerFrame(options.tick)} thinking…`
        : row.redacted === true
          ? "thought (redacted)"
          : row.partial === true && row.text === ""
            ? "thought (press e to load)"
            : count <= 1
              ? "thought"
              : `thought · ${count} lines`;
    const mark = row.live
        ? ""
        : inGroup
          ? `${t.faint("·")} `
          : `${t.faint(options.expanded ? "▾" : "▸")} `;
    const header = truncate(`${indent}${mark}${t.muted(t.italic(label))}`, contentWidth);

    if (!options.expanded) {
        return withSelection([header], options.selected, t);
    }

    const lines = [header];
    const bodyText = sanitizeMultiline(row.text).trim();

    if (bodyText === "") {
        lines.push(t.muted(t.italic(`${railIndent}${row.redacted ? "(redacted)" : "(loading…)"}`)));
    } else {
        pushCappedRailLines(
            lines,
            bodyText,
            Math.max(10, contentWidth - visibleWidth(railIndent) - 2),
            `${railIndent}${t.faint("│")} `,
            (s) => t.muted(t.italic(s)),
            t,
        );
    }

    return withSelection(lines, options.selected, t);
}

/** Render a tool-call step row (inside an open activity group, or standalone), expandable inline for args & result. */
export function renderCallStepRow(
    row: Extract<Row, { kind: "call" }>,
    width: number,
    options: { selected: boolean; expanded: boolean; tick: number; activeTheme?: TuiTheme },
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const inGroup = row.groupKey !== undefined;
    const indent = inGroup ? "    " : "  ";
    const railIndent = inGroup ? "      " : "    ";
    const [mark, color, stateWord] = callIcon(row.state, options.tick, t);
    const safeName = sanitizeLine(row.name);
    const safeSummary = sanitizeLine(row.summary);
    const prefix = `${indent}${color(mark)} ${t.bold(safeName)}${safeSummary === "" ? "" : " "}`;
    const statusSuffix =
        row.state === "failed"
            ? t.danger(shortCallFailure(row.result))
            : stateWord !== "" && row.state !== "running"
              ? color(stateWord)
              : "";
    const duration =
        row.durationMs !== undefined && row.durationMs > 0
            ? t.faint(formatDuration(row.durationMs))
            : "";
    const head = fitInlineLine(
        prefix,
        safeSummary,
        t.muted,
        [statusSuffix, contentWidth >= 44 ? duration : ""],
        contentWidth,
        t,
    );
    const lines = [head];

    if (options.expanded) {
        const rail = `${railIndent}${t.faint("│")} `;
        const inner = Math.max(10, contentWidth - visibleWidth(rail));
        const entries = Object.entries(row.args);

        if (entries.length > 0) {
            lines.push(`${rail}${t.muted(t.bold("args"))}`);

            for (const [key, value] of entries) {
                const safeKey = sanitizeLine(key);
                const raw = sanitizeMultiline(
                    typeof value === "string" ? value : JSON.stringify(value),
                );
                const clippedLen = row.argsClipped?.[key];
                const shown =
                    raw.length > MAX_ARG_VALUE_CHARS
                        ? `${raw.slice(0, MAX_ARG_VALUE_CHARS)}… (+${raw.length - MAX_ARG_VALUE_CHARS} chars)`
                        : raw;
                const clippedNote =
                    clippedLen !== undefined && clippedLen > raw.length
                        ? ` (${clippedLen - raw.length} more chars on server)`
                        : "";
                const full = `${t.cyan(safeKey)}${t.faint("=")}${shown.replace(/\n/g, "↵")}${t.faint(clippedNote)}`;

                for (const line of wrapTextWithAnsi(full, inner)) {
                    lines.push(`${rail}${line}`);
                }
            }
        }

        if (row.result !== undefined && row.result !== "") {
            lines.push(`${rail}${t.muted(t.bold(row.state === "running" ? "output" : "result"))}`);
            pushCappedRailLines(
                lines,
                sanitizeMultiline(row.result),
                inner,
                rail,
                row.state === "failed" ? t.danger : t.muted,
                t,
                MAX_EXPANDED_LINES * 2,
            );

            if (row.resultClipped !== undefined && row.resultClipped > row.result.length) {
                lines.push(
                    `${rail}${t.faint(`(${row.resultClipped - row.result.length} more chars clipped)`)}`,
                );
            }
        } else if (row.partial === true) {
            lines.push(`${rail}${t.faint("loading full call…")}`);
        }
    }

    if (row.link !== undefined) {
        lines.push(...renderLinkOut(row.link, width, t, railIndent));
    }

    return withSelection(lines, options.selected, t);
}
