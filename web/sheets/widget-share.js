import { useEffect, useRef, useState } from "preact/hooks";
import { reviewIndex } from "../review.js";
import { api, closeSheet, store } from "../store.js";
import { control, decisionProps } from "../control-view.js";
import { accessRow, grantForm } from "./sharing.js";
import { copyText, html, Icon, Loader, Sheet } from "../ui.js";
import { widgetLink } from "../widget-target.js";

function Link({ href, label }) {
    const [copied, setCopied] = useState(false);

    return html`<div class="widget-row">
        <input
            class="mono grow"
            readonly
            aria-label=${label}
            value=${href}
            onFocus=${(e) => e.target.select()}
        />
        <button
            class="button"
            onClick=${(e) => {
                const field = e.currentTarget.previousElementSibling;

                copyText(href).then(
                    () => setCopied(true),
                    () => field.select(),
                );
            }}
        >${copied ? "Copied" : "Copy"}</button>
    </div>`;
}

function Settings({ detail, draft, setDraft, change, pending }) {
    const {
        name,
        description = "",
        scope,
        conversationId: session = store.state.conversationId,
        revision,
    } = draft ?? detail;
    const conflict = revision !== detail.revision;
    const edit = (fields) =>
        setDraft({ name, description, scope, conversationId: session, revision, ...fields });
    const sessions = store.state.sessions.filter((s) => !s.archived && !s.parentId);

    const save = () => {
        const submitted = { name, description, scope, conversationId: session, revision };

        change(
            "",
            {
                name,
                description,
                scope,
                ...(scope === "session" ? { conversationId: session } : {}),
                expectedRevision: revision,
            },
            "PATCH",
            () =>
                setDraft((current) =>
                    current &&
                    current.name === submitted.name &&
                    current.description === submitted.description &&
                    current.scope === submitted.scope &&
                    current.conversationId === submitted.conversationId &&
                    current.revision === submitted.revision
                        ? null
                        : current,
                ),
        );
    };

    return html`<details>
        <summary>Name and access · ${detail.scope}</summary>
        <div class="widget-form">
            <label>Name<input
                value=${name}
                maxlength="80"
                disabled=${pending}
                onInput=${(e) => edit({ name: e.target.value })}
            /></label>
            <label>Description<input
                value=${description}
                maxlength="500"
                disabled=${pending}
                onInput=${(e) => edit({ description: e.target.value })}
            /></label>
            <label>Who can view and change shared data?
                <select value=${scope} disabled=${pending} onChange=${(e) => edit({ scope: e.target.value })}>
                    <option value="private">Private · explicit access only</option>
                    <option value="session">Everyone in a session</option>
                    <option value="shared">Everyone signed in to this server</option>
                </select>
            </label>
            ${
                scope === "session" &&
                html`<label>Session
                <select
                    value=${session ?? ""}
                    disabled=${pending}
                    onChange=${(e) => edit({ conversationId: Number(e.target.value) })}
                >
                    <option value="" disabled>Choose a session…</option>
                    ${session && !sessions.some((s) => s.id === session) && html`<option value=${session}>Session ${session}</option>`}
                    ${sessions.map(
                        (s) => html`<option key=${s.id} value=${s.id}>
                        ${s.title || `Session ${s.id}`}
                    </option>`,
                    )}
                </select>
            </label>`
            }
            <div class="muted small">The creator, server owner, individual grants and public links keep their access.</div>
            ${
                conflict &&
                html`<div role="alert">
                Settings changed. Copy your edits before loading the current settings.
                <button class="button" disabled=${pending} onClick=${() => setDraft(null)}>Discard edits and reload</button>
            </div>`
            }
            <button
                class="button primary"
                disabled=${pending || conflict || !draft || !name.trim() || (scope === "session" && !session)}
                onClick=${save}
            >Save settings</button>
        </div>
    </details>`;
}

