// Code blocks in replies that show more than code: an HTML page previewed (and run, on a tap), an SVG image, a diff
// in the diff viewer. ui.js draws every code block as code; this module gives `Markdown` the component for these when
// it loads (`setRichBlock`), so ui.js does not import it.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderView } from "./views.js";
import { featureOn } from "./store-state.js";
import { DiffBlock } from "./diff.js";
import { highlight, langOf } from "./highlight.js";
import { RunFrame, useFitHeight } from "./run-frame.js";
import { notify, openSheet, store } from "./store.js";
import { COLOR_LIMIT, copyText, html, setRichBlock } from "./ui.js";

// ─── A page, previewed ──────────────────────────────────────────────────────────────

/**
 * What a preview may load: nothing from anywhere, only styles and images written into the page. The frame inherits the
 * app's policy too; this narrows it further, so a page cannot even load the app's own addresses.
 */
const PREVIEW_POLICY =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";
/** A fragment of HTML gets a plain page around it: readable type on white, as a browser would show it. */
const FRAGMENT_STYLE =
    "body{margin:12px;font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;color:#1f2328;background:#fff}";
const MIN_HEIGHT = 40;
const MAX_HEIGHT = 1200;

/**
 * The page a preview shows, always in standards mode (a page written without a doctype would otherwise lay out in
 * quirks mode). Parsed without running or loading anything, it loses what could run, reach out, or move it elsewhere
 * before a tap: scripts and event handlers, frames and embeds, refreshes and other `http-equiv` meta, links
 * (stylesheets, prefetches), and bases; then the preview's policy goes first in its head. The sandbox and the policy
 * would stop them all as well. A fragment gets a plain page around it.
 */
export function previewDocument(source) {
    const fragment = !/<(?:!doctype|html|head|body)[\s>]/i.test(source);
    const page = new DOMParser().parseFromString(source, "text/html");

    for (const node of page.querySelectorAll(
        "script, iframe, frame, object, embed, meta[http-equiv], link, base",
    )) {
        node.remove();
    }

    for (const element of page.querySelectorAll("*")) {
        for (const { name } of [...element.attributes]) {
            if (/^on/i.test(name)) {
                element.removeAttribute(name);
            }
        }
    }

    const meta = (name, value) => {
        const element = page.createElement("meta");

        element.httpEquiv = name;
        element.content = value;

        return element;
    };

    const charset = page.createElement("meta");

    charset.setAttribute("charset", "utf-8");
    page.head.prepend(
        charset,
        meta("Content-Security-Policy", PREVIEW_POLICY),
        meta("x-dns-prefetch-control", "off"),
    );

    if (fragment) {
        const style = page.createElement("style");

        style.textContent = FRAGMENT_STYLE;
        page.head.append(style);
    }

    return `<!doctype html>${page.documentElement.outerHTML}`;
}

/**
 * HTML drawn as a page, with its scripts off: a frame of its own, without `allow-scripts`, so nothing in it runs, and
 * same-origin only so the app can measure it and fit the frame to it. Tap Run (`RunFrame`) for its scripts.
 */
export function HtmlPreview({ source, title = "Preview" }) {
    const ref = useRef(null);
    const [height, fitHeight, resetFit] = useFitHeight(MIN_HEIGHT * 3, MIN_HEIGHT, MAX_HEIGHT);
    const page = useMemo(() => previewDocument(source), [source]);

    // The page's content (the bottom of its last box, which `100vh` alone does not push down), its body's padding and
    // margin, and the frame's own border.
    const fit = () => {
        const frame = ref.current;
        const body = frame?.contentDocument?.body;

        if (!body) {
            return;
        }

        const shown = frame.contentDocument;
        const style = getComputedStyle(body);
        // Everything in the body, text outside any element included, and each box (for those placed out of the flow).
        const range = shown.createRange();

        range.selectNodeContents(body);
        const bottom = Math.max(
            range.getBoundingClientRect().bottom,
            // A box's bottom margin stays inside a body with padding: the last paragraph's would scroll otherwise.
            ...[...body.children].map(
                (each) =>
                    each.getBoundingClientRect().bottom +
                    Math.max(
                        0,
                        parseFloat(shown.defaultView.getComputedStyle(each).marginBottom) || 0,
                    ),
            ),
        );
        const fills = body.getBoundingClientRect().height >= frame.clientHeight - 1;
        const tail =
            parseFloat(style.paddingBottom) +
            parseFloat(style.borderBottomWidth) +
            parseFloat(style.marginBottom);
        // The body's own height counts too, unless it is only as tall as its frame: the line box under an inline image
        // or SVG reaches a few pixels below the last box.
        const content = Math.max(
            bottom + shown.documentElement.scrollTop + tail,
            fills
                ? 0
                : body.getBoundingClientRect().bottom +
                      shown.documentElement.scrollTop +
                      parseFloat(style.marginBottom),
        );

        fitHeight(content + (frame.offsetHeight - frame.clientHeight), fills);
    };

    // A narrower frame makes a taller page.
    useEffect(() => {
        const observer = new ResizeObserver(() => fit());

        observer.observe(ref.current);

        return () => observer.disconnect();
    }, []);

    return html`<iframe
        class="html-preview"
        ref=${ref}
        sandbox="allow-same-origin"
        srcdoc=${page}
        title=${title}
        style=${`height:${height}px`}
        onLoad=${() => {
            resetFit();
            fit();
        }}
    ></iframe>`;
}

