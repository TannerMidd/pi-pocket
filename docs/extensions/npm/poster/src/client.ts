import type { Pocket } from "pi-pocket";
import "./style.css";

export const pocketApi = 2;

export default function setup(pocket: Pocket) {
    const { html, useState, useEffect } = pocket;

    pocket.style("index.css");

    function Poster() {
        const [title, setTitle] = useState("Tokyo 東京");
        const [color, setColor] = useState("#336699");
        const [busy, setBusy] = useState(false);
        const [result, setResult] = useState<{
            columns: number;
            color: string;
            background: string;
        } | null>(null);

        useEffect(() => {
            if (!busy) {
                return;
            }

            const controller = new AbortController();
            const workers: Worker[] = [];

            const fail = () => {
                if (!controller.signal.aborted) {
                    pocket.notify(
                        "error",
                        "Could not make the poster. Check the headline and try again.",
                    );
                    setBusy(false);
                }
            };

            try {
                const ink = new Worker(new URL("./worker-ink.js", import.meta.url), {
                    type: "module",
                });

                workers.push(ink);
                const layout = new Worker(new URL("./worker-layout.js", import.meta.url), {
                    type: "module",
                });

                workers.push(layout);
                ink.onerror = layout.onerror = fail;
                ink.onmessage = ({ data }) => layout.postMessage(data);

                layout.onmessage = async ({ data }) => {
                    try {
                        const { columns } = await pocket.api<{ columns: number }>(
                            "measure",
                            { title },
                            { signal: controller.signal },
                        );

                        if (!controller.signal.aborted) {
                            setResult({ ...data, columns });
                            setBusy(false);
                        }
                    } catch {
                        fail();
                    }
                };

                ink.postMessage(color);
            } catch {
                fail();
            }

            const timeout = setTimeout(fail, 15000);

            return () => {
                clearTimeout(timeout);
                controller.abort();

                for (const worker of workers) {
                    worker.terminate();
                }
            };
        }, [busy, color, title]);

        const edit = (set: (value: string) => void) => (event: Event) => {
            set((event.target as HTMLInputElement).value);
            setResult(null);
        };

        const style = result && {
            color: result.color,
            background: result.background,
            fontSize: Math.max(1, Math.min(2, 20 / result.columns)) + "em",
        };

        // prettier-ignore
        return html`<div class="poster-form">
            <label>
                Headline
                <input maxlength="64" value=${title} disabled=${busy} onInput=${edit(setTitle)} />
            </label>
            <label>
                Opposite of
                <input type="color" value=${color} disabled=${busy} onInput=${edit(setColor)} />
            </label>
            <button
                class="button"
                disabled=${busy || !title.trim()}
                onClick=${() => setBusy(true)}
            >
                ${busy ? "Making…" : "Make poster"}
            </button>
            ${result && html`
                <output class="poster-preview" style=${style}>${title}</output>
                <p>${result.columns} columns · ${result.background}</p>
            `}
        </div>`;
    }

    pocket.sheet({ id: "poster", title: "Poster", component: Poster });
    pocket.launcher({ id: "poster", label: "Make a poster", keys: "Alt+Shift+J", sheet: "poster" });
}
