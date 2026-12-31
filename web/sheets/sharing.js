// Full accounts can inspect their own places. Management controls come from the server, never from a module.
import { useEffect, useRef, useState } from "preact/hooks";
import { control, decisionProps } from "../control-view.js";
import { reviewIndex } from "../review.js";
import { api, closeSheet, store } from "../store.js";
import { html, Loader, Sheet } from "../ui.js";
import { renderView } from "../views.js";

const native = "@pocket";
const options = (items) =>
    items.map(({ id, name }) => html`<option key=${id} value=${id}>${name}</option>`);

function AccessReport({ view, entries }) {
    if (!entries) {
        return null;
    }

    return html`<details>
        <summary>Effective access</summary>
        <div class="widget-form">
            ${!entries.length && html`<span class="muted small">No other full accounts.</span>`}
            ${entries.map(
                ({ user, role, via }) => html`<div key=${user} class="widget-row">
                    <span class="grow">${view.recipients.find((p) => p.id === user)?.name}</span>
                    <span>${role} · ${via}</span>
                </div>`,
            )}
        </div>
    </details>`;
}

function Inheritance({ view, current, busy, save }) {
    const { id, controls } = current;
    const { limits = {}, source } = controls;
    const count = Object.keys(limits).length;
    const links = view.native && [
        ...view.native.places.map((place) => ({ ...place, kind: "place" })),
        ...view.native.groups.map((group) => ({ ...group, kind: "group" })),
    ];

    const bind = (event) => {
        const [key, access] = event.target.value.split(":");
        const match = links.find((link) => link.id === key);

        save({ bind: id, source: match ? { id: key, kind: match.kind, access } : null });
    };

    const sources = () => html`<select
        aria-label="Access from People"
        disabled=${busy}
        value=${source ? `${source.id}:${source.access}` : ""}
        onChange=${bind}
    >
        <option value="">Not linked</option>
        ${links.map(
            (link) => html`<optgroup label=${`${link.name} · ${link.kind}`}>
                <option value=${`${link.id}:read`}>${link.name} · Read only</option>
                <option value=${`${link.id}:edit`}>${link.name} · Up to Edit</option>
            </optgroup>`,
        )}
    </select>`;

    const limit = ({ id: user, name }) => {
        const select = html`<select
            aria-label=${`Limit for ${name}`}
            disabled=${busy}
            value=${limits[user] ?? ""}
            onChange=${(e) => save({ limit: id, user, access: e.target.value || null })}
        >
            <option value="">No limit</option>
            <option value="edit">Up to Edit</option>
            <option value="read">Read only</option>
            <option value="none">None</option>
        </select>`;

        return accessRow(user, name, select, null, busy);
    };

    return html`
        ${links?.length > 0 && accessRow("source", "Access from People", sources(), null, busy)}
        <details>
            <summary>Personal limits${count ? ` · ${count}` : ""}</summary>
            <div class="widget-form">
                <span class="muted small">Limits cover parent, group and linked access. Direct grants still apply.</span>
                ${view.recipients.map(limit)}
            </div>
        </details>
    `;
}

