/**
 * Home screen right-hand preview pane and wide-pane layout geometry: caps list width at 100 cols, gives preview up
 * to 72 cols at `>= 110` cols, and renders grouped session metadata using ONLY in-memory `SessionSummary` fields.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
    ago,
    formatDuration,
    padToWidth,
    shortenPathTail,
    shortModelName,
    truncate,
} from "./format.ts";
import type { ModelSummary, SessionSummary } from "./live-types.ts";
import { sessionVisualState, styledSessionIcon } from "./picker-model.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

/** Minimum terminal width required to show the side-by-side session preview pane. */
export const PREVIEW_MIN_WIDTH = 110;

/** Width of the vertical divider between the list and preview (`" │ "`). */
export const PREVIEW_DIVIDER_WIDTH = 3;

/** Maximum columns allocated to the session list so titles and folders never drift apart on ultrawide panes. */
export const MAX_LIST_WIDTH = 100;

/** Maximum columns allocated to the right-hand preview pane on ultrawide panes. */
export const MAX_PREVIEW_WIDTH = 72;

const LABEL_COL = 11;

export interface HomeLayoutGeometry {
    /** Total width of the home block (top rule, summary, tabs, and list+preview share this width). */
    contentWidth: number;
    /** Width of the left session list column. */
    listWidth: number;
    /** Width of the right preview panel (`0` below `PREVIEW_MIN_WIDTH`). */
    previewWidth: number;
}

/**
 * Compute unified home block widths so the list stays capped at `<= 100` cols, the preview grows up to `72` cols
 * on wide panes, and the top rule/summary/tabs match the exact same block width.
 */
export function computeHomeLayout(paneWidth: number): HomeLayoutGeometry {
    if (paneWidth < PREVIEW_MIN_WIDTH) {
        const contentWidth = Math.min(paneWidth, MAX_LIST_WIDTH);

        return { contentWidth, listWidth: contentWidth, previewWidth: 0 };
    }

    const targetPreview = Math.max(38, Math.floor(paneWidth * 0.35));
    const listWidth = Math.min(MAX_LIST_WIDTH, paneWidth - PREVIEW_DIVIDER_WIDTH - targetPreview);
    const previewWidth = Math.min(MAX_PREVIEW_WIDTH, paneWidth - PREVIEW_DIVIDER_WIDTH - listWidth);
    const contentWidth = listWidth + PREVIEW_DIVIDER_WIDTH + previewWidth;

    return { contentWidth, listWidth, previewWidth };
}

function joinNonEmpty(parts: readonly string[], sep: string): string {
    return parts.filter((part) => part !== "").join(sep);
}

function previewStateLabel(state: ReturnType<typeof sessionVisualState>["state"]): string {
    switch (state) {
        case "waiting":
            return "Waiting";

        case "limited":
            return "Rate limited";

        case "working":
            return "Working";

        case "failed":
            return "Failed";

        case "done":
            return "Finished";

        case "archived":
            return "Archived";

        case "idle":
            return "Idle";
    }
}

function formatAgeLabel(at: number, now: number): string {
    const short = ago(at, now);

    return short === "now" ? "just now" : `${short} ago`;
}

function resolveModelLabel(
    modelId: string | undefined,
    models: readonly ModelSummary[] | undefined,
): string {
    if (modelId === undefined || modelId.trim() === "") {
        return "";
    }

    const matched = models?.find((each) => each.id === modelId);
    const raw = matched?.name ?? modelId;

    return shortModelName(sanitizeLine(raw));
}

function formatSubagentsSummary(subagents: SessionSummary["subagents"]): string {
    if (subagents === undefined) {
        return "";
    }

    const parts: string[] = [];

    if ((subagents.waiting ?? 0) > 0) {
        parts.push(`${subagents.waiting} waiting`);
    }

    if ((subagents.busy ?? 0) > 0) {
        parts.push(`${subagents.busy} working`);
    }

    if ((subagents.failed ?? 0) > 0) {
        parts.push(`${subagents.failed} failed`);
    }

    if ((subagents.done ?? 0) > 0) {
        parts.push(`${subagents.done} done`);
    }

    return parts.join(", ");
}