function Grants({ grants, change, pending }) {
    const [person, setPerson] = useState("");
    const [role, setRole] = useState("viewer");
    const users = store.state.users.filter(
        (user) => user.role !== "owner" && !grants.some((g) => g.owner && user.id === g.personId),
    );
    const update = (id, value) =>
        change(`/grants/${encodeURIComponent(id)}`, { role: value }, "PUT");

    return html`<details data-review-section="people">
        <summary>People · ${grants.length}</summary>
        <div class="widget-form">
            <div class="muted small">Viewers can see source, change shared data and request messages. Participants and editors can publish scripts. Admins can also share and delete.</div>
            ${grants.map((g) =>
                accessRow(
                    g.personId,
                    g.name,
                    html`<span class="muted">${g.owner ? "Creator" : g.role}</span>`,
                    !g.owner &&
                        html`<button
                            class="button"
                            aria-label=${`Remove grant for ${g.name}`}
                            onClick=${() => update(g.personId, "none")}
                            disabled=${pending}
                        >Remove</button>`,
                    pending,
                ),
            )}
            ${
                users.length
                    ? grantForm(
                          html`<label>Give or change access
                              <select value=${person} onChange=${(e) => setPerson(e.target.value)}>
                                  <option value="" disabled>Choose a person…</option>
                                  ${users.map((u) => html`<option key=${u.id} value=${u.id}>${u.name}</option>`)}
                              </select>
                          </label>`,
                          html`<select
                              class="grow"
                              aria-label="Widget role"
                              value=${role}
                              onChange=${(e) => setRole(e.target.value)}
                          >
                              <option value="viewer">Viewer</option>
                              <option value="participant">Participant</option>
                              <option value="editor">Editor</option>
                              <option value="admin">Admin</option>
                          </select>`,
                          html`<button
                              class="button"
                              disabled=${pending || !person}
                              onClick=${() => update(person, role)}
                          >
                              Set access
                          </button>`,
                          pending,
                      )
                    : html`<div class="muted">No other people available.</div>`
            }
        </div>
    </details>`;
}

function Shares({ version, shares, change, pending }) {
    const [pin, setPin] = useState(true);
    const [hours, setHours] = useState(24);
    const create = () =>
        change("/shares", { ...(pin ? { version } : {}), hours: hours || null }, "POST");

    const fields = {
        Notice: html`<div class="muted small">Anyone with a link can run this HTML and see its source, without signing in. Public pages cannot use the widget bridge, shared data or agent. Some scripts may not work.</div>`,
        Version: html`<select
            aria-label="Public version"
            value=${pin ? "pin" : "follow"}
            onChange=${(e) => setPin(e.target.value === "pin")}
        >
            <option value="pin">Only v${version}</option>
            <option value="follow">Follow latest, including future scripts</option>
        </select>`,
        Expiry: html`<select
            class="grow"
            aria-label="Expiry"
            value=${hours}
            onChange=${(e) => setHours(Number(e.target.value))}
        >
            <option value="24">1 day</option>
            <option value="168">7 days</option>
            <option value="720">30 days</option>
            <option value="0">Until revoked</option>
        </select>`,
        Confirm: html`<button class="button" disabled=${pending} onClick=${create}>
            Create public link
        </button>`,
    };
    const custom = control("publish", fields, {
        busy: pending,
        optional: { Icon: html`<${Icon} name="shield" size=${14} />` },
    });

    const original = html`${fields.Notice}${fields.Version}
        <div class="widget-row">${fields.Expiry}${fields.Confirm}</div>`;
    const props = decisionProps(custom, "publish");

    const linkRow = (share) => {
        const Version = html`<span class="grow">${share.version ? `v${share.version}` : "Latest"} · ${share.expiresAt ? new Date(share.expiresAt).toLocaleString() : "No expiry"}</span>`;
        const Confirm = html`<button
            class="button danger"
            disabled=${pending}
            onClick=${() => change(`/shares/${encodeURIComponent(share.token)}`, undefined, "DELETE")}
        >Revoke</button>`;
        const row = control(
            "publish",
            { Version, Confirm },
            {
                busy: pending,
                optional: { Icon: html`<${Icon} name="shield" size=${14} />` },
            },
        );

        return html`<div class="widget-row" ...${decisionProps(row, "publish")}>
            ${row?.body ?? [Version, Confirm]}
        </div>`;
    };

    return html`<details data-review-section="links">
        <summary>Public links · ${shares.length}</summary>
        <div class="widget-form">
            ${props ? html`<div ...${props}>${custom?.body ?? original}</div>` : original}
            ${shares.map(
                (share) => html`<div key=${share.token}>
                ${linkRow(share)}
                <${Link} label="Public link" href=${new URL(share.path, location.origin).href} />
            </div>`,
            )}
        </div>
    </details>`;
}