function SharingControls({ view, save, rowSave, busy }) {
    const { owner, places, groups, record, recipients, sessions } = view;
    const [kind, setKind] = useState("workspace");
    const [name, setName] = useState("");
    const [chosen, setChosen] = useState("");
    const [session, setSession] = useState(store.state.conversationId || "");
    const items = [...places, ...groups];
    const current = items.find((item) => item.id === chosen);
    const controls = current?.controls;
    const parent = current?.controls ? current : places.find((item) => item.id === current?.parent);
    const candidates = parent?.controls?.candidates ?? [];
    const people = owner
        ? recipients
        : recipients.filter((p) => candidates.includes(p.id) && p.id !== store.state.me.id);
    const rule = sessions?.find((item) => item.id === session);
    const canCreate = owner || controls;
    const root = useRef(null);
    const sections = [
        record && ["location", "Record location"],
        (items.length || owner) && ["groups", "Workspaces and groups"],
        controls && ["roles", "Direct roles"],
        canCreate && !current?.members && ["create", "Create"],
        sessions && ["sessions", "Session access"],
    ].filter(Boolean);

    const saved = async () => {
        const updated = await save({ create: kind, name, ...(controls ? { parent: chosen } : {}) });

        if (updated) {
            const created = [...updated.places, ...updated.groups].find(
                (item) => !items.some(({ id }) => id === item.id),
            );

            setChosen(created?.id ?? "");
            setName("");
        }
    };

    const personToggle = (label, ids, change, candidates = people) =>
        candidates.map(({ id, name }) =>
            accessRow(
                id,
                name,
                html`<button
                    class="button small"
                    aria-label=${`${label}: ${name}`}
                    aria-pressed=${ids.includes(id)}
                    disabled=${busy}
                    onClick=${() => save(change(id, !ids.includes(id)))}
                >
                    ${ids.includes(id) ? "Remove" : "Add"}
                </button>`,
                null,
                busy,
            ),
        );

    const roster = () => {
        const { members } = current;
        const toggle = (user, include) => ({ member: chosen, user, include });
        const section = (included) => () =>
            personToggle(
                "Member",
                members,
                toggle,
                people.filter(({ id }) => members.includes(id) === included),
            );

        // The view arranges whole lists. Even with a custom roster the host renders every identity
        // and action, with the person's separate core:controls/sharing choice and press checks.
        return renderView(
            "core:roster",
            () => personToggle("Member", members, toggle),
            () => ({
                model: { busy },
                parts: { Members: section(true), Candidates: section(false) },
                required: ["Members", "Candidates"],
            }),
        );
    };

    const grant = ({ id, name }, type, edges, row = false, allowManage = false) => {
        const role = edges[id];
        const change = (access) =>
            row ? rowSave({ group: id, access }) : save({ grant: chosen, [type]: id, access });

        const select = html`<select
            aria-label=${`${row ? "Record group" : "Role"} for ${name}`}
            value=${role ?? ""}
            disabled=${busy || (!owner && role === "manage")}
            onChange=${(event) => change(event.target.value || null)}
        >
            <option value="">No grant</option>
            <option value="read">Read</option>
            <option value="edit">Edit</option>
            ${(allowManage || role === "manage") && html`<option value="manage">Manage</option>`}
        </select>`;

        return accessRow(id, name, select, null, busy);
    };

    return html`<div class="widget-form" ref=${root}>
        ${reviewIndex("sharing", sections, root, closeSheet)}
        ${
            record &&
            html`
            <label data-review-section="location">
                Record location
                <select
                    aria-label="Record location"
                    value=${record.place ?? ""}
                    disabled=${busy}
                    onChange=${(event) => rowSave({ parent: event.target.value || null })}
                >
                    <option value="">No inheritance</option>
                    ${options(places)}
                </select>
            </label>
            ${groups.filter((g) => !g.parent || g.parent === record.place).map((g) => grant(g, "group", record.groups, true))}
            <${AccessReport} view=${view} entries=${record.effective} />
        `
        }
        ${
            items.length || owner
                ? html`<label data-review-section="groups">
            Workspaces, projects & groups
            <select
                aria-label="Workspaces, projects & groups"
                value=${chosen}
                disabled=${busy}
                onChange=${(e) => setChosen(e.target.value)}
            >
                <option value="">${owner ? "Top level" : "Choose…"}</option>
                ${items.map(
                    (item) => html`<option key=${item.id} value=${item.id}>
                    ${item.name} · ${item.kind ?? "group"}${!owner && item.role ? ` · ${item.role}` : ""}
                </option>`,
                )}
            </select>
        </label>`
                : html`<span class="muted">No shared places or groups.</span>`
        }
        ${
            current &&
            (controls || current.members) &&
            html`
            <div class="widget-row">
                <strong class="grow">${current.name}</strong>
                <button
                    class="button small"
                    disabled=${busy}
                    onClick=${() => {
                        const renamed = window.prompt("New name", current.name);

                        if (renamed) {
                            save({ rename: chosen, name: renamed });
                        }
                    }}
                >
                    Rename
                </button>
                ${
                    owner &&
                    html`<button
                    class="button small"
                    disabled=${busy}
                    onClick=${async () => {
                        if (
                            confirm(`Remove ${current.name} and its inherited access?`) &&
                            (await save({ remove: chosen }))
                        ) {
                            setChosen("");
                        }
                    }}
                >
                    Remove
                </button>`
                }
            </div>
            ${
                current.members &&
                html`
                <strong>Members</strong>
                ${roster()}
            `
            }
            ${
                owner &&
                controls &&
                html`
                <label>
                    Parent
                    <select
                        value=${current.parent ?? ""}
                        disabled=${busy}
                        onChange=${(event) => save({ move: chosen, parent: event.target.value || null })}
                    >
                        <option value="">Top level</option>
                        ${options(places.filter((p) => p.id !== chosen))}
                    </select>
                </label>
                ${
                    current.parent &&
                    html`<label>
                    Inherit
                    <select
                        value=${controls.inherit}
                        disabled=${busy}
                        onChange=${(event) => save({ inherit: chosen, access: event.target.value })}
                    >
                        <option value="all">All parent roles</option>
                        <option value="read">Read only</option>
                        <option value="none">Nothing</option>
                    </select>
                </label>`
                }
                <${Inheritance} view=${view} current=${current} busy=${busy} save=${save} />
            `
            }
            ${
                controls &&
                html`
                <strong data-review-section="roles">Direct roles</strong>
                ${people.map((p) => grant(p, "user", controls.users, false, owner))}
                ${groups.filter((g) => (owner && !g.parent) || g.parent === chosen).map((g) => grant(g, "group", controls.groups, false, owner && !g.parent))}
                <${AccessReport} view=${view} entries=${controls.effective} />
                ${
                    owner &&
                    html`<details>
                    <summary>People managers can share with</summary>
                    <div class="widget-form">
                        ${personToggle("Candidate", candidates, (user, allow) => ({ candidate: chosen, user, allow }))}
                    </div>
                </details>`
                }
            `
            }
        `
        }
        ${
            canCreate &&
            !current?.members &&
            html`<div class="widget-form" data-review-section="create">
            <label>
                ${current ? `Create in ${current.name}` : "Create at top level"}
                <select
                    aria-label="Create"
                    disabled=${busy}
                    value=${kind}
                    onChange=${(event) => setKind(event.target.value)}
                >
                    <option value="workspace">Workspace</option>
                    <option value="project">Project</option>
                    <option value="group">Group</option>
                </select>
            </label>
            <div class="widget-row">
                <input
                    class="grow"
                    aria-label="Name"
                    placeholder="Name"
                    maxlength="80"
                    value=${name}
                    disabled=${busy}
                    onInput=${(event) => setName(event.target.value)}
                />
                <button class="button primary" disabled=${busy || !name.trim()} onClick=${saved}>
                    Create
                </button>
            </div>
        </div>`
        }
        ${
            sessions &&
            html`<details data-review-section="sessions">
            <summary>Session access</summary>
            <div class="widget-form">
                <label>
                    Session
                    <select
                        value=${session}
                        disabled=${busy}
                        onChange=${(event) => setSession(Number(event.target.value))}
                    >
                        <option value="">Choose a session…</option>
                        ${options(store.state.sessions.map(({ id, title }) => ({ id, name: title || `Session ${id}` })))}
                    </select>
                </label>
                ${
                    view.otherSessions?.includes(session)
                        ? html`<span class="muted small">
                    This session uses a different sharing tree.
                </span>`
                        : session > 0 &&
                          html`<label>
                    Full-account access
                    <select
                        value=${rule?.place ?? ""}
                        disabled=${busy}
                        onChange=${(event) => {
                            const place = event.target.value || null;

                            if (
                                place ||
                                confirm(
                                    "Restore normal server access for this session and clear its direct grants?",
                                )
                            ) {
                                save({ session, place });
                            } else {
                                event.target.value = rule.place;
                            }
                        }}
                    >
                        <option value="">Normal access</option>
                        <option value="private">Private · direct only</option>
                        ${options(places)}
                    </select>
                </label>`
                }
                ${
                    rule &&
                    html`
                    <div class="muted small">Steering accounts need Edit. Session invitations remain separate.</div>
                    <strong>Direct access</strong>
                    ${personToggle("Session access", rule.direct, (user, allow) => ({ session, user, allow }))}
                    <${AccessReport} view=${view} entries=${rule.effective} />
                `
                }
            </div>
        </details>`
        }
    </div>`;
}

