import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "../back.js";
import { ResetReview, reviewProps } from "../review.js";
import { api, store } from "../store.js";
import { html } from "../ui.js";

function RemovedAccess({ entries }) {
    const [limit, setLimit] = useState(5);

    return html`<div>
        <strong class="warn">
            ${`Recovery will remove ${entries.length} invalid access ${entries.length === 1 ? "grant" : "grants"}.`}
        </strong>
        ${entries.slice(0, limit).map(
            ({ row, place, group, access, reason }) => html`<p>
                Row ${row}<br />
                ${place ? `Missing place: ${place}` : `${reason === "missing" ? "Missing group" : "Group outside this place"} (${access}): ${group}`}
            </p>`,
        )}
        ${
            limit < entries.length &&
            html`<button class="button" onClick=${() => setLimit(limit + 50)}>
                Show more grants
            </button>`
        }
    </div>`;
}

function ScopeRecovery({ module, conversationId, label }) {
    const [result, setResult] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [confirm, setConfirm] = useState(false);
    const cancel = useRef(null);
    const review = useRef(null);

    const back = () => {
        setConfirm(false);
        review.current?.focus();
    };

    useBack(confirm, back);
    useLayoutEffect(() => {
        if (confirm) {
            cancel.current?.focus();
        }
    }, [confirm]);

    const run = async (revision) => {
        if (busy) {
            return;
        }

        setBusy(true);
        setError(null);
        setConfirm(false);

        try {
            if (conversationId && conversationId !== store.state.conversationId) {
                throw new Error("The session changed. Reopen Extensions.");
            }

            const answer = await api(`extension-records/${encodeURIComponent(module)}/recovery`, {
                conversationId,
                confirm: revision,
            });

            setResult(answer.restored ? { ...result, restored: true } : answer);
        } catch (failure) {
            setError(failure.message);
            setResult(null);
        } finally {
            setBusy(false);
        }
    };

    return html`<section
        class="ext-inspector-section"
        data-recovery=${conversationId ?? "app"}
        ...${reviewProps("recovery")}
    >
        <${ResetReview} flow="recovery" />
        <h4>${label}</h4>
        ${
            !result?.restored &&
            html`<div class="ext-step-actions">
            <button class="button" disabled=${busy} onClick=${() => run()}>
                ${busy ? "Working…" : "Check recovery point"}
            </button>
        </div>`
        }
        ${error && html`<p class="error-box small" role="alert">${error}</p>`}
        ${result?.available === false && html`<p class="small muted" role="status">No recovery point for this scope.</p>`}
        ${
            result?.available &&
            html`<div class="small">
            <p role="status">${result.restored ? "Recovered" : "Saved"} · ${new Date(result.at).toLocaleString()}</p>
            ${result.changes.map(
                (change) => html`<div key=${change.collection}>
                <strong>${change.collection}</strong>
                ${
                    !result.restored &&
                    html`<p>
                    ${`v${change.current} → ${change.restoreVersion ? `v${change.restoreVersion}` : "no saved list"}. Remove ${change.remove} rows, replace ${change.replace}, restore ${change.restore}.`}
                </p>`
                }
                ${
                    !result.restored &&
                    change.sharing.map(
                        (account) => html`<p class="warn">
                    ${`${account.name} · Restore read access to ${account.read} rows, edit access to ${account.edit}. Remove access to ${account.removed}.`}
                </p>`,
                    )
                }
                ${
                    !result.restored &&
                    change.removedAccess?.length > 0 &&
                    html`<${RemovedAccess} key=${result.revision} entries=${change.removedAccess} />`
                }
                <p class="muted">
                    ${change.ledgerVersion ? `Use code with the original history through v${change.ledgerVersion}.` : "No earlier declaration is required."}
                    ${change.pinned && " Another session still needs this version."}
                </p>
            </div>`,
            )}
            <p>Files stay unchanged. Install compatible code before turning this extension back on. Newer code can migrate the records again.</p>
            ${
                !result.restored &&
                !confirm &&
                html`<button
                class="button"
                ref=${review}
                disabled=${busy}
                onClick=${() => setConfirm(true)}
            >Recover records…</button>`
            }
            ${
                confirm &&
                html`<div
                class="guard-confirm"
                role="alertdialog"
                aria-label="Discard later record changes?"
                onKeyDown=${(event) => {
                    if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        back();
                    }
                }}
            >
                <strong>${module} · ${label}</strong>
                <span>Recovery point started ${new Date(result.at).toLocaleString()}: ${result.changes.map((item) => item.collection).join(", ")}. Discard all writes since each list was added to this point? This includes the migration and later sharing changes. People may regain access. This consumes the recovery point and cannot be undone.</span>
                ${
                    result.changes.some((item) => item.removedAccess?.length) &&
                    html`<strong>Recovery will also remove the invalid access grants listed above.</strong>`
                }
                <div class="sheet-actions">
                    <button class="button" ref=${cancel} onClick=${back}>Cancel</button>
                    <button class="button primary" onClick=${() => run(result.revision)}>
                        Discard later writes
                    </button>
                </div>
            </div>`
            }
        </div>`
        }
    </section>`;
}

/** Core only. A disabled drop-in cannot supply or intercept this confirmation. */
export function RecordRecovery({ module }) {
    const id = store.state.conversationId;
    const session = store.state.sessions.find((each) => each.id === id);
    const [open, setOpen] = useState(false);

    return html`<details
        class="ext-inspector-details record-recovery"
        onToggle=${(event) => setOpen(event.currentTarget.open)}
    >
        <summary>Recover records</summary>
        ${open && html`<${ScopeRecovery} module=${module} label="App-wide records" />`}
        ${
            open &&
            session &&
            html`<${ScopeRecovery}
            key=${id}
            module=${module}
            conversationId=${id}
            label=${`Session ${id}${session.title ? ` · ${session.title}` : ""}`}
        />`
        }
        ${open && html`<p class="small muted">For another session, open it first, then return here.</p>`}
    </details>`;
}
