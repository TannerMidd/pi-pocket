// The look that a widget gets from the app: the values of the theme in use, as plain CSS, and its font. The kit
// (widget-kit/) puts them on the widget's page. A frame may load nothing from the app, so the font's file goes along
// as bytes.
import { motionLevel } from "./theme.js";

/** The kit's colours, and the app's variables that they come from (style.css, themes/). */
const COLORS = {
    card: "--card",
    raised: "--card-2",
    field: "--field, var(--code-bg)",
    hover: "--hover",
    line: "--hair",
    edge: "--hair-2",
    text: "--text",
    body: "--body",
    muted: "--muted",
    accent: "--accent",
    "accent-fill": "--accent-fill",
    "accent-ink": "--accent-ink",
    "accent-soft": "--accent-soft",
    focus: "--focus-ring",
    ok: "--ok",
    warn: "--warn",
    err: "--err",
    blue: "--hl-fn",
    green: "--hl-str",
    violet: "--hl-kw",
    yellow: "--hl-type",
};
const PLAIN = {
    radius: "--r-control",
    "radius-card": "--r-card",
    sans: "--sans",
    mono: "--mono",
    ease: "--ease-out",
    fast: "--t-hover",
};

/** The colour behind `element`: the first one under it that is not see-through. */
function groundOf(element) {
    for (let each = element; each; each = each.parentElement) {
        const color = getComputedStyle(each).backgroundColor;

        if (!/^(transparent|.*[,/] ?0\))$/.test(color)) {
            return color;
        }
    }

    return getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
}

/** `{ mode, motion, vars }` for a widget that stands in `holder`. Colours are resolved: no name of the app is in them. */
export function widgetTheme(holder) {
    const root = getComputedStyle(document.documentElement);
    const probe = document.createElement("div");

    probe.hidden = true;
    probe.innerHTML = Object.values(COLORS)
        .map((from) => `<i style="color:var(${from})"></i>`)
        .join("");
    document.body.append(probe);

    const colors = Object.keys(COLORS).map((name, at) => [
        name,
        getComputedStyle(probe.children[at]).color,
    ]);

    probe.remove();

    return {
        mode: document.documentElement.dataset.mode === "light" ? "light" : "dark",
        motion: motionLevel(),
        vars: {
            bg: groundOf(holder),
            ...Object.fromEntries(colors),
            ...Object.fromEntries(
                Object.entries(PLAIN).map(([name, from]) => [
                    name,
                    root.getPropertyValue(from).trim(),
                ]),
            ),
        },
    };
}

// ─── The font ───────────────────────────────────────────────────────────────────

/** Every upright @font-face of the app's sheets, with those inside imports and layers. */
function* faces(rules) {
    for (const rule of rules) {
        if (rule.styleSheet) {
            yield* faces(rule.styleSheet.cssRules);
        } else if (rule instanceof CSSFontFaceRule) {
            yield rule;
        } else if (rule instanceof CSSLayerBlockRule) {
            yield* faces(rule.cssRules);
        }
    }
}

const loaded = new Map();

/** The theme's text font, as `[{ family, weight, data }]`: only a file of the app itself. Empty for a system font. */
export function widgetFonts() {
    const family = getComputedStyle(document.documentElement)
        .getPropertyValue("--sans")
        .split(",")[0]
        .trim()
        .replace(/^["']|["']$/g, "");

    if (!loaded.has(family)) {
        const wanted = [];

        for (const sheet of document.styleSheets) {
            try {
                for (const { style, parentStyleSheet } of faces(sheet.cssRules)) {
                    const url = /url\("?([^")]+)/.exec(style.getPropertyValue("src"))?.[1];

                    if (
                        url &&
                        style.getPropertyValue("font-family").replace(/["']/g, "") === family &&
                        style.getPropertyValue("font-style") !== "italic"
                    ) {
                        const { href, origin } = new URL(
                            url,
                            parentStyleSheet.href ?? location.href,
                        );

                        if (origin === location.origin) {
                            wanted.push({
                                href,
                                weight: style.getPropertyValue("font-weight") || "400",
                            });
                        }
                    }
                }
            } catch {
                // A sheet from elsewhere does not say what is in it.
            }
        }

        loaded.set(
            family,
            Promise.all(
                wanted.map(async ({ href, weight }) => ({
                    family,
                    weight,
                    data: await fetch(href).then((answer) => answer.arrayBuffer()),
                })),
            ).catch(() => {
                loaded.delete(family);

                return [];
            }),
        );
    }

    return loaded.get(family);
}

// ─── Changes ────────────────────────────────────────────────────────────────────

const watchers = new Set();
let observer = null;
let frame = 0;

const changed = () => {
    frame ||= requestAnimationFrame(() => {
        frame = 0;

        for (const each of [...watchers]) {
            each();
        }
    });
};

/** Call `watcher` after each change of the look, also while the launcher previews a theme. Nothing runs without one. */
export function watchTheme(watcher) {
    watchers.add(watcher);

    if (!observer) {
        observer = new MutationObserver(changed);
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-mode", "data-colors", "data-theme", "data-motion"],
        });

        const palette = document.getElementById("pocket-palette");

        if (palette) {
            observer.observe(palette, { childList: true, characterData: true, subtree: true });
        }

        document.addEventListener("pocket:theme", changed);
    }

    return () => {
        watchers.delete(watcher);

        if (watchers.size === 0) {
            observer.disconnect();
            observer = null;
            document.removeEventListener("pocket:theme", changed);
        }
    };
}
