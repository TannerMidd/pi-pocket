// Owner-only subview for configuring machine-local remote MCP stdio servers.
// Never spawns SSH or remote processes when listing or editing; renders all values as plain text
// (security rule 24) and stores nothing in browser storage, history, URL, or document.title.
import { errorMessage, isAbortError } from "./api.js";

/** Default owner warning displayed whenever remote MCP servers are listed or configured. */
export const DEFAULT_MCP_OWNER_WARNING =
    "Each configured remote MCP server runs as code under your remote SSH account when Pi calls it. Only add executables and arguments you trust on that machine.";

const ID_HELP = "Lowercase letters, digits, and hyphens (1–32 characters).";
const COMMAND_HELP =
    "Single executable path or program name without spaces. Pass arguments separately below.";
const ARGS_HELP =
    "One literal argument per line. Spaces and quotes are kept as-is (no shell splitting); blank lines are ignored.";
const EMPTY_TEXT = "No remote MCP servers configured for this machine yet.";
const REMOVE_ACTIVE_WARNING = "Any active MCP calls using this server will stop immediately.";

/** Suggest a valid lowercase MCP server id (`^[a-z0-9][a-z0-9-]{0,31}$`) from a display name. */
export function suggestMcpServerId(name) {
    return String(name ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32)
        .replace(/-+$/g, "");
}

/**
 * Parse one-argument-per-line textarea input into a literal argv array.
 * Splits strictly on line breaks and drops only empty lines; never trims non-empty lines and
 * never performs shell splitting on spaces, quotes, tabs, or shell metacharacters.
 */
export function parseMcpArgsLines(text) {
    const raw = String(text ?? "");

    if (raw === "") {
        return [];
    }

    return raw.split(/\r?\n/).filter((line) => line !== "");
}

/** Format a stored literal argv array for display or editing (one argument per line). */
export function formatMcpArgsLines(args) {
    return Array.isArray(args) ? args.join("\n") : "";
}

/** Format a concise plain-text summary count for a machine's configured MCP servers. */
export function formatMcpServerCount(servers) {
    if (!Array.isArray(servers) || servers.length === 0) {
        return "0 MCP servers";
    }

    const total = servers.length;
    const enabledCount = servers.filter((server) => server && server.enabled !== false).length;
    const base = total === 1 ? "1 MCP server" : `${total} MCP servers`;

    if (enabledCount === total) {
        return base;
    }

    return `${base} (${enabledCount} on)`;
}

function LoaderOrText({ pocket, label }) {
    const { html } = pocket;

    return typeof pocket.Loader === "function"
        ? html`<${pocket.Loader} label=${label} />`
        : html`<p class="muted small">${label}…</p>`;
}

function SubviewHeader({ pocket, title, onBack }) {
    const { html } = pocket;

    return html`<div class="rm-sub-head">
        <button type="button" class="button" onClick=${onBack}>Back</button>
        <h4 class="rm-subheading">${title}</h4>
    </div>`;
}

