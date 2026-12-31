// Shared bits: htm binding, markdown, formatting, icons, the bottom sheet, and small controls (switches, menu rows).

import DOMPurify from "dompurify";
import htm from "htm";
import { marked } from "marked";
import { Component, createContext, h } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useDragToClose } from "./gestures.js";
import { highlight, langOf } from "./highlight.js";
import { blockMath, inlineMath } from "./math.js";
import { fenceFor, markdownRevision, mathOn, mountMath } from "./markdown-ext.js";
import { runPoint } from "./points.js";
import { flowFor, ResetReview, reviewProps } from "./review.js";
import { sectionsBody, sheetBody, useOpenSheet } from "./screen-view.js";
import { screenInfo } from "./screens.js";
import { chooseViews, screenChoicesOf } from "./view-choices.js";
import { actions, closeSheet, filesShown, notify, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { LIST_OVER, TOUCH, TOUCH_WIDE, WIDE } from "./wide.js";

// `this[0] = 3` stops htm from keeping the elements a template makes: a kept element keeps the app's tree it was first
// drawn in, and through the rows of the session list, every tree after it. Templates stay parsed once.
export const html = htm.bind(function () {
    this[0] = 3;

    return h.apply(null, arguments);
});

// ─── Images ──────────────────────────────────────────────────────────────────────

const currentConversation = () => store.state.view.conversation?.id;

/** An image file on the server (absolute, `~/…`, or relative to the session's folder), shown through the app. */
export const fileUrl = (path, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/file?path=${encodeURIComponent(path)}`;

/** A regular file saved to this device, with the same access checks as the file viewer. */
export const downloadUrl = (path, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/download?path=${encodeURIComponent(path)}`;

/** The `index`th image stored in a message: a pasted image or one a tool returned. */
export const entryImageUrl = (entryId, index, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/image/${entryId}/${index}`;

/** Attached types that go to a model that takes images, up to this size (`model-images.ts`). */
const MODEL_IMAGE_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/heic",
    "image/heif",
    "image/heic-sequence",
]);
const MAX_MODEL_IMAGE = 5 * 1024 * 1024;
/** Photos a browser cannot show: the server sends them to the model as JPEG. */
const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence"]);

/**
 * A file named with `@` that can go to the model as an image, before the attached ones. It is not in the entry's `files`,
 * which lists only the text files sent along.
 */
const MENTIONED_IMAGE = /(?:^|[\s([{])@(?:"[^"\n]*|[^\s"]*)\.(?:png|jpe?g|gif|webp|heic|heif)\b/i;

/**
 * Where a sent attachment's thumbnail loads from, or null when it shows as a file chip. `files` are the message's
 * attachment lines (`{ path, mime, size, noted }`); `entry` the message, with its text and how many images it stores
 * (`images`). A HEIC or HEIF photo shows the JPEG the model got, the stored image in its place among the attached ones.
 * Only when that place is sure: its line says it was converted, no file sent by name can be an image, and every
 * attached image is stored, so a failed one cannot shift another into its place.
 */
export function attachedPictureSrc(file, files, entry, conversationId) {
    if (!file.path || !file.mime.startsWith("image/")) {
        return null;
    }

    if (!HEIC_TYPES.has(file.mime)) {
        return fileUrl(file.path, conversationId);
    }

    const sent = files.filter(
        (each) => MODEL_IMAGE_TYPES.has(each.mime) && each.size <= MAX_MODEL_IMAGE,
    );
    const mentioned = MENTIONED_IMAGE.test(entry.text ?? "");

    if (!file.noted || mentioned || (entry.images ?? 0) !== sent.length) {
        return null;
    }

    return entryImageUrl(entry.id, sent.indexOf(file), conversationId);
}

/** Where the browser loads `![alt](src)` from. Web and data URLs stay; paths and file:// URLs point at the server. */
function imageSource(src, conversationId) {
    const value = String(src ?? "").trim();

    if (value === "" || conversationId === undefined || conversationId === null) {
        return value;
    }

    if (value.startsWith("/api/") || value.startsWith("/a/")) {
        return value;
    }

    const file = /^file:\/\//i.test(value);
    // A Windows path (C:\shot.png) is not a URL scheme.
    const drive = /^[a-z]:[\\/]/i.test(value);

    if (!file && !drive && /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) {
        return value;
    }

    // file:///C:/shot.png names C:/shot.png.
    let path = file
        ? value.replace(/^file:\/\/(localhost)?/i, "").replace(/^\/([a-z]:)/i, "$1")
        : value;

    try {
        path = decodeURIComponent(path);
    } catch {
        // keep it as written
    }

    return fileUrl(path, conversationId);
}

/** A tappable image thumbnail that opens full screen, or a chip when the image cannot load. */
export function Thumb({ src, alt = "image", size }) {
    const [state, setState] = useState("loading");

    if (state === "broken") {
        return html`<span class="chip" title="This image could not be loaded">🖼 ${alt}</span>`;
    }

    return html`<button
        class="thumb"
        type="button"
        onClick=${() => openSheet({ type: "image", src, alt })}
    >
        <img
            src=${src}
            alt=${alt}
            loading="lazy"
            decoding="async"
            style=${state === "loading" ? size : undefined}
            onLoad=${size && (() => setState("loaded"))}
            onError=${() => setState("broken")}
        />
    </button>`;
}

// ─── Markdown ──────────────────────────────────────────────────────────────────

// Line breaks are each `Markdown`'s to choose (`breaks`).
marked.setOptions({ gfm: true });

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text as HTML that shows it as written. */
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ESCAPES[char]);

/** Task list boxes as characters: the sanitizer drops form controls. */
export const taskCheckbox = ({ checked }) => (checked ? "☑ " : "☐ ");

/** A fence's language as it may be kept: a short name of safe characters, or nothing. */
const FENCE_NAME = /^[\w+#.-]{1,24}$/;

// Markers are unpredictable and exist only for one parse, so reply HTML cannot impersonate math.
let mathMarkers = null;

function mathMarker(text, display) {
    const marker = `pocket-math-${[...crypto.getRandomValues(new Uint32Array(4))].join("-")}`;

    mathMarkers?.set(marker, { text, display });

    return `<code>${marker}</code>`;
}

marked.use({
    extensions: [
        {
            name: "pocketBlockMath",
            level: "block",
            // Only `$$` at the start of a line: marked cuts the paragraph there, and joins its parts with a line break.
            start: (src) => {
                const found = mathOn() ? /\n {0,3}\$\$/.exec(src) : null;

                return found === null ? undefined : found.index + 1;
            },
            tokenizer(src) {
                const found = mathOn() && blockMath(src);

                return found ? { type: "pocketBlockMath", ...found } : undefined;
            },
            renderer: (token) => `<p>${mathMarker(token.text, true)}</p>`,
        },
        {
            name: "pocketInlineMath",
            level: "inline",
            start: (src) => (mathOn() ? src.indexOf("$") : undefined),
            tokenizer(src) {
                const found = mathOn() && inlineMath(src);

                return found ? { type: "pocketInlineMath", ...found } : undefined;
            },
            renderer: (token) => mathMarker(token.text, token.display),
        },
    ],
    renderer: {
        checkbox: taskCheckbox,
        // A code block keeps its language as data (the sanitizer drops classes), for colors and a label.
        code({ text, lang, escaped }) {
            const name = (lang ?? "").trim().split(/\s+/)[0];
            const attribute = FENCE_NAME.test(name) ? ` data-lang="${name}"` : "";

            return `<pre${attribute}><code>${escaped ? text : escapeHtml(text)}</code></pre>\n`;
        },
    },
});

/**
 * Replies are untrusted: a file or page Pi read can steer what it writes. No forms or controls, no media that loads by
 * itself, and no style, class, id, or data hooks that could lay a fake screen over the app: a theme styles
 * `[data-part="approval"]`, and a reply must not wear it. A code block's language is the one data attribute kept.
 */
const PURIFY = {
    FORBID_TAGS: [
        "form",
        "input",
        "button",
        "select",
        "textarea",
        "dialog",
        "style",
        "audio",
        "video",
        "source",
        "track",
        "picture",
    ],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ["data-lang"],
    // `data-path` is the app's own mark for file paths (`sanitize`): a reply may not set it.
    FORBID_ATTR: [
        "style",
        "class",
        "id",
        "srcset",
        "background",
        "poster",
        "action",
        "formaction",
        "data-path",
    ],
    RETURN_DOM_FRAGMENT: true,
};

/**
 * The app's own sanitizer, with its settings read once (`setConfig`): given them on each call, it reads them again for
 * each reply. Its own instance, so what it is set to and its hooks (below) change nothing for an extension's module that
 * imports `dompurify` too.
 */
const purify = DOMPurify(window);

purify.setConfig(PURIFY);

/** Images the app serves for a conversation (files, stored images, artifacts), or inline data. Nothing else loads. */
const localImage = (src) =>
    /^\/api\/c\/\d+\/(file\?|image\/)/.test(src) ||
    /^\/a\/\d+\//.test(src) ||
    /^data:image\//i.test(src);

/** Model lists past this many get a box to find a model by. */
export const MODEL_SEARCH_AT = 8;
/** Code blocks past this size show without colors: coloring them would hold up the conversation. */
export const COLOR_LIMIT = 200_000;
/** Code blocks longer than this many lines fold to their first lines, once they are written whole. */
const LONG_CODE = 40;

/**
 * What a code block shows besides its code, if anything: `html` (a page, previewed) or `svg` (an image). Its fence
 * names it; a page or an image without a name is known by how it starts.
 */
function richKind(name, source) {
    const lang = name.toLowerCase();

    if (lang === "html" || lang === "htm" || lang === "xhtml") {
        return "html";
    }

    if (
        lang === "svg" ||
        ((lang === "xml" || lang === "") && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(source))
    ) {
        return "svg";
    }

    if (lang === "" && /^\s*(<!doctype html|<html[\s>])/i.test(source)) {
        return "html";
    }

    return undefined;
}

/** Count lines in a code block, ignoring one trailing newline. */
const lineCount = (text) => text.replace(/\n$/, "").split("\n").length;

/**
 * A code block as the app draws it: a bar with its language (or "text") and a copy button above it, its code colored,
 * and a long one folded. A block that shows something besides its code is marked with its kind for `markdownParts`.
 */
function codeBlock(pre, fold) {
    const source = pre.textContent ?? "";
    const name = FENCE_NAME.test(pre.dataset.lang ?? "") ? pre.dataset.lang : "";
    const lang = langOf(name);
    const code = pre.querySelector("code") ?? pre;
    const wrap = document.createElement("div");
    const copy = document.createElement("button");
    const kind = fenceFor(name) ? "extension" : richKind(name, source);

    // The highlighter's output is the source, escaped, in spans of its own: nothing from the reply becomes markup.
    if (lang && source.length <= COLOR_LIMIT) {
        code.innerHTML = highlight(source, lang);
    }

    wrap.className = "code";
    wrap.dataset.part = "code-block";
    copy.className = "copy";
    copy.type = "button";
    copy.dataset.copy = "";
    copy.textContent = "Copy";
    pre.replaceWith(wrap);

    if (kind) {
        wrap.dataset.kind = kind;
        wrap.dataset.lang = name;
    }

    const head = document.createElement("div");
    const label = document.createElement("span");

    head.className = "code-head";
    head.dataset.part = "code-head";
    label.className = "code-lang";
    label.textContent = name || "text";
    head.append(label, copy);
    wrap.append(head, pre);

    const lines = lineCount(source);

    if (fold && lines > LONG_CODE) {
        const foldTop = document.createElement("button");
        const more = document.createElement("button");

        wrap.classList.add("long");
        foldTop.className = "code-fold";
        foldTop.type = "button";
        foldTop.dataset.more = "";
        foldTop.textContent = "Fold";
        foldTop.hidden = true;
        head.append(foldTop);
        more.className = "code-more";
        more.type = "button";
        more.dataset.more = "";
        more.textContent = `Show all ${lines} lines`;
        wrap.append(more);
    }
}

/**
 * Sanitized HTML, changed only through the DOM afterwards: editing the sanitized string could turn text inside an
 * attribute into markup. An image from another site becomes a link, since its address could carry data out the moment
 * it loads, and code blocks are drawn by `codeBlock` (folded when long, if `fold`). Returns the element holding it.
 */
function sanitize(html, fold) {
    const fragment = purify.sanitize(html);

    // `src/app.ts` in a reply opens the file: inline code that is a path, not code blocks.
    for (const code of fragment.querySelectorAll("code")) {
        const math = mathMarkers?.get(code.textContent ?? "");

        if (math !== undefined && !code.closest("pre")) {
            code.textContent = math.text;
            code.dataset.part = "inline-math";
            code.dataset.lang = math.display ? "math-display" : "math-inline";
            continue;
        }

        // Code in a line of words, for themes; a code block is `code-block`.
        if (!code.closest("pre")) {
            code.dataset.part = "inline-code";
        }

        const path = code.closest("pre, a") ? null : barePath(code.textContent ?? "");

        if (path !== null) {
            code.dataset.path = path;
            // Keys open it too (`openFile` below).
            code.tabIndex = 0;
            code.setAttribute("role", "button");
        }
    }

    // Local Markdown links open the same viewer as inline code paths.
    for (const link of fragment.querySelectorAll("a[href]")) {
        const path = linkedPath(link.getAttribute("href") ?? "");

        if (path !== null) {
            link.dataset.path = fromBase(path);
            link.removeAttribute("target");
        }
    }

    for (const pre of fragment.querySelectorAll("pre")) {
        codeBlock(pre, fold);
    }

    for (const image of fragment.querySelectorAll("img")) {
        const src = image.getAttribute("src") ?? "";

        if (localImage(src)) {
            continue;
        }

        const label = `🖼 ${image.getAttribute("alt") || "image"}`;
        let host;

        try {
            host = /^https?:\/\//i.test(src) ? new URL(src).host : undefined;
        } catch {
            host = undefined;
        }

        // Inside a link already, or not a web address: the label alone.
        if (host === undefined || image.closest("a")) {
            image.replaceWith(label);
            continue;
        }

        const link = document.createElement("a");

        link.href = src;
        link.textContent = label;
        link.title = `Image from ${host}`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        image.replaceWith(link);
    }

    const holder = document.createElement("div");

    holder.append(fragment);

    return holder;
}

/**
 * The parts of rendered markdown: runs of HTML, and between them the top-level code blocks that show more than code
 * (`{ kind, lang, source, html }`), for `Markdown` to draw with the component `setRichBlock` gave it.
 */
function partsOf(holder) {
    const parts = [];
    let run = "";

    for (const node of holder.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.matches(".code[data-kind]")) {
            if (run.trim() !== "") {
                parts.push({ html: run });
            }

            run = "";
            parts.push({
                kind: node.dataset.kind,
                lang: node.dataset.lang,
                source: node.querySelector("pre")?.textContent ?? "",
                html: node.outerHTML,
            });
            continue;
        }

        run +=
            node.nodeType === Node.ELEMENT_NODE
                ? node.outerHTML
                : escapeHtml(node.textContent ?? "");
    }

    if (run.trim() !== "" || parts.length === 0) {
        parts.push({ html: run });
    }

    return parts;
}

/** A reply that is a whole HTML page, not in a code block: shown as one, so it can be previewed rather than mangled. */
function fencePage(text) {
    if (!/^\s*(<!doctype html|<html[\s>])/i.test(text)) {
        return text;
    }

    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
    const fence = "`".repeat(longest + 1);

    return `${fence}html\n${text.trim()}\n${fence}`;
}

/** The conversation whose markdown is being sanitized, for image paths relative to its folder. */
let rendering = null;

/**
 * An element's attribute as the sanitizer reads it next. Before any of its checks (the URL check too), and before the
 * attributes are read: a hook on each attribute would make it copy its lists of allowed names on each call.
 */
function rewrite(node, name, change) {
    const value = node.getAttribute(name);

    if (value !== null) {
        const next = change(value.trim());

        if (next !== value) {
            node.setAttribute(name, next);
        }
    }
}

purify.addHook("beforeSanitizeAttributes", (node) => {
    // Before the URL check, so file:// and plain paths become app URLs instead of being dropped.
    if (node.nodeName === "IMG") {
        rewrite(node, "src", (src) => imageSource(src, rendering));
    } else if (node.nodeName === "A") {
        // `app.ts:42` looks like a URL scheme to the sanitizer; `linkedPath` takes the `././` off again.
        rewrite(node, "href", (href) =>
            /^[a-z][a-z0-9+.-]*:/i.test(href) && linkedPath(href) !== null ? `././${href}` : href,
        );
    }
});

purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
    } else if (node.tagName === "IMG") {
        node.setAttribute("loading", "lazy");
        node.setAttribute("decoding", "async");
    }
});

