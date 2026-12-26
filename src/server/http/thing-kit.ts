/**
 * The widget kit: the app's look and a few controls for a widget that asks for them with
 * `<meta name="pocket-kit" content="1">` (docs/widgets.md). `web/widget-kit/` has its style and its script, which go
 * inline into the served page, as the frame may not load anything from the app. The number is the kit's version: a
 * change that would break widgets made with 1 needs a 2 beside it. A part (`web/widget-kit/parts/`) goes along only with
 * a page that names it.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { APP_ROOT } from "../config.ts";

export interface Kit {
    style: string;
    script: string;
}

/** The app's own icons (`ICONS` in web/ui.js) that small tools need, drawn as masks: `data-icon="plus"`. */
const ICONS: Record<string, string> = {
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    close: "M6 6l12 12M18 6L6 18",
    check: "M5 12l5 5L20 7",
    play: "M7 5l12 7-12 7z",
    pause: "M8 5v14M16 5v14",
    reset: "M20 12a8 8 0 11-2.3-5.7M20 4v5h-5",
    skip: "M5 5l9 7-9 7zM19 5v14",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
    edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
    search: "M11 18a7 7 0 100-14 7 7 0 000 14zM21 21l-4.3-4.3",
    send: "M12 19V5M5 12l7-7 7 7",
    copy: "M9 9h10a1 1 0 011 1v10a1 1 0 01-1 1H9a1 1 0 01-1-1V10a1 1 0 011-1zM5 15H4a1 1 0 01-1-1V4a1 1 0 011-1h10a1 1 0 011 1v1",
    back: "M15 18l-6-6 6-6",
    next: "M9 6l6 6-6 6",
    more: "M5 12h.01M12 12h.01M19 12h.01",
};

/** The rules of the icons that the page names somewhere, also in a script; without a page, of all. */
const iconRules = (html?: string) =>
    `@layer pocket{${Object.entries(ICONS)
        .filter(([name]) => html === undefined || new RegExp(`["'=]${name}\\b`).test(html))
        .map(
            ([name, path]) =>
                `[data-icon=${name}]{--icon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${path}'/%3E%3C/svg%3E")}`,
        )
        .join("")}}`;

/** A page asks for the kit in its head: only the start of the document counts, never its text or its scripts. */
const ASKS = /<meta\s+name=["']?pocket-kit["']?\s+content=["']?1["']?\s*\/?>/i;

/** The parts, and how a page names each one: a tag in its markup or its script. */
const PARTS = {
    tabs: "pi-tabs",
    chart: "pi-chart",
    ring: "pi-ring",
    number: "pi-number",
    line: "pi-line",
    meter: "pi-meter",
    heat: "pi-heat",
    fader: /pi-(?:fader|dial)/,
    cheer: "kit.cheer",
};

const FOLDER = join(APP_ROOT, "web", "widget-kit");
const files = new Map<string, { stamp: number; text: string }>();

/**
 * A file of the kit, read again when it changes, without comments, indents, and line ends. That is safe for these files
 * only: each statement in them ends in a semicolon, and no comment stands after code (test/widget-kit.test.ts).
 */
function part(name: string): string {
    const path = join(FOLDER, name);
    const stamp = statSync(path, { throwIfNoEntry: false })?.mtimeMs;

    if (stamp === undefined) {
        return "";
    }

    let file = files.get(name);

    if (file?.stamp !== stamp) {
        const source = readFileSync(path, "utf8");
        let text = name.endsWith(".css")
            ? source
                  .replace(/\/\*[^]*?\*\//g, "")
                  .replace(/\s+/g, " ")
                  .replace(/ ?([{};,>]) ?/g, "$1")
                  .replaceAll(": ", ":")
                  .replace(/([ :,(])0\./g, "$1.")
                  .replaceAll(";}", "}")
            : source
                  .replace(/^\s*(?:\/\/.*|\/\*\*[^]*?\*\/)\n/gm, "")
                  .replace(/^\s+/gm, "")
                  .replaceAll("\n", "")
                  .replace(/ (=|=>|[=!]==|&&|\|\||[<>]=?|[?+*/-]=) /g, "$1");

        // Private names are the longest words left, and nothing outside the file can use them.
        const names = new Set(Array.from(text.matchAll(/this\.#(\w+)/g), ([, each]) => each!));

        [...names].forEach((each, at) => {
            text = text.replace(new RegExp(`#${each}\\b`, "g"), `#_${at.toString(36)}`);
        });
        file = { stamp, text };
        files.set(name, file);
    }

    return file.text;
}

/** The look of the whole kit, for the app's previews: pages drawn with no script (`web/widget-preview.js`). */
export const previewStyle = () =>
    ["kit", ...Object.keys(PARTS).map((name) => `parts/${name}`)]
        .map((name) => part(`${name}.css`))
        .join("") + iconRules();

/** The kit for a page that asks for it, or nothing. `alone`: a public link, with no app that gives it colors. */
export function kitFor(html: string, alone = false): Kit | undefined {
    const head = html.slice(0, 4096).split(/<(?:style|script|body)\b/i, 1)[0]!;

    if (!ASKS.test(head)) {
        return undefined;
    }

    const names = Object.entries(PARTS)
        .filter(([, tag]) => html.search(tag) >= 0)
        .map(([name]) => `parts/${name}`);
    const all = (ending: string) => ["kit", ...names].map((name) => part(name + ending)).join("");

    return {
        style: `<style id="pocket-kit">${all(".css")}${alone ? part("light.css") : ""}${iconRules(html)}</style>`,
        script: `<script>${all(".js")}</script>`,
    };
}
