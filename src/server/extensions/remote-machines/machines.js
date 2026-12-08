// "SSH machines" section of the Machines sheet: list, ssh -V status, jump notice, and subviews.
// Loads only while mounted and reloads on the module's `changed` event.
import {
    createMachinesApi,
    errorMessage,
    formatEndpoint,
    formatSessionCount,
    isAbortError,
    jumpRouteLabel,
    machineStatus,
} from "./api.js";
import { DetachedJobsView, formatDetachedJobCount } from "./detached-jobs-view.js";
import { LoopbackPreviewView } from "./loopback-preview-view.js";
import { formatMcpServerCount, McpServersView } from "./mcp-view.js";
import { TerminalView } from "./terminal-view.js";
import {
    ActivityView,
    FolderPickerView,
    HostKeyView,
    MachineFormView,
    machineTestSignature,
    RemoveMachineView,
    TestConnectionView,
} from "./views.js";

function machineTestContextKey(machine, byId, ssh, jump, pocket) {
    if (!machine) {
        return "none";
    }

    const routeIds =
        Array.isArray(machine.route) && machine.route.length > 0 ? machine.route : [machine.id];
    const hops = routeIds.map((hopId) => {
        const hop = hopId === machine.id ? machine : byId.get(hopId);

        return hop ? machineTestSignature(hop) : `missing:${hopId}`;
    });

    return JSON.stringify({
        hops,
        sshState: ssh?.state ?? null,
        jumpAllowed: jump?.allowed !== false,
        userId: pocket?.user?.id ?? null,
        userRole: pocket?.user?.role ?? null,
    });
}

const INTRO_TEXT =
    "A session on a machine runs Pi's tools there; the agent, your sign-ins, and your keys stay on this server; only you can steer such a session.";

function moreElementSuffix(machineId) {
    return String(machineId).replace(
        /[^A-Za-z0-9_-]/g,
        (ch) => `_${ch.codePointAt(0).toString(16)}_`,
    );
}

function SshVersionBanner({ pocket, ssh }) {
    const { html } = pocket;

    if (!ssh || typeof ssh !== "object") {
        return null;
    }

    const state = ssh.state;
    const versionText =
        typeof ssh.version === "string" && ssh.version !== ""
            ? ssh.version
            : state === "missing"
              ? "ssh not found"
              : "ssh version unknown";
    const advice = typeof ssh.advice === "string" ? ssh.advice : "";

    if (state === "missing" || state === "unsupported") {
        return html`<div class="error-box rm-ssh-banner">
            <div>
                <strong>${state === "missing" ? "SSH missing:" : "Unsupported SSH:"}</strong> ${" "}
                <span class="mono rm-wrap">${versionText}</span>
            </div>
            ${advice !== "" && html`<div class="small">${advice}</div>`}
        </div>`;
    }

    if (state === "old") {
        return html`<div class="rm-warn-box rm-ssh-banner">
            <div>
                <strong>Warning (old SSH):</strong> ${" "}
                <span class="mono rm-wrap">${versionText}</span>
            </div>
            ${advice !== "" && html`<div class="small">${advice}</div>`}
        </div>`;
    }

    return html`<div class="small muted rm-ssh-line">
        <span class="mono rm-wrap">${versionText}</span>
        ${advice !== "" && html`<span> · ${advice}</span>`}
    </div>`;
}