const markdownCache = new Map();

const MARKDOWN_CACHE = 500;

/**
 * Markdown as sanitized parts (`partsOf`). Cached, least recently used out first: a transcript renders its rows in
 * order, and evicting the oldest insert would miss on every row once a thread outgrew the cache. Text still changing
 * (`cache` false) is not kept, and its long code blocks are not folded while they grow. With `breaks`, a single line
 * break is a new line rather than a space.
 */
function markdownParts(
    text,
    conversationId = currentConversation(),
    cache = true,
    base = null,
    breaks = true,
) {
    const key = [
        markdownRevision(),
        conversationId ?? "",
        base ?? "",
        breaks ? "br" : "",
        text,
    ].join("\u0000");
    let out = markdownCache.get(key);

    if (out !== undefined) {
        markdownCache.delete(key);
        markdownCache.set(key, out);

        return out;
    }

    out = renderParts(fencePage(text), conversationId, base, breaks, cache);

    if (cache) {
        if (markdownCache.size >= MARKDOWN_CACHE) {
            markdownCache.delete(markdownCache.keys().next().value);
        }

        markdownCache.set(key, out);
    }

    return out;
}

/** Markdown parsed, sanitized, and split into parts (`partsOf`), for the conversation and folder given. */
function renderParts(text, conversationId, base, breaks, fold) {
    rendering = conversationId ?? null;
    linkBase = base;

    mathMarkers = new Map();

    try {
        return partsOf(sanitize(marked.parse(text, { async: false, breaks }), fold));
    } finally {
        mathMarkers = null;
        rendering = null;
        linkBase = null;
    }
}

/**
 * Markdown still growing, as parts: each top-level block (a paragraph, a list, a code block) drawn on its own, and kept
 * in `kept` from one update to the next, so an update draws again only the blocks that changed, mostly the last. The
 * blocks are found again in the whole text each time (block level only, which is quick), so a block that a later line
 * turns into another (a paragraph into a heading, a list that goes on) is drawn as it is now. A reference link whose
 * definition is in another block shows as written until the text is whole. Returns `{ key, parts }` for each block.
 */
function liveBlocks(text, conversationId, base, breaks, kept) {
    const blocks = new marked.Lexer(marked.defaults)
        .blockTokens(text.replace(/\r\n|\r/g, "\n"), [])
        .filter((token) => token.type !== "space");
    const next = new Map();
    const out = blocks.map((token, index) => {
        const parts =
            next.get(token.raw) ??
            kept.get(token.raw) ??
            renderParts(token.raw, conversationId, base, breaks, false);

        next.set(token.raw, parts);

        return { key: index, parts };
    });

    kept.clear();

    for (const [raw, parts] of next) {
        kept.set(raw, parts);
    }

    return out;
}

/** What draws a code block that shows more than code (`rich.js`), given once at load: ui.js does not import it. */
let RichBlock = null;

export function setRichBlock(component) {
    RichBlock = component;
}

/**
 * Rendered markdown. `cache={false}` for text that is still changing, such as a streaming answer: its pages and images
 * show as code until it is whole. A single line break is a new line, as Pi's terminal shows a reply and GitHub a
 * comment; `breaks={false}` for a Markdown file, where it is a space, as GitHub shows the file (hard-wrapped prose
 * stays one paragraph).
 */