export function WidgetShare({ sheet, pending, perform, problem }) {
    const { thing, version, admin, pinned } = sheet;
    const path = `things/${thing.id}`;
    const [data, setData] = useState(null);
    const [draft, setDraft] = useState(null);
    const [error, setError] = useState("");
    const [refresh, setRefresh] = useState(0);
    const dataRef = useRef(null);
    const root = useRef(null);
    const online = store.state.connection === "open";

    const updateData = (next) => {
        dataRef.current = typeof next === "function" ? next(dataRef.current) : next;
        setData(dataRef.current);
    };

    useEffect(() => {
        setDraft(null);
    }, [path]);
    const change = (suffix, body, method, saved) =>
        perform(async () => {
            const result = await api(path + suffix, body, { method }).catch((reason) => {
                if (reason.status === 409) {
                    setRefresh((n) => n + 1);
                }

                throw reason;
            });

            return () => {
                if (saved && dataRef.current) {
                    updateData((previous) =>
                        previous ? { ...previous, detail: result.thing } : previous,
                    );
                    saved();
                }

                setRefresh((n) => n + 1);
            };
        });

    useEffect(() => {
        if (!admin || !online) {
            return;
        }

        const request = new AbortController();
        const read = (suffix) => api(path + suffix, undefined, { signal: request.signal });

        setError("");
        Promise.all([read("/grants"), read("/shares"), read("")]).then(
            ([grants, shares, detail]) => {
                if (!request.signal.aborted) {
                    updateData({
                        grants: grants.items,
                        shares: shares.items,
                        detail: detail.thing,
                    });
                }
            },
            (reason) => {
                if (!request.signal.aborted) {
                    setError(reason.message);
                    updateData(null);
                }
            },
        );

        return () => request.abort();
    }, [path, admin, online, refresh]);

    return html`<${Sheet} title="Share widget" onClose=${closeSheet} size="form">
        <div class="widget-form" ref=${root}>
            <strong>${data?.detail.name ?? thing.name}</strong>
            <div>Only people with access · ${pinned ? `v${version}` : "latest version"}</div>
            <${Link} href=${widgetLink(thing.id, pinned ? version : null)} label="Widget link" />
            ${!online && html`<div role="status">Offline. Reconnecting…</div>`}
            ${error && html`<div role="alert">${error} <button class="button" onClick=${() => setRefresh(refresh + 1)}>Retry</button></div>`}
            ${admin && online && !data && !error && html`<${Loader} label="Loading access" />`}
            ${
                admin &&
                data &&
                online &&
                html`
                ${reviewIndex(
                    "sharing",
                    [
                        ["people", "People"],
                        ["links", "Public links"],
                    ],
                    root,
                    closeSheet,
                )}
                <${Settings}
                    detail=${data.detail}
                    draft=${draft}
                    setDraft=${setDraft}
                    change=${change}
                    pending=${pending}
                />
                <${Grants} grants=${data.grants} change=${change} pending=${pending} />
                <${Shares} version=${version} shares=${data.shares} change=${change} pending=${pending} />`
            }
            ${problem}
        </div>
    <//>`;
}
