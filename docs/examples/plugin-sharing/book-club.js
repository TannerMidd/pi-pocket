export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    function Books() {
        const [list, setList] = useState(null);

        useEffect(() => {
            let request = 0;

            const refresh = async () => {
                const current = ++request;
                const page = await pocket.api("books").catch((error) => ({ error: error.message }));

                if (current === request) {
                    setList(page);
                }
            };

            // The notification contains no books. Read only what this account can still see.
            const stop = pocket.onRecords({ collection: "books" }, refresh);

            void refresh();

            return () => {
                request++;
                stop();
            };
        }, []);

        if (!list) {
            return html`<${pocket.Loader} label="Loading books" />`;
        }

        if (list.error) {
            return html`<p class="error-box">${list.error}</p>`;
        }

        const canShare = pocket.me()?.role === "owner" && pocket.shareRecord;
        const share = ({ id, fields }) =>
            pocket.shareRecord({ collection: "books", row: id, label: fields.title });

        return html`<section aria-label="Reading list">
            ${!list.rows.length && html`<p>No books shared yet</p>`}
            ${list.rows.map(
                (book) =>
                    html`<div class="setting" key=${book.id}>
                        <span>${book.fields.title}</span>
                        ${
                            canShare &&
                            html`<button
                                class="button"
                                aria-label=${`Share ${book.fields.title}`}
                                onClick=${() => share(book)}
                            >
                                Share
                            </button>`
                        }
                    </div>`,
            )}
        </section>`;
    }

    pocket.page({ id: "books", title: "Book club", component: Books });
    pocket.launcher({ id: "books", label: "Open book club", keys: "Alt+Shift+B", page: "books" });
}
