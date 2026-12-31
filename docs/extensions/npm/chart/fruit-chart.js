// @ts-check
export const pocketApi = 2;

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    /** @param {{ conversationId: number }} props */
    function Chart({ conversationId }) {
        const [bars, setBars] = useState(/** @type {string[] | null} */ (null));
        const [error, setError] = useState("");

        useEffect(() => {
            let request = 0;

            const refresh = async () => {
                const current = ++request;

                try {
                    /** @type {{ bars: string[] }} */
                    const result = await pocket.api(`chart/${conversationId}`);

                    if (current === request) {
                        setBars(result.bars);
                        setError("");
                    }
                } catch {
                    if (current === request) {
                        setBars(null);
                        setError("Could not load the fruit chart.");
                    }
                }
            };

            // Listen to the selected provider, but read through the chart's own route.
            const target = { module: "cap:fruit-table", collection: "fruit", conversationId };
            const stop = pocket.onRecords(target, refresh);

            void refresh();

            return () => {
                request++;
                stop();
            };
        }, [conversationId]);

        if (!bars) {
            return error ? html`<p class="error-box">${error}</p>` : html`<${pocket.Loader} />`;
        }

        return bars.length
            ? bars.map((bar) => html`<p key=${bar}>${bar}</p>`)
            : html`<p>No fruit shared yet</p>`;
    }

    pocket.panel({
        id: "chart",
        title: "Fruit chart",
        component() {
            const id = pocket.conversationId();

            return id && html`<${Chart} key=${id} conversationId=${id} />`;
        },
    });
    pocket.launcher({ id: "chart", label: "Open fruit chart", keys: "F8", panel: "chart" });
}
