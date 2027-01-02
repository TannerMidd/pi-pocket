import type { Pocket } from "pi-pocket";
import "./style.css";

export const pocketApi = 2;

export default function setup(pocket: Pocket) {
    const { html, useEffect, useState } = pocket;

    pocket.style("index.css");

    function Pair() {
        const [value, setValue] = useState("#336699");
        const [result, setResult] = useState("");
        const [busy, setBusy] = useState(false);

        const pick = (event: Event) => {
            setValue((event.target as HTMLInputElement).value);
            setResult("");
        };

        useEffect(() => {
            if (!busy) {
                return;
            }

            let worker: Worker | undefined;

            const finish = (color: string | null) => {
                if (color) {
                    setResult(color);
                } else {
                    pocket.notify("error", "Could not invert the color.");
                }

                setBusy(false);
            };

            try {
                worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
                worker.onmessage = ({ data }) => finish(data);
                worker.onerror = () => finish(null);
                worker.postMessage(value);
            } catch {
                finish(null);
            }

            // Also stop the worker if the person closes the sheet before it answers.
            return () => worker?.terminate();
        }, [busy, value]);

        return html`<div class="color-pair">
            <label>
                <input type="color" value=${value} disabled=${busy} onInput=${pick} />
                ${value}
            </label>
            <button class="button" disabled=${busy} onClick=${() => setBusy(true)}>
                ${busy ? "Loading…" : "Invert color"}
            </button>
            <output> ${result && html`<span style=${{ background: result }} />`} ${result} </output>
        </div>`;
    }

    pocket.sheet({ id: "pair", title: "Color pair", component: Pair });
    pocket.launcher({ id: "pair", label: "Find a color pair", keys: "Alt+Shift+J", sheet: "pair" });
}
