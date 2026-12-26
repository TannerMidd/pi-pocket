// A widget's page drawn without running it: no scripts, no network, no way out. It is what the library shows, and what
// grows beside the chat while Pi writes a widget. The running widget keeps its own sandbox (`thing-frame.ts`).
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, store } from "./store.js";
import { html, Icon } from "./ui.js";
import { pictureOf } from "./widget-picture.js";
import { symbolOf } from "./widget-said.js";
import { watchTheme, widgetTheme } from "./widget-theme.js";

/** Stronger than the running widget's policy: nothing loads and nothing runs. The `sandbox` attribute is empty too. */
const POLICY =
    '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
    "style-src 'unsafe-inline'; img-src data:; font-src data:\">";

/** The mark of a page that is made with the kit, as the server reads it (`thing-kit.ts`). */
const KIT = /<meta\s+name=["']?pocket-kit["']?\s+content=["']?1["']?\s*\/?>/i;
let kitStyle = null;

/** The kit's style with the colours of the app now, for a page that asks for it; "" for another one. */
function useKit(source, at) {
    const wants = KIT.test(source.slice(0, 4096));
    const [style, setStyle] = useState("");

    useEffect(() => {
        if (!wants) {
            return;
        }

        let current = true;

        const draw = () => {
            kitStyle ??= fetch("/api/widgets/kit.css", { headers: { "X-Pocket": "1" } }).then(
                (answer) => (answer.ok ? answer.text() : Promise.reject(new Error("No kit"))),
            );
            kitStyle.then(
                (css) => {
                    const { mode, vars } = widgetTheme(at.current?.parentElement ?? document.body);
                    const list = Object.entries(vars).map(([name, value]) => `--${name}:${value}`);

                    if (current) {
                        setStyle(
                            `<style>${css}@layer pocket{:root{color-scheme:${mode};${list.join(";")}}}</style>`,
                        );
                    }
                },
                () => {
                    kitStyle = null;
                },
            );
        };

        const stop = watchTheme(draw);

        draw();

        return () => {
            current = false;
            stop();
        };
    }, [wants]);

    return wants ? style : null;
}

/** Whether a page that is still being written has a first element or word for its body. It reads each part once. */
export function hasBegun(page) {
    const rest = page
        .replace(/<(style|script|title)\b[^]*?(?:<\/\1\s*>|$)/gi, "")
        .replace(
            /<!--[^]*?(?:-->|$)|<!doctype[^<>]*>|<\/?(?:html|head|meta|link|body)\b[^<>]*>/gi,
            "",
        );
    // A tag that is not all there yet.
    const open = rest.indexOf("<", rest.lastIndexOf(">") + 1);

    return (open === -1 ? rest : rest.slice(0, open)).trim() !== "";
}

/** A link element could still open a connection to somewhere (`preconnect`), whatever the policy says. */
export const withoutLinks = (page) => page.replace(/<link\b(?:"[^"]*"|'[^']*'|[^'">])*>?/gi, "");

/**
 * Two frames that take turns: the next page loads out of sight and then shows, so a growing page does not flash.
 */
export function InertPage({ source: written, title }) {
    const page = withoutLinks(written);
    const first = useRef(null);
    const style = useKit(page, first);
    // Nothing shows until the kit is here, and until Pi writes past the head: it would be a white page for a moment.
    const source = style === "" || !hasBegun(page) ? "" : (style ?? "") + page;
    const [pages, setPages] = useState({ front: 0, docs: [source, ""] });
    const wanted = useRef(source);
    const loading = useRef(null);

    wanted.current = source;

    // At most one new page each 250 ms, however fast the words come.
    useEffect(() => {
        if (source === "" || loading.current !== null || pages.docs[pages.front] === source) {
            return;
        }

        loading.current = setTimeout(() => {
            setPages(({ front, docs }) => {
                const next = [...docs];

                next[1 - front] = wanted.current;

                return { front, docs: next };
            });
        }, 250);
    }, [source, pages]);
    useEffect(() => () => clearTimeout(loading.current), []);

    const loaded = (side) => () => {
        if (side !== pages.front && pages.docs[side] !== "") {
            loading.current = null;
            setPages(({ docs }) => ({ front: side, docs }));
        }
    };

    return pages.docs.map(
        (doc, side) => html`<iframe
            key=${side}
            ref=${side === 0 ? first : undefined}
            class=${`widget-inert ${side === pages.front && doc !== "" ? "" : "behind"}`}
            sandbox=""
            tabindex="-1"
            aria-hidden=${side !== pages.front}
            title=${title}
            referrerpolicy="no-referrer"
            srcdoc=${doc === "" ? undefined : POLICY + doc}
            onLoad=${loaded(side)}
        ></iframe>`,
    );
}

