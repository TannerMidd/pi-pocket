// The owner brings over an older board from a file that they choose. The server checks it and says what is in it, and
// adds it only when they say so. The file stays in memory here, and only while this shows.
import { plural } from "./model.js";

/** The most that the server takes, with room for the digest that goes with it. */
const MAX_BYTES = 990_000;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What a chosen file holds: `{ revision, value }`, and nothing else. A file with a digest of its own could stand for the
 * second tap, which is the person's. Throws words for them when it is something else.
 */
export async function readBoardFile(file) {
    if (file.size > MAX_BYTES) {
        throw new Error(
            `This file is ${Math.ceil(file.size / 1000).toLocaleString()} KB. The limit is ${MAX_BYTES / 1000} KB, and nothing was cut or imported.`,
        );
    }

    let board;

    try {
        board = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()),
        );
    } catch {
        throw new Error("This file is not JSON in UTF-8.");
    }

    if (!isRecord(board) || typeof board.revision !== "number" || !isRecord(board.value)) {
        throw new Error("This is not a board file: it needs a revision and a value.");
    }

    const { revision, value, ...rest } = board;

    if (Object.keys(rest).length > 0) {
        throw new Error("This is not a board file: it has more than a revision and a value.");
    }

    return { revision, value };
}

export function createImport(pocket) {
    const { html, useRef, useState, Loader } = pocket;

    function Import({ close, onDone }) {
        const picker = useRef(null);
        const board = useRef(null);
        const [name, setName] = useState("");
        const [found, setFound] = useState(null);
        /** `reading`, `importing`, `imported`, `there` (all of it was on the board already), or null. */
        const [step, setStep] = useState(null);
        const [error, setError] = useState("");
        const busy = step === "reading" || step === "importing";
        const done = step === "imported" || step === "there";

        const run = async (now, work) => {
            setStep(now);
            setError("");

            try {
                setStep(await work());
            } catch (failure) {
                setStep(null);
                setError(failure.message);
            }
        };

        const choose = (event) => {
            const [file] = event.target.files;

            // The same file can be chosen again after a change to it.
            event.target.value = "";

            if (!file) {
                return;
            }

            board.current = null;
            setFound(null);
            setName(file.name);
            void run("reading", async () => {
                const read = await readBoardFile(file);
                const answer = await pocket.api("import", read);

                board.current = read;
                setFound(answer);

                return answer.verified ? "there" : null;
            });
        };

        const commit = () =>
            run("importing", async () => {
                const { revision, value } = board.current;
                const answer = await pocket.api("import", {
                    revision,
                    value,
                    sha256: found.sha256,
                });

                void onDone();

                if (!answer.verified || answer.sha256 !== found.sha256) {
                    throw new Error("The server did not confirm the import. Check the file again.");
                }

                setFound(answer);
                board.current = null;

                return "imported";
            });

        const heading =
            step === "imported"
                ? "Imported and checked"
                : step === "there"
                  ? "Already on the board"
                  : "Import a board file";
        const counts =
            found &&
            [
                plural(found.topics, "topic"),
                plural(found.messages, "message"),
                plural(found.replies, "reply", "replies"),
                plural(found.votes, "vote"),
            ].join(", ");

        return html`<section class="ab-import" aria-label=${heading}>
            <strong role="status">${heading}</strong>
            ${name && html`<span class="ab-meta">${name}</span>`}
            ${busy && html`<${Loader} label=${step === "reading" ? "Checking the file" : "Importing"} />`}
            ${error && html`<div class="error-box" role="alert">${error}</div>`}
            ${
                !busy &&
                counts &&
                html`<p>${counts}</p>
                    <dl class="ab-proof">
                        <dt>Revision</dt>
                        <dd>${found.revision}</dd>
                        <dt>SHA-256</dt>
                        <dd>${found.sha256}</dd>
                    </dl>`
            }
            <input
                ref=${picker}
                type="file"
                accept=".json,application/json"
                hidden
                onChange=${choose}
            />
            <div class="ab-line">
                <button
                    type="button"
                    class="button"
                    disabled=${step === "importing"}
                    onClick=${close}
                >
                    ${done ? "Done" : "Cancel"}
                </button>
                ${
                    !done &&
                    html`<button
                        type="button"
                        class=${`button ${found ? "" : "primary"}`}
                        disabled=${busy}
                        onClick=${() => picker.current.click()}
                    >
                        ${name ? "Other file" : "Choose file"}
                    </button>`
                }
                ${
                    !done &&
                    found &&
                    html`<button
                        type="button"
                        class="button primary"
                        disabled=${busy}
                        onClick=${commit}
                    >
                        Import
                    </button>`
                }
            </div>
        </section>`;
    }

    return Import;
}
