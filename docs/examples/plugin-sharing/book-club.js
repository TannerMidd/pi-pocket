export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    function Books() {
        const [list, setList] = useState(null);
        const [error, setError] = useState(null);
        const [busy, setBusy] = useState(false);

        async function refresh(change) {
            setBusy(true);
            setError(null);
            setList(null);

            try {
                if (change) {
                    await pocket.api("share", { revision: list.revision, ...change });
                }

                setList(await pocket.api(pocket.me()?.role === "owner" ? "manage" : "books"));
            } catch (failure) {
                setError(failure.message);
            } finally {
                setBusy(false);
            }
        }

        useEffect(() => void refresh(), []);

        function reader(book, { id, name }) {
            const shared = book.grants?.[id] === "read";
            const change = { row: book.id, user: id, access: shared ? null : "read" };

            return html`<button key=${id} class="button" onClick=${() => refresh(change)}>
                ${name}: ${shared ? "Stop sharing" : "Share book"}
            </button>`;
        }

        return html`<section aria-label="Reading list">
            ${error && html`<p class="error-box">${error}</p>`}
            ${list?.rows.length === 0 && html`<p>No books shared yet</p>`}
            ${list?.rows.map(
                (book) =>
                    html`<div key=${book.id}>
                        <h2>${book.fields.title}</h2>
                        ${list.recipients?.map((person) => reader(book, person))}
                    </div>`,
            )}
            <button class="button" disabled=${busy} onClick=${() => refresh()}>
                ${busy ? "Loading…" : "Refresh books"}
            </button>
        </section>`;
    }

    pocket.page({ id: "books", title: "Book club", component: Books });
    pocket.launcher({ id: "books", label: "Open book club", keys: "Alt+Shift+B", page: "books" });
}
