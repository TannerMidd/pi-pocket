import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    attempt,
    closeSheet,
    helloRevision,
    notify,
    store,
    worktreeReleasedOf,
} from "../store.js";
import { workersAvailable } from "../features.js";
import { html, Sheet, shortPath, Spinner, Switch } from "../ui.js";

const readWorktreeSetting = (server, key) => server?.[key] !== false;
const CLEANUP_DELAY_CHOICES = [
    [1, "1h"],
    [2, "2h"],
    [4, "4h"],
    [12, "12h"],
    [24, "24h"],
];

const readCleanupDelayHours = (server) => {
    const hours = server?.worktreeCleanupDelayHours;

    return CLEANUP_DELAY_CHOICES.some(([value]) => value === hours) ? hours : 2;
};

function OwnerWorktreeSettings({ grouped }) {
    const { server } = store.state;
    const worktreesEnabled = readWorktreeSetting(server, "worktreesEnabled");
    const cleanupOnComplete = readWorktreeSetting(server, "worktreeCleanupOnComplete");
    const cleanupDelayHours = readCleanupDelayHours(server);
    const [saving, setSaving] = useState({
        worktreesEnabled: false,
        worktreeCleanupOnComplete: false,
        worktreeCleanupDelayHours: false,
    });
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const savingRef = useRef({
        worktreesEnabled: false,
        worktreeCleanupOnComplete: false,
        worktreeCleanupDelayHours: false,
    });

    useEffect(() => {
        alive.current = true;

        return () => {
            alive.current = false;
        };
    }, []);

    const save = async (key, next) => {
        if (savingRef.current[key]) {
            return;
        }

        const beforeHello = helloRevision();
        const streamId = store.state.streamId;

        savingRef.current[key] = true;
        setSaving((was) => ({ ...was, [key]: true }));
        setError(null);

        try {
            if (key === "worktreesEnabled") {
                await actions.setWorktreesEnabled(next);
            } else if (key === "worktreeCleanupDelayHours") {
                await actions.setWorktreeCleanupDelayHours(next);
            } else {
                await actions.setWorktreeCleanupOnComplete(next);
            }

            // Keep any accepted server hello authoritative; only fall back if none arrived on this stream during save.
            if (helloRevision() === beforeHello && store.state.streamId === streamId) {
                store.set((state) => ({
                    server: state.server ? { ...state.server, [key]: next } : state.server,
                }));
            }
        } catch (failure) {
            if (alive.current) {
                setError(failure?.message ?? "Could not save the worktree setting.");
            }
        } finally {
            savingRef.current[key] = false;

            if (alive.current) {
                setSaving((was) => ({ ...was, [key]: false }));
            }
        }
    };

    const busy =
        saving.worktreesEnabled ||
        saving.worktreeCleanupOnComplete ||
        saving.worktreeCleanupDelayHours;

    return html`<section class="wt-settings" data-section="worktree-settings">
        ${grouped && html`<h3 class="group-title">Worktree settings</h3>`}
        <div class="sheet-list">
            <div class="setting-row">
                <div class="setting-text">
                    <span>Allow new worktrees</span>
                    <span>Existing worktrees are unaffected.</span>
                </div>
                <${Switch}
                    on=${worktreesEnabled}
                    disabled=${saving.worktreesEnabled}
                    label="Allow new worktrees"
                    onChange=${() => save("worktreesEnabled", !worktreesEnabled)}
                />
            </div>
            ${
                workersAvailable() &&
                html`<div class="setting-row">
                    <div class="setting-text">
                        <span>Clean up finished workers' worktrees</span>
                        <span>
                            A worker's worktree goes after its lead accepts or archives it. Branches and chats stay, and uncommitted work is saved in Git first.
                        </span>
                    </div>
                    <${Switch}
                        on=${cleanupOnComplete}
                        disabled=${saving.worktreeCleanupOnComplete}
                        label="Clean up finished workers' worktrees"
                        onChange=${() => save("worktreeCleanupOnComplete", !cleanupOnComplete)}
                    />
                </div>
                <div class="setting-row" data-setting="worktree-cleanup-delay">
                    <div class="setting-text">
                        <span>Release after inactivity</span>
                        <span>A worktree in use goes when that ends. New work cancels the timer.</span>
                    </div>
                    <div class="segmented" role="group" aria-label="Release after inactivity">
                        ${CLEANUP_DELAY_CHOICES.map(
                            ([value, label]) => html`<button
                                type="button"
                                class=${cleanupDelayHours === value ? "on" : ""}
                                aria-pressed=${cleanupDelayHours === value}
                                disabled=${saving.worktreeCleanupDelayHours}
                                onClick=${() => {
                                    if (cleanupDelayHours !== value) {
                                        void save("worktreeCleanupDelayHours", value);
                                    }
                                }}
                            >
                                ${label}
                            </button>`,
                        )}
                    </div>
                </div>`
            }
        </div>
        ${
            busy &&
            html`<p class="muted small wt-saving" role="status">
                <${Spinner} /> Saving…
            </p>`
        }
        ${
            error &&
            html`<div class="error-box small" role="alert">
                ${error}
            </div>`
        }
    </section>`;
}

export function WorktreeSheet() {
    const { view, server, me, conversationId } = store.state;
    const owner = me?.role === "owner";
    const released = worktreeReleasedOf(conversationId);
    const worktree = released ? undefined : view.conversation?.worktree;
    const [dirty, setDirty] = useState(false);
    const [busy, setBusy] = useState(false);

    const remove = (force) => {
        if (busy || !worktree) {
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

    const title = worktree ? "Worktree" : owner ? "Worktrees" : "Worktree";
    const hasSessionInfo = Boolean(worktree || released);

    return html`<${Sheet} title=${title} onClose=${closeSheet} size="form">
        ${
            worktree &&
            html`<section class="wt-sheet-section" data-section="current-worktree">
                <p>
                    Branch <span class="mono">${worktree.branch}</span>${
                        owner && worktree.source
                            ? html` from <span class="mono">${shortPath(worktree.source, server?.home)}</span>`
                            : ""
                    }.
                </p>
                <p class="muted small">
                    Deletes the worktree folder and returns to the original folder. The branch and commits stay.
                </p>
                ${
                    dirty
                        ? html`<div class="error-box small">
                              The worktree has uncommitted changes. Removing it anyway loses them.
                          </div>
                          <div class="sheet-actions dialog-bar">
                              <button
                                  type="button"
                                  class="button"
                                  disabled=${busy}
                                  onClick=${closeSheet}
                              >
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
            </section>`
        }
        ${
            released &&
            html`<section class="wt-sheet-section" data-section="released-worktree">
                <p>
                    Worktree released. Branch <span class="mono">${released.branch}</span> and this conversation stay in history.
                </p>
                ${
                    released.saved?.length > 0 &&
                    html`<p class="muted small">
                        Uncommitted work was saved in Git as <span class="mono">${released.saved.join(", ")}</span>.
                    </p>`
                }
                <p class="muted small">Start a new session or worker to continue.</p>
            </section>`
        }
        ${
            !hasSessionInfo &&
            !owner &&
            html`<p class="muted">This session does not use a worktree.</p>`
        }
        ${owner && html`<${OwnerWorktreeSettings} grouped=${hasSessionInfo} />`}
    <//>`;
}
