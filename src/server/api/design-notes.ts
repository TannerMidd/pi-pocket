/** Bounded, plain values accepted by the shared design notes store. */
import type { Web } from "pi-pocket";
export const MAX_COMMENT = 2000;
export const MAX_COMMENTS = 200;
/** A finding's id: rule, ten hex digits, optional repeat count (`contrast-1a2b3c4d5e-2`). */
export const FINDING_ID = /^[a-z][a-z-]{0,40}-[0-9a-f]{10}(?:-\d{1,3})?$/;
const MAX_KNOBS = 40;
const MAX_TARGET = 4000;

/** Text on one line or more, with no control characters but line breaks and tabs, cut to `max`. */
export function body(value: unknown, max: number): string {
    return String(value ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/[\p{Bidi_Control}\u2028\u2029]|[^\P{Cc}\n\t]/gu, "")
        .trim()
        .slice(0, max);
}

export const text = (value: unknown, max: number): string =>
    typeof value === "string" ? value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").slice(0, max) : "";

/** A size or a place on the page: finite, within what a page can be, to a tenth. */
const number = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value)
        ? Math.round(Math.max(-1e7, Math.min(1e7, value)) * 10) / 10
        : 0;

/**
 * The element a comment points at, as the page's inspector described it (the page is untrusted data): a fixed shape,
 * every text cut, no field the app does not know. Throws a 400 for what is no element at all.
 */
export function cleanTarget(web: Pick<Web, "error">, value: unknown) {
    const target = value as Record<string, unknown> | null;

    if (typeof target !== "object" || target === null || Array.isArray(target)) {
        throw web.error(400, "A comment points at an element.");
    }

    const selector = text(target.selector, 500).trim();

    if (selector === "") {
        throw web.error(400, "A comment points at an element.");
    }

    const rect = (
        typeof target.rect === "object" && target.rect !== null ? target.rect : {}
    ) as Record<string, unknown>;
    const styles: Record<string, string> = {};

    if (typeof target.styles === "object" && target.styles !== null) {
        for (const [name, style] of Object.entries(target.styles).slice(0, 12)) {
            if (/^[a-z-]{1,40}$/.test(name) && typeof style === "string") {
                styles[name] = text(style, 200);
            }
        }
    }

    const clean = {
        ...(typeof target.pid === "string" && target.pid !== ""
            ? { pid: text(target.pid, 100) }
            : {}),
        selector,
        tag: text(target.tag, 40).toLowerCase(),
        text: text(target.text, 200),
        html: text(target.html, 1000),
        rect: {
            x: number(rect.x),
            y: number(rect.y),
            width: number(rect.width),
            height: number(rect.height),
        },
        styles,
    };

    if (Buffer.byteLength(JSON.stringify(clean), "utf8") > MAX_TARGET) {
        throw web.error(400, "That element is too large to point at.");
    }

    return clean;
}

/**
 * Tweak values as kept: at most `MAX_KNOBS`, a name that is a CSS custom property or a plain word (any other name is
 * left out), a short value.
 */
export function cleanTweaks(web: Pick<Web, "error">, value: unknown) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw web.error(400, "Tweaks are a set of names and values.");
    }

    const entries = Object.entries(value);

    if (entries.length > MAX_KNOBS) {
        throw web.error(400, `A design has up to ${MAX_KNOBS} tweaks.`);
    }

    const values: Record<string, string | number | boolean> = {};

    for (const [name, each] of entries) {
        if (!/^(?:--)?[A-Za-z][\w.-]{0,99}$/.test(name) && !/^--[\w.-]{1,98}$/.test(name)) {
            // A name the server does not keep (a page may name an event "dark mode") is left out, not the whole set.
            continue;
        }

        if (typeof each === "string") {
            values[name] = text(each, 500);
        } else if (
            typeof each === "boolean" ||
            (typeof each === "number" && Number.isFinite(each))
        ) {
            values[name] = each;
        } else {
            throw web.error(400, "A tweak is text, a number, or on and off.");
        }
    }

    return values;
}
