/**
 * Home screen empty state: a centered, balanced message for when there are no sessions yet (with the 3 start keys)
 * or when an active filter matches nothing (with how to clear it).
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { truncate } from "./format.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

function centerLine(line: string, width: number): string {
    const shown = visibleWidth(line) <= width ? line : truncate(line, width);
    const pad = Math.max(0, Math.floor((width - visibleWidth(shown)) / 2));

    return `${" ".repeat(pad)}${shown}`;
}

function centerBlock(lines: readonly string[], width: number): string[] {
    let blockWidth = 0;

    for (const line of lines) {
        blockWidth = Math.max(blockWidth, visibleWidth(line));
    }

    const pad = Math.max(0, Math.floor((width - Math.min(width, blockWidth)) / 2));
    const margin = " ".repeat(pad);

    return lines.map((line) => {
        const shown = `${margin}${line}`;

        return visibleWidth(shown) <= width ? shown : truncate(shown, width);
    });
}

/**
 * Wrap a short sentence cleanly inside `maxWidth`, balancing two-line breaks so no single orphan word sits alone on
 * the second line.
 */
export function balanceSentence(sentence: string, maxWidth: number): string[] {
    const clean = sentence.trim();

    if (clean === "" || visibleWidth(clean) <= maxWidth) {
        return clean === "" ? [] : [clean];
    }

    const words = clean.split(/\s+/);

    if (words.length >= 3) {
        let bestSplit = -1;
        let bestScore = Infinity;

        for (let i = 1; i < words.length; i++) {
            const left = words.slice(0, i).join(" ");
            const right = words.slice(i).join(" ");
            const lw = visibleWidth(left);
            const rw = visibleWidth(right);

            if (lw > maxWidth || rw > maxWidth) {
                continue;
            }

            // Penalize leaving a single orphan word on either line.
            const orphanPenalty = i === 1 || i === words.length - 1 ? 100 : 0;
            const score = Math.abs(lw - rw) + orphanPenalty;

            if (score < bestScore) {
                bestScore = score;
                bestSplit = i;
            }
        }

        if (bestSplit > 0) {
            return [words.slice(0, bestSplit).join(" "), words.slice(bestSplit).join(" ")];
        }
    }

    return wrapTextWithAnsi(clean, Math.max(12, maxWidth));
}

function formatKeyList(
    items: readonly { key: string; label: string; accent?: boolean }[],
    width: number,
    t: TuiTheme,
): string[] {
    const styleKey = (item: { key: string; accent?: boolean }) =>
        item.accent === true ? t.accent(t.bold(item.key)) : t.bold(item.key);
    const inline = items
        .map((item) => `${styleKey(item)} ${t.muted(item.label)}`)
        .join(t.faint("  ·  "));

    if (visibleWidth(inline) <= width - 4) {
        return [centerLine(inline, width)];
    }

    let keyCol = 0;

    for (const item of items) {
        keyCol = Math.max(keyCol, visibleWidth(item.key));
    }

    const stacked = items.map((item) => {
        const pad = " ".repeat(Math.max(0, keyCol - visibleWidth(item.key)));

        return `${styleKey(item)}${pad}  ${t.muted(item.label)}`;
    });

    return centerBlock(stacked, width);
}

/**
 * Render the centered empty-state block inside `width × height`.
 * Never overflows `width` or `height`, avoids orphan wrapped words, and never truncates hints mid-word.
 */
export function renderEmptyState(options: {
    width: number;
    height: number;
    filter: string;
    archivedCount: number;
    activeTheme?: TuiTheme;
}): string[] {
    const { width, height, archivedCount } = options;
    const t = options.activeTheme ?? theme;
    const trimmedFilter = sanitizeLine(options.filter).trim();
    const inner = Math.max(20, Math.min(64, width - 4));
    const content: string[] = [];

    if (trimmedFilter !== "") {
        const shownQuery = truncate(trimmedFilter, Math.max(8, inner - 22));
        const sentence = `No sessions match "${shownQuery}".`;

        for (const line of balanceSentence(sentence, inner)) {
            content.push(centerLine(t.muted(line), width));
        }

        content.push("");
        content.push(
            ...formatKeyList(
                [
                    { key: "Esc", label: "clear filter", accent: true },
                    { key: "n / Ctrl+N", label: "new session" },
                ],
                width,
                t,
            ),
        );
    } else {
        const sentence =
            archivedCount > 0
                ? `No active sessions (${archivedCount} archived).`
                : width < 48
                  ? "No sessions yet — start a new one."
                  : "No sessions yet — start one in any folder.";

        for (const line of balanceSentence(sentence, inner)) {
            content.push(centerLine(t.muted(line), width));
        }

        content.push("");
        const keys: { key: string; label: string; accent?: boolean }[] = [
            { key: "n / Ctrl+N", label: "new session", accent: true },
            { key: "/", label: "filter" },
            { key: "?", label: "help" },
        ];

        if (archivedCount > 0) {
            keys.push({ key: "a", label: "show archived" });
        }

        content.push(...formatKeyList(keys, width, t));
    }

    const available = Math.max(content.length, height);
    const spare = Math.max(0, available - content.length);
    const topPad = Math.min(4, Math.floor(spare / 3));
    const lines = [...Array.from({ length: topPad }, () => ""), ...content];

    return lines.slice(0, Math.max(1, height));
}
