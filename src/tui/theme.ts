/**
 * pocket-tui's Tokyo Night theme: truecolor when `COLORTERM` says so, 256-color fallback otherwise, and plain text
 * when `NO_COLOR` is set. Keeps the terminal's own background so text stays readable on both dark and light terminals.
 */
import { initTheme, highlightCode as piHighlightCode } from "@earendil-works/pi-coding-agent";
import {
    backgroundAnsi,
    type Color,
    colorToOklch,
    foregroundAnsi,
    mixColors,
    oklchColor,
    parseColor,
    parseTerminalColorSchemeReport,
    type RgbColor,
    rgbColor,
    type SelectListTheme,
    type TerminalColorMode,
    type TerminalColorScheme,
} from "@earendil-works/pi-tui";

export { parseTerminalColorSchemeReport, type RgbColor, type TerminalColorScheme };

/** Default user-message band tints when dark/light scheme is known without an OSC 11 background RGB. */
export const USER_BAND_TINTS = {
    dark: "#24283b",
    light: "#e8ecf6",
} as const;

/**
 * Pi Pocket's Tokyo Night palette, tuned for >=3:1 contrast on both dark (#1a1b26) and light (#f5f5f7) terminal
 * backgrounds while keeping Tokyo Night's dark surface bar (#20212d) crisp.
 */
export const PALETTE = {
    text: "#c0caf5",
    body: "#a9b1d6",
    muted: "#6f7696",
    faint: "#6b7290",
    accent: "#5682e3",
    danger: "#df5270",
    warning: "#a87018",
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

/**
 * Detect initial terminal color scheme from environment variables (`POCKET_TUI_THEME`, `COLORFGBG`).
 * Returns `undefined` when unknown so the TUI never guesses dark on a light terminal.
 */
export function detectInitialColorScheme(
    env: NodeJS.ProcessEnv = process.env,
): TerminalColorScheme | undefined {
    const explicit = (env.POCKET_TUI_THEME ?? "").trim().toLowerCase();

    if (explicit === "dark" || explicit === "light") {
        return explicit;
    }

    const fgbg = (env.COLORFGBG ?? "").trim();

    if (fgbg !== "") {
        const parts = fgbg.split(";");
        const bgStr = parts.at(-1)?.trim() ?? "";

        if (/^\d+$/.test(bgStr)) {
            const bg = Number(bgStr);

            if ((bg >= 0 && bg <= 6) || bg === 8) {
                return "dark";
            }

            if (bg === 7 || (bg >= 9 && bg <= 15)) {
                return "light";
            }
        }
    }

    return undefined;
}

/** Classify an OSC 11 terminal background RGB color as dark or light using perceptual OKLCH lightness. */
export function schemeFromRgb(bg: RgbColor): TerminalColorScheme {
    return colorToOklch(rgbColor(bg.r, bg.g, bg.b)).l < 0.5 ? "dark" : "light";
}

/**
 * Choose a quiet user-message band tint a few steps from the terminal background.
 * Uses OKLCH mixing when the terminal's exact OSC 11 background RGB is known, else a calm dark/light tint.
 */
export function computeUserBandColor(scheme: TerminalColorScheme, terminalBg?: RgbColor): Color {
    if (terminalBg === undefined) {
        return parseColor(USER_BAND_TINTS[scheme]);
    }

    const bg = rgbColor(terminalBg.r, terminalBg.g, terminalBg.b);
    const accent = parseColor(PALETTE.accent);
    const mixed = mixColors(bg, accent, scheme === "dark" ? 0.14 : 0.09, "oklch");
    const ch = colorToOklch(mixed);
    const bgCh = colorToOklch(bg);
    const targetL =
        scheme === "dark" ? Math.max(bgCh.l + 0.055, 0.24) : Math.min(bgCh.l - 0.045, 0.945);

    return oklchColor(Math.min(0.97, Math.max(0.18, targetL)), Math.min(ch.c, 0.03), ch.h);
}

let highlighterReady = false;

/**
 * Adapt `pi-coding-agent`'s dark syntax-highlight truecolor SGR escapes so highlighted code stays crisp (>= 3.0:1
 * contrast) on BOTH dark (#1a1b26) and light (#f5f5f7) terminal backgrounds without forcing a dark block canvas:
 * - bright neutral grays (identifiers/punctuation) reset to the terminal's default foreground (`\x1b[39m`)
 * - overly bright chromatic tokens scale down into mid-luminance dual-contrast range
 */
export function adaptHighlightForLightAndDark(line: string): string {
    return line.replace(
        /\x1b\[38;2;(\d+);(\d+);(\d+)m/g,
        (_match, rStr: string, gStr: string, bStr: string) => {
            const r = Number(rStr);
            const g = Number(gStr);
            const b = Number(bStr);
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);

            const toLin = (c: number) => {
                const n = c / 255;

                return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
            };

            const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);

            // Bright neutral gray (e.g. #dee0e1): use terminal's native default foreground on both dark & light.
            if (max - min < 26 && lum > 0.32) {
                return "\x1b[39m";
            }

            // Chromatic color too light for white backgrounds: gently darken to dual-contrast mid-luminance.
            if (lum > 0.22) {
                const factor = Math.sqrt(0.2 / lum);
                const nr = Math.max(0, Math.min(255, Math.round(r * factor)));
                const ng = Math.max(0, Math.min(255, Math.round(g * factor)));
                const nb = Math.max(0, Math.min(255, Math.round(b * factor)));

                return `\x1b[38;2;${nr};${ng};${nb}m`;
            }

            return `\x1b[38;2;${r};${g};${b}m`;
        },
    );
}

