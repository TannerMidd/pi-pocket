// @ts-check
export const pocketApi = 2;

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    /** @param {{ conversationId: number }} props */
    function Table({ conversationId }) {
        const [page, setPage] = useState(
            /** @type {import("pi-pocket").RecordSnapshot | null} */ (null),
        );
        const [error, setError] = useState("");

        useEffect(() => {
            let request = 0;

            const refresh = async () => {
                const current = ++request;

                try {
                    /** @type {import("pi-pocket").RecordSnapshot} */
                    const result = await pocket.api(`share/${conversationId}`);

                    if (current === request) {
                        setPage(result);
                        setError("");
                    }
                } catch {
                    if (current === request) {
                        setPage(null);
                        setError("Could not load the fruit table.");
                    }
                }
            };

            const stop = pocket.onRecords({ collection: "fruit", conversationId }, refresh);

            void refresh();

            return () => {
                request++;
                stop();
            };
        }, [conversationId]);

        if (!page) {
            return error ? html`<p class="error-box">${error}</p>` : html`<${pocket.Loader} />`;
        }

        if (!page.rows.length) {
            return html`<p>No fruit yet</p>`;
        }

        return page.rows.map(({ id, fields, grants }, index) => {
            const label = `${index + 1}. ${fields.name}`;
            const target = { collection: "fruit", row: id, conversationId, label };
            const shared = Object.keys(grants ?? {}).length > 0;

            return html`<div class="setting" key=${id}>
                <span>${label}</span>
                <button
                    class="button"
                    aria-label=${`Share ${label}`}
                    onClick=${() => pocket.shareRecord(target)}
                >
                    ${shared ? "Manage access" : "Share"}
                </button>
            </div>`;
        });
    }

    pocket.panel({
        id: "table",
        title: "Fruit table",
        component() {
            const id = pocket.conversationId();

            return id && html`<${Table} key=${id} conversationId=${id} />`;
        },
    });
    pocket.launcher({ id: "table", label: "Open fruit table", keys: "F9", panel: "table" });
}