/** First section of the Machines sheet: manages SSH remote machines. */
export function SshMachinesSection({ pocket, closeSheet, onSubviewChange }) {
    const { html, useEffect, useMemo, useRef, useState } = pocket;
    const api = useMemo(() => createMachinesApi(pocket), [pocket]);

    const [loading, setLoading] = useState(true);
    const [errorText, setErrorText] = useState("");
    const [machines, setMachines] = useState([]);
    const [ssh, setSsh] = useState(null);
    const [jump, setJump] = useState({ allowed: true });
    const [problems, setProblems] = useState([]);
    const [mcpWarning, setMcpWarning] = useState("");
    const [view, setViewState] = useState(null);
    const [expandedActionsId, setExpandedActionsId] = useState(null);
    const [togglingId, setTogglingId] = useState(null);
    const [rowError, setRowError] = useState("");

    const listAbortRef = useRef(null);
    const mountedRef = useRef(true);
    const viewRef = useRef(null);

    viewRef.current = view;

    function setView(next) {
        if (next !== null) {
            setExpandedActionsId(null);
        }

        setViewState(next);
        onSubviewChange?.(next !== null);
    }

    // Phone back gesture / browser Back closes an open subview before closing the Machines sheet (U6).
    if (typeof pocket.useBack === "function") {
        pocket.useBack(view !== null, () => setView(null));
    }

    useEffect(() => {
        return () => onSubviewChange?.(false);
    }, []);

    function loadMachines() {
        listAbortRef.current?.abort();
        const controller = new AbortController();

        listAbortRef.current = controller;
        setErrorText("");

        return api.listMachines(controller.signal).then(
            (answer) => {
                if (!mountedRef.current || controller.signal.aborted) {
                    return;
                }

                setMachines(Array.isArray(answer?.machines) ? answer.machines : []);
                setSsh(answer?.ssh ?? null);
                setJump(
                    answer?.jump && typeof answer.jump === "object"
                        ? answer.jump
                        : { allowed: true },
                );
                setProblems(Array.isArray(answer?.problems) ? answer.problems : []);
                setMcpWarning(typeof answer?.mcpWarning === "string" ? answer.mcpWarning : "");
                setLoading(false);
            },
            (error) => {
                if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) {
                    return;
                }

                setErrorText(errorMessage(error));
                setLoading(false);
            },
        );
    }

    useEffect(() => {
        mountedRef.current = true;
        void loadMachines();

        const stopChanged =
            typeof pocket.on === "function"
                ? pocket.on("changed", () => void loadMachines())
                : null;

        return () => {
            mountedRef.current = false;
            listAbortRef.current?.abort();
            stopChanged?.();
        };
    }, []);

    // Close an open inline form/subview on Escape before the outer sheet closes.
    useEffect(() => {
        if (typeof window === "undefined") {
            return undefined;
        }

        const onKeyDown = (event) => {
            if (
                viewRef.current !== null &&
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229
            ) {
                event.preventDefault();
                event.stopPropagation();
                setView(null);
            }
        };

        window.addEventListener("keydown", onKeyDown, true);

        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, []);

    const byId = useMemo(() => new Map(machines.map((entry) => [entry.id, entry])), [machines]);
    const sshUnsupported = ssh?.state === "unsupported" || ssh?.state === "missing";
    const jumpAllowed = jump?.allowed !== false;

    useEffect(() => {
        if (
            view?.type !== "test" &&
            view?.type !== "preview" &&
            view?.type !== "terminal" &&
            view?.type !== "jobs"
        ) {
            return;
        }

        if (errorText !== "" || (!loading && !byId.has(view.machineId))) {
            setView(null);
        }
    }, [view, loading, byId, errorText]);

    useEffect(() => {
        if (expandedActionsId !== null && !byId.has(expandedActionsId)) {
            setExpandedActionsId(null);
        }
    }, [expandedActionsId, byId]);

    function handleMoreEscape(event, machineId, moreToggleId) {
        if (
            expandedActionsId !== machineId ||
            event.key !== "Escape" ||
            event.isComposing ||
            event.keyCode === 229
        ) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        setExpandedActionsId(null);

        const toggle =
            event.currentTarget?.closest?.(".rm-ssh-item")?.querySelector?.(".rm-more-toggle") ??
            (typeof document !== "undefined" ? document.getElementById(moreToggleId) : null);

        toggle?.focus();
    }

    async function handleToggleEnabled(machine) {
        if (togglingId === machine.id) {
            return;
        }

        setTogglingId(machine.id);
        setRowError("");

        try {
            await api.setEnabled(machine.id, !machine.enabled);
            await loadMachines();
        } catch (error) {
            setRowError(errorMessage(error));
        } finally {
            setTogglingId((current) => (current === machine.id ? null : current));
        }
    }

    if (view !== null) {
        const activeMachine =
            view.machineId !== undefined
                ? (byId.get(view.machineId) ?? view.machineSnapshot ?? null)
                : null;

        if (view.type === "add" || view.type === "edit") {
            return html`<section class="rm-section">
                <${MachineFormView}
                    pocket=${pocket}
                    api=${api}
                    machine=${view.type === "edit" ? activeMachine : null}
                    machines=${machines}
                    jumpAllowed=${jumpAllowed}
                    onSaved=${() => {
                        setView(null);
                        void loadMachines();
                    }}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }

        if (view.type === "key" && activeMachine !== null) {
            return html`<section class="rm-section">
                <${HostKeyView}
                    pocket=${pocket}
                    api=${api}
                    machine=${activeMachine}
                    byId=${byId}
                    onSelectMachineKey=${(hopId) => setView({ type: "key", machineId: hopId })}
                    onDone=${(opts) => {
                        void loadMachines();

                        if (!opts?.keepOpenForScan) {
                            setView(null);
                        }
                    }}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }

        if (view.type === "test") {
            const testMachine = loading
                ? (byId.get(view.machineId) ?? view.machineSnapshot ?? null)
                : (byId.get(view.machineId) ?? null);

            if (testMachine !== null && errorText === "") {
                return html`<section class="rm-section">
                    <${TestConnectionView}
                        pocket=${pocket}
                        api=${api}
                        machine=${testMachine}
                        contextKey=${machineTestContextKey(testMachine, byId, ssh, jump, pocket)}
                        canRetry=${
                            !sshUnsupported && testMachine.enabled && testMachine.key !== "changed"
                        }
                        onOpenKey=${() => setView({ type: "key", machineId: testMachine.id })}
                        onTested=${() => void loadMachines()}
                        onBack=${() => setView(null)}
                    />
                </section>`;
            }
        }

        if (view.type === "preview") {
            const previewMachine = loading
                ? (byId.get(view.machineId) ?? view.machineSnapshot ?? null)
                : (byId.get(view.machineId) ?? null);

            if (previewMachine !== null && errorText === "") {
                return html`<section class="rm-section">
                    <${LoopbackPreviewView}
                        pocket=${pocket}
                        api=${api}
                        machine=${previewMachine}
                        contextKey=${machineTestContextKey(previewMachine, byId, ssh, jump, pocket)}
                        canPreview=${
                            !sshUnsupported &&
                            previewMachine.enabled &&
                            previewMachine.key === "accepted" &&
                            !previewMachine.unavailable
                        }
                        onBack=${() => setView(null)}
                    />
                </section>`;
            }
        }

        if (view.type === "terminal") {
            const terminalMachine = loading
                ? (byId.get(view.machineId) ?? view.machineSnapshot ?? null)
                : (byId.get(view.machineId) ?? null);

            if (terminalMachine !== null && errorText === "") {
                return html`<section class="rm-section">
                    <${TerminalView}
                        pocket=${pocket}
                        api=${api}
                        machine=${terminalMachine}
                        contextKey=${machineTestContextKey(
                            terminalMachine,
                            byId,
                            ssh,
                            jump,
                            pocket,
                        )}
                        canOpen=${
                            !sshUnsupported &&
                            terminalMachine.enabled &&
                            terminalMachine.key === "accepted" &&
                            !terminalMachine.unavailable
                        }
                        onBack=${() => setView(null)}
                    />
                </section>`;
            }
        }

        if (view.type === "jobs") {
            const jobsMachine = loading
                ? (byId.get(view.machineId) ?? view.machineSnapshot ?? null)
                : (byId.get(view.machineId) ?? null);

            if (jobsMachine !== null && errorText === "") {
                return html`<section class="rm-section">
                    <${DetachedJobsView}
                        pocket=${pocket}
                        api=${api}
                        machine=${jobsMachine}
                        contextKey=${machineTestContextKey(jobsMachine, byId, ssh, jump, pocket)}
                        onBack=${() => setView(null)}
                    />
                </section>`;
            }
        }

        if (view.type === "folders" && activeMachine !== null) {
            return html`<section class="rm-section">
                <${FolderPickerView}
                    pocket=${pocket}
                    api=${api}
                    machine=${activeMachine}
                    closeSheet=${closeSheet}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }

        if (view.type === "remove" && activeMachine !== null) {
            return html`<section class="rm-section">
                <${RemoveMachineView}
                    pocket=${pocket}
                    api=${api}
                    machine=${activeMachine}
                    onRemoved=${() => void loadMachines()}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }

        if (view.type === "activity" && activeMachine !== null) {
            return html`<section class="rm-section">
                <${ActivityView}
                    pocket=${pocket}
                    api=${api}
                    machine=${activeMachine}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }

        if (view.type === "mcp" && activeMachine !== null) {
            return html`<section class="rm-section">
                <${McpServersView}
                    pocket=${pocket}
                    api=${api}
                    machine=${activeMachine}
                    mcpWarning=${mcpWarning}
                    onChanged=${() => void loadMachines()}
                    onBack=${() => setView(null)}
                />
            </section>`;
        }
    }

    return html`<section class="rm-section">
        <div class="rm-section-head">
            <h3 class="rm-heading">SSH machines</h3>
            ${
                !loading &&
                !sshUnsupported &&
                html`<button
                    type="button"
                    class="button primary"
                    onClick=${() => setView({ type: "add" })}
                >
                    Add machine
                </button>`
            }
        </div>
        <p class="muted small">${INTRO_TEXT}</p>
        <${SshVersionBanner} pocket=${pocket} ssh=${ssh} />
        ${
            !jumpAllowed &&
            typeof jump?.reason === "string" &&
            jump.reason !== "" &&
            html`<div class="rm-warn-box small">${jump.reason}</div>`
        }
        ${
            problems.length > 0 &&
            html`<div class="error-box">
                ${problems.map((problem, index) => html`<div key=${index}>${problem}</div>`)}
            </div>`
        }
        ${
            loading
                ? typeof pocket.Loader === "function"
                    ? html`<${pocket.Loader} label="Loading SSH machines" />`
                    : html`<p class="muted">Loading…</p>`
                : errorText !== ""
                  ? html`<div class="rm-error-row">
                        <div class="error-box">${errorText}</div>
                        <button type="button" class="button" onClick=${() => void loadMachines()}>
                            Retry
                        </button>
                    </div>`
                  : machines.length === 0
                    ? html`<p class="muted small">No SSH machines added yet.</p>`
                    : html`<ul class="rm-list">
                          ${machines.map((machine) => {
                              const status = machineStatus(machine);
                              const routeText = jumpRouteLabel(machine, byId);
                              const canStart =
                                  !sshUnsupported &&
                                  machine.enabled &&
                                  machine.key === "accepted" &&
                                  !machine.unavailable;
                              const canCheckKey =
                                  !sshUnsupported && machine.enabled && machine.key === "none";
                              const keyChanged = machine.key === "changed";
                              const toggling = togglingId === machine.id;
                              const moreOpen = expandedActionsId === machine.id;
                              const moreSuffix = moreElementSuffix(machine.id);
                              const moreId = `rm-more-${moreSuffix}`;
                              const moreToggleId = `rm-more-toggle-${moreSuffix}`;
                              const statusClass =
                                  status.tone === "error"
                                      ? "small rm-err"
                                      : status.tone === "warn"
                                        ? "small rm-warn"
                                        : status.tone === "ok"
                                          ? "small rm-status-ok"
                                          : "small muted";

                              return html`<li key=${machine.id} class="rm-item rm-ssh-item setting">
                                  <div class="rm-info">
                                      <div class="rm-title-row">
                                          <span class="rm-name">${machine.name}</span>
                                          <span class="small muted">
                                              ${formatSessionCount(machine.sessions)}
                                          </span>
                                          ${
                                              Array.isArray(machine.mcpServers) &&
                                              machine.mcpServers.length > 0 &&
                                              html`<span class="small muted">
                                                  ${formatMcpServerCount(machine.mcpServers)}
                                              </span>`
                                          }
                                          ${
                                              Array.isArray(machine.detachedJobs) &&
                                              machine.detachedJobs.length > 0 &&
                                              html`<span class="small muted">
                                                  ${formatDetachedJobCount(machine.detachedJobs)}
                                              </span>`
                                          }
                                      </div>
                                      <div class="rm-url mono muted small">
                                          ${formatEndpoint(machine)}
                                      </div>
                                      ${
                                          routeText !== "" &&
                                          html`<div class="small muted rm-wrap">${routeText}</div>`
                                      }
                                      <div class=${statusClass}>${status.label}</div>
                                      ${
                                          machine.ca === true &&
                                          html`<div class="small muted rm-wrap">
                                              <span>Trusted through a certificate authority</span>
                                              ${
                                                  Array.isArray(machine.fingerprints) &&
                                                  machine.fingerprints.length > 0 &&
                                                  html`<span> · </span>
                                                      <span class="mono rm-wrap">
                                                          ${machine.fingerprints
                                                              .map((fp) => fp.sha256)
                                                              .filter(Boolean)
                                                              .join(", ")}
                                                      </span>`
                                              }
                                          </div>`
                                      }
                                  </div>
                                  <div class="rm-actions">
                                      ${
                                          canStart &&
                                          html`<button
                                              type="button"
                                              class="button primary"
                                              onClick=${() =>
                                                  setView({
                                                      type: "folders",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Start a session
                                          </button>`
                                      }
                                      ${
                                          canCheckKey &&
                                          html`<button
                                              type="button"
                                              class="button primary"
                                              onClick=${() =>
                                                  setView({
                                                      type: "key",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Check host key
                                          </button>`
                                      }
                                      ${
                                          keyChanged &&
                                          html`<button
                                              type="button"
                                              class="button danger"
                                              onClick=${() =>
                                                  setView({
                                                      type: "key",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Forget the old key
                                          </button>`
                                      }
                                      ${
                                          !machine.enabled &&
                                          html`<button
                                              type="button"
                                              class="button"
                                              disabled=${toggling}
                                              onClick=${() => void handleToggleEnabled(machine)}
                                          >
                                              ${toggling ? "Updating…" : "Turn on"}
                                          </button>`
                                      }
                                      ${
                                          !sshUnsupported &&
                                          machine.enabled &&
                                          !keyChanged &&
                                          html`<button
                                              type="button"
                                              class="button"
                                              onClick=${() =>
                                                  setView({
                                                      type: "test",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Test
                                          </button>`
                                      }
                                      <button
                                          type="button"
                                          class="button"
                                          onClick=${() =>
                                              setView({
                                                  type: "mcp",
                                                  machineId: machine.id,
                                                  machineSnapshot: machine,
                                              })}
                                      >
                                          MCP servers
                                      </button>
                                      <button
                                          type="button"
                                          class="button"
                                          onClick=${() =>
                                              setView({
                                                  type: "activity",
                                                  machineId: machine.id,
                                                  machineSnapshot: machine,
                                              })}
                                      >
                                          Activity
                                      </button>
                                      <button
                                          type="button"
                                          id=${moreToggleId}
                                          class="button rm-more-toggle"
                                          data-machine-more=${machine.id}
                                          aria-expanded=${moreOpen ? "true" : "false"}
                                          aria-controls=${moreId}
                                          onClick=${() =>
                                              setExpandedActionsId((current) =>
                                                  current === machine.id ? null : machine.id,
                                              )}
                                          onKeyDown=${(event) =>
                                              handleMoreEscape(event, machine.id, moreToggleId)}
                                      >
                                          More
                                      </button>
                                  </div>
                                  ${
                                      moreOpen &&
                                      html`<div
                                          id=${moreId}
                                          class="rm-actions rm-more-actions"
                                          onKeyDown=${(event) =>
                                              handleMoreEscape(event, machine.id, moreToggleId)}
                                      >
                                          ${
                                              canStart &&
                                              html`<button
                                                  type="button"
                                                  class="button"
                                                  onClick=${() =>
                                                      setView({
                                                          type: "preview",
                                                          machineId: machine.id,
                                                          machineSnapshot: machine,
                                                      })}
                                              >
                                                  Preview port
                                              </button>`
                                          }
                                          ${
                                              canStart &&
                                              html`<button
                                                  type="button"
                                                  class="button"
                                                  onClick=${() =>
                                                      setView({
                                                          type: "terminal",
                                                          machineId: machine.id,
                                                          machineSnapshot: machine,
                                                      })}
                                              >
                                                  Terminal
                                              </button>`
                                          }
                                          ${
                                              canStart &&
                                              html`<button
                                                  type="button"
                                                  class="button"
                                                  onClick=${() =>
                                                      setView({
                                                          type: "jobs",
                                                          machineId: machine.id,
                                                          machineSnapshot: machine,
                                                      })}
                                              >
                                                  Jobs
                                              </button>`
                                          }
                                          ${
                                              machine.enabled &&
                                              html`<button
                                                  type="button"
                                                  class="button"
                                                  disabled=${toggling}
                                                  onClick=${() => void handleToggleEnabled(machine)}
                                              >
                                                  ${toggling ? "Updating…" : "Turn off"}
                                              </button>`
                                          }
                                          <button
                                              type="button"
                                              class="button"
                                              onClick=${() =>
                                                  setView({
                                                      type: "edit",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Edit
                                          </button>
                                          <button
                                              type="button"
                                              class="button"
                                              onClick=${() =>
                                                  setView({
                                                      type: "remove",
                                                      machineId: machine.id,
                                                      machineSnapshot: machine,
                                                  })}
                                          >
                                              Remove
                                          </button>
                                      </div>`
                                  }
                              </li>`;
                          })}
                      </ul>`
        }
        ${rowError !== "" && html`<div class="error-box">${rowError}</div>`}
    </section>`;
}
