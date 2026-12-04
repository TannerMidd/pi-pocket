/**
 * pocket-tui's Tokyo Night theme: truecolor when `COLORTERM` says so, 256-color fallback otherwise, and plain text
 * when `NO_COLOR` is set. Keeps the terminal's own background so text stays readable on both dark and light terminals.
 */
import { initTheme, highlightCode as piHighlightCode } from "@earendil-works/pi-coding-agent";
import {
    backgroundAnsi,
    foregroundAnsi,
    type MarkdownTheme,
    parseColor,
    type SelectListTheme,
    type TerminalColorMode,
} from "@earendil-works/pi-tui";

/**
 * Pi Pocket's Tokyo Night palette, tuned for >=3:1 contrast on both dark (#1a1b26) and light (#f5f5f7) terminal
 * backgrounds while keeping Tokyo Night's dark surface bar (#20212d) crisp.
 */
export const PALETTE = {
    text: "#c0caf5",
    body: "#a9b1d6",
    muted: "#6f7696",
    faint: "#606785",
    accent: "#5682e3",
    danger: "#df5270",
    warning: "#bd8022",
    success: "#4e963e",
    magenta: "#9568db",
    cyan: "#2a8b9c",
    orange: "#cf6b46",
    surface: "#20212d",
    border: "#2d2f3d",
} as const;

export type PaletteColor = keyof typeof PALETTE;
export type ColorMode = TerminalColorMode | "none";

/** Detect color support from environment variables (`NO_COLOR`, `COLORTERM`). */
export function detectColorMode(env: NodeJS.ProcessEnv = process.env): ColorMode {
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
        return "none";
    }

    const colorterm = (env.COLORTERM ?? "").toLowerCase();

    if (colorterm.includes("truecolor") || colorterm.includes("24bit")) {
        return "truecolor";
    }

    return "256color";
}

let highlighterReady = false;

function highlightCodeSafe(code: string, lang: string | undefined, mode: ColorMode): string[] {
    if (mode === "none" || lang === undefined || lang.trim() === "") {
        return code.split("\n");
    }

    try {
        if (!highlighterReady) {
            initTheme("dark", false);
            highlighterReady = true;
        }

        return piHighlightCode(code, lang);
    } catch {
        return code.split("\n");
    }
}

const sgr = (open: string, close: string) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;

export interface TuiTheme {
    readonly mode: ColorMode;
    readonly bold: (text: string) => string;
    readonly dim: (text: string) => string;
    readonly italic: (text: string) => string;
    readonly underline: (text: string) => string;
    readonly strikethrough: (text: string) => string;
    readonly inverse: (text: string) => string;
    readonly fg: (color: PaletteColor) => (text: string) => string;
    readonly text: (text: string) => string;
    readonly body: (text: string) => string;
    readonly muted: (text: string) => string;
    readonly faint: (text: string) => string;
    readonly accent: (text: string) => string;
    readonly danger: (text: string) => string;
    readonly warning: (text: string) => string;
    readonly success: (text: string) => string;
    readonly magenta: (text: string) => string;
    readonly cyan: (text: string) => string;
    readonly orange: (text: string) => string;
    readonly border: (text: string) => string;
    /** Surface bar with paired light text on dark surface (readable on both light and dark terminals). */
    readonly bar: (text: string) => string;
    /** Compact badge on the surface color. */
    readonly chip: (text: string, color?: PaletteColor) => string;
    readonly markdown: MarkdownTheme;
    readonly select: SelectListTheme;
}