function highlightCodeSafe(code: string, lang: string | undefined, mode: ColorMode): string[] {
    if (mode === "none" || lang === undefined || lang.trim() === "") {
        return code.split("\n");
    }

    try {
        if (!highlighterReady) {
            initTheme("dark", false);
            highlighterReady = true;
        }

        return piHighlightCode(code, lang).map(adaptHighlightForLightAndDark);
    } catch {
        return code.split("\n");
    }
}

const sgr = (open: string, close: string) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;

export interface ThemeOptions {
    scheme?: TerminalColorScheme | undefined;
    terminalBg?: RgbColor | undefined;
}

export interface TuiTheme {
    readonly mode: ColorMode;
    readonly scheme: TerminalColorScheme | undefined;
    /** Truecolor ANSI background escape for the user-message band, or `undefined` when band is disabled. */
    readonly userBandBg: string | undefined;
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
    /** Full-width user-message band tint (re-applied across resets), or identity when band is disabled. */
    readonly band: (text: string) => string;
    /** Compact badge on the surface color. */
    readonly chip: (text: string, color?: PaletteColor) => string;
    readonly highlightCode: (code: string, lang: string | undefined) => string[];
    readonly select: SelectListTheme;
}

/** Build a theme instance for `mode` (`truecolor`, `256color`, or `none`) and optional terminal color scheme. */
export function createTheme(
    mode: ColorMode = detectColorMode(),
    options: ThemeOptions = {},
): TuiTheme {
    const scheme =
        options.scheme ??
        (options.terminalBg === undefined ? undefined : schemeFromRgb(options.terminalBg));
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
    // Paint a tinted band only in truecolor mode when the terminal's dark/light scheme is known.
    const userBandBg =
        mode === "truecolor" && scheme !== undefined
            ? backgroundAnsi(computeUserBandColor(scheme, options.terminalBg), "truecolor")
            : undefined;

    const bar = (text: string): string => {
        if (mode === "none") {
            return inverseFn(text);
        }

        // Re-apply surface background after any inner fg resets, without touching the terminal's own canvas.
        return `${surfaceBg}${textOpen}${text}\x1b[39;49m`;
    };

    const band = (text: string): string => {
        if (userBandBg === undefined) {
            return text;
        }

        const kept = text.replace(/\x1b\[(?:0|49)m/g, (match) => `${match}${userBandBg}`);

        return `${userBandBg}${kept}\x1b[39;49m`;
    };

    const chip = (text: string, color: PaletteColor = "accent"): string => {
        if (mode === "none") {
            return `[${text}]`;
        }

        const colorOpen = fgCodes.get(color)!;

        return `${surfaceBg}${colorOpen} ${text} \x1b[39;49m`;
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
        scheme,
        userBandBg,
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
        band,
        chip,
        highlightCode: (code, lang) => highlightCodeSafe(code, lang, mode),
        select,
    };
}

/** Active default theme for the process. */
export const theme: TuiTheme = createTheme(detectColorMode(), {
    scheme: detectInitialColorScheme(),
});
