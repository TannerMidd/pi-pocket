import type { Pocket } from "pi-pocket";
import "./style.css";

export const pocketApi = 2;

async function negative(hex: string) {
    // Only a click loads the JS chunk and its module-relative WebAssembly file.
    const { default: init, PhotonImage, invert } = await import("@silvia-odwyer/photon");

    await init();
    const rgba = Uint8Array.from(hex.slice(1).match(/../g)!.concat("ff"), (s) => parseInt(s, 16));
    const pixel = new PhotonImage(rgba, 1, 1);

    try {
        invert(pixel);
        const rgb = pixel.get_raw_pixels().slice(0, 3);

        return "#" + Array.from(rgb, (n) => n.toString(16).padStart(2, "0")).join("");
    } finally {
        pixel.free();
    }
}

export default function setup(pocket: Pocket) {
    const { html, useState } = pocket;

    pocket.style("index.css");

    function Pair() {
        const [value, setValue] = useState("#336699");
        const [result, setResult] = useState("");
        const [busy, setBusy] = useState(false);

        const pick = (event: Event) => {
            setValue((event.target as HTMLInputElement).value);
            setResult("");
        };

        const run = async () => {
            setBusy(true);

            try {
                setResult(await negative(value));
            } catch {
                pocket.notify("error", "Could not invert the color.");
            } finally {
                setBusy(false);
            }
        };

        return html`<div class="color-pair">
            <label>
                <input type="color" value=${value} disabled=${busy} onInput=${pick} />
                ${value}
            </label>
            <button class="button" disabled=${busy} onClick=${run}>
                ${busy ? "Loading…" : "Invert color"}
            </button>
            <output> ${result && html`<span style=${{ background: result }} />`} ${result} </output>
        </div>`;
    }

    pocket.sheet({ id: "pair", title: "Color pair", component: Pair });
    pocket.launcher({ id: "pair", label: "Find a color pair", keys: "Alt+Shift+J", sheet: "pair" });
}
