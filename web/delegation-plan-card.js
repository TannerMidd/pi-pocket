// Step 2 Delegation Plan confirmation card (`DelegationDoc.plans` projected via `view.delegationPlans`).
// Shows the complete, uncut verbatim human request(s) and each worker slot's exact notes without truncation,
// and submits approve (bound to `planHash`) or cancel (for pending or approved plans) to core.
import { useRef, useState } from "preact/hooks";
import { fidelityBadges } from "./agent-card.js";
import { actions } from "./store.js";
import { uid } from "./store-state.js";
import { html, Icon } from "./ui.js";

function slotStatusLabel(status) {
    switch (status) {
        case "running":
            return "running";
        case "finished":
            return "finished";
        case "failed":
            return "failed";
        case "stopped":
            return "stopped";
        default:
            return "waiting";
    }
}

export function DelegationPlanCard({ plan }) {
    const attemptIds = useRef({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const isPending = plan.status === "pending";
    const isApproved = plan.status === "approved";
    const requestsUnavailable = plan.requestsUnavailable === true;
    const allVerbatim =
        !requestsUnavailable &&
        plan.requests.length > 0 &&
        plan.requests.every((item) => fidelityBadges(item).length === 0);
    const requestHeading = requestsUnavailable
        ? "Original request (unavailable)"
        : allVerbatim
          ? "Original request (exact words)"
          : "Original request";

    const decide = async (decision) => {
        if (busy) {
            return;
        }

        const opKey = `${plan.id}:${plan.planHash}:${decision}`;
        const requestId = attemptIds.current[opKey] ?? (attemptIds.current[opKey] = uid());

        setBusy(true);
        setError("");

        try {
            await actions.decideDelegationPlan(
                plan.id,
                decision,
                decision === "approve" ? plan.planHash : undefined,
                requestId,
            );
            delete attemptIds.current[opKey];
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    return html`<section
        class=${`delegation-plan-card ${isPending ? "pending" : "approved"}`}
        data-part="delegation-plan"
        data-status=${plan.status}
        aria-label=${`Delegation plan ${plan.id}`}
    >
        <div class="dplan-head">
            <div class="dplan-title-row">
                <${Icon} name="fork" size=${15} />
                <span class="dplan-id">Delegation plan ${plan.id}</span>
                <span class=${`dplan-status dplan-status-${plan.status}`}>${plan.status}</span>
                ${plan.ownerOnly === true && html`<span class="dplan-badge">owner-only</span>`}
            </div>
            <div class="dplan-summary">${plan.summary}</div>
        </div>
        ${
            plan.duplicateWarning &&
            html`<div class="dplan-warning" role="note">${plan.duplicateWarning}</div>`
        }
        <div class="dplan-section dplan-requests">
            <div class="dplan-section-label">${requestHeading}</div>
            ${
                requestsUnavailable
                    ? html`<p class="dplan-empty">
                          Original request text could not be loaded; approval is disabled.
                      </p>`
                    : plan.requests.length === 0
                      ? html`<p class="dplan-empty">
                            NO verbatim human request attached. Confirming approves the agent brief
                            below.
                        </p>`
                      : plan.requests.map((item) => {
                            const channel = item.connector ?? item.channel;
                            const badges = fidelityBadges(item);

                            return html`<div class="dplan-request-item" key=${item.ref}>
                                <div class="acard-request-meta">
                                    <span class="acard-request-from">${item.from}</span>
                                    <span class="acard-request-role">${item.role}</span>
                                    <span class="acard-request-channel">${channel}</span>
                                    <span class="acard-request-ref">${item.ref}</span>
                                    ${badges.map(
                                        (badge) =>
                                            html`<span class="acard-request-badge">${badge}</span>`,
                                    )}
                                </div>
                                <blockquote class="dplan-quote">${item.text}</blockquote>
                            </div>`;
                        })
            }
        </div>
        <div class="dplan-section dplan-slots">
            <div class="dplan-section-label">Workers (${plan.slots.length})</div>
            ${plan.slots.map(
                (slot, index) => html`<div class="dplan-slot" key=${slot.slot}>
                    <div class="dplan-slot-head">
                        <span class="dplan-slot-num">${index + 1}.</span>
                        <span class="dplan-slot-slug">${slot.slot}</span>
                        <span class="dplan-slot-title">${slot.title}</span>
                        <span class="acard-request-channel">${slot.target}</span>
                        ${
                            isApproved &&
                            html`<span class=${`dplan-slot-status dplan-status-${slot.status}`}>
                                ${slotStatusLabel(slot.status)}
                            </span>`
                        }
                    </div>
                    <div class="dplan-slot-meta">
                        ${
                            slot.request && slot.request.length > 0
                                ? html`<span>Request: ${slot.request.join(", ")}</span>`
                                : html`<span class="dplan-no-req">No human request attached</span>`
                        }
                        ${
                            slot.dependsOn &&
                            slot.dependsOn.length > 0 &&
                            html`<span>Waits for: ${slot.dependsOn.join(", ")}</span>`
                        }
                        ${slot.on && html`<span>Machine: ${slot.on}</span>`}
                        ${slot.model && html`<span>Model: ${slot.model}</span>`}
                        ${slot.thinking && html`<span>Thinking: ${slot.thinking}</span>`}
                        ${slot.folder && html`<span>Folder: ${slot.folder}</span>`}
                        ${slot.worktree === true && html`<span>Worktree</span>`}
                    </div>
                    ${
                        slot.notes
                            ? html`<blockquote class="dplan-quote dplan-notes">
                                  ${slot.notes}
                              </blockquote>`
                            : html`<div class="dplan-empty">No extra agent notes.</div>`
                    }
                </div>`,
            )}
        </div>
        ${
            isPending &&
            plan.relay &&
            plan.relay.deliveryMode === "web_only" &&
            html`<div class="dplan-hint">
                This long plan could not be confirmed on ${plan.relay.connector}; approve or cancel here.
            </div>`
        }
        ${error && html`<div class="dplan-error" role="alert">${error}</div>`}
        <div class="dplan-actions">
            ${
                plan.canApprove &&
                html`<button
                    type="button"
                    class="btn primary"
                    disabled=${busy}
                    onClick=${() => decide("approve")}
                >
                    Approve plan ${plan.id}
                </button>`
            }
            ${
                plan.canCancel &&
                html`<button
                    type="button"
                    class="btn"
                    disabled=${busy}
                    onClick=${() => decide("cancel")}
                >
                    ${isApproved ? "Cancel unstarted work" : `Cancel plan ${plan.id}`}
                </button>`
            }
            ${
                isPending &&
                !plan.canApprove &&
                html`<span class="dplan-hint">
                    ${plan.ownerOnly === true ? "Only the owner can approve this plan." : "Waiting for approval."}
                </span>`
            }
        </div>
    </section>`;
}