export function Markdown({
    text,
    class: className = "",
    cache = true,
    base = null,
    breaks = true,
    conversationId = currentConversation(),
}) {
    const live = useRef(null);
    const root = useRef(null);

    useEffect(() => mountMath(root.current));

    // Growing text, block by block (`liveBlocks`); a whole page is fenced as one block (`fencePage`), as before.
    const selection = cache && live.current && getSelection();
    const selected =
        selection?.rangeCount &&
        !selection.isCollapsed &&
        selection.getRangeAt(0).intersectsNode(root.current);
    let parts;
    let blocks;

    if ((!cache || selected) && fencePage(text) === text) {
        const settings = [markdownRevision(), conversationId ?? "", base ?? "", breaks].join(
            "\u0000",
        );

        if (!cache && live.current?.settings !== settings) {
            live.current = { settings, kept: new Map() };
        }

        if (live.current?.settings === settings) {
            blocks = liveBlocks(text, conversationId, base, breaks, live.current.kept);

            // Joining the live blocks into a single HTML run disconnects the selected
            // nodes. Keep their keys only if the final, sanitized run is identical.
            if (cache) {
                parts = markdownParts(text, conversationId, true, base, breaks);

                if (
                    parts.length !== 1 ||
                    parts[0].kind !== undefined ||
                    parts[0].html !==
                        blocks.flatMap(({ parts }) => parts.map((part) => part.html)).join("")
                ) {
                    blocks = null;
                }
            }
        }
    }

    if (blocks) {
        return html`<div
            key=${markdownRevision()}
            ref=${root}
            class=${`md ${className}`}
        >
            ${blocks.flatMap(({ key, parts }) =>
                parts
                    .filter((part) => part.kind !== undefined || part.html.trim() !== "")
                    .map((part, index) => drawPart(part, `${key}.${index}`, !cache)),
            )}
        </div>`;
    }

    live.current = null;
    parts ??= markdownParts(text, conversationId, cache, base, breaks);

    if (parts.length === 1 && parts[0].kind === undefined) {
        return html`<div
            key=${markdownRevision()}
            ref=${root}
            class=${`md ${className}`}
            dangerouslySetInnerHTML=${{ __html: parts[0].html }}
        ></div>`;
    }

    return html`<div
        key=${markdownRevision()}
        ref=${root}
        class=${`md ${className}`}
    >
        ${parts.map((part, index) => drawPart(part, index, !cache))}
    </div>`;
}

/** One part of rendered markdown (`partsOf`): a run of HTML, or a code block that shows more than code. */
const drawPart = (part, key, streaming) => {
    const extension = part.kind === "extension" ? fenceFor(part.lang) : undefined;

    if (extension !== undefined) {
        return html`<${extension.component}
            key=${key}
            source=${part.source}
            lang=${part.lang}
            streaming=${streaming}
        />`;
    }

    return part.kind === undefined || part.kind === "extension" || RichBlock === null
        ? html`<div
              key=${key}
              class="md-part"
              dangerouslySetInnerHTML=${{ __html: part.html }}
          ></div>`
        : html`<${RichBlock} key=${key} ...${part} streaming=${streaming} />`;
};

/** File types common enough that `name.ext` alone is surely a file, not code like `store.state`. */
const FILE_TYPES = new Set(
    "ts tsx js jsx mjs cjs json jsonc md mdx txt css scss html htm py rs go java kt rb php cs c h cc cpp hpp swift sh bash zsh fish yml yaml toml ini cfg conf env lock sql xml svg png jpg jpeg gif webp pdf vue svelte astro lua zig dart ex exs erl hs ml nix gradle csv log diff patch".split(
        " ",
    ),
);

/** Commands that people write with a path after them: quoted text that starts with one is no path. */
const COMMANDS = new Set(
    "apt awk bash brew bun cargo cat cd chmod chown code cp curl deno diff docker echo env eslint find gh git go grep head java jq kubectl less ln ls make mkdir mv node npm npx open perl php pip pip3 pnpm prettier pytest python python3 rg rm rsync ruby rustc scp sed sh source ssh sudo tail tar touch tsc tsx unzip uv vim wget yarn zip zsh".split(
        " ",
    ),
);

/**
 * Whether inline code names a file: `src/app.ts`, `./run.sh`, `~/notes.md`, `app.ts:42`, `package.json`. A path with
 * folders needs an extension of some kind; a bare name needs a common one. A folder can end in `/`
 * (`reports/2026/`). A name can hold single spaces (`~/Documents/Q2 review/plan/`, `notes/Site visit.md`), as many
 * folders people make do; then the path needs a `/`, so that a phrase in code (`npm run build`) or a slash command
 * with words after it (`/compact keep the plan`) stays code. In inline code (not `linked`), a command with a path
 * after it (`git diff src/app.ts`, `/model openai/gpt-5`) stays code too: no word is a flag, and the first name holds
 * no space unless the path starts with `~/`, `./`, or `../`. A spaced path at the top (`/`) needs two names. In quotes
 * (`quoted`) the first name can hold a space when no command starts it and a file's extension ends the path.
 */
function looksLikePath(text, { linked = false, quoted = false } = {}) {
    if (text.length > 300) {
        return false;
    }

    text = splitLine(text).path;

    const spaced = text.includes(" ");

    if (spaced && !linked) {
        const first = /^(?:~|\.{1,2})\//.test(text) ? "" : text.replace(/^\//, "").split("/")[0];

        // A path ends with its file's extension or a folder's `/`, and a name with an extension ends its path: so
        // `./run.sh prod`, `/usr/bin/env node`, `src/a.ts and src/b.ts`, and `/etc/hosts (read-only)` stay code.
        if (
            (first.includes(" ") && !(quoted && isQuotedPath(text))) ||
            /(?:^| )--?\w/.test(text) ||
            /\.[A-Za-z][A-Za-z0-9]*[,;]? /.test(text) ||
            !/(?:\/|\.[A-Za-z0-9]{1,10})$/.test(text)
        ) {
            return false;
        }
    }

    // A name: no space at its start or end, and never two in a row.
    const name = spaced ? "[\\w@.+&(),-]+(?: [\\w@.+&(),-]+)*" : "[\\w@.+-]+";

    // Windows, from the drive: `C:\work\app.ts`, `C:/work/Q2 review/`.
    if (new RegExp(`^[A-Za-z]:[\\\\/]${name}(?:[\\\\/]${name})*[\\\\/]?$`).test(text)) {
        return true;
    }

    // Anchored at home, the top, or here: `~/.bashrc`, `/etc/hosts`, `./run`, `~/Documents/Q2 review/`.
    if (
        new RegExp(`^(?:~|\\.{1,2}|)\\/${name}(?:\\/${name})*\\/?$`).test(text) &&
        text !== "/" &&
        (!spaced || !text.startsWith("/") || text.replace(/\/$/, "").split("/").length > 2)
    ) {
        return true;
    }

    if (/^(?:Makefile|Dockerfile|LICENSE|\.gitignore|\.env(?:\.\w+)?)$/.test(text)) {
        return true;
    }

    // A folder by its ending `/`, with a folder before it: `reports/Q2 review/plan/`.
    if (new RegExp(`^${name}(?:\\/${name})+\\/$`).test(text)) {
        return true;
    }

    const match = new RegExp(
        `^((?:${name}\\/)*)(${spaced ? "[\\w@+&(),-]" : "[\\w@+-]"}${spaced ? "(?:[\\w@.+&(),-]| (?! ))*" : "[\\w@.+-]*"}\\.([A-Za-z0-9]{1,10}))$`,
    ).exec(text);

    return (
        match !== null && (match[1] !== "" || (!spaced && FILE_TYPES.has(match[3].toLowerCase())))
    );
}

/** Whether quoted text with a space in its first name is one path: `my docs/plan.md`, not `git diff src/app.ts`. */
const isQuotedPath = (text) =>
    !text.startsWith("/") &&
    !COMMANDS.has(text.slice(0, text.indexOf(" "))) &&
    /\.[A-Za-z0-9]{1,10}$/.test(text);

/**
 * The path that inline code names, or null: the code without quotes around it, punctuation at its end, or a fragment
 * (`"src/app.ts"`, `src/app.ts.`, `docs/api.md#errors`), when that is a path, else the code itself.
 */