function pushWrapped(
    out: string[],
    text: string,
    inner: number,
    maxLines: number,
    style: (line: string) => string,
): void {
    const clean = sanitizeLine(text).trim();

    if (clean === "") {
        return;
    }

    const wrapped = wrapTextWithAnsi(clean, Math.max(8, inner));
    const shown = wrapped.slice(0, maxLines);

    for (let i = 0; i < shown.length; i++) {
        let line = shown[i]!;

        if (i === shown.length - 1 && wrapped.length > maxLines) {
            line = truncate(`${line}…`, inner);
        } else {
            line = truncate(line, inner);
        }

        out.push(` ${style(line)}`);
    }
}

function pushMetaRow(
    out: string[],
    label: string,
    value: string,
    inner: number,
    t: TuiTheme,
    styleValue: (text: string) => string = (text) => text,
): void {
    const clean = sanitizeLine(value).trim();

    if (clean === "") {
        return;
    }

    const valueWidth = Math.max(8, inner - LABEL_COL);
    const paddedLabel = t.faint(label.padEnd(LABEL_COL));
    const shownValue = styleValue(truncate(clean, valueWidth));

    out.push(` ${paddedLabel}${shownValue}`);
}

/**
 * Render the preview pane for `session`, grouped with one blank line between non-empty groups, capped to `height`
 * lines, and guaranteed `<= width` visible columns per line. Absent fields are omitted with no placeholders.
 */
