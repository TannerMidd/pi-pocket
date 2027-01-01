// An app's Data tab in the Extensions inspector (beta 5 design §4, "no UI for quarantine and waiting intents"): the
// owner sees the size and quota of a module's data, its snapshots, and the changes that wait or were set aside, with
// Retry and Discard. It reads the owner-only routes of the store (`/api/extension-stores/<module>`, Track A1); with no
// store, or no such routes on this server, it shows nothing. No module code runs for any of it.
import { useEffect, useState } from "preact/hooks";
import { api, attempt, notify } from "../store.js";
import { html, Icon } from "../ui.js";

/** The routes of a module's data. */
const route = (module) => `extension-stores/${encodeURIComponent(module)}`;

const MIB = 1024 * 1024;

/** A size in the unit that reads best. */
function size(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) {
        return "";
    }

    if (bytes >= MIB) {
        return `${(bytes / MIB).toFixed(bytes >= 100 * MIB ? 0 : 1)} MiB`;
    }

    return bytes >= 1024 ? `${Math.round(bytes / 1024)} KiB` : `${bytes} B`;
}

const when = (at) => (typeof at === "number" ? new Date(at).toLocaleString() : "");

/** 1 change that waits or was set aside: its op, why, and what the owner can do with it. */
function Change({ change, setAside, busy, onAct }) {
    return html`<div class="setting-row">
        <div class="setting-text">
            <span class="mono">${change.op}</span>
            ${setAside && change.reason && html`<span>${change.reason}</span>`}
        </div>
        ${
            setAside &&
            html`<button
                class="button small"
                disabled=${busy}
                onClick=${() => onAct(change.op, "retry")}
            >
                Retry
            </button>`
        }
        <button
            class="button small deny"
            disabled=${busy}
            onClick=${() => onAct(change.op, "discard")}
        >
            Discard
        </button>
    </div>`;
}

/**
 * The Data tab of `module` (its name, as the server lists stores), for the owner. Shows nothing while the module has no
 * data, or the server has no routes for it.
 */
export function ModuleData({ module }) {
    const [data, setData] = useState(undefined);
    const [busy, setBusy] = useState(false);

    const load = () =>
        api(route(module)).then(
            (answer) => setData(answer),
            () => setData(null),
        );

    useEffect(() => {
        setData(undefined);
        load();
    }, [module]);

    if (
        !data ||
        (data.bytes === undefined && !data.snapshots?.length && !data.quarantined?.length)
    ) {
        return null;
    }

    const run = (work, done) => {
        setBusy(true);
        attempt(work)
            .then((answer) => answer !== undefined && done?.(answer))
            .finally(() => {
                setBusy(false);
                load();
            });
    };

    const act = (op, action) => {
        // Discard cannot be undone: the change's rows in Durable never come.
        if (action === "discard" && !confirm("Discard this change? It cannot be undone.")) {
            return;
        }

        run(() => api(`${route(module)}/quarantined`, { op, action }));
    };

    const snapshot = () =>
        run(
            () => api(`${route(module)}/snapshot`, {}),
            () => notify("info", "Snapshot taken."),
        );

    const quota = data.quotaBytes ?? (data.ownerQuotaMiB ? data.ownerQuotaMiB * MIB : undefined);
    const waiting = data.waiting ?? [];
    const setAside = data.quarantined ?? [];

    return html`<details class="ext-inspector-details" data-part="ext-data">
        <summary><${Icon} name="archive" size=${15} /> Data</summary>
        <div class="sheet-list">
            ${
                data.bytes !== undefined &&
                html`<div class="setting-row">
                    <div class="setting-text"><span>Size</span></div>
                    <span class="small">
                        ${size(data.bytes)}${quota ? ` of ${size(quota)}` : ""}
                    </span>
                </div>`
            }
            ${
                setAside.length > 0 &&
                html`<div class="label">Set aside</div>
                    ${setAside.map(
                        (change) => html`<${Change}
                            key=${change.op}
                            change=${change}
                            setAside=${true}
                            busy=${busy}
                            onAct=${act}
                        />`,
                    )}`
            }
            ${
                waiting.length > 0 &&
                html`<div class="label">Waiting</div>
                    ${waiting.map(
                        (change) => html`<${Change}
                            key=${change.op}
                            change=${change}
                            setAside=${false}
                            busy=${busy}
                            onAct=${act}
                        />`,
                    )}`
            }
            <div class="label">Snapshots</div>
            ${(data.snapshots ?? []).map(
                (each) => html`<div class="setting-row" key=${each.id}>
                    <div class="setting-text">
                        <span>${when(each.createdAt)}</span>
                    </div>
                    <span class="small">${size(each.bytes)}</span>
                </div>`,
            )}
            ${
                data.open &&
                html`<div class="ext-step-actions">
                    <button class="button small" disabled=${busy} onClick=${snapshot}>
                        Snapshot now
                    </button>
                </div>`
            }
        </div>
    </details>`;
}
