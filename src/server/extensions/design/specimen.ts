/**
 * Server-side component specimen builder, matching `extensions/design/specimen.js` and `system.js`.
 * Component markup and CSS come from `.pi/design/components/*.html` (untrusted project files): the rendered document
 * carries a strict no-script, no-network CSP and strips unsafe tags and inline event handlers.
 */
import { createHash } from "node:crypto";
import { colorObjectCss } from "./color.js";
import { modeFor } from "./lint.ts";
import type { ComponentSpec, DesignSystem, ResolvedToken } from "pi-pocket/api/design";

/** Tags that could execute script, load external resources, navigate, or break out of the specimen stage. */
const UNSAFE_TAGS =
    /<\s*\/?\s*(?:meta|base|link|script|iframe|frame|frameset|object|embed|form|template|noscript)\b[^>]*>/gi;

/** Inline DOM event handler attributes (`onclick=...`, etc.) stripped as defense-in-depth alongside CSP. */
const EVENT_HANDLER_ATTR = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/** Strict specimen CSP: no scripts, no network requests, no frames/workers/objects, only inline styles and data: media. */
export const SPECIMEN_CSP =
    "default-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

const ROLE_MATCHERS = {
    canvas: {
        group: ["bg", "background", "surface", "canvas", "color"],
        name: ["canvas", "page", "app", "background", "base", "body", "default"],
    },
    surface: {
        group: ["bg", "background", "surface", "color"],
        name: ["surface", "card", "panel", "container", "raised", "elevated"],
    },
    text: {
        group: ["text", "fg", "foreground", "content", "ink"],
        name: ["primary", "default", "base", "body", "strong", "main"],
    },
} as const;

type SpecimenRole = keyof typeof ROLE_MATCHERS;