/** Build a theme instance for `mode` (`truecolor`, `256color`, or `none`). */
export function createTheme(mode: ColorMode = detectColorMode()): TuiTheme {
    const plain = (text: string) => text;
    const fgCodes = new Map<PaletteColor, string>();
    const bgCodes = new Map<PaletteColor, string>();

    if (mode !== "none") {
        for (const [name, hex] of Object.entries(PALETTE) as [PaletteColor, string][]) {
            const parsed = parseColor(hex);

            fgCodes.set(name, foregroundAnsi(parsed, mode));
            bgCodes.set(name, backgroundAnsi(parsed, mode));
        }
    }

    const fg = (color: PaletteColor): ((text: string) => string) => {
        if (mode === "none") {
            return plain;
        }

        const open = fgCodes.get(color)!;

        return (text: string) => `${open}${text}\x1b[39m`;
    };

    const boldFn = sgr("1", "22");
    const dimFn = sgr("2", "22");
    const italicFn = sgr("3", "23");
    const underlineFn = sgr("4", "24");
    const strikethroughFn = sgr("9", "29");
    const inverseFn = sgr("7", "27");

    const textFg = fg("text");
    const bodyFg = fg("body");
    const mutedFg = fg("muted");
    const faintFg = fg("faint");
    const accentFg = fg("accent");
    const dangerFg = fg("danger");
    const warningFg = fg("warning");
    const successFg = fg("success");
    const magentaFg = fg("magenta");
    const cyanFg = fg("cyan");
    const orangeFg = fg("orange");
    const borderFg = fg("border");

    const surfaceBg = bgCodes.get("surface") ?? "";
    const textOpen = fgCodes.get("text") ?? "";

    const bar = (text: string): string => {
        if (mode === "none") {
            return inverseFn(text);
        }

        // Re-apply surface background after any inner fg resets, without touching the terminal's own canvas.
        return `${surfaceBg}${textOpen}${text}\x1b[39;49m`;
    };

    const chip = (text: string, color: PaletteColor = "accent"): string => {
        if (mode === "none") {
            return `[${text}]`;
        }

        const colorOpen = fgCodes.get(color)!;

        return `${surfaceBg}${colorOpen} ${text} \x1b[39;49m`;
    };

    // Prose and code block text keep the terminal's default foreground so it stays crisp on light and dark backgrounds.
    const markdown: MarkdownTheme = {
        heading: (text) => boldFn(accentFg(text)),
        link: (text) => underlineFn(accentFg(text)),
        linkUrl: mutedFg,
        code: cyanFg,
        codeBlock: plain,
        codeBlockBorder: faintFg,
        quote: (text) => italicFn(mutedFg(text)),
        quoteBorder: faintFg,
        hr: faintFg,
        listBullet: accentFg,
        bold: boldFn,
        italic: italicFn,
        strikethrough: strikethroughFn,
        underline: underlineFn,
        highlightCode: (code, lang) => highlightCodeSafe(code, lang, mode),
    };

    const select: SelectListTheme = {
        selectedPrefix: accentFg,
        selectedText: (text) => boldFn(accentFg(text)),
        description: mutedFg,
        scrollInfo: mutedFg,
        noMatch: mutedFg,
    };

    return {
        mode,
        bold: boldFn,
        dim: dimFn,
        italic: italicFn,
        underline: underlineFn,
        strikethrough: strikethroughFn,
        inverse: inverseFn,
        fg,
        text: textFg,
        body: bodyFg,
        muted: mutedFg,
        faint: faintFg,
        accent: accentFg,
        danger: dangerFg,
        warning: warningFg,
        success: successFg,
        magenta: magentaFg,
        cyan: cyanFg,
        orange: orangeFg,
        border: borderFg,
        bar,
        chip,
        markdown,
        select,
    };
}

/** Active theme for the process. */
export const theme: TuiTheme = createTheme();

export const bold = theme.bold;
export const dim = theme.dim;
export const italic = theme.italic;
export const underline = theme.underline;
export const strikethrough = theme.strikethrough;
export const inverse = theme.inverse;

export const red = theme.danger;
export const green = theme.success;
export const yellow = theme.warning;
export const blue = theme.accent;
export const magenta = theme.magenta;
export const cyan = theme.cyan;
export const orange = theme.orange;
export const muted = theme.muted;
export const faint = theme.faint;

export const markdownTheme: MarkdownTheme = theme.markdown;
export const selectTheme: SelectListTheme = theme.select;
