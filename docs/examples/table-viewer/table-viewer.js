// An example browser module. Copy this file and table-viewer.ts into the drop-in folder.
export const pocketApi = 2;

// Bound the number of cells in the page even for a file of nothing but commas.
const MAX_CELLS = 2000;

/** Each match starts where the last one ended: a quoted field (two quotes mean one), or a plain field, then
 * a separator, a line ending or the end. A quoted field can span lines. Never guess how a cut row ends. */
export function tableRows({ text, name, truncated }) {
    const separator = /\.tsv$/i.test(name) ? "\t" : ",";
    const field = new RegExp(
        `(?:"((?:[^"]|"")*)"|([^"${separator}\r\n]*))(${separator}|\r\n?|\n|$)`,
        "y",
    );
    const rows = [];
    let row = [];
    let cells = 0;

    field.lastIndex = text.startsWith("\uFEFF") ? 1 : 0;

    while (field.lastIndex < text.length || row.length) {
        if (++cells > MAX_CELLS) {
            return { rows, clipped: true };
        }

        const match = field.exec(text);

        if (!match) {
            return truncated ? { rows, clipped: true } : null;
        }

        const [, quoted, plain, end] = match;

        if (end === "" && truncated) {
            break;
        }

        row.push(plain ?? quoted.replaceAll('""', '"'));

        if (end !== separator) {
            rows.push(row);
            row = [];
        }
    }

    return { rows, clipped: truncated };
}

const cell = {
    padding: "0.5rem 0.75rem",
    borderBottom: "1px solid var(--line)",
    textAlign: "start",
    verticalAlign: "top",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    minWidth: "6ch",
    maxWidth: "36ch",
};
const heading = { ...cell, position: "sticky", top: 0, background: "var(--card)" };

export default function setup(pocket) {
    const { html, useMemo } = pocket;

    function Table({ file, BuiltIn }) {
        const table = useMemo(() => {
            const data = tableRows(file);

            if (!data?.rows.length) {
                return null;
            }

            const [head, ...rows] = data.rows;

            return html`<div
                class="small"
                style="overflow:auto;max-height:65dvh;font-variant-numeric:tabular-nums"
                tabindex="0"
                role="region"
                aria-label=${file.name}
            >
                <table style="border-spacing:0;width:100%">
                    <thead>
                        <tr>
                            ${head.map(
                                (value) => html`<th scope="col" style=${heading}>${value}</th>`,
                            )}
                        </tr>
                    </thead>
                    <tbody>
                        ${rows.map(
                            (row) =>
                                html`<tr>
                                    ${row.map((value) => html`<td style=${cell}>${value}</td>`)}
                                </tr>`,
                        )}
                    </tbody>
                </table>
                ${
                    data.clipped &&
                    html`<p class="muted">Partial table. Use Download for the whole file.</p>`
                }
            </div>`;
        }, [file]);

        return table ?? html`<${BuiltIn} />`;
    }

    pocket.fileViewer({
        id: "table",
        title: "Table",
        extensions: ["csv", "tsv"],
        reads: "text",
        component: Table,
    });
}