/** Owner-only subview to list, add, edit, toggle, and remove machine-local MCP servers. */
export function McpServersView({ pocket, api, machine, mcpWarning, onChanged, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;

    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [servers, setServers] = useState([]);
    const [serverWarning, setServerWarning] = useState("");
    const [formMode, setFormMode] = useState(null);
    const [name, setName] = useState("");
    const [id, setId] = useState("");
    const [idTouched, setIdTouched] = useState(false);
    const [command, setCommand] = useState("");
    const [argsText, setArgsText] = useState("");
    const [enabled, setEnabled] = useState(true);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState("");
    const [togglingId, setTogglingId] = useState(null);
    const [confirmRemoveId, setConfirmRemoveId] = useState(null);
    const [removingId, setRemovingId] = useState(null);
    const [rowError, setRowError] = useState("");

    const mountedRef = useRef(true);
    const listAbortRef = useRef(null);
    const saveAbortRef = useRef(null);
    const actionAbortRef = useRef(null);

    function loadServers(showLoader = false) {
        listAbortRef.current?.abort();
        const controller = new AbortController();

        listAbortRef.current = controller;
        setLoadError("");

        if (showLoader) {
            setLoading(true);
        }

        return api.listMcpServers(machine.id, controller.signal).then(
            (answer) => {
                if (!mountedRef.current || controller.signal.aborted) {
                    return;
                }

                if (typeof answer?.warning === "string" && answer.warning !== "") {
                    setServerWarning(answer.warning);
                }

                setServers(Array.isArray(answer?.servers) ? answer.servers : []);
                setLoading(false);
            },
            (error) => {
                if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) {
                    return;
                }

                setLoadError(errorMessage(error));
                setLoading(false);
            },
        );
    }

    useEffect(() => {
        mountedRef.current = true;
        setFormMode(null);
        setConfirmRemoveId(null);
        setRowError("");
        setFormError("");
        void loadServers(true);

        return () => {
            mountedRef.current = false;
            listAbortRef.current?.abort();
            saveAbortRef.current?.abort();
            actionAbortRef.current?.abort();
        };
    }, [machine.id]);

    function openAddForm() {
        setConfirmRemoveId(null);
        setRowError("");
        setFormError("");
        setName("");
        setId("");
        setIdTouched(false);
        setCommand("");
        setArgsText("");
        setEnabled(true);
        setFormMode({ type: "add" });
    }

    function openEditForm(server) {
        setConfirmRemoveId(null);
        setRowError("");
        setFormError("");
        setName(String(server.name ?? ""));
        setId(String(server.id ?? ""));
        setIdTouched(true);
        setCommand(String(server.command ?? ""));
        setArgsText(formatMcpArgsLines(server.args));
        setEnabled(server.enabled !== false);
        setFormMode({ type: "edit", server });
    }

    function closeForm() {
        if (saving) {
            return;
        }

        setFormMode(null);
        setFormError("");
    }

    function handleNameInput(nextName) {
        setName(nextName);

        if (formMode?.type === "add" && !idTouched) {
            setId(suggestMcpServerId(nextName));
        }
    }

    async function handleSubmit(event) {
        event.preventDefault();

        if (saving || formMode === null) {
            return;
        }

        saveAbortRef.current?.abort();
        const controller = new AbortController();

        saveAbortRef.current = controller;
        setSaving(true);
        setFormError("");

        const isEdit = formMode.type === "edit";
        const displayName = name.trim();
        const args = parseMcpArgsLines(argsText);

        try {
            let answer;

            if (isEdit) {
                answer = await api.updateMcpServer(
                    machine.id,
                    formMode.server.id,
                    {
                        name: displayName,
                        command,
                        args,
                        enabled,
                    },
                    controller.signal,
                );
            } else {
                const serverId = id.trim().toLowerCase();
                const body = {
                    id: serverId,
                    ...(displayName === "" ? {} : { name: displayName }),
                    command,
                    args,
                    enabled,
                };

                answer = await api.addMcpServer(machine.id, body, controller.signal);
            }

            if (!mountedRef.current || controller.signal.aborted) {
                return;
            }

            if (typeof answer?.warning === "string" && answer.warning !== "") {
                setServerWarning(answer.warning);
            }

            setFormMode(null);
            setFormError("");
            await loadServers(false);
            onChanged?.();
        } catch (error) {
            if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) {
                return;
            }

            setFormError(errorMessage(error));
        } finally {
            if (saveAbortRef.current === controller) {
                saveAbortRef.current = null;
            }

            if (mountedRef.current) {
                setSaving(false);
            }
        }
    }

    async function handleToggleEnabled(server) {
        if (togglingId === server.id || removingId === server.id) {
            return;
        }

        actionAbortRef.current?.abort();
        const controller = new AbortController();

        actionAbortRef.current = controller;
        setTogglingId(server.id);
        setRowError("");

        try {
            const answer = await api.updateMcpServer(
                machine.id,
                server.id,
                { enabled: !(server.enabled !== false) },
                controller.signal,
            );

            if (!mountedRef.current || controller.signal.aborted) {
                return;
            }

            if (typeof answer?.warning === "string" && answer.warning !== "") {
                setServerWarning(answer.warning);
            }

            await loadServers(false);
            onChanged?.();
        } catch (error) {
            if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) {
                return;
            }

            setRowError(errorMessage(error));
        } finally {
            if (actionAbortRef.current === controller) {
                actionAbortRef.current = null;
            }

            if (mountedRef.current) {
                setTogglingId((current) => (current === server.id ? null : current));
            }
        }
    }

    async function handleConfirmRemove(server) {
        if (removingId === server.id) {
            return;
        }

        actionAbortRef.current?.abort();
        const controller = new AbortController();

        actionAbortRef.current = controller;
        setRemovingId(server.id);
        setRowError("");

        try {
            await api.removeMcpServer(machine.id, server.id, controller.signal);

            if (!mountedRef.current || controller.signal.aborted) {
                return;
            }

            setConfirmRemoveId((current) => (current === server.id ? null : current));
            await loadServers(false);
            onChanged?.();
        } catch (error) {
            if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) {
                return;
            }

            setRowError(errorMessage(error));
        } finally {
            if (actionAbortRef.current === controller) {
                actionAbortRef.current = null;
            }

            if (mountedRef.current) {
                setRemovingId((current) => (current === server.id ? null : current));
            }
        }
    }

    const effectiveWarning =
        (typeof serverWarning === "string" && serverWarning !== "" ? serverWarning : "") ||
        (typeof mcpWarning === "string" && mcpWarning !== "" ? mcpWarning : "") ||
        DEFAULT_MCP_OWNER_WARNING;
    const isEdit = formMode?.type === "edit";

    return html`<div class="rm-subview">
        <${SubviewHeader}
            pocket=${pocket}
            title=${`MCP servers — ${machine.name}`}
            onBack=${onBack}
        />
        <div class="rm-warn-box small" role="note">${effectiveWarning}</div>
        ${
            loading
                ? html`<${LoaderOrText} pocket=${pocket} label="Loading MCP servers" />`
                : loadError !== ""
                  ? html`<div class="rm-error-row">
                        <div class="error-box" role="alert">${loadError}</div>
                        <button
                            type="button"
                            class="button"
                            onClick=${() => void loadServers(true)}
                        >
                            Retry
                        </button>
                    </div>`
                  : html`<div class="rm-form">
                        <div class="rm-section-head">
                            <span class="small muted">${formatMcpServerCount(servers)}</span>
                            ${
                                formMode === null &&
                                html`<button
                                    type="button"
                                    class="button primary"
                                    onClick=${openAddForm}
                                >
                                    Add MCP server
                                </button>`
                            }
                        </div>
                        ${
                            formMode !== null &&
                            html`<div class="rm-card">
                                <div class="rm-card-title small">
                                    ${isEdit ? `Edit ${formMode.server.name}` : "Add MCP server"}
                                </div>
                                <form class="rm-form" onSubmit=${handleSubmit} novalidate>
                                    <label class="rm-field">
                                        <span class="small">Name</span>
                                        <input
                                            class="rm-input"
                                            type="text"
                                            maxlength="60"
                                            placeholder="Filesystem tools"
                                            value=${name}
                                            onInput=${(event) =>
                                                handleNameInput(event.currentTarget.value)}
                                        />
                                    </label>
                                    <label class="rm-field">
                                        <span class="small">Server id</span>
                                        <input
                                            class="rm-input mono"
                                            type="text"
                                            maxlength="32"
                                            autocapitalize="none"
                                            autocorrect="off"
                                            spellcheck=${false}
                                            disabled=${isEdit}
                                            placeholder="fs-tools"
                                            value=${id}
                                            onInput=${(event) => {
                                                setIdTouched(true);
                                                setId(event.currentTarget.value.toLowerCase());
                                            }}
                                        />
                                        <span class="small muted">${ID_HELP}</span>
                                    </label>
                                    <label class="rm-field">
                                        <span class="small">Command</span>
                                        <input
                                            class="rm-input mono"
                                            type="text"
                                            maxlength="512"
                                            autocapitalize="none"
                                            autocorrect="off"
                                            spellcheck=${false}
                                            placeholder="/usr/local/bin/my-mcp-server"
                                            value=${command}
                                            onInput=${(event) =>
                                                setCommand(event.currentTarget.value)}
                                        />
                                        <span class="small muted">${COMMAND_HELP}</span>
                                    </label>
                                    <label class="rm-field">
                                        <span class="small">Arguments (one per line)</span>
                                        <textarea
                                            class="rm-input rm-textarea mono"
                                            rows="4"
                                            autocapitalize="none"
                                            autocorrect="off"
                                            spellcheck=${false}
                                            placeholder="--port"
                                            value=${argsText}
                                            onInput=${(event) =>
                                                setArgsText(event.currentTarget.value)}
                                        />
                                        <span class="small muted">${ARGS_HELP}</span>
                                    </label>
                                    <div class="rm-switch-block">
                                        <div class="setting rm-setting-tight">
                                            <span class="small">Enabled</span>
                                            ${
                                                typeof pocket.Switch === "function"
                                                    ? html`<${pocket.Switch}
                                                          on=${enabled}
                                                          label="Enabled"
                                                          onChange=${(next) =>
                                                              setEnabled((prev) =>
                                                                  typeof next === "boolean"
                                                                      ? next
                                                                      : !prev,
                                                              )}
                                                      />`
                                                    : html`<button
                                                          type="button"
                                                          class="button"
                                                          role="switch"
                                                          aria-label="Enabled"
                                                          aria-checked=${enabled ? "true" : "false"}
                                                          onClick=${() => setEnabled(!enabled)}
                                                      >
                                                          ${enabled ? "On" : "Off"}
                                                      </button>`
                                            }
                                        </div>
                                    </div>
                                    ${
                                        formError !== "" &&
                                        html`<div class="error-box" role="alert">${formError}</div>`
                                    }
                                    <div class="rm-actions rm-end">
                                        <button
                                            type="button"
                                            class="button"
                                            disabled=${saving}
                                            onClick=${closeForm}
                                        >
                                            Cancel
                                        </button>
                                        <button
                                            type="submit"
                                            class="button primary"
                                            disabled=${saving}
                                        >
                                            ${
                                                saving
                                                    ? isEdit
                                                        ? "Saving…"
                                                        : "Adding…"
                                                    : isEdit
                                                      ? "Save changes"
                                                      : "Add MCP server"
                                            }
                                        </button>
                                    </div>
                                </form>
                            </div>`
                        }
                        ${
                            rowError !== "" &&
                            html`<div class="error-box" role="alert">${rowError}</div>`
                        }
                        ${
                            servers.length === 0
                                ? html`<p class="muted small">${EMPTY_TEXT}</p>`
                                : html`<ul class="rm-list">
                                      ${servers.map((server) => {
                                          const isEnabled = server.enabled !== false;
                                          const toggling = togglingId === server.id;
                                          const removing = removingId === server.id;
                                          const busy = toggling || removing;
                                          const confirmingRemove = confirmRemoveId === server.id;
                                          const argsList = Array.isArray(server.args)
                                              ? server.args
                                              : [];
                                          const argsLines = formatMcpArgsLines(argsList);

                                          return html`<li
                                              key=${server.id}
                                              class="rm-item rm-ssh-item setting"
                                          >
                                              <div class="rm-info">
                                                  <div class="rm-title-row">
                                                      <span class="rm-name">${server.name}</span>
                                                      <span class="small muted mono rm-wrap">
                                                          ${server.id}
                                                      </span>
                                                      <span
                                                          class=${
                                                              isEnabled
                                                                  ? "small rm-status-ok"
                                                                  : "small muted"
                                                          }
                                                      >
                                                          ${isEnabled ? "Enabled" : "Disabled"}
                                                      </span>
                                                  </div>
                                                  <div class="small mono rm-wrap">
                                                      ${server.command}
                                                  </div>
                                                  ${
                                                      argsList.length > 0 &&
                                                      html`<pre class="rm-code mono">
${argsLines}</pre>`
                                                  }
                                              </div>
                                              <div class="rm-actions">
                                                  <button
                                                      type="button"
                                                      class="button"
                                                      disabled=${busy}
                                                      onClick=${() => openEditForm(server)}
                                                  >
                                                      Edit
                                                  </button>
                                                  <button
                                                      type="button"
                                                      class="button"
                                                      disabled=${busy}
                                                      onClick=${() =>
                                                          void handleToggleEnabled(server)}
                                                  >
                                                      ${
                                                          toggling
                                                              ? "Updating…"
                                                              : isEnabled
                                                                ? "Turn off"
                                                                : "Turn on"
                                                      }
                                                  </button>
                                                  <button
                                                      type="button"
                                                      class="button danger"
                                                      disabled=${busy}
                                                      onClick=${() => {
                                                          setFormMode(null);
                                                          setFormError("");
                                                          setRowError("");
                                                          setConfirmRemoveId(server.id);
                                                      }}
                                                  >
                                                      Remove
                                                  </button>
                                              </div>
                                              ${
                                                  confirmingRemove &&
                                                  html`<div class="rm-card">
                                                      <p class="small rm-wrap">
                                                          ${`Remove "${server.name}" (${server.id})? ${REMOVE_ACTIVE_WARNING}`}
                                                      </p>
                                                      <div class="rm-actions rm-end">
                                                          <button
                                                              type="button"
                                                              class="button"
                                                              disabled=${removing}
                                                              onClick=${() => {
                                                                  setConfirmRemoveId(null);
                                                                  setRowError("");
                                                              }}
                                                          >
                                                              Cancel
                                                          </button>
                                                          <button
                                                              type="button"
                                                              class="button danger"
                                                              disabled=${removing}
                                                              onClick=${() =>
                                                                  void handleConfirmRemove(server)}
                                                          >
                                                              ${
                                                                  removing
                                                                      ? "Removing…"
                                                                      : "Confirm remove"
                                                              }
                                                          </button>
                                                      </div>
                                                  </div>`
                                              }
                                          </li>`;
                                      })}
                                  </ul>`
                        }
                    </div>`
        }
    </div>`;
}