// ─── Blocks ───────────────────────────────────────────────────────────────────────

const VIEW_NAMES = { html: "Preview", svg: "Image", diff: "Diff" };

/** An SVG as an image: as an image, it runs no scripts and loads nothing. Tap it to see it full screen. */
function SvgImage({ source }) {
    const [broken, setBroken] = useState(false);

    if (broken) {
        return html`<p class="muted small rich-note">This SVG could not be drawn.</p>`;
    }

    return html`<img
        class="rich-svg"
        alt="SVG image"
        src=${`data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`}
        onError=${() => setBroken(true)}
    />`;
}

/**
 * A code block that shows more than code: what it draws (a page, an image, a diff) with its code a tab away. While
 * the reply is still being written it shows the code, as the page or diff is not whole yet. A page's scripts run only
 * on a tap of Run, in the artifacts' sandbox. `artifact` (`{ id, title, version }`) makes it an artifact's card in the
 * reply (`InlineArtifact`): named by the artifact and its version, with a button for the viewer, and its page, once run,
 * gets the artifact's saved state as the viewer gives it.
 */
function RichBlock({ kind, lang, source, streaming, artifact = null }) {
    const [view, setView] = useState("shown");
    const [running, setRunning] = useState(false);
    const code = streaming || view === "code";
    const colored = useMemo(
        () =>
            code && source.length <= COLOR_LIMIT ? highlight(source, langOf(lang) ?? kind) : null,
        [code, source, lang, kind],
    );

    // A new version of the page stops the old one running.
    useEffect(() => setRunning(false), [source]);

    const copy = () =>
        copyText(source).then(
            () => notify("info", "Copied."),
            () => notify("error", "Could not copy."),
        );

    let body;

    if (code) {
        body =
            colored === null
                ? html`<pre><code>${source}</code></pre>`
                : html`<pre><code dangerouslySetInnerHTML=${{ __html: colored }}></code></pre>`;
    } else if (kind === "html") {
        body = running
            ? html`<${RunFrame}
                  source=${source}
                  artifact=${artifact?.id ?? null}
                  from=${artifact ? `the artifact “${artifact.title}”` : undefined}
              />`
            : html`<${HtmlPreview} source=${source} />`;
    } else if (kind === "svg") {
        body = html`<${SvgImage} source=${source} />`;
    } else {
        body = html`<${DiffBlock} text=${source} />`;
    }

    const Run = () => html`<button
                    type="button"
                    class=${`rich-run ${running ? "on" : ""}`}
                    title=${running ? "Stop its scripts" : "Run its scripts in a sandbox, as an artifact runs: it can reach the internet, not the app"}
                    onClick=${() => setRunning(!running)}
                >
                    ${running ? "■ Stop" : "▶ Run"}
                </button>`;
    const Copy = () => html`<button type="button" class="copy" onClick=${copy}>Copy</button>`;

    if (artifact) {
        const controls = inlineControls(
            { ...artifact, state: "ready", code, running },
            { showCode: (show) => setView(show === true ? "code" : "shown") },
            code ? { Copy } : { Copy, Run },
        );

        return html`<div class="code rich html inline-artifact">
            ${controls}
            ${body}
        </div>`;
    }

    return html`<div class=${`code rich ${kind}`}>
        <div class="code-head">
            <span class="code-lang">${lang || kind}</span>
            ${
                !streaming &&
                html`<span class="rich-tabs" role="tablist">
                    <button
                        type="button"
                        role="tab"
                        aria-selected=${view === "shown" ? "true" : "false"}
                        class=${view === "shown" ? "on" : ""}
                        onClick=${() => setView("shown")}
                    >
                        ${VIEW_NAMES[kind]}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected=${view === "code" ? "true" : "false"}
                        class=${view === "code" ? "on" : ""}
                        onClick=${() => setView("code")}
                    >
                        Code
                    </button>
                </span>`
            }
            <span class="grow"></span>
            ${kind === "html" && !code && Run()}
            ${Copy()}
        </div>
        ${body}
    </div>`;
}

setRichBlock(RichBlock);

// ─── An artifact in the reply ───────────────────────────────────────────────────────

