// This session's git worktree: its branch, and removing it.
import { useState } from "preact/hooks";
import { actions, attempt, closeSheet, notify, store } from "../store.js";
import { html, Sheet, shortPath } from "../ui.js";

/** A session's own git worktree: where it is, and removing it (its branch stays). */
export function WorktreeSheet() {
    const { view, server } = store.state;
    const worktree = view.conversation?.worktree;
    const [dirty, setDirty] = useState(false);
    const [busy, setBusy] = useState(false);

    const remove = (force) => {
        if (busy) {
            return;
        }

        setBusy(true);

        return attempt(async () => {
            try {
                await actions.removeWorktree(force);
                closeSheet();
                notify("info", `Removed the worktree. The branch ${worktree.branch} stays.`);
            } catch (error) {
                // Only uncommitted changes can be overridden; other refusals (Pi at work, a session there) say why.
                if (error.status !== 409 || !/uncommitted changes/.test(error.message ?? "")) {
                    throw error;
                }

                setDirty(true);
            } finally {
                setBusy(false);
            }
        });
    };

    if (!worktree) {
        return html`<${Sheet} title="Worktree" onClose=${closeSheet} size="form">
            <p class="muted">This session works in its folder, not in a worktree.</p>
        <//>`;
    }

    return html`<${Sheet} title="Worktree" onClose=${closeSheet} size="form">
        <p>
            Branch <span class="mono">${worktree.branch}</span> in an isolated checkout of <span class="mono">${shortPath(worktree.source, server?.home)}</span>.
        </p>
        <p class="muted small">
            Removing the worktree deletes its folder and returns to the original folder; the branch and commits stay.
        </p>
        ${
            dirty
                ? html`<div class="error-box small">
                    The worktree has uncommitted changes. Removing it anyway loses them.
                </div>
                <div class="sheet-actions dialog-bar">
                    <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                        Cancel
                    </button>
                    <button
                        type="button"
                        class="button danger"
                        disabled=${busy}
                        onClick=${() => remove(true)}
                    >
                        ${busy ? "Removing…" : "Remove anyway"}
                    </button>
                </div>`
                : html`<div class="dialog-bar">
                    <button
                        type="button"
                        class="button wide"
                        disabled=${busy}
                        onClick=${() => remove(false)}
                    >
                        ${busy ? "Removing…" : "Remove the worktree"}
                    </button>
                </div>`
        }
    <//>`;
}
