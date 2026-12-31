// The extension gallery's source and update sheets: an extension's files to read before it is installed, and an
// update's diff with what it declares more or less, before it is applied.
//
// Everything the index says is untrusted: it shows as text only, and links go only to addresses the server built.
import { useRef, useState } from "preact/hooks";
import { DiffBlock } from "../diff.js";
import { Highlighted } from "../rich.js";
import { attempt, closeSheet, notify, openSheet, store } from "../store.js";
import { formatBytes, html, Loader, Sheet } from "../ui.js";
import {
    ACCESS_WORDS,
    declared,
    galleryApi,
    GROUPS,
    openGallerySheet,
    Out,
    short,
    useRoute,
} from "./gallery-data.js";

/** An extension's files, to read: as installed, or downloaded from the pinned commit before it is. */
export function GallerySourceSheet({ name }) {
    const [data, setData] = useState(null);
    const [problem, setProblem] = useState(null);

    useRoute(`source/${encodeURIComponent(name)}`, setData, setProblem);

    return html`<${Sheet}
        title=${data ? `Source: ${data.title}` : "Source"}
        onClose=${closeSheet}
        wide=${true}
        className="gallery extension-detail-sheet"
    >
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${!data && !problem && html`<${Loader} label="Getting its files" />`}
        ${
            data &&
            html`<p class="muted small">
                ${data.from === "installed" ? "Installed files." : "Verified against pinned hashes. Not installed."}
            </p>`
        }
        ${data?.files.map(
            (file) => html`<section class="gallery-source" key=${file.name}>
                <div class="gallery-source-head">
                    <span class="mono gallery-source-name">${file.name}</span>
                    <span class="muted small">${formatBytes(file.size)}</span>
                    ${
                        file.missing
                            ? html`<span class="pi-tag gallery-bad">missing</span>`
                            : file.pinned
                              ? html`<span class="pi-tag gallery-on" title="Matches the hash the index pins">✓ pinned</span>`
                              : html`<span class="pi-tag behind" title="Not the file the index pins">changed</span>`
                    }
                    ${file.binary && html`<span class="pi-tag gallery-plain">binary</span>`}
                </div>
                ${file.text !== null && html`<${Highlighted} class="gallery-code" text=${file.text} lang=${file.name} />`}
            </section>`,
        )}
    <//>`;
}

/** What changed in each group of declarations: lines like "Hooks: + after_tool_call". */
function declarationChanges(before, after) {
    const lines = [];

    for (const [key, label] of GROUPS) {
        const added = declared(after, key).filter((each) => !declared(before, key).includes(each));
        const removed = declared(before, key).filter(
            (each) => !declared(after, key).includes(each),
        );

        if (added.length > 0 || removed.length > 0) {
            lines.push({ label, added, removed });
        }
    }

    const words = (client) => (client === null ? "none" : `for ${ACCESS_WORDS[client] ?? client}`);

    if (before.client !== after.client) {
        lines.push({
            label: "Browser module",
            from: words(before.client),
            to: words(after.client),
        });
    }

    if (before.access !== after.access) {
        lines.push({
            label: "Widest access",
            from: ACCESS_WORDS[before.access] ?? before.access,
            to: ACCESS_WORDS[after.access] ?? after.access,
        });
    }

    return lines;
}