function barePath(text) {
    if (text.length > 300) {
        return null;
    }

    const quoted = /^(["'])(.+)\1[.,;:!?]*$/.exec(text)?.[2];
    const bare = (quoted ?? text.replace(/([^./])[.,;:!?]+$/, "$1")).replace(
        /#(?![Ll]\d)[A-Za-z][\w-]*$/,
        "",
    );

    if (looksLikePath(bare, { quoted: quoted !== undefined })) {
        return bare;
    }

    return looksLikePath(text) ? text : null;
}

/** The line a link's fragment names (`#L12`, `#L12-L20`): any other fragment names a part of the page. */
const FRAGMENT_LINE = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;

/** A path as written, apart from the line it names: `app.ts:42`, `app.ts:42-50`, `app.ts:42:7`, or `app.ts#L42`. */
export function splitLine(text) {
    const hash = text.indexOf("#");
    const fragment = hash > 0 ? FRAGMENT_LINE.exec(text.slice(hash + 1)) : null;

    if (fragment) {
        return { path: text.slice(0, hash), line: Number(fragment[1]) };
    }

    const match = /^(.+?):(\d+)(?:[-:]\d+)?$/.exec(text);

    return match ? { path: match[1], line: Number(match[2]) } : { path: text, line: undefined };
}

/** A local file link, using the same path recognition as inline code. App routes and URL schemes stay links. */
function linkedPath(href) {
    let path;

    try {
        // The first `#` as written starts the fragment; one in a file's name is written `%23`.
        const [file, fragment = ""] = href.split(/#(.*)/s);
        const line = FRAGMENT_LINE.exec(fragment)?.[1];

        // `././` is from the sanitizer's hook: a `./` that someone wrote says where the path starts.
        path =
            decodeURIComponent(file.replace(/^\.\/\.\//, "")) +
            (line === undefined ? "" : `:${line}`);
    } catch {
        return null;
    }

    const withoutLine = splitLine(path).path;

    if (
        /^(?:[a-z][a-z0-9+.-]+:|[a-z]:(?![\\/])|\/\/)/i.test(withoutLine) ||
        /^\/(?:api|a|s|login|join|share)(?:\/|[?#]|$)/.test(withoutLine)
    ) {
        return null;
    }

    return looksLikePath(path, { linked: true }) ? path : null;
}

/** The folder of the Markdown file being rendered (`Markdown`'s `base`): its relative links name its neighbors. */
let linkBase = null;

/** A linked path as the viewer opens it: relative to the Markdown file it is in, if any, else as written. */
function fromBase(path) {
    if (linkBase === null || /^(?:[~/]|[A-Za-z]:[\\/])/.test(path)) {
        return path;
    }

    const parts = linkBase.replace(/\/+$/, "").split("/");

    for (const part of path.split("/")) {
        if (part === "..") {
            if (parts.length > 1) {
                parts.pop();
            }
        } else if (part !== ".") {
            parts.push(part);
        }
    }

    return parts.join("/");
}

/**
 * Open a file (or folder) of the session: the module that shows files does it (`core:open-file`), in its panel or in a
 * sheet. `path:42`, or `line`, opens it at that line. The path can be as Pi wrote it: the server finds the file it means.
 */
export function openFile(path, line, { exact = false } = {}) {
    // A completed tool call names a literal file, not a link. Even a trailing :42 belongs to its name.
    const target = exact
        ? { path, exact: true }
        : line === undefined
          ? splitLine(path)
          : { path, line };
    const home = store.state.server?.home;

    // The home folder is the app's to know: a module gets the path it stands for.
    if (home && target.path.startsWith("~/")) {
        target.path = `${home}${target.path.slice(1)}`;
    }

    const { sheet } = store.state;

    if (!runPoint("core:open-file", target)) {
        notify(
            "info",
            "Nothing opens files here now: the Files extension is off, or still starting.",
        );
    } else if (sheet !== null && filesShown() && store.state.sheet === sheet) {
        // The path was in a sheet, over the panel that shows the file now.
        store.set({ sheet: null });
    }
}

/**
 * Whether a click or key asks to show a path in the file manager rather than the viewer: Ctrl (⌘ on a Mac) held, by the
 * owner, whose machine the server runs on.
 */
export const revealAsked = (event) =>
    (APPLE ? event.metaKey : event.ctrlKey) && store.state.me?.role === "owner";

/** Show a file (or folder) of the session in the file manager of the machine the server runs on, selected. */
export function revealFile(path) {
    actions.reveal(splitLine(path).path).then(
        () => notify("info", "Shown in the file manager on the server's machine."),
        (error) => notify("error", error.message ?? String(error)),
    );
}

/** File paths in rendered markdown open in the viewer, or with Ctrl (⌘) held, in the file manager. */
document.addEventListener("click", (event) => {
    const target = event.target.closest?.(".md code[data-path], .md a[data-path]");

    if (!target) {
        return;
    }

    if (revealAsked(event)) {
        event.preventDefault();
        event.stopPropagation();
        revealFile(target.dataset.path);

        return;
    }

    // A file link stays in the app even when selecting its text keeps it from opening: its href is a path, not a page.
    event.preventDefault();

    const selection = getSelection();

    // Selecting a link's text does not change the selection elsewhere: only one in it holds the file back.
    if (selection?.toString() && selection.containsNode(target, true)) {
        return;
    }

    event.stopPropagation();
    openFile(target.dataset.path);
});

// Enter or Space on a file path in inline code opens it, as a tap does: it is a button for keys.
document.addEventListener("keydown", (event) => {
    const target = event.target.closest?.(".md code[data-path]");

    if (target && (event.key === "Enter" || event.key === " ") && !event.repeat) {
        event.preventDefault();

        if (revealAsked(event)) {
            revealFile(target.dataset.path);
        } else {
            openFile(target.dataset.path);
        }
    }
});

/** Images in rendered markdown open full screen, unless they are links. */
document.addEventListener("click", (event) => {
    const image = event.target.closest?.(".md img");

    if (!image || image.closest("a") || image.classList.contains("broken")) {
        return;
    }

    openSheet({ type: "image", src: image.currentSrc || image.src, alt: image.alt });
});

// `SvgImage` reports its own failed load.
document.addEventListener(
    "error",
    (event) => {
        const image = event.target;

        if (
            image?.tagName !== "IMG" ||
            !image.closest(".md") ||
            image.classList.contains("broken") ||
            image.classList.contains("rich-svg")
        ) {
            return;
        }

        image.classList.add("broken");
        const note = document.createElement("span");

        note.className = "image-missing";
        note.textContent = `🖼 ${image.alt || "Image"} could not be loaded`;
        image.after(note);
    },
    true,
);

/** Copy buttons inside rendered markdown, handled once for the whole page. */
document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-copy]");

    if (!button) {
        return;
    }

    const pre = button.closest(".code")?.querySelector("pre");

    copyText(pre?.innerText ?? "").then(
        () => {
            button.textContent = "Copied";
            setTimeout(() => (button.textContent = "Copy"), 1200);
        },
        () => notify("error", "Could not copy."),
    );
});

/** A long code block's button shows all of it, and folds it again. */
document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-more]");
    const block = button?.closest(".code");

    if (!block) {
        return;
    }

    const open = block.classList.toggle("open");
    const lines = lineCount(block.querySelector("pre")?.textContent ?? "");
    const more = block.querySelector(".code-more");
    const fold = block.querySelector(".code-fold");

    if (more) {
        more.textContent = open ? "Fold" : `Show all ${lines} lines`;
    }

    if (fold) {
        fold.hidden = !open;
    }
});

/** Copy text, with a fallback for plain-http addresses, where the clipboard API does not exist. */
export async function copyText(text) {
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
    }

    const area = document.createElement("textarea");

    area.value = text;
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");

    area.remove();

    if (!ok) {
        throw new Error("Could not copy.");
    }
}

/** How full a context is, as Pi's own TUI colors its footer: `warn` above 70%, `err` above 90%. */
export function contextLevel(percent) {
    if (percent > 90) {
        return "err";
    }

    if (percent > 70) {
        return "warn";
    }

    return "";
}

export function formatTokens(count) {
    if (count === undefined || count === null) {
        return "?";
    }

    if (count >= 1_000_000) {
        return `${(count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1)}M`;
    }

    if (count >= 1000) {
        return `${Math.round(count / 1000)}k`;
    }

    return String(count);
}

/** How long ago `at` (ms) was, in words: "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatAgo(at) {
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));

    if (minutes < 1) {
        return "just now";
    }

    if (minutes < 60) {
        return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    }

    const hours = Math.round(minutes / 60);

    if (hours < 48) {
        return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    }

    return `${Math.round(hours / 24)} days ago`;
}

/** A span of time (ms), short: "18s", "2m 04s", "1h 02m". */
export function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    }

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

export function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Times as this device writes them, each format made once: making one costs more than using it, and a transcript
// writes a time for each message.
const TIME = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat([], { month: "short", day: "numeric" });
const WEEKDAY = new Intl.DateTimeFormat([], { weekday: "short" });

/** Whether a date is today, on this device's clock. */
function isToday(date) {
    const now = new Date();

    return (
        date.getDate() === now.getDate() &&
        date.getMonth() === now.getMonth() &&
        date.getFullYear() === now.getFullYear()
    );
}

/** When something happened, on this device's clock: "10:42" today, "Oct 3 10:42" before. */
export function clockTime(date) {
    const time = TIME.format(date);

    return isToday(date) ? time : `${DAY.format(date)} ${time}`;
}

/** A time ahead, on this device's clock: "14:30" today, "Mon 09:00" this week, "Oct 20 09:00" later. */
export function formatWhen(ms) {
    const at = new Date(ms);
    const time = TIME.format(at);

    if (isToday(at)) {
        return time;
    }

    const day = ms - Date.now() < 6 * 86_400_000 ? WEEKDAY.format(at) : DAY.format(at);

    return `${day} ${time}`;
}

export function formatClock(clock) {
    const [hour, minute] = String(clock).split(":").map(Number);

    if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
        return String(clock);
    }

    return TIME.format(new Date(2000, 0, 1, hour, minute));
}

export const WEEKDAYS = [1, 2, 3, 4, 5];
export const WEEKENDS = [0, 6];
const SHORT_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function repeatDays(days) {
    if (days.join() === WEEKDAYS.join()) {
        return "weekdays";
    }

    if (days.join() === WEEKENDS.join()) {
        return "weekends";
    }

    return days.map((day) => SHORT_DAYS[day]).join(", ");
}

function intervalText(minutes) {
    if (minutes % 1440 === 0) {
        return minutes === 1440 ? "every day" : `every ${minutes / 1440} days`;
    }

    if (minutes % 60 === 0) {
        return minutes === 60 ? "every hour" : `every ${minutes / 60} hours`;
    }

    return `every ${minutes} minutes`;
}

/** The server's `describeRepeat` writes 24-hour times: this one uses this device's clock format. */
export function repeatText(schedule) {
    const every = schedule.every;

    if (every === undefined) {
        return schedule.repeat;
    }

    if ("minutes" in every) {
        const window = every.window;

        return window === undefined
            ? intervalText(every.minutes)
            : `${intervalText(every.minutes)}, ${formatClock(window.from)} to ${formatClock(window.to)}${window.days === undefined ? "" : ` on ${repeatDays(window.days)}`}`;
    }

    return every.days === undefined
        ? `every day at ${formatClock(every.at)}`
        : `${repeatDays(every.days)} at ${formatClock(every.at)}`;
}

/**
 * How long until a time ahead, as a countdown: "12:04" under an hour (minutes and seconds), "2h 15m" under a day,
 * "1d 3h" after; "now" once it is due.
 */
export function countdown(ms, now = Date.now()) {
    const seconds = Math.max(0, Math.floor((ms - now) / 1000));

    if (seconds === 0) {
        return "now";
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }

    const days = Math.floor(seconds / 86_400);
    const hours = Math.floor((seconds % 86_400) / 3600);

    return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** The time now, which draws the component again each second while `on`: for a countdown that shows. */
export function useSecond(on = true) {
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        if (!on) {
            return undefined;
        }

        let timer = 0;

        const tick = () => {
            setNow(Date.now());
            timer = setTimeout(tick, 1000 - (Date.now() % 1000));
        };

        tick();

        return () => clearTimeout(timer);
    }, [on]);

    return now;
}

/** The minute now, for what shows a time ago: a memo that keys on it draws again as the minute turns (`useMinute`). */
const minuteNow = () => Math.floor(Date.now() / 60_000);

/** Listeners to the minute's turn, and its timer while any listen. */
const minuteListeners = new Set();
let minuteTimer = 0;

function tickMinute() {
    minuteTimer = setTimeout(tickMinute, 60_000 - (Date.now() % 60_000));

    for (const listener of minuteListeners) {
        listener(minuteNow());
    }
}

/**
 * The minute now, which draws the component again as it turns: memoized rows that show "5m" would otherwise keep it.
 * One timer for every component that uses it.
 */
export function useMinute() {
    const [minute, setMinute] = useState(minuteNow);

    useEffect(() => {
        minuteListeners.add(setMinute);

        if (minuteListeners.size === 1) {
            minuteTimer = setTimeout(tickMinute, 60_000 - (Date.now() % 60_000));
        }

        // A minute that turned before this effect ran.
        setMinute(minuteNow());

        return () => {
            minuteListeners.delete(setMinute);

            if (minuteListeners.size === 0) {
                clearTimeout(minuteTimer);
            }
        };
    }, []);

    return minute;
}