/** What only a script draws: a page with one of these is a hole in its middle without it. */
const DRAWN = "canvas, pi-chart, pi-dial, pi-fader, pi-heat, pi-line, pi-meter, pi-number, pi-ring";

/** Whether a page has something to show before its scripts run. */
export function drawsSomething(source) {
    const page = new DOMParser().parseFromString(source, "text/html");

    for (const node of page.body?.querySelectorAll("script, style, template, noscript") ?? []) {
        node.remove();
    }

    if (page.body?.querySelector(DRAWN)) {
        return false;
    }

    return Boolean(
        page.body?.textContent.trim().length > 12 ||
        page.body?.querySelector("svg, img, table, input, button"),
    );
}

const sources = new Map();

function sourceOf(id, version) {
    // By person too: another account in this tab asks the server again, which checks its access.
    const key = `${store.state.me?.id}:${id}@${version}`;

    if (!sources.has(key)) {
        const request = api(`things/${id}/versions/${version}`).then((data) => data.html);

        request.catch(() => sources.delete(key));
        sources.set(key, request);

        // The newest 60 pages stay: enough for a screen of them, and each is at most 2 MB.
        if (sources.size > 60) {
            sources.delete(sources.keys().next().value);
        }
    }

    return sources.get(key);
}

/** The size a preview draws at before it is scaled to its box: the default floating window of a widget. */
const WIDTH = 340;

/** A box that scales a page of `width` to its own width, once it comes near the screen. */
export function ScaledPage({ children, onNear, width = WIDTH }) {
    const box = useRef(null);

    useLayoutEffect(() => {
        const element = box.current;
        const fit = new ResizeObserver(([entry]) =>
            element.style.setProperty("--widget-scale", entry.contentRect.width / width),
        );
        const near = new IntersectionObserver(
            ([entry]) => {
                if (entry.isIntersecting) {
                    near.disconnect();
                    onNear?.();
                }
            },
            { rootMargin: "200px" },
        );

        fit.observe(element);
        near.observe(element);

        return () => {
            fit.disconnect();
            near.disconnect();
        };
    }, [width]);

    return html`<div ref=${box} class="widget-thumb" style=${`--widget-w:${width}px`}>${children}</div>`;
}

/** The widest page in a preview: its words still show, and a wide widget keeps its wide form. */
const WIDEST = 680;

/**
 * The preview of a saved widget: how it looked when it was last open here, else its page without its scripts, else its
 * symbol. The copy of an old version shows only when the new one has nothing to show yet.
 */
export function WidgetThumb({ id, version, name }) {
    const [near, setNear] = useState(false);
    const [shown, setShown] = useState(null);

    useEffect(() => {
        if (!near) {
            return;
        }

        let current = true;

        void (async () => {
            const still = await pictureOf(id);
            let next = still;

            if (still?.version !== version) {
                const page = await sourceOf(id, version).catch(() => "");

                next = page && drawsSomething(page) ? { html: page, width: WIDTH } : still;
            }

            if (current) {
                setShown(next ?? { html: "", width: WIDTH });
            }
        })();

        return () => {
            current = false;
        };
    }, [id, version, near]);

    return html`<${ScaledPage}
        onNear=${() => setNear(true)}
        width=${Math.min(Math.max(shown?.width ?? WIDTH, WIDTH), WIDEST)}
    >
        ${shown?.html && html`<${InertPage} source=${shown.html} title=${name} />`}
        ${shown?.html === "" && html`<span class="widget-symbol"><${Icon} name=${symbolOf(name)} size=${40} /></span>`}
    <//>`;
}