/**
 * The pages fetched for cards, by address: a version never changes, so one is fetched once. Least recently used first
 * out, so a long session does not hold every page: each is `{ page, text }`, the text once it came.
 */
const pages = new Map();
const PAGES_KEPT = 20;
const addressOf = (conversationId, id, version) =>
    `/a/${conversationId}/${encodeURIComponent(id)}/${version}`;

/** The entry for an address, now the most recently used, or undefined. */
function recent(address) {
    const entry = pages.get(address);

    if (entry !== undefined) {
        pages.delete(address);
        pages.set(address, entry);
    }

    return entry;
}

function pageOf(conversationId, id, version) {
    const address = addressOf(conversationId, id, version);
    let entry = recent(address);

    if (entry === undefined) {
        entry = { page: null, text: null };
        entry.page = fetch(address, { credentials: "same-origin" }).then((response) => {
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            return response.text();
        });
        pages.set(address, entry);

        const mine = entry;

        // Into the entry, which may be gone by then (evicted): nothing is put back in the map.
        mine.page.then(
            (text) => {
                mine.text = text;
            },
            // A page that did not come may on the next try.
            () => {
                if (pages.get(address) === mine) {
                    pages.delete(address);
                }
            },
        );

        if (pages.size > PAGES_KEPT) {
            pages.delete(pages.keys().next().value);
        }
    }

    return entry.page;
}

/**
 * What an `inline: true` artifact call published, as a card in the reply: the version its call made, with Preview/Code, Run/Stop, and
 * the viewer a tap away. The page comes from the artifact's own address, as the viewer's does, so whoever may see the
 * session may see the card; later versions never change it. Until it comes the card says so.
 */
export function InlineArtifact({ conversationId, id, title, version }) {
    // A version the session no longer has, at or under the last number of a deleted artifact: someone deleted it.
    const { view } = store.state;
    const ended =
        view.conversation?.id === conversationId && Object.hasOwn(view.artifactsEnded ?? {}, id)
            ? view.artifactsEnded[id]
            : undefined;
    const deleted =
        ended !== undefined &&
        version <= ended &&
        !(view.artifacts ?? []).some(
            (each) => each.id === id && each.versions.some((one) => one.version === version),
        );

    useEffect(() => {
        if (deleted) {
            pages.delete(addressOf(conversationId, id, version));
        }
    }, [deleted, conversationId, id, version]);

    const [page, setPage] = useState({
        source: recent(addressOf(conversationId, id, version))?.text ?? null,
        failed: false,
    });

    useEffect(() => {
        if (deleted) {
            return undefined;
        }

        let current = true;

        setPage({
            source: recent(addressOf(conversationId, id, version))?.text ?? null,
            failed: false,
        });
        pageOf(conversationId, id, version).then(
            (source) => current && setPage({ source, failed: false }),
            () => current && setPage({ source: null, failed: true }),
        );

        return () => {
            current = false;
        };
    }, [conversationId, id, version, deleted]);

    const artifact = { conversationId, id, title, version };

    if (!deleted && page.source !== null) {
        return html`<${RichBlock} kind="html" source=${page.source} artifact=${artifact} />`;
    }

    const state = deleted ? "deleted" : page.failed ? "failed" : "loading";

    return html`<div class="code rich html inline-artifact">
        ${inlineControls({ ...artifact, state })}
    </div>`;
}

// The control strip is replaceable; a page that runs is its sibling. It keeps its frame and channel
// across a replacement. The real buttons own Run and Copy, never passing source to a view.
function inlineControls(model, actions = {}, parts = {}) {
    const { id, version, title, conversationId, state } = model;

    const open = () => {
        if (store.state.conversationId === conversationId) {
            openSheet({ type: "viewer", id, version });
        }
    };

    const plain = () => html`<div class="code-head">
        <span class="code-lang">${title} · v${version}</span>
        ${
            state === "deleted"
                ? "This artifact was deleted."
                : html`${parts.Run?.()}<button class="copy" onClick=${open}>Open</button>`
        }
    </div>`;

    return renderView("core:artifact-card", plain, () => ({
        model: { ...model, inline: true, available: featureOn("artifacts") },
        actions: { ...actions, open: state === "deleted" ? undefined : open },
        parts,
        required: model.running && parts.Run ? ["Run"] : [],
    }));
}

// ─── Code elsewhere ────────────────────────────────────────────────────────────────────

/** Code with syntax colors for `lang` (a language, or a path to tell it by), as a `pre` with the class given. */
export function Highlighted({ text, lang, class: className = "" }) {
    const language = langOf(lang ?? "");
    const colored = useMemo(
        () => (language && text.length <= COLOR_LIMIT ? highlight(text, language) : null),
        [text, language],
    );

    return colored === null
        ? html`<pre class=${className}>${text}</pre>`
        : html`<pre class=${className} dangerouslySetInnerHTML=${{ __html: colored }}></pre>`;
}