export function timeAgo(ms) {
    const seconds = Math.max(0, (Date.now() - ms) / 1000);

    if (seconds < 45) {
        return "now";
    }

    if (seconds < 3600) {
        return `${Math.round(seconds / 60)}m`;
    }

    if (seconds < 86400) {
        return `${Math.round(seconds / 3600)}h`;
    }

    if (seconds < 86400 * 30) {
        return `${Math.round(seconds / 86400)}d`;
    }

    return new Date(ms).toLocaleDateString();
}

/** Markdown as plain text, for one-line previews such as a quote: no emphasis, code ticks, or markers. */
export function plainText(markdown) {
    return String(markdown ?? "")
        .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__)(.+?)\1/g, "$2")
        .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/gm, "$1$2")
        .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, "");
}

/** What separates a message to Pi from the list of files attached to it, which the server adds. */
export const ATTACHMENTS_HEADING = "\n\nAttached files (saved on the server):\n";

/**
 * A message to Pi in two: what the person wrote, and the list of attached files if any. One with files alone, sent
 * before 0.14.0, has the heading without the blank line before it.
 */
export function splitAttachments(text) {
    const whole = text.startsWith(ATTACHMENTS_HEADING.trimStart()) ? `\n\n${text}` : text;
    // The server puts the list last, so only the last heading counts, and never one inside a linked session's fenced
    // message: an answer that quotes the heading keeps all its words.
    const at = whole.lastIndexOf(ATTACHMENTS_HEADING);

    return at === -1 || at < whole.lastIndexOf("\n</linked-session-message>")
        ? [whole]
        : [whole.slice(0, at), whole.slice(at + ATTACHMENTS_HEADING.length)];
}

/** What a person wrote in a message to Pi, without the list of attached files. */
export function writtenText(entry) {
    return splitAttachments(entry.text)[0];
}