/** An update the index offers: what changes, the diff, and applying it. */
export function GalleryUpdateSheet({ name }) {
    const [data, setData] = useState(null);
    const [problem, setProblem] = useState(null);
    const [busy, setBusy] = useState(false);
    const going = useRef(false);

    const path = `update/${encodeURIComponent(name)}`;
    // Read again after the index changed: the sheet shows the update it offers now.
    const [round, setRound] = useState(0);

    useRoute(
        `${path}?round=${round}`,
        (result) => {
            setData(result);
            setProblem(null);
        },
        setProblem,
    );

    const apply = () => {
        if (going.current) {
            return;
        }

        if (
            data.enabled &&
            !confirm(
                `Apply the update to ${data.title}?\n\nIt is on, so the new code runs as soon as it is in place.`,
            )
        ) {
            return;
        }

        going.current = true;
        setBusy(true);
        attempt(async () => {
            let result;

            try {
                // Bound to the manifest shown here (`pin`), and to whether it was on, as the question above said.
                result = await galleryApi(path, { pin: data.to.pin, enabled: data.enabled });
            } catch (error) {
                // The index, or the switch, changed since this preview: show the update as it stands now instead.
                if (error.status === 409) {
                    setData(null);
                    setRound(round + 1);
                }

                throw error;
            }

            if (result.restart) {
                notify(
                    "warning",
                    `${data.title}'s helper files changed while it is on: restart the server (Menu → Restart server) to load them.`,
                );
            }

            // A row can open review without an entry beneath it. Drop the completed review before
            // showing the entry, so Back never returns to an obsolete update preview.
            openSheet({
                type: store.state.sheet.origin ?? "extensions",
                tab: store.state.sheet.tab ?? "updates",
            });
            openGallerySheet("gallery-entry", name);
        }).finally(() => {
            going.current = false;
            setBusy(false);
        });
    };

    if (data === null) {
        return html`<${Sheet}
            title="Update"
            onClose=${closeSheet}
            wide=${true}
            className="gallery extension-detail-sheet"
        >
            ${
                problem
                    ? html`<div class="error-box small">${problem}</div>`
                    : html`<${Loader} label="Getting the new version" />`
            }
        <//>`;
    }

    const changes =
        data.declares === null ? [] : declarationChanges(data.declares.before, data.declares.after);

    return html`<${Sheet}
        title=${`Update ${data.title}`}
        onClose=${closeSheet}
        wide=${true}
        className="gallery extension-detail-sheet"
    >
        <dl class="pi-facts">
            <div>
                <dt>From</dt>
                <dd class="mono">${data.from.version} · ${short(data.from.commit)}</dd>
            </div>
            <div>
                <dt>To</dt>
                <dd class="mono">
                    ${data.to.version} · <${Out} href=${data.sourceUrl}>${short(data.to.commit)}<//>
                </dd>
            </div>
        </dl>
        ${
            data.from.repo !== data.to.repo &&
            html`<div class="gallery-warn small" role="alert">
                It now comes from another repository: <span class="mono">${data.from.repo}</span> → <span class="mono">${data.to.repo}</span>. Make sure you trust the new one.
            </div>`
        }
        ${
            data.edited.length > 0 &&
            html`<div class="gallery-warn small" role="alert">
                Yours here, edited since it was installed or never part of it: <span class="mono">${data.edited.join(", ")}</span>. The diff is against your files, and the update replaces them.
            </div>`
        }
        ${data.browser?.length > 0 && html`<p class="small">${data.browser.join(" ")}</p>`}
        ${
            data.declares === null
                ? html`<p class="muted small">Previous version moves to themes/.removed/.</p>`
                : html`<div class="group">
                      <div class="group-title">What it declares</div>
                      ${
                          changes.length === 0
                              ? html`<p class="muted small">The same as before.</p>`
                              : html`<dl class="pi-facts gallery-declares">
                                    ${changes.map(
                                        (change) => html`<div key=${change.label}>
                                            <dt>${change.label}</dt>
                                            <dd>
                                                ${change.added?.length > 0 && html`<div class="mono gallery-added">+ ${change.added.join(", ")}</div>`}
                                                ${change.removed?.length > 0 && html`<div class="mono gallery-removed">− ${change.removed.join(", ")}</div>`}
                                                ${change.from !== undefined && html`<div>${change.from} → ${change.to}</div>`}
                                            </dd>
                                        </div>`,
                                    )}
                                </dl>`
                      }
                  </div>`
        }
        <div class="group">
            <div class="group-title">Files</div>
            <div class="sheet-list gallery-files">
                ${data.files.map(
                    (file) => html`<div class="gallery-file" key=${file.name}>
                        <span class="mono">${file.name}</span>
                        <span class=${`small gallery-change ${file.change}`}>${file.change}</span>
                    </div>`,
                )}
            </div>
        </div>
        ${data.diff && html`<${DiffBlock} text=${data.diff} />`}
        ${
            data.enabled &&
            html`<p class="gallery-warn small">It is on: the new code runs as soon as it is in place.</p>`
        }
        <div class="gallery-actions">
            <button
                class="button primary"
                aria-disabled=${busy ? "true" : undefined}
                onClick=${apply}
            >
                ${busy ? "Applying…" : "Apply update"}
            </button>
        </div>
    <//>`;
}
