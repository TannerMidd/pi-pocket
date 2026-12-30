export const pocketApi = 2;

const COLOR_LIMIT = 200_000;

async function copyText(text) {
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

export default function setup(pocket) {
    const { html, useMemo, useState } = pocket;

    const highlight = (source) => {
        if (source.length > COLOR_LIMIT || typeof pocket.highlight !== "function") {
            return null;
        }

        const lines = pocket.highlight(source.split("\n"), "diff");
        const out = [];

        for (let index = 0; index < lines.length; index++) {
            if (index > 0) {
                out.push("\n");
            }

            out.push(lines[index]);
        }

        return out;
    };

    function DiffFence({ source, lang, streaming }) {
        const text = typeof source === "string" ? source : "";
        const label = typeof lang === "string" && lang !== "" ? lang : "diff";
        const [view, setView] = useState("shown");
        const code = streaming || view === "code";
        const diff = pocket.use("core:diff");
        const files = useMemo(() => {
            if (code || typeof diff?.parse !== "function" || typeof diff?.File !== "function") {
                return [];
            }

            return diff.parse(text).files.filter((file) => file.hunks.length > 0 || file.binary);
        }, [code, diff, text]);
        const colored = useMemo(
            () => (code || files.length === 0 ? highlight(text) : null),
            [code, files.length, text],
        );

        const copy = () => {
            void copyText(text).then(
                () => pocket.notify("info", "Copied."),
                () => pocket.notify("error", "Could not copy."),
            );
        };

        let body;

        if (code) {
            body = html`<pre data-lang=${label}><code>${colored ?? text}</code></pre>`;
        } else if (files.length === 0) {
            body = html`<pre class="diff">${colored ?? text}</pre>`;
        } else {
            body = html`<div class="dv-block" data-part="diff">
                ${files.map((file, index) => html`<${diff.File} key=${index} file=${file} />`)}
            </div>`;
        }

        return html`<div class="code rich diff">
            <div class="code-head">
                <span class="code-lang">${label}</span>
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
                            Diff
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
                <button type="button" class="copy" onClick=${copy}>Copy</button>
            </div>
            ${body}
        </div>`;
    }

    const fence = pocket.fence({
        id: "diff",
        langs: ["diff", "patch"],
        component: DiffFence,
    });

    return () => fence.remove();
}
