/**
 * Responsive Markdown table renderer extracted from `markdown.ts`: draws crisp Unicode box tables when columns fit
 * cleanly and switches automatically to stacked `column: value` cards on narrow (44-col) panes.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Token, Tokens } from "marked";
import { truncate, wrapIndented } from "./format.ts";
import type { TuiTheme } from "./theme.ts";

function alignCell(
    text: string,
    colWidth: number,
    align: "center" | "left" | "right" | null,
): string {
    const shown = truncate(text, colWidth);
    const pad = Math.max(0, colWidth - visibleWidth(shown));

    if (align === "right") {
        return `${" ".repeat(pad)}${shown}`;
    }

    if (align === "center") {
        const left = Math.floor(pad / 2);

        return `${" ".repeat(left)}${shown}${" ".repeat(pad - left)}`;
    }

    return `${shown}${" ".repeat(pad)}`;
}

/**
 * Render a Markdown table: uses a crisp Unicode box table when columns fit cleanly, or switches to a stacked
 * `column: value` card layout when narrow panes (e.g. 44 cols) would otherwise crush the table.
 */
export function renderMarkdownTable(
    token: Tokens.Table,
    width: number,
    indent: string,
    t: TuiTheme,
    renderInline: (tokens: readonly Token[] | undefined, t: TuiTheme) => string,
): string[] {
    const inner = Math.max(12, width - visibleWidth(indent));
    const numCols = token.header.length;

    if (numCols === 0) {
        return [];
    }

    const headers = token.header.map((cell) => renderInline(cell.tokens, t));
    const rows = token.rows.map((row) => row.map((cell) => renderInline(cell.tokens, t)));
    const naturalWidths = headers.map((h, c) => {
        let maxW = visibleWidth(h);

        for (let r = 0; r < rows.length; r++) {
            maxW = Math.max(maxW, visibleWidth(rows[r]?.[c] ?? ""));
        }

        return Math.max(1, maxW);
    });
    const minWidths = naturalWidths.map((w) => Math.min(w, Math.max(6, Math.min(w, 10))));
    const chrome = 3 * numCols + 1;
    const naturalTotal = naturalWidths.reduce((sum, w) => sum + w, 0) + chrome;
    const minTotal = minWidths.reduce((sum, w) => sum + w, 0) + chrome;

    if (minTotal > inner) {
        const lines: string[] = [];
        const cardRule = `${indent}${t.accent("▎")} `;
        const bodyRule = `${indent}${t.faint("│")} `;
        const contPad = `${indent}${t.faint("│")}   `;

        // Finding 60: header-only tables (zero body rows) must still render their column headers in stacked mode.
        if (rows.length === 0) {
            const headerSummary = headers.map((h) => t.bold(h)).join(t.faint(" · "));

            for (const line of wrapIndented(headerSummary, cardRule, bodyRule, width)) {
                lines.push(line);
            }

            lines.push(`${bodyRule}${t.muted("(no rows)")}`);

            return lines;
        }

        for (let r = 0; r < rows.length; r++) {
            if (r > 0) {
                lines.push("");
            }

            const row = rows[r]!;
            const lead = row[0] ?? "";

            for (const line of wrapIndented(
                t.bold(lead),
                cardRule,
                `${indent}${t.faint("│")} `,
                width,
            )) {
                lines.push(line);
            }

            for (let c = 1; c < numCols; c++) {
                const colName = headers[c] ?? `Col ${c + 1}`;
                const val = row[c] ?? "";
                const entry = `${t.muted(`${colName}:`)} ${val}`;

                for (const line of wrapIndented(entry, bodyRule, contPad, width)) {
                    lines.push(line);
                }
            }
        }

        return lines;
    }

    const colWidths = [...naturalWidths];

    if (naturalTotal > inner) {
        let excess = naturalTotal - inner;

        while (excess > 0) {
            let widest = -1;
            let bestSlack = 0;

            for (let c = 0; c < numCols; c++) {
                const slack = colWidths[c]! - minWidths[c]!;

                if (slack > bestSlack) {
                    bestSlack = slack;
                    widest = c;
                }
            }

            if (widest === -1) {
                break;
            }

            colWidths[widest] = colWidths[widest]! - 1;
            excess--;
        }
    }

    const border = t.faint;
    const hRule = (left: string, mid: string, right: string) =>
        `${indent}${border(left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right)}`;

    const renderDataRow = (cells: readonly string[], isHeader: boolean): string[] => {
        const wrappedCols = colWidths.map((w, c) => {
            const raw = cells[c] ?? "";
            const wrapped = wrapTextWithAnsi(isHeader ? t.bold(raw) : raw, w);

            return wrapped.length === 0 ? [""] : wrapped;
        });
        const rowHeight = wrappedCols.reduce((m, col) => Math.max(m, col.length), 1);
        const rowLines: string[] = [];

        for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
            const parts = colWidths.map((w, c) =>
                alignCell(wrappedCols[c]![lineIdx] ?? "", w, token.align[c] ?? null),
            );

            rowLines.push(
                `${indent}${border("│")} ${parts.join(` ${border("│")} `)} ${border("│")}`,
            );
        }

        return rowLines;
    };

    const out: string[] = [hRule("┌", "┬", "┐")];

    for (const line of renderDataRow(headers, true)) {
        out.push(line);
    }

    out.push(hRule("├", "┼", "┤"));

    for (let r = 0; r < rows.length; r++) {
        for (const line of renderDataRow(rows[r]!, false)) {
            out.push(line);
        }
    }

    out.push(hRule("└", "┴", "┘"));

    return out;
}
