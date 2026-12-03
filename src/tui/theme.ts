/**
 * pocket-tui's theme and ANSI styling helpers. Kept in one place so every component uses the same palette and
 * Markdown / SelectList themes.
 */
import type { MarkdownTheme, SelectListTheme } from "@earendil-works/pi-tui";

const sgr = (open: string, close: string) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;

export const bold = sgr("1", "22");
export const dim = sgr("2", "22");
export const italic = sgr("3", "23");
export const underline = sgr("4", "24");
export const inverse = sgr("7", "27");
export const strikethrough = sgr("9", "29");

export const red = sgr("31", "39");
export const green = sgr("32", "39");
export const yellow = sgr("33", "39");
export const blue = sgr("34", "39");
export const magenta = sgr("35", "39");
export const cyan = sgr("36", "39");

export const markdownTheme: MarkdownTheme = {
    heading: (text) => bold(cyan(text)),
    link: (text) => underline(blue(text)),
    linkUrl: dim,
    code: yellow,
    codeBlock: (text) => text,
    codeBlockBorder: dim,
    quote: italic,
    quoteBorder: dim,
    hr: dim,
    listBullet: cyan,
    bold,
    italic,
    strikethrough,
    underline,
};

export const selectTheme: SelectListTheme = {
    selectedPrefix: cyan,
    selectedText: bold,
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
};