export function escapeHtml(text: string): string {
    return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Safe CSS declaration value inside a `<style>` block (matching `extensions/design/system.js`). */
function safeCss(value: unknown): string {
    const text = String(value ?? "");

    return text.length <= 400 && !/[<>{};\\]|\/\*|url\(|@|expression\(|[\u0000-\u001f]/i.test(text)
        ? text
        : "";
}

function cleanMarkup(markup: string): string {
    return String(markup).replace(UNSAFE_TAGS, "").replace(EVENT_HANDLER_ATTR, "").slice(0, 20_000);
}

function cleanStyles(css: string): string {
    return String(css).replace(/<\//g, "<\\/").replace(/<!--/g, "").slice(0, 40_000);
}

function swatchCss(value: unknown): string {
    if (typeof value === "string") {
        return safeCss(value);
    }

    if (typeof value === "object" && value !== null) {
        const converted = colorObjectCss(value);

        if ("css" in converted) {
            return safeCss(converted.css);
        }
    }

    return "";
}

function pickRoleTokens(
    tokens: readonly ResolvedToken[],
): Partial<Record<SpecimenRole, ResolvedToken>> {
    const colors = tokens.filter((token) => token.type === "color");
    const found: Partial<Record<SpecimenRole, ResolvedToken>> = {};

    for (const [role, words] of Object.entries(ROLE_MATCHERS) as [
        SpecimenRole,
        (typeof ROLE_MATCHERS)[SpecimenRole],
    ][]) {
        let best: ResolvedToken | undefined;
        let top = 0;

        for (const token of colors) {
            const parts = token.path.map((part) => part.toLowerCase());
            const name = parts.at(-1) ?? "";
            const group = parts.length > 1 ? (parts.at(-2) ?? "") : "";
            const named = (words.name as readonly string[]).indexOf(name);
            const grouped = (words.group as readonly string[]).indexOf(group);

            if (
                named === -1 ||
                grouped === -1 ||
                /(hover|active|pressed|disabled)/.test(token.name)
            ) {
                continue;
            }

            const score = 100 - named * 4 - grouped + (token.tier === "semantic" ? 2 : 0);

            if (score > top) {
                best = token;
                top = score;
            }
        }

        if (best !== undefined) {
            found[role] = best;
        }
    }

    return found;
}

export function specimenThemeCss(system: DesignSystem, mode: string): string {
    const fallbackMode = system.modes[0] ?? mode;

    return `:root{${system.tokens
        .map((token) => {
            const entry = token.modes[mode] ?? token.modes[fallbackMode];

            return [token.cssVar, safeCss(entry?.css)] as const;
        })
        .filter(([name, css]) => css !== "" && /^--[A-Za-z0-9_-]{1,120}$/.test(name))
        .map(([name, css]) => `${name}:${css}`)
        .join(";")}}`;
}

export function specimenRoleColors(
    system: DesignSystem,
    mode: string,
    scheme: "light" | "dark",
): { canvas: string; surface: string; text: string } {
    const dark = scheme === "dark";
    const roles = pickRoleTokens(system.tokens);
    const fallbackMode = system.modes[0] ?? mode;

    const pick = (role: SpecimenRole, fallback: string) => {
        const token = roles[role];
        const entry = token?.modes[mode] ?? token?.modes[fallbackMode];
        const css = swatchCss(entry?.literal ?? entry?.value) || safeCss(entry?.css);

        return css !== "" ? css : fallback;
    };

    return {
        canvas: pick("canvas", dark ? "#12131a" : "#f6f7fb"),
        surface: pick("surface", dark ? "#1c1e26" : "#ffffff"),
        text: pick("text", dark ? "#f6f7fb" : "#1c1e26"),
    };
}

export interface RenderedSpecimen {
    html: string;
    mode: string;
    scheme: "light" | "dark";
    states: string[];
    renderedStates: string[];
    sourceDigest: string;
}

export function buildSpecimenDocument(
    system: DesignSystem,
    component: ComponentSpec,
    options: { mode?: string; colorScheme?: "light" | "dark"; state?: string } = {},
): RenderedSpecimen {
    const picked = modeFor(system, options.colorScheme ?? "light", options.mode);
    const mode = picked.mode;
    const scheme = picked.scheme;
    const allStates = component.states.filter((state) => Object.hasOwn(component.markup, state));
    const renderedStates = options.state !== undefined ? [options.state] : allStates;
    const theme = specimenThemeCss(system, mode);
    const colors = specimenRoleColors(system, mode, scheme);
    const single = options.state !== undefined;
    const gridColumns = single ? "minmax(150px,1fr)" : "repeat(auto-fill,minmax(150px,1fr))";
    const figures = renderedStates
        .map((state) => {
            const safeState = escapeHtml(state);

            return `<figure data-state="${safeState}"><figcaption>${safeState}</figcaption><div class="stage" data-state="${safeState}">${cleanMarkup(component.markup[state] ?? "")}</div></figure>`;
        })
        .join("");
    const html = `<!doctype html>
<html lang="en" data-theme="${escapeHtml(mode)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SPECIMEN_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${theme}</style>
<style>
*{box-sizing:border-box}
html{color-scheme:${scheme}}
body{margin:0;padding:12px;background:${colors.canvas};color:${colors.text};font:14px/1.5 system-ui,sans-serif}
.grid{display:grid;grid-template-columns:${gridColumns};gap:10px}
figure{margin:0;display:flex;flex-direction:column;gap:6px;min-width:0}
figcaption{font:600 10.5px/1 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.06em;opacity:.65}
.stage{display:flex;align-items:center;min-height:60px;padding:14px;border-radius:8px;background:${colors.surface};box-shadow:0 0 0 1px rgb(127 127 127 / .25);overflow:hidden}
</style>
<style>${cleanStyles(component.css)}</style></head>
<body><div class="grid">${figures}</div></body></html>`;

    const sourceDigest = createHash("sha256")
        .update(
            JSON.stringify({
                slug: component.slug,
                name: component.name,
                states: allStates,
                markup: component.markup,
                css: component.css,
                mode,
                scheme,
                theme,
                colors,
            }),
        )
        .digest("hex")
        .slice(0, 24);

    return {
        html,
        mode,
        scheme,
        states: allStates,
        renderedStates,
        sourceDigest,
    };
}
