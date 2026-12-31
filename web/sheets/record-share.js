// Host-owned, owner-only sharing sheet for one protected extension record row (`pocket.shareRecord`).
import { useEffect, useRef, useState } from "preact/hooks";
import { reviewIndex } from "../review.js";
import { api, closeSheet, store } from "../store.js";
import { html, Loader, Sheet } from "../ui.js";
import { SharingPanel, SharingSheet } from "./sharing.js";

export function RecordShareSheet({ sheet }) {
    return sheet.row === undefined
        ? html`<${SharingSheet} sheet=${sheet} />`
        : html`<${RowShareSheet} sheet=${sheet} />`;
}

function RowShareSheet({ sheet }) {
    const { module, title, collection, row, conversationId, moduleLoad } = sheet;
    const basePath = `extension-records/${encodeURIComponent(module)}/${encodeURIComponent(collection)}/rows/${encodeURIComponent(row)}/share`;
    const readPath =
        conversationId === undefined ? basePath : `${basePath}?conversationId=${conversationId}`;
    const [data, setData] = useState(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [pending, setPending] = useState(false);
    const [person, setPerson] = useState("");
    const [access, setAccess] = useState("read");
    const [refresh, setRefresh] = useState(0);
    const [more, setMore] = useState(false);
    const online = store.state.connection === "open";

    // The sheet is keyed by module, collection, row and scope. Do not show a stale choice during a reload.
    useEffect(() => {
        setData(null);

        if (!online) {
            return;
        }

        const request = new AbortController();

        setError("");
        api(readPath, undefined, { signal: request.signal, moduleLoad }).then(
            (loaded) => {
                if (request.signal.aborted) {
                    return;
                }

                setData(loaded);
                setPerson((current) =>
                    current &&
                    loaded.recipients.some((each) => each.id === current) &&
                    !Object.hasOwn(loaded.grants, current)
                        ? current
                        : "",
                );
            },
            (reason) => {
                if (!request.signal.aborted) {
                    setError(reason.message);
                    setData(null);
                }
            },
        );

        return () => request.abort();
    }, [readPath, online, refresh]);

    const saveGrant = (user, access) => save({ user, access });

    const save = async (change) => {
        if (pending || !data || !online) {
            return;
        }

        setPending(true);
        setNotice("");

        try {
            const updated = await api(
                basePath,
                {
                    revision: data.revision,
                    ...change,
                    conversationId,
                },
                { moduleLoad },
            );

            setData(updated);

            if (change.user === person) {
                setPerson("");
            }
        } catch (reason) {
            // Keep the specific reason across a refresh. A 409 can be a blocked link, not a stale list.
            setNotice(reason.message);

            if (reason.status === 409 || reason.status === 404) {
                setData(null);
                setRefresh((n) => n + 1);
            }
        } finally {
            setPending(false);
        }
    };

    const recipientById = new Map((data?.recipients ?? []).map((each) => [each.id, each.name]));
    const granted = data ? Object.entries(data.grants) : [];
    const available = data
        ? data.recipients.filter((each) => !Object.hasOwn(data.grants, each.id))
        : [];
    const nameOf = (id) =>
        recipientById.get(id) ??
        store.state.users.find((each) => each.id === id)?.name ??
        "Removed account";

    const root = useRef(null);
    const sections = [
        granted.length && ["grants", "Access"],
        available.length && ["add", "Share"],
        ["groups", "Groups & inherited access"],
    ].filter(Boolean);

    return html`<${Sheet} title="Share record" onClose=${closeSheet} size="form">
        <div class="widget-form" ref=${root}>
            <div>
                ${sheet.label && html`<strong dir="auto">${sheet.label}</strong>`}
                <div class="muted small">
                    ${title || module} · ${collection}${conversationId === undefined ? " · App" : ""}
                </div>
            </div>
            ${!online && html`<div role="status">Offline. Reconnecting…</div>`}
            ${
                error &&
                html`<div role="alert">
                    ${error}${" "}
                    <button class="button" onClick=${() => setRefresh((n) => n + 1)}>Retry</button>
                </div>`
            }
            ${online && !data && !error && html`<${Loader} label="Loading access" />`}
            ${
                data &&
                online &&
                html`
                    ${notice && html`<div role="alert">${notice}</div>`}
                    ${reviewIndex("sharing", sections, root, closeSheet)}
                    ${
                        granted.length > 0
                            ? granted.map(([userId, role]) => {
                                  const label = nameOf(userId);
                                  const eligible = recipientById.has(userId);

                                  return html`<div
                                      class="widget-row"
                                      key=${userId}
                                      data-review-section="grants"
                                  >
                                      <span class="grow">${label}</span>
                                      ${
                                          eligible
                                              ? html`<select
                                                    aria-label=${`Access for ${label}`}
                                                    value=${role}
                                                    disabled=${pending}
                                                    onChange=${(e) =>
                                                        saveGrant(userId, e.target.value)}
                                                >
                                                    <option value="read">Read</option>
                                                    <option value="edit">Edit</option>
                                                </select>`
                                              : html`<span class="muted small">
                                                    ${role === "edit" ? "Edit" : "Read"}
                                                </span>`
                                      }
                                      <button
                                          class="button"
                                          aria-label=${`Revoke access for ${label}`}
                                          disabled=${pending}
                                          onClick=${() => saveGrant(userId, null)}
                                      >
                                          Revoke
                                      </button>
                                  </div>`;
                              })
                            : html`<div class="muted small">
                                  ${data.inherited ? "No direct person grants." : "Private to you."}
                              </div>`
                    }
                    ${
                        available.length > 0
                            ? html`<label data-review-section="add">
                                  Share with
                                  <select
                                      value=${person}
                                      disabled=${pending}
                                      onChange=${(e) => setPerson(e.target.value)}
                                  >
                                      <option value="" disabled>Choose a person…</option>
                                      ${available.map(
                                          (each) =>
                                              html`<option key=${each.id} value=${each.id}>
                                                  ${each.name}
                                              </option>`,
                                      )}
                                  </select>
                              </label>
                              <div class="widget-row">
                                  <select
                                      class="grow"
                                      aria-label="Record access"
                                      value=${access}
                                      disabled=${pending}
                                      onChange=${(e) => setAccess(e.target.value)}
                                  >
                                      <option value="read">Read</option>
                                      <option value="edit">Edit</option>
                                  </select>
                                  <button
                                      class="button primary"
                                      disabled=${pending || !person}
                                      onClick=${() => saveGrant(person, access)}
                                  >
                                      Share
                                  </button>
                              </div>`
                            : data.recipients.length === 0 &&
                              html`<div class="muted small">No other eligible people available.</div>`
                    }
                    <button
                        class="button"
                        aria-expanded=${more}
                        data-review-section="groups"
                        onClick=${() => setMore(!more)}
                    >
                        Groups & inherited access
                    </button>
                    ${
                        more &&
                        html`<${SharingPanel}
                        sheet=${sheet}
                        rowSave=${save}
                        rowRevision=${data.revision}
                        saved=${async () => {
                            const latest = await api(readPath, undefined, { moduleLoad });

                            setData((current) => (current === data ? latest : current));
                        }}
                        pending=${pending}
                    />`
                    }
                `
            }
        </div>
    <//>`;
}