export function renderSessionPreview(
    session: SessionSummary,
    width: number,
    height: number,
    options: {
        now: number;
        serverHome?: string | undefined;
        unread: boolean;
        models?: readonly ModelSummary[];
        activeTheme?: TuiTheme;
    },
): string[] {
    const t = options.activeTheme ?? theme;
    const inner = Math.max(12, width - 2);
    const visual = sessionVisualState(session, options.unread);
    const stateName = previewStateLabel(visual.state);
    // Avoid repeating a middle dot (`#658 · · Idle`) when the state's list glyph is already `·`.
    const stateText = visual.state === "idle" ? stateName : `${visual.icon} ${stateName}`;
    const stateBadge = styledSessionIcon(visual.state, stateText, t);
    const sep = t.faint(" · ");

    // Group 1: Eyebrow (`#id · State`) and bold title.
    const headerGroup: string[] = [];
    const eyebrow = joinNonEmpty([t.faint(`#${session.id}`), stateBadge], sep);

    headerGroup.push(truncate(` ${eyebrow}`, width));
    pushWrapped(headerGroup, session.title ?? "New session", inner, 3, (line) => t.bold(line));

    // Group 2: Workspace context (folder, branch/worktree, model).
    const contextGroup: string[] = [];
    const valueWidth = Math.max(8, inner - LABEL_COL);

    if (session.cwd.trim() !== "") {
        const folder = shortenPathTail(sanitizeLine(session.cwd), valueWidth, options.serverHome);

        pushMetaRow(contextGroup, "Folder", folder, inner, t, (v) => t.muted(v));
    }

    const branch = session.worktree?.branch ?? session.branch;

    if (branch !== undefined && branch.trim() !== "") {
        pushMetaRow(contextGroup, "Branch", `⎇ ${sanitizeLine(branch)}`, inner, t, (v) =>
            t.cyan(v),
        );
    }

    if (session.worktree !== undefined) {
        const source = sanitizeLine(session.worktree.source).trim();
        const wtPath = sanitizeLine(session.worktree.path).trim();
        const cwd = sanitizeLine(session.cwd).trim();

        if (source !== "" && source !== cwd) {
            const prefix = "from ";
            const shownSource = shortenPathTail(
                source,
                Math.max(8, valueWidth - prefix.length),
                options.serverHome,
            );

            pushMetaRow(contextGroup, "Worktree", `${prefix}${shownSource}`, inner, t, (v) =>
                t.muted(v),
            );
        } else if (wtPath !== "" && wtPath !== cwd) {
            const shownPath = shortenPathTail(wtPath, valueWidth, options.serverHome);

            pushMetaRow(contextGroup, "Worktree", shownPath, inner, t, (v) => t.muted(v));
        }
    }

    const modelLabel = resolveModelLabel(session.model, options.models);

    if (modelLabel !== "") {
        pushMetaRow(contextGroup, "Model", modelLabel, inner, t, (v) => t.muted(v));
    }

    // Group 3: Timing and live activity (updated, created, queued, limit, subagents, tasks, people).
    const activityGroup: string[] = [];

    if (Number.isFinite(session.updatedAt)) {
        pushMetaRow(
            activityGroup,
            "Updated",
            formatAgeLabel(session.updatedAt, options.now),
            inner,
            t,
            (v) => t.muted(v),
        );
    }

    if (
        Number.isFinite(session.createdAt) &&
        Number.isFinite(session.updatedAt) &&
        session.updatedAt - session.createdAt >= 60_000
    ) {
        pushMetaRow(
            activityGroup,
            "Started",
            formatAgeLabel(session.createdAt, options.now),
            inner,
            t,
            (v) => t.muted(v),
        );
    }

    if ((session.queued ?? 0) > 0) {
        const q = session.queued!;

        pushMetaRow(activityGroup, "Queued", `${q} message${q === 1 ? "" : "s"}`, inner, t, (v) =>
            t.accent(v),
        );
    }

    if (session.limited !== undefined && Number.isFinite(session.limited)) {
        const remaining = session.limited - options.now;
        const limitText =
            remaining > 1000 ? `resumes in ${formatDuration(remaining)}` : "provider limit";

        pushMetaRow(activityGroup, "Limit", limitText, inner, t, (v) => t.warning(v));
    }

    const subagentText = formatSubagentsSummary(session.subagents);

    if (subagentText !== "") {
        pushMetaRow(activityGroup, "Subagents", subagentText, inner, t, (v) => t.muted(v));
    }

    if ((session.background ?? 0) > 0) {
        pushMetaRow(activityGroup, "Tasks", `${session.background} running`, inner, t, (v) =>
            t.cyan(v),
        );
    }

    if (session.people !== undefined && session.people.length > 0) {
        const names = session.people
            .map((person) => sanitizeLine(person.name).trim())
            .filter(Boolean)
            .join(", ");

        if (names !== "") {
            pushMetaRow(activityGroup, "People", names, inner, t, (v) => t.muted(v));
        }
    }

    // Group 4: Attention callout (what it waits for, or last failure reason).
    const detailGroup: string[] = [];

    if (session.waiting === true || session.approval !== undefined) {
        const approval = session.approval;
        const baseHeading =
            approval?.form === true ? "Pi asks a question" : "Waits for your approval";
        const extra =
            approval !== undefined && approval.count > 1 ? ` (+${approval.count - 1} more)` : "";

        detailGroup.push(truncate(` ${t.magenta(t.bold(`${baseHeading}${extra}`))}`, width));

        if (approval !== undefined) {
            const tool = sanitizeLine(approval.tool).trim();
            const subject = sanitizeLine(approval.subject).trim();
            const subjectLine = joinNonEmpty([tool, subject], " · ");

            if (subjectLine !== "") {
                pushWrapped(detailGroup, subjectLine, inner, 3, (line) => line);
            }

            const reason = sanitizeLine(approval.reason).trim();

            if (reason !== "" && reason !== subject) {
                pushWrapped(detailGroup, reason, inner, 2, (line) => t.muted(line));
            }
        }
    } else if (session.failed === true) {
        detailGroup.push(truncate(` ${t.danger(t.bold("Last run failed"))}`, width));

        if (session.failure !== undefined && session.failure.trim() !== "") {
            pushWrapped(detailGroup, session.failure, inner, 4, (line) => t.muted(line));
        }
    }

    const groups = [headerGroup, contextGroup, activityGroup, detailGroup].filter(
        (group) => group.length > 0,
    );
    const lines: string[] = [];

    for (let i = 0; i < groups.length; i++) {
        if (i > 0) {
            lines.push("");
        }

        lines.push(...groups[i]!);
    }

    const capped = lines.slice(0, Math.max(1, height));

    return capped.map((line) => (visibleWidth(line) <= width ? line : truncate(line, width)));
}

/** Join the left session list lines and right-hand preview pane across `bodyHeight` rows. */
export function renderSplitPreviewBody(
    listLines: readonly string[],
    selected: SessionSummary,
    layout: HomeLayoutGeometry,
    bodyHeight: number,
    options: {
        now: number;
        serverHome?: string | undefined;
        unread: boolean;
        models?: readonly ModelSummary[];
        activeTheme?: TuiTheme;
    },
): string[] {
    const t = options.activeTheme ?? theme;
    const previewLines = renderSessionPreview(selected, layout.previewWidth, bodyHeight, options);
    const divider = ` ${t.faint("│")} `;
    const out: string[] = [];

    for (let i = 0; i < bodyHeight; i++) {
        out.push(
            `${padToWidth(listLines[i] ?? "", layout.listWidth)}${divider}${truncate(previewLines[i] ?? "", layout.previewWidth)}`,
        );
    }

    return out;
}