export function grantForm(Identity, Access, Confirm, busy) {
    const custom = control(
        "sharing",
        { Identity, Access, Confirm },
        { busy, optional: { Hint: "Access" } },
    );
    const props = decisionProps(custom, "sharing");
    const original = html`${Identity}<div class="widget-row">${Access}${Confirm}</div>`;

    return props ? html`<div ...${props}>${custom?.body ?? original}</div>` : original;
}

export function accessRow(key, name, access, remove, busy, section) {
    const fields = {
        Identity: html`<span class="grow">${name}</span>`,
        Access: access,
        Remove: remove,
    };
    const custom = control("sharing", fields, { busy, optional: { Hint: "Access" } });

    return html`<div
        class="widget-row"
        key=${key}
        data-review-section=${section}
        ...${decisionProps(custom, "sharing")}
    >${custom?.body ?? [fields.Identity, access, remove]}</div>`;
}

export function SharingPanel({ sheet, rowSave, rowRevision, pending, saved }) {
    const { conversationId, moduleLoad, row } = sheet;
    const [module, setModule] = useState(sheet.module);
    const [data, setData] = useState(null);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const [epoch, refresh] = useState(0);
    const [loaded, reviewed] = useState(-1);
    const online = store.state.connection === "open";
    const path =
        sheet.module === native
            ? `extension-records/spaces?module=${encodeURIComponent(module)}`
            : `extension-records/${encodeURIComponent(module)}/${encodeURIComponent(sheet.collection)}/sharing`;
    const params = new URLSearchParams();

    if (conversationId) {
        params.set("conversationId", conversationId);
    }

    if (row) {
        params.set("row", row);
    }

    const read = params.size ? `${path}?${params}` : path;
    const reload = () => refresh((n) => n + 1);

    useEffect(() => {
        window.addEventListener("pocket:sharing", reload);

        return () => window.removeEventListener("pocket:sharing", reload);
    }, []);
    useEffect(() => {
        if (!online) {
            setData(null);

            return;
        }

        const request = new AbortController();

        api(read, undefined, { moduleLoad, signal: request.signal }).then(
            (view) => {
                if (!request.signal.aborted) {
                    setData(view);
                    reviewed(epoch);
                }
            },
            (reason) => {
                if (!request.signal.aborted) {
                    setData(null);
                    setError(reason.message);
                }
            },
        );

        return () => request.abort();
    }, [read, online, epoch, rowRevision]);

    const save = async (change) => {
        if (saving || !data || !online || loaded !== epoch) {
            return;
        }

        setSaving(true);
        setError("");

        try {
            const view = await api(
                path,
                { revision: data.revision, conversationId, change },
                { moduleLoad },
            );

            await saved?.();
            reload();

            return view;
        } catch (reason) {
            setError(reason.message);
            reload();
        } finally {
            setSaving(false);
        }
    };

    return html`<div class="widget-form">
        ${!online && html`<div role="status">Offline. Reconnecting…</div>`}
        ${
            error &&
            html`<div role="alert">
            ${error}
            <button class="button" onClick=${() => {
                setError("");
                reload();
            }}>Reload</button>
        </div>`
        }
        ${online && !data && !error && html`<${Loader} label="Loading access" />`}
        ${
            data &&
            online &&
            html`
            ${
                data.modules?.length > 0 &&
                html`<label>
                Sharing for
                <select
                    value=${module}
                    disabled=${saving}
                    onChange=${(e) => {
                        setData(null);
                        setModule(e.target.value);
                    }}
                >
                    <option value=${native}>Pocket</option>
                    ${options(data.modules.map((id) => ({ id, name: id })))}
                </select>
            </label>`
            }
            <${SharingControls}
                view=${data}
                save=${save}
                rowSave=${rowSave}
                busy=${saving || pending || loaded !== epoch}
            />
        `
        }
    </div>`;
}

export function SharingSheet({ sheet }) {
    return html`<${Sheet} title="Workspaces & groups" onClose=${closeSheet} size="form">
        <${SharingPanel} sheet=${sheet} />
    <//>`;
}