/** What Pi wrote in a reply: its text blocks, without thinking or tool calls. */
export function replyText(entry) {
    return entry.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** `~/x` for paths under home, and friendly labels for Gondolin sandbox URIs. */
export function shortPath(path, home) {
    if (!path) {
        return "";
    }

    const sandbox = String(path).match(/^gondolin:\/\/([^/]+)(?:\/(.*))?$/);

    if (sandbox) {
        const sub = sandbox[2] && sandbox[2] !== "workspace" ? `/${sandbox[2]}` : "";

        return `sandbox:${sandbox[1]}${sub}`;
    }

    if (home && (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`))) {
        return `~${path.slice(home.length)}`;
    }

    return path;
}

const ICONS = {
    menu: "M3 6h18M3 12h18M3 18h18",
    // PiP: a small orb with a glint.
    pip: "M12 20a8 8 0 100-16 8 8 0 000 16zM8.5 11a3.5 3.5 0 013.5-3.5",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    // A page with lines of text: Plan, in the message box's ⋯ menu.
    plan: "M6 3h9l4 4v14H6zM9 12h7M9 16h5",
    close: "M6 6l12 12M18 6L6 18",
    reply: "M9 14L4 9l5-5M4 9h10a6 6 0 016 6v4",
    send: "M12 19V5M5 12l7-7 7 7",
    stop: "M7 7h10v10H7z",
    pause: "M8 5v14M16 5v14",
    play: "M7 5l12 7-12 7z",
    mic: "M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM19 11a7 7 0 01-14 0M12 18v3",
    clip: "M21 11.5l-8.6 8.6a5 5 0 01-7.1-7.1l8.6-8.6a3.3 3.3 0 014.7 4.7l-8.6 8.6a1.7 1.7 0 01-2.4-2.4l7.9-7.9",
    plus: "M12 5v14M5 12h14",
    artifact: "M4 5h16v14H4zM4 9h16M8 5v4",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
    folder: "M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z",
    file: "M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5",
    diff: "M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5M9 11.5h6M12 8.5v6M9 17.5h6",
    back: "M15 18l-6-6 6-6",
    clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
    chevron: "M9 6l6 6-6 6",
    down: "M6 9l6 6 6-6",
    up: "M12 19V5M5 12l7-7 7 7",
    download: "M12 4v11M7 10l5 5 5-5M5 20h14",
    eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z",
    search: "M11 18a7 7 0 100-14 7 7 0 000 14zM21 21l-4.3-4.3",
    shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
    external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5",
    key: "M15 7a4 4 0 11-3.9 4.9L3 20v-3h3v-3h3l1.1-1.1A4 4 0 0115 7z",
    users: "M16 20v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 11a4 4 0 100-8 4 4 0 000 8zM22 20v-1a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8",
    sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
    chat: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z",
    fork: "M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9",
    command: "M9 6a3 3 0 10-3 3h12a3 3 0 10-3-3v12a3 3 0 103-3H6a3 3 0 103 3z",
    sidebar: "M4 4h16v16H4zM9 4v16",
    tiles: "M3 5h12v14H3zM17 5h4v6h-4zM17 13h4v6h-4z",
    grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
    // Widgets: a puzzle piece.
    widget: "M4 7h4.6a2.4 2.4 0 114.8 0H18v4.6a2.4 2.4 0 110 4.8V21H4z",
    pin: "M9 4h6M10 4v6l-3 4h10l-3-4V4M12 14v6",
    star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z",
    palette:
        "M12 3a9 9 0 100 18c1 0 1.5-.8 1.5-1.5 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.8.7-1.5 1.5-1.5H16a5 5 0 005-5c0-4.4-4-7.8-9-7.8zM7.5 12.5h.01M9.5 8h.01M14.5 8h.01M17 11.5h.01",
    pulse: "M3 12h4l2-6 4 12 2-6h6",
    keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10",
    swatch: "M4 4h7v16H4zM11 9l6-4 3 5-9 6M11 16h9v4h-9",
    home: "M3 11l9-7 9 7M5 10v10h14V10",
    archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
    unarchive: "M3 4h18v4H3zM5 8v12h14V8M12 18v-6M9 15l3-3 3 3",
    unread: "M3 6h18v12H3zM3 7l9 5 9-5M20.5 3.5h.01",
    check: "M5 12l5 5L20 7",
    logout: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10",
    globe: "M12 21a9 9 0 100-18 9 9 0 000 18zM3.5 9h17M3.5 15h17M12 3a14 14 0 010 18M12 3a14 14 0 000 18",
    reload: "M20 12a8 8 0 11-2.3-5.7M20 4v5h-5",
    copy: "M9 9h10a1 1 0 011 1v10a1 1 0 01-1 1H9a1 1 0 01-1-1V10a1 1 0 011-1zM5 15H4a1 1 0 01-1-1V4a1 1 0 011-1h10a1 1 0 011 1v1",
    undo: "M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-4",
    phone: "M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1zM11 18h2",
    tablet: "M5 4h14a1 1 0 011 1v14a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1zM11 17h2",
    monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
    terminal: "M4 5h16v14H4zM8 10l2 2-2 2M12 14h4",
    fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
    // Compact: two rules, and what is between them pressed toward the middle.
    compact: "M4 3h16M4 21h16M12 6v5M9 8l3 3 3-3M12 18v-5M9 16l3-3 3 3",
    // Fold all folders: two chevrons pointing toward the middle.
    collapse: "M7 20l5-5 5 5M7 4l5 5 5-5",
    // Settings: three horizontal sliders.
    sliders: "M4 6h5M13 6h7M9 4v4M4 12h11M19 12h1M15 10v4M4 18h3M11 18h9M7 16v4",
    // Taking turns: a steering wheel.
    wheel: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18zM12 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4zM3.3 11.2l6.7.6M20.7 11.2l-6.7.6M12 14v6.9",
};

/** How far each key scrolls a sheet's body, by its height. */
const SCROLL_KEYS = {
    ArrowDown: 0.1,
    ArrowUp: -0.1,
    PageDown: 0.9,
    PageUp: -0.9,
    " ": 0.9,
    End: 1e6,
    Home: -1e6,
};

/**
 * The keys that scroll a page scroll a sheet focused as a whole (as it is when it opens), when its body holds nothing to
 * focus: a sheet only read, such as Keyboard shortcuts. One with controls keeps its keys (the menu's arrows).
 */
function scrollFromKeys(event) {
    const share = SCROLL_KEYS[event.key];
    const body = event.currentTarget.querySelector(":scope > .sheet-body");

    if (
        share === undefined ||
        event.defaultPrevented ||
        event.target !== event.currentTarget ||
        !body ||
        body.querySelector("a[href], button, input, select, textarea, [tabindex]") ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    ) {
        return;
    }

    event.preventDefault();
    body.scrollTop += (event.shiftKey && event.key === " " ? -1 : 1) * share * body.clientHeight;
}

/** An icon's SVG path, for marks drawn outside Preact (gestures.js); "" for a name that is not one of the icons. */
export const iconPath = (name) =>
    typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name] : "";

/** Text with the letters at `hits` (indexes) marked, as matches of what someone searched for. */
export function Marked({ text, hits }) {
    if (!hits || hits.length === 0) {
        return text;
    }

    const set = new Set(hits);
    const parts = [];
    let run = "";
    let lit = false;

    for (let index = 0; index < text.length; index++) {
        const on = set.has(index);

        if (on !== lit && run !== "") {
            parts.push(lit ? html`<mark>${run}</mark>` : run);
            run = "";
        }

        lit = on;
        run += text[index];
    }

    if (run !== "") {
        parts.push(lit ? html`<mark>${run}</mark>` : run);
    }

    return parts;
}

/** One of the app's icons by `name`, or any 24×24 stroked path as `path` (extensions' own icons). */
export function Icon({ name, path, size = 20, class: className = "", stroke = 2, part }) {
    return html`<svg
        class=${`icon ${className}`}
        data-part=${part}
        width=${size}
        height=${size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width=${stroke}
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <path d=${typeof path === "string" ? path : iconPath(name)} />
    </svg>`;
}

/**
 * The app's loaders, after Omarchy's: a quadrant block that steps around a square like a terminal spinner, and a flat
 * bar that eases toward 70% the way Omarchy's boot screen does while it waits.
 */
export function Spinner({ label = "Working", hidden = false }) {
    // Hidden from screen readers beside words that say the same.
    return hidden
        ? html`<span class="spinner" aria-hidden="true"></span>`
        : html`<span class="spinner" role="img" aria-label=${label}></span>`;
}

/** A spinner with a short line about what is loading, for sheets and panels. */
export function Loader({ label = "Loading" }) {
    return html`<div class="loader" role="status">
        <${Spinner} label=${label} />
        <span>${label}…</span>
    </div>`;
}

/** The full-screen loader: π over Omarchy's boot bar, and what is happening under it. */
export function Boot({ caption = "starting", detail = "", inline = false }) {
    return html`<div
        class=${`boot ${inline ? "inline" : ""}`}
        data-part="boot"
        role="status"
        aria-live="polite"
    >
        <div class="boot-mark" data-part="brand-mark" aria-hidden="true">π</div>
        <div class="boot-bar" aria-hidden="true"><span></span></div>
        <div class="boot-caption">${caption}</div>
        ${detail && html`<div class="boot-detail">${detail}</div>`}
    </div>`;
}

/** The element each edge was last published from (`useEdge`): one replacing another is not undone as the old goes. */
const edges = new Map();

/**
 * A ref that keeps `name` (a CSS variable on the page's root) at where its element reaches, `measure(rect)` px, as it
 * or the window resizes; unset while the element is hidden or gone. PiP's window keeps clear of the session's top bar
 * with it (`--topbar-h`).
 */
export function useEdge(name, measure) {
    const [ref] = useState(() => {
        let stop = null;

        const publish = (element) => {
            const root = document.documentElement;

            const update = () => {
                // Another element took the name since (a frame queued before this one went): it says, not this one.
                if (edges.get(name) !== element) {
                    return;
                }

                const rect = element.getBoundingClientRect();

                if (rect.height === 0) {
                    root.style.removeProperty(name);
                } else {
                    root.style.setProperty(name, `${Math.max(0, Math.round(measure(rect)))}px`);
                }
            };

            // Its first measure too, once the page is laid out and before it paints: measured as it mounts, it would lay
            // out the page in the middle of a draw.
            const observer = new ResizeObserver(update);
            // A pane popping in (`popin` scales it) moves the element without resizing it: measured again as an
            // animation around it ends. Not for the others (a row that rose in, a group that unrolled).
            let frame = 0;

            const settled = (event) => {
                if (!(event.target instanceof Node) || !event.target.contains(element)) {
                    return;
                }

                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(update);
            };

            edges.set(name, element);
            observer.observe(element);
            addEventListener("resize", update);
            document.addEventListener("animationend", settled);

            return () => {
                observer.disconnect();
                removeEventListener("resize", update);
                document.removeEventListener("animationend", settled);
                cancelAnimationFrame(frame);

                if (edges.get(name) === element) {
                    edges.delete(name);
                    root.style.removeProperty(name);
                }
            };
        };

        return (element) => {
            stop?.();
            stop = element ? publish(element) : null;
        };
    });

    return ref;
}

/**
 * Say where a scroller has more than it shows: `data-more` is "up", "down", or "both" while it can scroll that way, and
 * gone while everything shows. The stylesheet fades that edge, so a list whose scrollbar is hidden still says it
 * scrolls. It follows scrolling, the scroller's size, and what is added to it or taken away. Returns a ref callback:
 * give it to the scroller as its `ref`.
 */
export function useScrollMore() {
    const [ref] = useState(() => {
        let stop = null;

        const watch = (element) => {
            let frame = 0;

            const update = () => {
                frame = 0;
                const up = element.scrollTop > 1;
                const down = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
                const more = up && down ? "both" : up ? "up" : down ? "down" : null;

                if (more === null) {
                    element.removeAttribute("data-more");
                } else if (element.dataset.more !== more) {
                    element.dataset.more = more;
                }
            };

            const later = () => {
                frame ||= requestAnimationFrame(update);
            };

            const sizes = new ResizeObserver(later);
            const content = new MutationObserver(later);

            sizes.observe(element);
            content.observe(element, { childList: true, subtree: true });
            element.addEventListener("scroll", later, { passive: true });
            later();

            return () => {
                cancelAnimationFrame(frame);
                sizes.disconnect();
                content.disconnect();
                element.removeEventListener("scroll", later);
            };
        };

        return (element) => {
            stop?.();
            stop = element ? watch(element) : null;
        };
    });

    return ref;
}

/**
 * Keep showing a value for `ms` after it goes away (null or undefined), so what it shows can animate out. Returns the
 * value to show and whether it is leaving. Keeps the latest live snapshot in a ref rather than mirroring it into state,
 * so fresh objects or VNodes passed while present never schedule extra renders or effects.
 */
export function usePresence(value, ms = 200) {
    const kept = useRef(value ?? null);
    const [, setTick] = useState(0);
    const timer = useRef(0);
    const present = value !== null && value !== undefined;
    const instant =
        ms <= 0 ||
        motionLevel() === "reduced" ||
        document.documentElement.dataset.backShown === "on";

    if (present) {
        kept.current = value;
    } else if (instant) {
        kept.current = null;
    }

    useEffect(() => {
        clearTimeout(timer.current);
        timer.current = 0;

        if (present || kept.current === null || instant) {
            return;
        }

        timer.current = setTimeout(() => {
            timer.current = 0;
            kept.current = null;
            setTick((n) => n + 1);
        }, ms);
    }, [present, ms, instant]);
    useEffect(() => () => clearTimeout(timer.current), []);

    if (present) {
        return [value, false];
    }

    return kept.current === null ? [null, false] : [kept.current, true];
}

export function Collapse({ open, ms = 140, className = "", id, animateOnMount = true, children }) {
    const initial = useRef(open);
    const settled = initial.current && !animateOnMount;

    if (!open) {
        initial.current = false;
    }

    const content = open ? (typeof children === "function" ? children() : children) : null;
    const [shown, leaving] = usePresence(content, ms);

    if (shown === null) {
        return null;
    }

    return html`<div
        id=${id}
        class=${`inline-collapse ${leaving ? "leaving" : ""} ${settled ? "settled" : ""} ${className}`.trim()}
        data-state=${leaving ? "closing" : "open"}
        inert=${leaving || undefined}
        aria-hidden=${leaving ? "true" : undefined}
    >
        <div class="inline-collapse-clip">${shown}</div>
    </div>`;
}

/**
 * Where a sliding indicator goes: the offset and size of the element matching `selector` inside `ref`. null when there
 * is none, or it is in a folded group. `instant` is true the first time it shows, so it appears in place instead of
 * sliding in from the top. `key` says which element is selected: it is measured again when `key` changes, and when the
 * list resizes or settles, not after every render. Measured after every render, each copy of the list laid the page out
 * early, and Back to the list on a phone froze the longer for it.
 */
export function useSlide(ref, selector, axis = "y", key = undefined) {
    const [box, setBox] = useState(null);
    const hidden = useRef(true);

    const measure = () => {
        const target = ref.current?.querySelector(selector);
        const next =
            target && !target.closest(".closed")
                ? axis === "y"
                    ? { at: target.offsetTop, size: target.offsetHeight }
                    : { at: target.offsetLeft, size: target.offsetWidth }
                : null;

        setBox((box) => (next?.at === box?.at && next?.size === box?.size ? box : next));
    };

    useLayoutEffect(measure, [key]);
    // Rows move without a render while a group folds, or the window resizes: measure again when they settle.
    useEffect(() => {
        const host = ref.current;

        if (!host) {
            return;
        }

        const settle = (event) => event.target !== host && measure();
        // A theme's stylesheets can move the element without resizing the list.
        const again = () => measure();

        host.addEventListener("transitionend", settle);
        document.addEventListener("pocket:theme", again);
        const observer =
            typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : null;

        observer?.observe(host);

        return () => {
            host.removeEventListener("transitionend", settle);
            document.removeEventListener("pocket:theme", again);
            observer?.disconnect();
        };
    }, [ref.current]);
    const instant = hidden.current;

    useEffect(() => {
        hidden.current = box === null;
    });

    return box === null ? null : { ...box, instant };
}

/** The bar a `useSlide` box draws. */
export function Slide({ box, axis = "y" }) {
    if (!box) {
        return null;
    }

    const style =
        axis === "y"
            ? `transform:translateY(${box.at}px);height:${box.size}px`
            : `transform:translateX(${box.at}px);width:${box.size}px`;

    return html`<span
        class=${`slide-${axis} ${box.instant ? "instant" : ""}`}
        data-part="segment-thumb"
        style=${style}
        aria-hidden="true"
    ></span>`;
}

/**
 * Which side of the screen an element stands on, `left` or `right`, as it is laid out now: a theme may move the sidebar
 * or the drawer to the right, and what is dragged by its edge must follow. Looked at again as the window resizes and
 * when a theme's stylesheets load (`pocket:theme`, from `theme.js`). `of` gives the element from the ref's.
 */
export function useSide(ref, of = (element) => element) {
    const [side, setSide] = useState("left");
    const look = useRef(null);

    const watched = useRef(null);
    const watcher = useRef(null);

    look.current = () => {
        const element = ref.current && of(ref.current);
        const box = element?.getBoundingClientRect();

        if (box && box.width > 0) {
            setSide(box.left + box.width / 2 > innerWidth / 2 ? "right" : "left");
        }
    };

    // Measured when the browser lays the element out anyway, before the frame is painted: as it comes, shows, or changes
    // size (a ResizeObserver says so). Measured after each draw instead, it laid the whole page out early, and opening a
    // session froze the longer for it on a phone.
    useLayoutEffect(() => {
        const element = ref.current && of(ref.current);

        if (element === watched.current) {
            return;
        }

        watched.current = element;
        watcher.current ??= new ResizeObserver(() => look.current());
        watcher.current.disconnect();

        if (element) {
            watcher.current.observe(element);
        }
    });
    // And when the window or the theme changes, which can move it without resizing it.
    useLayoutEffect(() => {
        const again = () => look.current();

        addEventListener("resize", again);
        document.addEventListener("pocket:theme", again);

        return () => {
            removeEventListener("resize", again);
            document.removeEventListener("pocket:theme", again);
            watcher.current?.disconnect();
        };
    }, []);

    return side;
}

/** How far the pointer goes before a press on an edge is a drag: a double click on it stays a double click. */
const DRAG_SLOP = 3;

/**
 * Drag an edge to resize a window (the sidebar, the Files tile, the Browser panel), from the edge's `pointerdown`. As the
 * pointer moves, `widthAt(event)` gives the width, set as the window's own `property` (`width`, `flex-basis`) and nothing
 * else: a variable on the page's root restyled every element at each move, the session list's hundreds of rows too. A
 * layer over the page shows the cursor and keeps what is under the pointer from hovering or selecting. Once the pointer
 * lets go, `done(width)` keeps the width, and the window's own value goes.
 */
export function dragWidth(event, { element, property, widthAt, done }) {
    const { clientX: x, clientY: y, pointerId } = event;
    let veil = null;
    let width = null;

    const move = (each) => {
        if (each.pointerId !== pointerId) {
            return;
        }

        // Let go where the page did not hear it (another window, outside the page): the drag ends.
        if (each.buttons === 0) {
            stop();

            return;
        }

        if (veil === null) {
            if (Math.hypot(each.clientX - x, each.clientY - y) < DRAG_SLOP) {
                return;
            }

            veil = document.createElement("div");
            veil.className = "resize-veil";
            document.body.append(veil);
            element.classList.add("resizing");
            getSelection()?.removeAllRanges();
        }

        width = widthAt(each);
        element.style.setProperty(property, `${width}px`);
    };

    const stop = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", stop);
        removeEventListener("pointercancel", stop);
        removeEventListener("blur", stop);

        if (veil === null) {
            return;
        }

        veil.remove();
        element.classList.remove("resizing");
        done(width);
        element.style.removeProperty(property);
    };

    addEventListener("pointermove", move);
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
    addEventListener("blur", stop);
}

/**
 * A rail button's state for themes (`data-state`): `open` while what it opens shows, `busy` while it counts work that
 * goes on; both, or neither (undefined).
 */
export const railState = (open, busy = false) =>
    [open && "open", busy && "busy"].filter(Boolean).join(" ") || undefined;

/** Keys as they are on this device: ⌘ on Apple keyboards, Ctrl elsewhere. */
export const APPLE = /Mac|iPhone|iPad/.test(navigator.platform ?? "");

const MOD = APPLE ? "⌘" : "Ctrl";

/** A keyboard shortcut as key caps: `Keys keys="Mod K"`. */
export function Keys({ keys }) {
    return keys.split(" ").map((key) => html`<kbd>${key === "Mod" ? MOD : key}</kbd>`);
}

/**
 * Something inside failed to render: show nothing there instead of taking the whole app down. A new `reset` value (the
 * sheet opened again) tries again.
 */
export class Boundary extends Component {
    state = { failed: false };

    componentDidCatch(error) {
        console.error(error);
        this.setState({ failed: true });
    }

    componentDidUpdate(previous) {
        if (this.state.failed && previous.reset !== this.props.reset) {
            this.setState({ failed: false });
        }
    }

    render({ children }, { failed }) {
        return failed ? null : children;
    }
}

/**
 * Whether the store changed in none of `keys` between two states. A change to nothing at all is a change:
 * `store.set({})` draws everything again (a media query that changed, say).
 */
function quietFor(keys, before, after) {
    if (before === after) {
        return false;
    }

    let changed = false;

    for (const key in after) {
        if (before[key] !== after[key]) {
            if (keys.has(key)) {
                return false;
            }

            changed = true;
        }
    }

    for (const key in before) {
        if (!(key in after)) {
            return false;
        }
    }

    return changed;
}

const sameProps = (a, b) =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => Object.is(a[key], b[key]));

class DrawnFor extends Component {
    shouldComponentUpdate(next) {
        return !(
            next.component === this.props.component &&
            quietFor(next.keys, this.props.state, next.state) &&
            sameProps(this.props.props, next.props)
        );
    }

    render({ component, props }) {
        return h(component, props);
    }
}

/**
 * `component`, drawn again only when the store changes in one of `keys`, its props change, or `store.set({})` asks
 * everything to draw again: for big parts that read little of the store, such as the session list. `keys` must name
 * every key of the store it reads as it draws, and every key the functions it calls read (`prefs()` reads
 * `appearance`, `canSteer()` reads `me`): a key left out shows stale data. What it reads only in an event handler
 * does not count. Its own state draws it again as usual.
 */
export function drawnFor(keys, component) {
    const set = new Set(keys);
    const Wrapped = (props) => h(DrawnFor, { component, props, keys: set, state: store.state });

    Wrapped.displayName = component.name;

    return Wrapped;
}

/**
 * `component`, drawn again only when its props change (each compared with `Object.is`) or its own state does. It must
 * read nothing else as it draws, such as `store.state`: what it needs comes as props. `ignored` names props it reads
 * only as it mounts, whose change alone does not draw it again. One component around it, not two: the session list
 * makes one for each of its hundreds of rows.
 */
export function memo(component, ignored = []) {
    class Memo extends Component {
        // Without making arrays: the session list asks this of each of its rows at every draw.
        shouldComponentUpdate(next) {
            let count = 0;

            for (const key in next) {
                count++;

                if (!Object.is(this.props[key], next[key]) && !ignored.includes(key)) {
                    return true;
                }
            }

            for (const key in this.props) {
                count--;
            }

            return count !== 0;
        }

        render(props) {
            return h(component, props);
        }
    }

    Memo.displayName = component.name;

    return Memo;
}

/** Phones: sheets from the bottom edge, which drag back down to close, and menus that a swipe closes. */
export const BOTTOM_SHEETS = matchMedia("(max-width: 699px)");

export const DESKTOP = matchMedia("(min-width: 960px) and (pointer: fine)");

/** A session list, a working pane, and a navigation drawer fit side by side. */
export const NAV_BESIDE = matchMedia("(min-width: 1200px)");

// Each changing (a window resized, a phone turned, a mouse plugged in) draws the app again, with or without them: a sheet
// open as the phone turns gets its drag to close, or lets go of it.
for (const query of [WIDE, TOUCH_WIDE, LIST_OVER, TOUCH, DESKTOP, NAV_BESIDE, BOTTOM_SHEETS]) {
    query.addEventListener("change", () => store.set({}));
}

/** The sheet host supplies a back action only when another sheet is under this one. */
export const SheetBack = createContext(null);

/**
 * The open sheet's type and whether it is closing (`sheets.js`), which `Sheet` puts on itself for themes: `data-sheet`,
 * and `data-state="closing"`.
 */
export const SheetInfo = createContext(null);

/**
 * A scrim's press: it closes its layer only when it starts on the scrim itself, not on what the scrim holds, and only
 * with the main button (a right click opens the browser's menu, and must not close anything; on a Mac, Ctrl+click is
 * one).
 */
export const scrimPress = (close) => (event) =>
    event.button === 0 &&
    !(APPLE && event.ctrlKey) &&
    event.target === event.currentTarget &&
    close();

/** A field that a phone's keyboard types into. */
const TEXT_FIELD =
    "textarea, [contenteditable], input:not([type=checkbox], [type=radio], [type=range], [type=button])";

/**
 * Some keyboards shrink only the visual viewport. Fit the overlay there, but leave pinch zoom to the browser. On a touch
 * screen, a keyboard or a turn shortens the layer without moving its focused field: bring the field back into view.
 */
export function useLayerViewport(ref) {
    useLayoutEffect(() => {
        const overlay = ref.current?.closest(".overlay, .launcher-overlay");
        const viewport = window.visualViewport;

        if (!overlay || !viewport) {
            return;
        }

        let frame = 0;

        const fit = () => {
            const inset = viewport.scale === 1 && viewport.height < innerHeight - 1;

            overlay.style.top = inset ? `${viewport.offsetTop}px` : "";
            overlay.style.bottom = inset
                ? `${Math.max(0, innerHeight - viewport.height - viewport.offsetTop)}px`
                : "";
        };

        const resize = () => {
            fit();
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const field = document.activeElement;

                if (
                    overlay.contains(field) &&
                    field.matches(TEXT_FIELD) &&
                    matchMedia("(pointer: coarse)").matches
                ) {
                    field.scrollIntoView({ block: "nearest" });
                }
            });
        };

        fit();
        viewport.addEventListener("resize", resize);
        viewport.addEventListener("scroll", fit);

        return () => {
            cancelAnimationFrame(frame);
            viewport.removeEventListener("resize", resize);
            viewport.removeEventListener("scroll", fit);
        };
    }, [ref]);
}

/**
 * Gives a host sheet its own body back, while a person has another one. It goes in the frame, never in the body: no view
 * can draw it, move it or leave it out. It gives back what the sheet does, too, where a person chose that, and it takes
 * away the layers. A module's screen has one too: `screen` is its target and title.
 */
export function ResetView({ type, screen = screenInfo("core", "sheet", type) }) {
    const chosen = screen ? screenChoicesOf(screen.target) : [];

    return (
        chosen.length > 0 &&
        html`<button
            type="button"
            class="button small sheet-reset"
            onClick=${() => chooseViews(Object.fromEntries(chosen.map((slot) => [slot, null])))}
            aria-label=${`Reset ${screen.title} view`}
        >
            Reset view
        </button>`
    );
}

/**
 * A bottom sheet on phones, a centered dialog on wide screens. One of the app's with a public body (`screens.js`) gives
 * `describe`: the model, actions and parts for a person's own view of it (`sheetBody` in `screen-view.js`). One that
 * only needs to be rearranged gives `sections`, `[name, node]` in its order, in place of children and `describe`
 * (`sectionsBody`).
 */
export function Sheet({
    title,
    onClose,
    children,
    bodyRef,
    wide = false,
    size = null,
    actions = null,
    className = "",
    eyebrow = null,
    sections,
    describe,
    replace,
}) {
    const ref = useRef(null);
    const onBack = useContext(SheetBack);
    const info = useContext(SheetInfo);
    const open = useOpenSheet(info?.type);

    const beside = info?.navigation === "beside" || info?.navigation === "sidebar";
    const hosted = info !== null && !info.standalone;
    const flow = flowFor(info?.type);
    const tier = size && (["small", "form", "list", "wide"].includes(size) ? size : "form");

    useLayerViewport(ref);
    useDragToClose(ref, { dir: "down", onClose, enabled: BOTTOM_SHEETS.matches });

    // Not the Esc that ends an input method's composing, which belongs to the field.
    useEffect(() => {
        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented ||
                store.state.launcher ||
                (store.state.auth && hosted) ||
                info?.closing
            ) {
                return;
            }

            event.preventDefault();
            (info?.navigationTrail ? (onBack ?? onClose) : onClose)();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [onClose, onBack, hosted, info?.closing, info?.navigationTrail]);
    // Keys go to the sheet, not the message box behind it, unless something inside already took focus. Its field marked
    // autofocus takes them where a keyboard is at hand (the browser skips the attribute, the page already having focus);
    // on touch screens the sheet does, so no keyboard pops up over it.
    useEffect(() => {
        const sheet = ref.current;

        if (!info?.closing && sheet && !sheet.contains(document.activeElement)) {
            const field = matchMedia("(pointer: coarse)").matches
                ? null
                : sheet.querySelector("[autofocus]");
            const opener = document.activeElement;

            (field ?? sheet).focus({ preventScroll: true });

            // Standalone sign-in is outside the sheet trail, which normally restores focus.
            if (!hosted && opener && !matchMedia("(pointer: coarse)").matches) {
                return () => {
                    const active = document.activeElement;

                    if (sheet.contains(active) || active === document.body) {
                        opener.focus({ preventScroll: true });
                    }
                };
            }
        }
    }, [beside, hosted, info?.closing]);

    return html`<div
        class="overlay"
        data-part="scrim"
        data-for="sheet"
        onMouseDown=${scrimPress(onClose)}
    >
        <section
            class=${`sheet ${wide ? "wide" : ""} ${tier ? "dialog" : ""} ${className}`}
            data-part="sheet"
            data-sheet=${info?.type ?? undefined}
            ...${reviewProps(flow)}
            data-size=${tier || (wide ? "wide" : undefined)}
            data-state=${info?.closing ? "closing" : undefined}
            ref=${ref}
            role=${beside ? "region" : "dialog"}
            aria-modal=${beside ? undefined : "true"}
            aria-label=${title}
            tabindex="-1"
            onKeyDown=${scrollFromKeys}
        >
            <header class="sheet-head" data-part="sheet-head">
                <div class="grip" aria-hidden="true"></div>
                ${
                    onBack &&
                    html`<button class="icon-button sheet-back" onClick=${onBack} aria-label="Back">
                        <${Icon} name="back" size=${18} />
                    </button>`
                }
                ${eyebrow && html`<div class="sheet-eyebrow"><${Icon} name="grid" size=${13} /> ${eyebrow}</div>`}
                <h2>${title}</h2>
                ${hosted && open && html`<${ResetView} type=${open.type} />`}
                ${flow && html`<${ResetReview} flow=${flow} />`}
                ${actions}
                <button class="icon-button" onClick=${onClose} aria-label="Close">
                    <${Icon} name="close" />
                </button>
            </header>
            <div class="sheet-body" data-part="sheet-body" ref=${bodyRef}>
                ${
                    sections
                        ? sectionsBody(hosted ? open : null, title, onClose, sections, replace)
                        : hosted && open
                          ? sheetBody(open, title, onClose, children, describe)
                          : children
                }
            </div>
            ${
                info?.navigation &&
                !BOTTOM_SHEETS.matches &&
                html`<footer class="navigation-keys">
                    <kbd>Esc</kbd> ${onBack ? "Go back" : "Close menu"}
                </footer>`
            }
        </section>
    </div>`;
}

/** What Tab reaches in `box`, in order. */
function tabStops(box) {
    const all = box.querySelectorAll(
        'a[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable="true"]',
    );

    return [...all].filter(
        (each) =>
            each.tabIndex >= 0 &&
            !each.disabled &&
            !each.closest("[inert]") &&
            (each.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) ??
                each.getClientRects().length > 0),
    );
}

// Tab stays in the dialog on top (a sheet, a menu, the Files tile or Browser panel over the app), as in a browser's own
// modal dialog: past its last control it goes round to the first, and from outside it goes in.
addEventListener("keydown", (event) => {
    if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    ) {
        return;
    }

    const box = [...document.querySelectorAll('[aria-modal="true"]')]
        .filter((each) => !each.closest("[inert]"))
        .at(-1);

    if (!box) {
        return;
    }

    const active = document.activeElement;

    // Focus in a layer that comes after the dialog and is not one itself (PiP's window, or the drawer, over a covering
    // Files tile or Browser panel) is above it: Tab moves there, as before.
    if (
        active !== null &&
        !box.contains(active) &&
        box.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING
    ) {
        return;
    }

    const stops = tabStops(box);
    const toward = event.shiftKey
        ? Node.DOCUMENT_POSITION_PRECEDING
        : Node.DOCUMENT_POSITION_FOLLOWING;
    const more =
        box.contains(active) &&
        stops.some((each) => each !== active && active.compareDocumentPosition(each) & toward);

    if (!more) {
        event.preventDefault();
        (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
});

/**
 * Where a menu opens from the control `selector` names: above it and aligned with it, or below it for a control near the
 * top of the screen, within what shows of the page (a phone's keyboard can cover it), and as tall as its rows need up to
 * a menu's height. Null, for the middle of the screen, when the control is gone or scrolled away, or has too little
 * room on either side.
 */
export function popAnchor(selector, maxWidth = 420) {
    const rect = document.querySelector(selector)?.getBoundingClientRect();

    if (!rect || rect.width === 0) {
        return null;
    }

    const top = visualViewport?.offsetTop ?? 0;
    const bottom = top + (visualViewport?.height ?? innerHeight);

    // Scrolled away above. One under a phone's keyboard opens from the keyboard's top edge.
    if (rect.bottom < top) {
        return null;
    }

    const width = Math.min(maxWidth, innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, innerWidth - width - 8));
    const at = Math.min(rect.top, bottom - 8);
    const above = at - top - 14;

    if (above >= 220) {
        return { left, bottom: innerHeight - at + 6, width, height: Math.min(540, above) };
    }

    const below = bottom - rect.bottom - 14;

    return below >= 220 && rect.bottom <= bottom
        ? { left, top: rect.bottom + 6, width, height: Math.min(540, below), down: true }
        : null;
}

/** A model or branch picker. A phone keeps its keyboard down until the search field is tapped. */
export function usePicker(box, search, list, measure) {
    const [anchor, setAnchor] = useState(measure);

    useLayerViewport(box);
    useDragToClose(box, {
        dir: anchor?.down ? "up" : "down",
        onClose: closeSheet,
        enabled: BOTTOM_SHEETS.matches,
    });
    useEffect(() => {
        const place = () => setAnchor(measure?.() ?? null);

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.defaultPrevented &&
                !store.state.launcher &&
                !store.state.auth &&
                !box.current?.closest("[inert]")
            ) {
                event.preventDefault();
                closeSheet();
            }
        };

        addEventListener("resize", place);
        visualViewport?.addEventListener("resize", place);
        visualViewport?.addEventListener("scroll", place);
        addEventListener("keydown", onKey);

        if (!box.current?.contains(document.activeElement)) {
            const field = matchMedia("(pointer: coarse)").matches ? null : search.current;

            (field ?? list.current)?.focus({ preventScroll: true });
        }

        return () => {
            removeEventListener("resize", place);
            visualViewport?.removeEventListener("resize", place);
            visualViewport?.removeEventListener("scroll", place);
            removeEventListener("keydown", onKey);
        };
    }, [measure]);

    return anchor;
}

/** A `popAnchor` as a menu's style: nothing for the middle of the screen. */
export function anchorStyle(anchor) {
    if (!anchor) {
        return "";
    }

    const { left, top, bottom, width, height, down } = anchor;
    const position = down ? `top:${top}px` : `bottom:${bottom}px`;
    const room = innerHeight - (down ? top : bottom);
    const inset = down ? "safe-area-inset-bottom" : "safe-area-inset-top";

    return `left:${left}px;${position};width:${width}px;max-height:min(${height}px, calc(${room}px - env(${inset})))`;
}

/** The short name of a model for chips: "Claude Opus 5.5" stays, long ids lose their date suffix. */
export function modelLabel(agent) {
    if (!agent?.model) {
        return "No model";
    }

    return agent.modelName ?? agent.model.modelId.replace(/-\d{8}$/, "");
}

/** A model's name as the composer's chip says it: "opus 5.5" for "Anthropic: Claude Opus 5.5". */
export const shortModelName = (name) =>
    name
        // A provider's own prefix ("Anthropic: Claude Opus 4.5"), then the family's name.
        .replace(/^[^:]{1,24}:\s*/, "")
        .replace(/^(?:anthropic\s+)?claude\s+/i, "")
        .toLowerCase();

export function focusLost() {
    const active = document.activeElement;

    return (
        active === null ||
        active === document.body ||
        !active.isConnected ||
        Boolean(active.closest("[inert]"))
    );
}

/** An on and off switch, named for screen readers by `label`. */
export function Switch({ on, disabled, label, onChange }) {
    return html`<button
        type="button"
        role="switch"
        aria-checked=${on ? "true" : "false"}
        aria-label=${label}
        aria-disabled=${disabled ? "true" : undefined}
        class=${`switch ${on ? "on" : ""}`}
        onClick=${disabled ? undefined : onChange}
    >
        <span></span>
    </button>`;
}

/** A row in a menu: a label, an optional hint on the right, and what a tap does. */
export function item(label, run, hint) {
    return html`<button class="list-item" onClick=${run}>
        <span>${label}</span>
        ${hint && html`<span class="muted small">${hint}</span>`}
    </button>`;
}

/** Posted JSON laid out for people (Pi gets it compact); anything else as it came. */
export function readable(text) {
    try {
        return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
        return text;
    }
}

/** A place's tile: its icon, with a count or a dot, and its label. */
export function PlaceTile({ place }) {
    return html`<button
        type="button"
        class=${`place ${place.on ? "on" : ""}${place.destination ? " command-destination" : ""}`}
        data-place=${place.id}
        aria-label=${place.count > 0 ? `${place.label}, ${place.count} ${place.counted ?? ""}`.trim() : place.badge ? `${place.label}, ${place.badge}` : place.dot ? `${place.label}, ${place.dotLabel ?? "a page open"}` : place.label}
        aria-pressed=${place.on === undefined ? undefined : place.on ? "true" : "false"}
        onClick=${place.run}
    >
        <span class="place-icon badge-host">
            <${Icon} name=${place.icon} path=${place.iconPath} size=${20} />
            ${place.count > 0 && html`<span class="badge">${place.count}</span>`}
            ${place.badge && html`<span class="badge">${place.badge}</span>`}
            ${place.dot && html`<span class="browser-dot" aria-hidden="true"></span>`}
        </span>
        <span class="place-label">${place.label}</span>
    </button>`;
}
