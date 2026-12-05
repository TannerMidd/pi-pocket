/**
 * Home screen brand block for tall panes: a compact rounded `π` mark, accent "Pi Pocket" wordmark, and one quiet
 * metadata line (server host, signed-in person and role, and Pi Pocket version when known).
 */
import { fitSegments, spread, truncate } from "./format.ts";
import { formatHeader } from "./header.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

/** Minimum total terminal rows required before the brand block may replace the one-line header. */
export const BRAND_MIN_PANE_ROWS = 30;

/** From this height the brand block stays even when the list scrolls: the list still gets most of the pane. */
export const BRAND_ALWAYS_PANE_ROWS = 36;

/** Width at or above which the metadata line sits beside the emblem's bottom row instead of below it. */
export const BRAND_WIDE_MIN_WIDTH = 58;

/** Minimum list rows that must remain available for the brand block to show. */
const BRAND_MIN_LIST_ROWS = 6;

export interface HomeBrandInfo {
    serverBase?: string | undefined;
    me?: { id: string; name: string; role: string } | undefined;
    pocketVersion?: string | undefined;
    connection: "connecting" | "open" | "closed";
    signIn: boolean;
}

/** Extract a clean `host[:port]` label from a server base URL. */
export function formatServerHost(base: string | undefined): string {
    if (base === undefined || base.trim() === "") {
        return "";
    }

    try {
        const parsed = new URL(base);

        if (parsed.host !== "") {
            return sanitizeLine(parsed.host);
        }
    } catch {
        // Fall through to sanitized raw string.
    }

    return sanitizeLine(base.trim());
}

/** Build the quiet metadata segments: server host, signed-in person (name · role when distinct), and version. */
export function brandMetaSegments(info: HomeBrandInfo, activeTheme: TuiTheme = theme): string[] {
    const parts: string[] = [];
    const host = formatServerHost(info.serverBase);

    if (host !== "") {
        parts.push(activeTheme.muted(host));
    }

    if (info.me !== undefined) {
        const name = sanitizeLine(info.me.name).trim();
        const role = sanitizeLine(info.me.role).trim();

        if (name !== "") {
            parts.push(activeTheme.muted(name));

            if (role !== "" && role.toLowerCase() !== name.toLowerCase()) {
                parts.push(activeTheme.faint(role));
            }
        } else if (role !== "") {
            parts.push(activeTheme.faint(role));
        }
    }

    if (info.pocketVersion !== undefined) {
        const version = sanitizeLine(info.pocketVersion).trim().replace(/^v/i, "");

        if (version !== "") {
            parts.push(activeTheme.faint(`v${version}`));
        }
    }

    return parts;
}

/** Whether the brand block should replace the compact one-line header on the home screen. */
export function shouldShowBrandBlock(options: {
    paneRows: number;
    pickerHeight: number;
    brandChromeRows: number;
    listRowCount: number;
}): boolean {
    if (options.paneRows < BRAND_MIN_PANE_ROWS) {
        return false;
    }

    const listBudget = options.pickerHeight - options.brandChromeRows;

    if (listBudget < BRAND_MIN_LIST_ROWS) {
        return false;
    }

    return options.paneRows >= BRAND_ALWAYS_PANE_ROWS || options.listRowCount <= listBudget;
}

function connectionBadge(info: HomeBrandInfo, activeTheme: TuiTheme): string {
    if (info.signIn) {
        return activeTheme.danger("sign in again");
    }

    if (info.connection === "connecting") {
        return activeTheme.warning("connecting…");
    }

    if (info.connection === "closed") {
        return activeTheme.danger("offline");
    }

    return "";
}

/**
 * Render the 3-to-5-row home brand block, guaranteed to fit within `width` visible columns on every line.
 * On wide panes (`>= 58` cols), uses 3 visible emblem rows (with top & bottom blank spacers = 5 rows).
 * On narrow panes (`< 58` cols), places the quiet metadata line underneath the 3-row mark (4 visible rows + 1 spacer = 5 rows).
 */
export function renderBrandBlock(
    width: number,
    info: HomeBrandInfo,
    activeTheme: TuiTheme = theme,
): string[] {
    const frame = activeTheme.faint;
    const markTop = `  ${frame("╭───╮")}`;
    const markMid = `  ${frame("│")} ${activeTheme.accent(activeTheme.bold("π"))} ${frame("│")}`;
    const markBot = `  ${frame("╰───╯")}`;
    const wordmark = activeTheme.accent(activeTheme.bold("Pi Pocket"));
    const badge = connectionBadge(info, activeTheme);
    const titleLeft = `${markMid}  ${wordmark}`;
    const titleRow =
        badge === "" ? truncate(titleLeft, width) : spread(titleLeft, `${badge} `, width);
    const metaParts = brandMetaSegments(info, activeTheme);
    const sep = activeTheme.faint(" · ");

    if (width >= BRAND_WIDE_MIN_WIDTH) {
        const metaBudget = Math.max(8, width - 10);
        const metaText = fitSegments(metaParts, sep, metaBudget);
        const botRow = metaText === "" ? markBot : truncate(`${markBot}  ${metaText}`, width);

        return ["", truncate(markTop, width), titleRow, botRow, ""];
    }

    const lines = [truncate(markTop, width), titleRow, truncate(markBot, width)];

    if (metaParts.length > 0) {
        const metaText = fitSegments(metaParts, sep, Math.max(8, width - 3));

        if (metaText !== "") {
            lines.push(truncate(`  ${metaText}`, width));
        }
    }

    lines.push("");

    return lines;
}

/** Compact one-line picker header used when the pane is too short for the brand block. */
export function compactHomeHeader(
    info: HomeBrandInfo,
    width: number,
    activeTheme: TuiTheme = theme,
): string {
    return formatHeader(
        "picker",
        {
            connection: info.connection,
            signIn: info.signIn,
            error: undefined,
            me: info.me,
            session: undefined,
            missing: undefined,
            view: undefined,
        },
        width,
        activeTheme,
    );
}
