// Subviews of the SSH machines section: Add/Edit form, Host-key review & forget, Test connection,
// Folder picker (Start a session), Remove + authorized_keys notice, and Activity + logs.
// Every remote value renders strictly as plain text (security rule 24).
import {
    copyToClipboard,
    errorMessage,
    formatFullTimestamp,
    formatPlatform,
    formatTimestamp,
    isAbortError,
    suggestMachineId,
    testFailureHeading,
    unacceptedJumpHop,
} from "./api.js";
import { TailscaleCheckCard } from "./tailscale-card.js";

const USER_CONFIG_WARNING =
    "This file can run programs on the server; local sessions can edit it; hops it defines are checked against its own known_hosts.";
const IDENTITY_HELP =
    "Absolute path on this server. Pi Pocket never reads this key file; an SSH agent or certificate works too.";
const FINGERPRINT_PROOF_NOTE =
    "A fingerprint shown here is not proof by itself. Compare it with the fingerprint printed on the machine before accepting.";
const CHANGED_KEY_WARNING =
    "A changed host key can mean an attack (someone intercepting the connection) or a reinstalled machine.";
const KEY_DIFFERS_WARNING =
    "This machine already has an accepted key that differs from the scanned key. Forget the old key before accepting a new one.";
const REMOVE_WARNING =
    "Connections to this machine will close, running commands will stop, its host key will be forgotten, and its sessions will stay read-only.";
const NO_PUBKEY_NOTE =
    "No matching .pub file was found on this server. If you added a public key to ~/.ssh/authorized_keys on the remote machine, remove it there.";
const REVOKE_PUBKEY_NOTE =
    "Remove this line from ~/.ssh/authorized_keys on the remote machine to revoke access for this key:";

export function LoaderOrText({ pocket, label }) {
    const { html } = pocket;

    return typeof pocket.Loader === "function"
        ? html`<${pocket.Loader} label=${label} />`
        : html`<p class="muted small">${label}…</p>`;
}

export function SubviewHeader({ pocket, title, onBack }) {
    const { html } = pocket;

    return html`<div class="rm-sub-head">
        <button type="button" class="button" onClick=${onBack}>Back</button>
        <h4 class="rm-subheading">${title}</h4>
    </div>`;
}

/** Add or edit an SSH machine (inline inside the sheet), with optional SSH config import. */
export function MachineFormView({ pocket, api, machine, machines, jumpAllowed, onSaved, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;
    const isEdit = machine !== null && machine !== undefined;

    const [name, setName] = useState(isEdit ? String(machine.name ?? "") : "");
    const [id, setId] = useState(isEdit ? String(machine.id ?? "") : "");
    const [idTouched, setIdTouched] = useState(isEdit);
    const [mode, setMode] = useState(
        isEdit && machine.mode === "user-config" && jumpAllowed ? "user-config" : "managed",
    );
    const [host, setHost] = useState(isEdit ? String(machine.host ?? "") : "");
    const [user, setUser] = useState(isEdit ? String(machine.user ?? "") : "");
    const [port, setPort] = useState(
        isEdit && typeof machine.port === "number" ? String(machine.port) : "",
    );
    const [identityFile, setIdentityFile] = useState(
        isEdit ? String(machine.identityFile ?? "") : "",
    );
    const [proxyJump, setProxyJump] = useState(isEdit ? String(machine.proxyJump ?? "") : "");

    const [importAliasText, setImportAliasText] = useState("");
    const [importing, setImporting] = useState(false);
    const [importNote, setImportNote] = useState("");
    const [importError, setImportError] = useState("");
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState("");

    const importAbortRef = useRef(null);
    const saveAbortRef = useRef(null);

    useEffect(() => {
        return () => {
            importAbortRef.current?.abort();
            saveAbortRef.current?.abort();
        };
    }, []);

    const jumpChoices = machines.filter(
        (other) => other.mode === "managed" && (!isEdit || other.id !== machine.id),
    );
    const useUserConfig = jumpAllowed && mode === "user-config";

    function handleNameInput(value) {
        setName(value);

        if (!isEdit && !idTouched) {
            setId(suggestMachineId(value));
        }
    }

    async function handleImport() {
        const alias = importAliasText.trim();

        if (alias === "" || importing) {
            return;
        }

        importAbortRef.current?.abort();
        const controller = new AbortController();

        importAbortRef.current = controller;
        setImporting(true);
        setImportError("");
        setImportNote("");

        try {
            const answer = await api.importAlias(alias, controller.signal);

            if (controller.signal.aborted) {
                return;
            }

            if (answer.needsUserConfig) {
                if (jumpAllowed) {
                    setMode("user-config");
                    setHost(alias);
                    setImportNote(
                        "This alias uses ProxyCommand or custom SSH rules and needs 'Use my SSH config' mode. Nothing has been saved yet.",
                    );
                } else {
                    setImportNote(
                        "This alias needs 'Use my SSH config' mode, which is not available for this data folder.",
                    );
                }
            } else {
                setMode("managed");
                setHost(typeof answer.host === "string" ? answer.host : alias);
                setUser(typeof answer.user === "string" ? answer.user : "");
                setPort(typeof answer.port === "number" ? String(answer.port) : "");
                setIdentityFile(typeof answer.identityFile === "string" ? answer.identityFile : "");

                if (typeof answer.proxyJump === "string" && answer.proxyJump !== "") {
                    const matched = jumpChoices.find(
                        (other) => other.id === answer.proxyJump || other.host === answer.proxyJump,
                    );

                    if (matched) {
                        setProxyJump(matched.id);
                    } else {
                        setImportNote(
                            `Imported fields from ${alias}. Its ProxyJump (${answer.proxyJump}) must be added as a machine first, or switch to 'Use my SSH config'. Nothing has been saved yet.`,
                        );
                    }
                } else {
                    setImportNote(`Filled fields from ${alias}. Nothing has been saved yet.`);
                }
            }

            if (!isEdit && name.trim() === "") {
                setName(alias);

                if (!idTouched) {
                    setId(suggestMachineId(alias));
                }
            }
        } catch (error) {
            if (!isAbortError(error)) {
                setImportError(errorMessage(error));
            }
        } finally {
            if (importAbortRef.current === controller) {
                importAbortRef.current = null;
                setImporting(false);
            }
        }
    }

    async function handleSubmit(event) {
        event.preventDefault();

        if (saving) {
            return;
        }

        const trimmedHost = host.trim();
        const trimmedName = name.trim();
        const trimmedId = id.trim();
        const trimmedUser = user.trim();
        const trimmedPort = port.trim();
        const trimmedKey = identityFile.trim();
        const trimmedJump = proxyJump.trim();

        let parsedPort;

        if (!useUserConfig && trimmedPort !== "") {
            const num = Number(trimmedPort);

            if (!Number.isInteger(num) || num < 1 || num > 65535) {
                setFormError("Port must be a whole number between 1 and 65535.");

                return;
            }

            parsedPort = num;
        }

        saveAbortRef.current?.abort();
        const controller = new AbortController();

        saveAbortRef.current = controller;
        setSaving(true);
        setFormError("");

        try {
            if (isEdit) {
                const patch = {
                    name: trimmedName,
                    mode: useUserConfig ? "user-config" : "managed",
                    host: trimmedHost,
                    user: useUserConfig || trimmedUser === "" ? null : trimmedUser,
                    port: useUserConfig || parsedPort === undefined ? null : parsedPort,
                    identityFile: useUserConfig || trimmedKey === "" ? null : trimmedKey,
                    proxyJump:
                        useUserConfig || !jumpAllowed || trimmedJump === "" ? null : trimmedJump,
                };
                const updated = await api.updateMachine(machine.id, patch, controller.signal);

                if (!controller.signal.aborted) {
                    onSaved(updated);
                }
            } else {
                const body = {
                    id: trimmedId,
                    name: trimmedName,
                    mode: useUserConfig ? "user-config" : "managed",
                    host: trimmedHost,
                };

                if (!useUserConfig) {
                    if (trimmedUser !== "") {
                        body.user = trimmedUser;
                    }

                    if (parsedPort !== undefined) {
                        body.port = parsedPort;
                    }

                    if (trimmedKey !== "") {
                        body.identityFile = trimmedKey;
                    }

                    if (jumpAllowed && trimmedJump !== "") {
                        body.proxyJump = trimmedJump;
                    }
                }

                const created = await api.addMachine(body, controller.signal);

                if (!controller.signal.aborted) {
                    onSaved(created);
                }
            }
        } catch (error) {
            if (!isAbortError(error)) {
                setFormError(errorMessage(error));
            }
        } finally {
            if (saveAbortRef.current === controller) {
                saveAbortRef.current = null;
                setSaving(false);
            }
        }
    }

    const previewId = id.trim() !== "" ? id.trim() : "<id>";

    return html`<div class="rm-subview">
        <${SubviewHeader}
            pocket=${pocket}
            title=${isEdit ? `Edit ${machine.name}` : "Add SSH machine"}
            onBack=${onBack}
        />
        ${
            !isEdit &&
            html`<div class="rm-card">
                <div class="rm-card-title small">Import from my SSH config</div>
                <div class="rm-inline-row">
                    <label class="rm-field rm-grow">
                        <span class="small muted">SSH config alias</span>
                        <input
                            class="rm-input mono"
                            type="text"
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck=${false}
                            placeholder="dev-box"
                            value=${importAliasText}
                            onInput=${(event) => setImportAliasText(event.currentTarget.value)}
                        />
                    </label>
                    ${
                        importing
                            ? html`<button
                                  type="button"
                                  class="button"
                                  onClick=${() => importAbortRef.current?.abort()}
                              >
                                  Cancel
                              </button>`
                            : html`<button
                                  type="button"
                                  class="button"
                                  disabled=${importAliasText.trim() === ""}
                                  onClick=${() => void handleImport()}
                              >
                                  Import
                              </button>`
                    }
                </div>
                ${importNote !== "" && html`<p class="small muted">${importNote}</p>`}
                ${importError !== "" && html`<div class="error-box">${importError}</div>`}
            </div>`
        }
        <form class="rm-form" onSubmit=${handleSubmit} novalidate>
            <label class="rm-field">
                <span class="small">Name</span>
                <input
                    class="rm-input"
                    type="text"
                    maxlength="60"
                    placeholder="Dev workstation"
                    value=${name}
                    onInput=${(event) => handleNameInput(event.currentTarget.value)}
                />
            </label>
            <label class="rm-field">
                <span class="small">Machine id</span>
                <input
                    class="rm-input mono"
                    type="text"
                    maxlength="32"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck=${false}
                    disabled=${isEdit}
                    placeholder="dev-box"
                    value=${id}
                    onInput=${(event) => {
                        setIdTouched(true);
                        setId(event.currentTarget.value.toLowerCase());
                    }}
                />
                <span class="small muted mono">Address: ssh://${previewId}/…</span>
            </label>
            ${
                jumpAllowed &&
                html`<div class="rm-switch-block">
                    <div class="setting rm-setting-tight">
                        <span class="small">Use my SSH config</span>
                        ${
                            typeof pocket.Switch === "function"
                                ? html`<${pocket.Switch}
                                      on=${useUserConfig}
                                      label="Use my SSH config"
                                      onChange=${(next) =>
                                          setMode(next ? "user-config" : "managed")}
                                  />`
                                : html`<button
                                      type="button"
                                      class="button"
                                      role="switch"
                                      aria-checked=${useUserConfig ? "true" : "false"}
                                      onClick=${() =>
                                          setMode(useUserConfig ? "managed" : "user-config")}
                                  >
                                      ${useUserConfig ? "On" : "Off"}
                                  </button>`
                        }
                    </div>
                    <p class=${useUserConfig ? "small rm-warn" : "small muted"}>
                        ${USER_CONFIG_WARNING}
                    </p>
                </div>`
            }
            <label class="rm-field">
                <span class="small">${useUserConfig ? "SSH config alias" : "Host"}</span>
                <input
                    class="rm-input mono"
                    type="text"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck=${false}
                    placeholder=${useUserConfig ? "my-alias" : "box.example or 100.64.0.10"}
                    value=${host}
                    onInput=${(event) => setHost(event.currentTarget.value)}
                />
            </label>
            ${
                !useUserConfig &&
                html`<div class="rm-form">
                    <div class="rm-two-col">
                        <label class="rm-field rm-grow">
                            <span class="small">User (optional)</span>
                            <input
                                class="rm-input mono"
                                type="text"
                                autocapitalize="none"
                                autocorrect="off"
                                spellcheck=${false}
                                placeholder="alice"
                                value=${user}
                                onInput=${(event) => setUser(event.currentTarget.value)}
                            />
                        </label>
                        <label class="rm-field rm-port-field">
                            <span class="small">Port (optional)</span>
                            <input
                                class="rm-input mono"
                                type="text"
                                inputmode="numeric"
                                placeholder="22"
                                value=${port}
                                onInput=${(event) => setPort(event.currentTarget.value)}
                            />
                        </label>
                    </div>
                    <label class="rm-field">
                        <span class="small">Identity file (optional)</span>
                        <input
                            class="rm-input mono"
                            type="text"
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck=${false}
                            placeholder="/home/alice/.ssh/id_ed25519"
                            value=${identityFile}
                            onInput=${(event) => setIdentityFile(event.currentTarget.value)}
                        />
                        <span class="small muted">${IDENTITY_HELP}</span>
                    </label>
                    ${
                        jumpAllowed &&
                        html`<label class="rm-field">
                            <span class="small">Jump through (optional)</span>
                            <select
                                class="rm-input"
                                value=${proxyJump}
                                onChange=${(event) => setProxyJump(event.currentTarget.value)}
                            >
                                <option value="">Direct connection</option>
                                ${jumpChoices.map(
                                    (choice) =>
                                        html`<option key=${choice.id} value=${choice.id}>
                                            ${choice.name} (${choice.id})
                                        </option>`,
                                )}
                            </select>
                        </label>`
                    }
                </div>`
            }
            ${formError !== "" && html`<div class="error-box">${formError}</div>`}
            <div class="rm-actions rm-end">
                <button type="button" class="button" disabled=${saving} onClick=${onBack}>
                    Cancel
                </button>
                <button type="submit" class="button primary" disabled=${saving}>
                    ${
                        saving
                            ? isEdit
                                ? "Saving…"
                                : "Adding…"
                            : isEdit
                              ? "Save changes"
                              : "Add machine"
                    }
                </button>
            </div>
        </form>
    </div>`;
}

/** Host-key scan/accept review and changed-key forget flow (security rules 3 and 4). */
export function HostKeyView({ pocket, api, machine, byId, onSelectMachineKey, onDone, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;
    const [scanLoading, setScanLoading] = useState(false);
    const [scanResult, setScanResult] = useState(null);
    const [scanError, setScanError] = useState("");
    const [accepting, setAccepting] = useState(false);
    const [acceptError, setAcceptError] = useState("");
    const [confirmForget, setConfirmForget] = useState(false);
    const [forgetting, setForgetting] = useState(false);
    const [forgetError, setForgetError] = useState("");
    const [copied, setCopied] = useState(false);
    const [scanTrigger, setScanTrigger] = useState(0);
    const [otherWay, setOtherWay] = useState(null);
    const [khLoading, setKhLoading] = useState(false);
    const [khResult, setKhResult] = useState(null);
    const [khNotice, setKhNotice] = useState("");
    const [khError, setKhError] = useState("");
    const [khAccepting, setKhAccepting] = useState(false);
    const [caLine, setCaLine] = useState("");
    const [caLoading, setCaLoading] = useState(false);
    const [caResult, setCaResult] = useState(null);
    const [caError, setCaError] = useState("");
    const [caAccepting, setCaAccepting] = useState(false);

    const scanAbortRef = useRef(null);
    const otherAbortRef = useRef(null);
    const blockingHop = machine.key === "none" ? unacceptedJumpHop(machine, byId) : null;

    useEffect(() => {
        return () => {
            otherAbortRef.current?.abort();
        };
    }, []);

    useEffect(() => {
        if (machine.key !== "none" || blockingHop !== null) {
            return undefined;
        }

        const controller = new AbortController();

        scanAbortRef.current = controller;
        setScanLoading(true);
        setScanError("");
        setScanResult(null);
        setAcceptError("");

        api.scanHostKey(machine.id, controller.signal).then(
            (answer) => {
                if (controller.signal.aborted) {
                    return;
                }

                setScanResult(answer);
                setScanLoading(false);
            },
            (error) => {
                if (controller.signal.aborted || isAbortError(error)) {
                    setScanLoading(false);

                    return;
                }

                setScanError(errorMessage(error));
                setScanLoading(false);
            },
        );

        return () => {
            controller.abort();

            if (scanAbortRef.current === controller) {
                scanAbortRef.current = null;
            }
        };
    }, [machine.id, machine.key, blockingHop?.id, scanTrigger]);

    async function handleAccept() {
        if (!scanResult?.token || accepting) {
            return;
        }

        setAccepting(true);
        setAcceptError("");

        try {
            await api.acceptHostKey(machine.id, scanResult.token);
            onDone();
        } catch (error) {
            setAcceptError(errorMessage(error));
        } finally {
            setAccepting(false);
        }
    }

    async function handleForget() {
        if (forgetting) {
            return;
        }

        setForgetting(true);
        setForgetError("");

        try {
            await api.forgetHostKey(machine.id);
            setConfirmForget(false);
            onDone({ keepOpenForScan: true });
        } catch (error) {
            setForgetError(errorMessage(error));
        } finally {
            setForgetting(false);
        }
    }

    async function handleCopy(text) {
        const ok = await copyToClipboard(text);

        if (ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        }
    }

    async function handleLookupKnownHosts() {
        otherAbortRef.current?.abort();
        const controller = new AbortController();

        otherAbortRef.current = controller;
        setOtherWay("known-hosts");
        setKhLoading(true);
        setKhResult(null);
        setKhNotice("");
        setKhError("");

        try {
            const answer = await api.lookupKnownHosts(machine.id, controller.signal);

            if (!controller.signal.aborted) {
                setKhResult(answer);
            }
        } catch (error) {
            if (!controller.signal.aborted && !isAbortError(error)) {
                const status = error && typeof error === "object" ? error.status : undefined;

                if (status === 404) {
                    setKhNotice(
                        errorMessage(error) ||
                            "No matching host keys were found in your known_hosts file.",
                    );
                } else {
                    setKhError(errorMessage(error));
                }
            }
        } finally {
            if (otherAbortRef.current === controller) {
                otherAbortRef.current = null;
                setKhLoading(false);
            }
        }
    }

    async function handleAcceptKnownHosts() {
        if (!khResult?.token || khAccepting) {
            return;
        }

        setKhAccepting(true);
        setKhError("");

        try {
            await api.acceptHostKey(machine.id, khResult.token);
            onDone();
        } catch (error) {
            setKhError(errorMessage(error));
        } finally {
            setKhAccepting(false);
        }
    }

    async function handleInspectCa() {
        const trimmed = caLine.trim();

        if (trimmed === "" || caLoading) {
            return;
        }

        otherAbortRef.current?.abort();
        const controller = new AbortController();

        otherAbortRef.current = controller;
        setCaLoading(true);
        setCaResult(null);
        setCaError("");

        try {
            const answer = await api.inspectCertAuthority(machine.id, trimmed, controller.signal);

            if (!controller.signal.aborted) {
                setCaResult(answer);
            }
        } catch (error) {
            if (!controller.signal.aborted && !isAbortError(error)) {
                setCaError(errorMessage(error));
            }
        } finally {
            if (otherAbortRef.current === controller) {
                otherAbortRef.current = null;
                setCaLoading(false);
            }
        }
    }

    async function handleAcceptCa() {
        if (!caResult?.token || caAccepting) {
            return;
        }

        setCaAccepting(true);
        setCaError("");

        try {
            await api.acceptCertAuthority(machine.id, caResult.token);
            onDone();
        } catch (error) {
            setCaError(errorMessage(error));
        } finally {
            setCaAccepting(false);
        }
    }

    if (machine.key === "changed") {
        const oldFingerprints = Array.isArray(machine.fingerprints) ? machine.fingerprints : [];

        return html`<div class="rm-subview">
            <${SubviewHeader}
                pocket=${pocket}
                title=${`Host key changed · ${machine.name}`}
                onBack=${onBack}
            />
            <div class="error-box">
                <strong>Host key changed.</strong> ${" "}
                ${machine.unavailable ?? "The machine presented a different host key."}
            </div>
            <p class="small">${CHANGED_KEY_WARNING}</p>
            ${
                oldFingerprints.length > 0 &&
                html`<div class="rm-card">
                    <div class="rm-card-title small">Previously trusted fingerprints</div>
                    <ul class="rm-fp-list">
                        ${oldFingerprints.map(
                            (fp, index) =>
                                html`<li key=${`${fp.type}-${index}`} class="rm-fp-row">
                                    <span class="small muted">${fp.type}</span>
                                    <span class="mono rm-wrap">${fp.sha256}</span>
                                </li>`,
                        )}
                    </ul>
                </div>`
            }
            ${forgetError !== "" && html`<div class="error-box">${forgetError}</div>`}
            ${
                confirmForget
                    ? html`<div class="rm-card">
                          <p class="small">
                              ${`Forget the old trusted key for ${machine.name}? You will then inspect and compare the new fingerprint before accepting it.`}
                          </p>
                          <div class="rm-actions">
                              <button
                                  type="button"
                                  class="button danger"
                                  disabled=${forgetting}
                                  onClick=${() => void handleForget()}
                              >
                                  ${forgetting ? "Forgetting…" : "Confirm forget old key"}
                              </button>
                              <button
                                  type="button"
                                  class="button"
                                  disabled=${forgetting}
                                  onClick=${() => setConfirmForget(false)}
                              >
                                  Cancel
                              </button>
                          </div>
                      </div>`
                    : html`<div class="rm-actions">
                          <button
                              type="button"
                              class="button danger"
                              onClick=${() => setConfirmForget(true)}
                          >
                              Forget the old key
                          </button>
                          <button type="button" class="button" onClick=${onBack}>Cancel</button>
                      </div>`
            }
        </div>`;
    }

    if (blockingHop !== null) {
        return html`<div class="rm-subview">
            <${SubviewHeader}
                pocket=${pocket}
                title=${`Check host key · ${machine.name}`}
                onBack=${onBack}
            />
            <div class="rm-card">
                <p class="small">Accept ${blockingHop.name} first.</p>
                <p class="small muted">
                    ${`${machine.name} connects through ${blockingHop.name}. Its jump host key must be trusted before scanning ${machine.name}.`}
                </p>
                <div class="rm-actions">
                    <button
                        type="button"
                        class="button primary"
                        onClick=${() => onSelectMachineKey(blockingHop.id)}
                    >
                        ${
                            blockingHop.key === "changed"
                                ? `Review ${blockingHop.name}`
                                : `Accept ${blockingHop.name} first`
                        }
                    </button>
                    <button type="button" class="button" onClick=${onBack}>Cancel</button>
                </div>
            </div>
        </div>`;
    }

    const route = Array.isArray(scanResult?.route) ? scanResult.route : [];
    const fingerprints = Array.isArray(scanResult?.fingerprints) ? scanResult.fingerprints : [];
    const khFingerprints = Array.isArray(khResult?.fingerprints) ? khResult.fingerprints : [];
    const khCount = typeof khResult?.lines === "number" ? khResult.lines : khFingerprints.length;
    const caPrincipalHost =
        typeof machine.host === "string" && machine.host !== "" ? machine.host : "<host>";
    const caSignExample = `ssh-keygen -s ca_key -I ${machine.id} -h -n pocket-${machine.id},${caPrincipalHost} host_key.pub`;

    return html`<div class="rm-subview">
        <${SubviewHeader}
            pocket=${pocket}
            title=${`Check host key · ${machine.name}`}
            onBack=${onBack}
        />
        ${
            scanLoading
                ? html`<div class="rm-card">
                      <${LoaderOrText} pocket=${pocket} label="Scanning host key" />
                      <div class="rm-actions">
                          <button
                              type="button"
                              class="button"
                              onClick=${() => {
                                  scanAbortRef.current?.abort();
                                  onBack();
                              }}
                          >
                              Cancel
                          </button>
                      </div>
                  </div>`
                : scanError !== ""
                  ? html`<div class="rm-error-row">
                        <div class="error-box">${scanError}</div>
                        <div class="rm-actions">
                            <button
                                type="button"
                                class="button primary"
                                onClick=${() => setScanTrigger((n) => n + 1)}
                            >
                                Retry scan
                            </button>
                            <button type="button" class="button" onClick=${onBack}>Cancel</button>
                        </div>
                    </div>`
                  : scanResult !== null
                    ? html`<div class="rm-form">
                          <div class="rm-card">
                              <div class="rm-card-title small">Route</div>
                              <ol class="rm-route-list">
                                  ${route.map(
                                      (hop, index) =>
                                          html`<li key=${`${hop.id}-${index}`} class="rm-route-hop">
                                              <span class="rm-name">${hop.name}</span>
                                              <span class="mono muted small rm-wrap">
                                                  ${hop.host}
                                              </span>
                                          </li>`,
                                  )}
                              </ol>
                          </div>
                          <div class="rm-card">
                              <div class="rm-card-title small">Host key fingerprints</div>
                              <ul class="rm-fp-list">
                                  ${fingerprints.map(
                                      (fp, index) =>
                                          html`<li key=${`${fp.type}-${index}`} class="rm-fp-row">
                                              <span class="small muted">${fp.type}</span>
                                              <span class="mono rm-wrap">${fp.sha256}</span>
                                          </li>`,
                                  )}
                              </ul>
                          </div>
                          ${
                              typeof scanResult.command === "string" &&
                              scanResult.command !== "" &&
                              html`<div class="rm-card">
                                  <div class="rm-card-title small">
                                      Run on the machine to verify
                                  </div>
                                  <pre class="rm-code mono">${scanResult.command}</pre>
                                  <div class="rm-actions">
                                      <button
                                          type="button"
                                          class="button"
                                          onClick=${() => void handleCopy(scanResult.command)}
                                      >
                                          ${copied ? "Copied" : "Copy command"}
                                      </button>
                                  </div>
                              </div>`
                          }
                          <p class="small rm-warn">${FINGERPRINT_PROOF_NOTE}</p>
                          ${
                              scanResult.differs === true &&
                              html`<div class="error-box">${KEY_DIFFERS_WARNING}</div>`
                          }
                          ${acceptError !== "" && html`<div class="error-box">${acceptError}</div>`}
                          <div class="rm-actions rm-end">
                              <button
                                  type="button"
                                  class="button"
                                  disabled=${accepting}
                                  onClick=${onBack}
                              >
                                  Cancel
                              </button>
                              <button
                                  type="button"
                                  class="button primary"
                                  disabled=${accepting || !scanResult.token}
                                  onClick=${() => void handleAccept()}
                              >
                                  ${accepting ? "Accepting…" : "Accept this key"}
                              </button>
                          </div>
                      </div>`
                    : html`<div class="rm-actions">
                          <button
                              type="button"
                              class="button primary"
                              onClick=${() => setScanTrigger((n) => n + 1)}
                          >
                              Scan host key
                          </button>
                          <button type="button" class="button" onClick=${onBack}>Cancel</button>
                      </div>`
        }
        <div class="rm-card">
            <div class="rm-card-title small">Other ways</div>
            <div class="rm-actions">
                <button
                    type="button"
                    class="button"
                    disabled=${khLoading}
                    onClick=${() => void handleLookupKnownHosts()}
                >
                    Copy from my known_hosts
                </button>
                <button
                    type="button"
                    class="button"
                    onClick=${() => {
                        otherAbortRef.current?.abort();
                        setOtherWay(otherWay === "ca" ? null : "ca");
                        setCaError("");
                    }}
                >
                    Trust an SSH certificate authority
                </button>
            </div>
            ${
                otherWay === "known-hosts" &&
                html`<div class="rm-form">
                    ${
                        khLoading
                            ? html`<${LoaderOrText}
                                  pocket=${pocket}
                                  label="Looking up known_hosts"
                              />`
                            : khNotice !== ""
                              ? html`<p class="small muted">${khNotice}</p>`
                              : khError !== ""
                                ? html`<div class="error-box">${khError}</div>`
                                : khResult !== null &&
                                  html`<div class="rm-form">
                                      <p class="small">
                                          ${
                                              khCount === 1
                                                  ? "Found 1 key in your known_hosts file."
                                                  : `Found ${khCount} keys in your known_hosts file.`
                                          }
                                      </p>
                                      <ul class="rm-fp-list">
                                          ${khFingerprints.map(
                                              (fp, index) =>
                                                  html`<li
                                                      key=${`${fp.type}-${index}`}
                                                      class="rm-fp-row"
                                                  >
                                                      <span class="small muted">${fp.type}</span>
                                                      <span class="mono rm-wrap">
                                                          ${fp.sha256}
                                                      </span>
                                                  </li>`,
                                          )}
                                      </ul>
                                      <div class="rm-actions rm-end">
                                          <button
                                              type="button"
                                              class="button"
                                              disabled=${khAccepting}
                                              onClick=${() => {
                                                  setOtherWay(null);
                                                  setKhResult(null);
                                              }}
                                          >
                                              Cancel
                                          </button>
                                          <button
                                              type="button"
                                              class="button primary"
                                              disabled=${khAccepting || !khResult.token}
                                              onClick=${() => void handleAcceptKnownHosts()}
                                          >
                                              ${khAccepting ? "Accepting…" : "Accept these keys"}
                                          </button>
                                      </div>
                                  </div>`
                    }
                </div>`
            }
            ${
                otherWay === "ca" &&
                html`<div class="rm-form">
                    <p class="small muted">
                        ${`The machine's host certificate must list pocket-${machine.id} among its principals, because Pi Pocket connects with HostKeyAlias pocket-${machine.id}.`}
                    </p>
                    <pre class="rm-code mono">${caSignExample}</pre>
                    <label class="rm-field">
                        <span class="small">CA public key</span>
                        <textarea
                            class="rm-input rm-textarea mono"
                            rows="3"
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck=${false}
                            placeholder="ssh-ed25519 AAAA..."
                            value=${caLine}
                            onInput=${(event) => {
                                setCaLine(event.currentTarget.value);
                                setCaResult(null);
                                setCaError("");
                            }}
                        />
                    </label>
                    ${caError !== "" && html`<div class="error-box">${caError}</div>`}
                    ${
                        caResult !== null
                            ? html`<div class="rm-form">
                                  <div class="rm-fp-row">
                                      <span class="small muted">${caResult.type}</span>
                                      <span class="mono rm-wrap">${caResult.fingerprint}</span>
                                  </div>
                                  <div class="rm-actions rm-end">
                                      <button
                                          type="button"
                                          class="button"
                                          disabled=${caAccepting}
                                          onClick=${() => {
                                              setCaResult(null);
                                              setCaError("");
                                          }}
                                      >
                                          Cancel
                                      </button>
                                      <button
                                          type="button"
                                          class="button primary"
                                          disabled=${caAccepting || !caResult.token}
                                          onClick=${() => void handleAcceptCa()}
                                      >
                                          ${
                                              caAccepting
                                                  ? "Trusting…"
                                                  : "Trust this certificate authority"
                                          }
                                      </button>
                                  </div>
                              </div>`
                            : html`<div class="rm-actions rm-end">
                                  <button
                                      type="button"
                                      class="button"
                                      disabled=${caLoading}
                                      onClick=${() => {
                                          setOtherWay(null);
                                          setCaError("");
                                      }}
                                  >
                                      Cancel
                                  </button>
                                  <button
                                      type="button"
                                      class="button primary"
                                      disabled=${caLoading || caLine.trim() === ""}
                                      onClick=${() => void handleInspectCa()}
                                  >
                                      ${caLoading ? "Checking…" : "Review CA key"}
                                  </button>
                              </div>`
                    }
                </div>`
            }
        </div>
    </div>`;
}

/** Stable test-relevance signature of a machine's identity, config, enabled state, route, and trust. */
export function machineTestSignature(machine) {
    if (!machine || typeof machine !== "object") {
        return "none";
    }

    const fingerprints = Array.isArray(machine.fingerprints)
        ? machine.fingerprints
              .map((fp) =>
                  fp && typeof fp === "object"
                      ? `${String(fp.type ?? "")}:${String(fp.sha256 ?? "")}`
                      : String(fp ?? ""),
              )
              .sort()
        : [];
    const route = Array.isArray(machine.route)
        ? machine.route.map((hopId) => String(hopId))
        : [String(machine.id ?? "")];

    return JSON.stringify({
        id: machine.id ?? null,
        enabled: machine.enabled !== false,
        mode: machine.mode ?? null,
        host: machine.host ?? null,
        user: machine.user ?? null,
        port: machine.port ?? null,
        identityFile: machine.identityFile ?? null,
        proxyJump: machine.proxyJump ?? null,
        addedAt: machine.addedAt ?? null,
        key: machine.key ?? null,
        ca: machine.ca === true,
        unavailable: machine.unavailable ?? null,
        fingerprints,
        route,
    });
}

/** Run `POST machines/:id/test` with cancel support and structured platform/error display. */
export function TestConnectionView({
    pocket,
    api,
    machine,
    contextKey,
    canRetry = true,
    onOpenKey,
    onTested,
    onBack,
}) {
    const { html, useEffect, useLayoutEffect, useRef, useState } = pocket;
    const useUnmountEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;
    const [running, setRunning] = useState(true);
    const [result, setResult] = useState(null);
    const [errorText, setErrorText] = useState("");
    const [runCount, setRunCount] = useState(0);
    const abortRef = useRef(null);
    const mountedRef = useRef(true);
    const requestSeqRef = useRef(0);
    const resultRef = useRef(null);

    resultRef.current = result;

    const effectiveContextKey =
        typeof contextKey === "string"
            ? contextKey
            : JSON.stringify({
                  machine: machineTestSignature(machine),
                  userId: pocket?.user?.id ?? null,
                  userRole: pocket?.user?.role ?? null,
              });
    const lastContextKeyRef = useRef(effectiveContextKey);

    useUnmountEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
            requestSeqRef.current += 1;
            abortRef.current?.abort();
            abortRef.current = null;
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        const seq = requestSeqRef.current + 1;

        requestSeqRef.current = seq;
        lastContextKeyRef.current = effectiveContextKey;
        abortRef.current = controller;
        setRunning(true);
        setResult(null);
        setErrorText("");

        api.testMachine(machine.id, controller.signal).then(
            (answer) => {
                if (
                    !mountedRef.current ||
                    controller.signal.aborted ||
                    requestSeqRef.current !== seq
                ) {
                    return;
                }

                setResult(answer);
                setRunning(false);
                onTested();
            },
            (error) => {
                if (
                    !mountedRef.current ||
                    controller.signal.aborted ||
                    requestSeqRef.current !== seq ||
                    isAbortError(error)
                ) {
                    return;
                }

                setErrorText(errorMessage(error));
                setRunning(false);
            },
        );

        return () => {
            requestSeqRef.current += 1;
            controller.abort();

            if (abortRef.current === controller) {
                abortRef.current = null;
            }
        };
    }, [machine.id, runCount]);

    useEffect(() => {
        if (lastContextKeyRef.current === effectiveContextKey) {
            return;
        }

        lastContextKeyRef.current = effectiveContextKey;
        requestSeqRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        setRunning(false);

        if (machine.key === "changed") {
            if (resultRef.current?.kind !== "host-key-changed") {
                setResult({
                    ok: false,
                    kind: "host-key-changed",
                    reason: "The host key for this machine changed. Review and forget the old key before reconnecting.",
                });
                setErrorText("");
            }

            return;
        }

        setResult(null);

        if (machine.enabled === false) {
            setErrorText("This machine was turned off. Turn it back on before testing again.");
        } else if (!canRetry) {
            setErrorText("SSH capabilities changed and this machine cannot be tested right now.");
        } else {
            setErrorText(
                "Machine settings or host-key trust changed. Select Test again to re-check.",
            );
        }
    }, [effectiveContextKey, machine.enabled, machine.key, canRetry]);

    const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
    const retryAllowed = canRetry && machine.enabled !== false && machine.key !== "changed";

    return html`<div class="rm-subview">
        <${SubviewHeader}
            pocket=${pocket}
            title=${`Test connection · ${machine.name}`}
            onBack=${onBack}
        />
        ${
            running
                ? html`<div class="rm-card">
                      <${LoaderOrText} pocket=${pocket} label="Testing connection" />
                      <div class="rm-actions">
                          <button
                              type="button"
                              class="button"
                              onClick=${() => {
                                  requestSeqRef.current += 1;
                                  abortRef.current?.abort();
                                  abortRef.current = null;
                                  setRunning(false);
                                  setResult(null);
                                  setErrorText("Test cancelled.");
                              }}
                          >
                              Cancel
                          </button>
                      </div>
                  </div>`
                : errorText !== ""
                  ? html`<div class="rm-error-row">
                        <div class="error-box">${errorText}</div>
                        <div class="rm-actions">
                            ${
                                retryAllowed &&
                                html`<button
                                    type="button"
                                    class="button primary"
                                    onClick=${() => setRunCount((n) => n + 1)}
                                >
                                    Test again
                                </button>`
                            }
                            <button type="button" class="button" onClick=${onBack}>Back</button>
                        </div>
                    </div>`
                  : result?.ok
                    ? html`<div class="rm-card">
                          <div class="rm-status-ok">Connected</div>
                          <div class="small">
                              Platform: ${" "}
                              <span class="mono">${formatPlatform(result)}</span>
                          </div>
                          <div class="small">
                              Home folder: ${" "}
                              <span class="mono rm-wrap">${result.home}</span>
                          </div>
                          ${
                              warnings.length > 0 &&
                              html`<ul class="rm-warn-list">
                                  ${warnings.map(
                                      (warning, index) =>
                                          html`<li key=${index} class="small rm-warn">
                                              ${warning}
                                          </li>`,
                                  )}
                              </ul>`
                          }
                          <div class="rm-actions">
                              <button
                                  type="button"
                                  class="button"
                                  onClick=${() => setRunCount((n) => n + 1)}
                              >
                                  Test again
                              </button>
                              <button type="button" class="button primary" onClick=${onBack}>
                                  Done
                              </button>
                          </div>
                      </div>`
                    : result !== null && result.kind === "tailscale-check"
                      ? html`<${TailscaleCheckCard}
                            pocket=${pocket}
                            authUrl=${result.tailscaleCheck?.authUrl}
                            context=${result.tailscaleCheck?.context}
                            reason=${result.reason}
                            onRetry=${() => setRunCount((n) => n + 1)}
                            onBack=${onBack}
                        />`
                      : result !== null
                        ? html`<div class="rm-form">
                              <div class="error-box">
                                  <strong>${testFailureHeading(result.kind)}:</strong> ${" "}
                                  ${result.reason}
                              </div>
                              <div class="rm-actions">
                                  ${
                                      (result.kind === "host-key-unknown" ||
                                          result.kind === "host-key-changed") &&
                                      html`<button
                                          type="button"
                                          class="button primary"
                                          onClick=${onOpenKey}
                                      >
                                          ${
                                              result.kind === "host-key-changed"
                                                  ? "Review changed key"
                                                  : "Check host key"
                                          }
                                      </button>`
                                  }
                                  <button
                                      type="button"
                                      class="button"
                                      onClick=${() => setRunCount((n) => n + 1)}
                                  >
                                      Test again
                                  </button>
                                  <button type="button" class="button" onClick=${onBack}>
                                      Back
                                  </button>
                              </div>
                          </div>`
                        : null
        }
    </div>`;
}

/** Browse remote folders and start a new session on the machine. */
export function FolderPickerView({ pocket, api, machine, closeSheet, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;
    const defaultPath = machine.platform?.home ?? "";
    const [requestedPath, setRequestedPath] = useState(defaultPath);
    const [typedPath, setTypedPath] = useState(defaultPath);
    const [loading, setLoading] = useState(true);
    const [data, setData] = useState(null);
    const [errorText, setErrorText] = useState("");
    const [starting, setStarting] = useState(false);
    const [startError, setStartError] = useState("");
    const [reloadCount, setReloadCount] = useState(0);
    const loadAbortRef = useRef(null);

    useEffect(() => {
        const controller = new AbortController();

        loadAbortRef.current = controller;
        setLoading(true);
        setErrorText("");

        api.listFolders(machine.id, requestedPath, controller.signal).then(
            (answer) => {
                if (controller.signal.aborted) {
                    return;
                }

                setData(answer);

                if (typeof answer?.path === "string") {
                    setTypedPath(answer.path);
                }

                setLoading(false);
            },
            (error) => {
                if (controller.signal.aborted || isAbortError(error)) {
                    return;
                }

                setErrorText(errorMessage(error));
                setLoading(false);
            },
        );

        return () => {
            controller.abort();

            if (loadAbortRef.current === controller) {
                loadAbortRef.current = null;
            }
        };
    }, [machine.id, requestedPath, reloadCount]);

    const currentPath = data?.path ?? requestedPath;
    const folders = Array.isArray(data?.folders) ? data.folders : [];
    const truncated = typeof data?.truncated === "boolean" ? data.truncated : folders.length >= 500;
    const isWindows = machine.platform?.platform === "win32" || /^[A-Za-z]:[\\/]/.test(currentPath);

    function joinChild(parent, childName) {
        if (isWindows) {
            const sep = parent.includes("\\") ? "\\" : "/";
            const trimmed = parent.replace(/[\\/]+$/, "");

            return `${trimmed}${sep}${childName}`;
        }

        if (parent === "/") {
            return `/${childName}`;
        }

        return `${parent.replace(/\/+$/, "")}/${childName}`;
    }

    function navigate(next) {
        loadAbortRef.current?.abort();
        setLoading(true);
        setData(null);
        setTypedPath(next);
        setRequestedPath(next);
        setReloadCount((n) => n + 1);
    }

    function handleGoPath(event) {
        event.preventDefault();
        const next = typedPath.trim();

        if (!loading && next !== "") {
            navigate(next);
        }
    }

    async function handleStartHere() {
        const target = typedPath.trim() || currentPath;

        if (loading || target === "" || starting) {
            return;
        }

        setStarting(true);
        setStartError("");

        try {
            const created = await api.startSession(machine.id, target);

            if (typeof pocket.closeSheet === "function") {
                pocket.closeSheet();
            } else if (typeof closeSheet === "function") {
                closeSheet();
            }

            if (typeof pocket.openConversation === "function" && created?.id !== undefined) {
                pocket.openConversation(created.id);
            }
        } catch (error) {
            setStartError(errorMessage(error));
        } finally {
            setStarting(false);
        }
    }

    return html`<div class="rm-subview">
        <${SubviewHeader}
            pocket=${pocket}
            title=${`Start a session · ${machine.name}`}
            onBack=${onBack}
        />
        <div class="rm-card">
            <div class="rm-path-bar">
                <div class="mono small rm-wrap rm-grow">
                    ${currentPath !== "" ? currentPath : "(no folder loaded yet)"}
                </div>
                <div class="rm-actions">
                    <button
                        type="button"
                        class="button"
                        disabled=${loading || !data?.parent}
                        onClick=${() => {
                            if (data?.parent) {
                                navigate(data.parent);
                            }
                        }}
                    >
                        Up
                    </button>
                    <button
                        type="button"
                        class="button"
                        disabled=${loading}
                        onClick=${() => navigate(currentPath)}
                    >
                        Refresh
                    </button>
                </div>
            </div>
            ${
                loading
                    ? html`<div class="rm-form">
                          <${LoaderOrText} pocket=${pocket} label="Loading folders" />
                          <div class="rm-actions">
                              <button
                                  type="button"
                                  class="button"
                                  onClick=${() => {
                                      loadAbortRef.current?.abort();
                                      setLoading(false);
                                      setErrorText("Folder load cancelled.");
                                  }}
                              >
                                  Cancel
                              </button>
                          </div>
                      </div>`
                    : errorText !== ""
                      ? html`<div class="error-box">${errorText}</div>`
                      : folders.length === 0
                        ? html`<p class="muted small">No subfolders here.</p>`
                        : html`<ul class="rm-folder-list">
                              ${folders.map(
                                  (folder) =>
                                      html`<li key=${folder.name}>
                                          <button
                                              type="button"
                                              class="button rm-folder-btn"
                                              onClick=${() => navigate(joinChild(currentPath, folder.name))}
                                          >
                                              <span class="mono rm-wrap">${folder.name}</span>
                                          </button>
                                      </li>`,
                              )}
                          </ul>`
            }
            ${truncated && html`<p class="small muted">More folders exist; type a path below.</p>`}
        </div>
        <form class="rm-form" onSubmit=${handleGoPath} novalidate>
            <label class="rm-field">
                <span class="small">Folder path on ${machine.name}</span>
                <div class="rm-inline-row">
                    <input
                        class="rm-input mono rm-grow"
                        type="text"
                        autocapitalize="none"
                        autocorrect="off"
                        spellcheck=${false}
                        placeholder="/srv/app"
                        disabled=${loading}
                        value=${typedPath}
                        onInput=${(event) => setTypedPath(event.currentTarget.value)}
                    />
                    <button type="submit" class="button" disabled=${loading}>Open</button>
                </div>
            </label>
        </form>
        ${startError !== "" && html`<div class="error-box">${startError}</div>`}
        <div class="rm-actions rm-end">
            <button type="button" class="button" disabled=${starting} onClick=${onBack}>
                Cancel
            </button>
            <button
                type="button"
                class="button primary"
                disabled=${loading || starting || (typedPath.trim() === "" && currentPath === "")}
                onClick=${() => void handleStartHere()}
            >
                ${starting ? "Starting…" : "Start here"}
            </button>
        </div>
    </div>`;
}

/** One-step removal confirmation followed by the `authorized_keys` line screen (rule 29). */
export function RemoveMachineView({ pocket, api, machine, onRemoved, onBack }) {
    const { html, useState } = pocket;
    const [removing, setRemoving] = useState(false);
    const [errorText, setErrorText] = useState("");
    const [removedResult, setRemovedResult] = useState(null);
    const [copied, setCopied] = useState(false);

    async function handleConfirmRemove() {
        if (removing) {
            return;
        }

        setRemoving(true);
        setErrorText("");

        try {
            const answer = await api.removeMachine(machine.id);

            setRemovedResult(answer ?? { removed: true, authorizedKey: null });
            onRemoved();
        } catch (error) {
            setErrorText(errorMessage(error));
        } finally {
            setRemoving(false);
        }
    }

    async function handleCopyKey(line) {
        const ok = await copyToClipboard(line);

        if (ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        }
    }

    if (removedResult !== null) {
        const pubLine =
            typeof removedResult.authorizedKey === "string" && removedResult.authorizedKey !== ""
                ? removedResult.authorizedKey
                : null;

        return html`<div class="rm-subview">
            <${SubviewHeader}
                pocket=${pocket}
                title=${`Removed ${machine.name}`}
                onBack=${onBack}
            />
            <div class="rm-card">
                <p class="small">
                    ${machine.name} was removed and its trusted host key was forgotten.
                </p>
                ${
                    pubLine !== null
                        ? html`<div class="rm-form">
                              <p class="small muted">${REVOKE_PUBKEY_NOTE}</p>
                              <pre class="rm-code mono">${pubLine}</pre>
                              <div class="rm-actions">
                                  <button
                                      type="button"
                                      class="button"
                                      onClick=${() => void handleCopyKey(pubLine)}
                                  >
                                      ${copied ? "Copied" : "Copy key line"}
                                  </button>
                              </div>
                          </div>`
                        : html`<p class="small muted">${NO_PUBKEY_NOTE}</p>`
                }
                <div class="rm-actions rm-end">
                    <button type="button" class="button primary" onClick=${onBack}>Done</button>
                </div>
            </div>
        </div>`;
    }

    return html`<div class="rm-subview">
        <${SubviewHeader} pocket=${pocket} title=${`Remove ${machine.name}`} onBack=${onBack} />
        <div class="rm-card">
            <p class="small">${REMOVE_WARNING}</p>
            ${errorText !== "" && html`<div class="error-box">${errorText}</div>`}
            <div class="rm-actions rm-end">
                <button type="button" class="button" disabled=${removing} onClick=${onBack}>
                    Cancel
                </button>
                <button
                    type="button"
                    class="button danger"
                    disabled=${removing}
                    onClick=${() => void handleConfirmRemove()}
                >
                    ${removing ? "Removing…" : "Remove machine"}
                </button>
            </div>
        </div>
    </div>`;
}

/** Recent audit records (with More pagination and calm empty/error state) plus recent ssh log lines. */
export function ActivityView({ pocket, api, machine, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;
    const [limit, setLimit] = useState(20);
    const [reloadCount, setReloadCount] = useState(0);
    const [loading, setLoading] = useState(true);
    const [records, setRecords] = useState([]);
    const [auditError, setAuditError] = useState("");
    const [auditUnavailable, setAuditUnavailable] = useState(false);
    const abortRef = useRef(null);

    useEffect(() => {
        const controller = new AbortController();

        abortRef.current = controller;
        setLoading(true);
        setAuditError("");
        setAuditUnavailable(false);

        api.listAudit(machine.id, limit, controller.signal).then(
            (answer) => {
                if (controller.signal.aborted) {
                    return;
                }

                setRecords(Array.isArray(answer?.records) ? answer.records : []);
                setLoading(false);
            },
            (error) => {
                if (controller.signal.aborted || isAbortError(error)) {
                    setLoading(false);

                    return;
                }

                if (error && typeof error === "object" && error.status === 404) {
                    setAuditUnavailable(true);
                } else {
                    setAuditError(errorMessage(error));
                }

                setLoading(false);
            },
        );

        return () => {
            controller.abort();

            if (abortRef.current === controller) {
                abortRef.current = null;
            }
        };
    }, [machine.id, limit, reloadCount]);

    const logLines = Array.isArray(machine.log) ? machine.log : [];

    return html`<div class="rm-subview">
        <${SubviewHeader} pocket=${pocket} title=${`Activity · ${machine.name}`} onBack=${onBack} />
        <div class="rm-card">
            <div class="rm-card-title small">Audit records</div>
            ${
                loading
                    ? html`<div class="rm-form">
                          <${LoaderOrText} pocket=${pocket} label="Loading activity" />
                          <div class="rm-actions">
                              <button
                                  type="button"
                                  class="button"
                                  onClick=${() => {
                                      abortRef.current?.abort();
                                      setLoading(false);
                                  }}
                              >
                                  Cancel
                              </button>
                          </div>
                      </div>`
                    : auditUnavailable
                      ? html`<p class="small muted">Activity log is not available yet.</p>`
                      : auditError !== ""
                        ? html`<div class="rm-error-row">
                              <div class="error-box">${auditError}</div>
                              <button
                                  type="button"
                                  class="button"
                                  onClick=${() => setReloadCount((n) => n + 1)}
                              >
                                  Retry
                              </button>
                          </div>`
                        : records.length === 0
                          ? html`<p class="small muted">No recorded activity yet.</p>`
                          : html`<ul class="rm-audit-list">
                                ${records.map((rec, index) => {
                                    const who = rec?.by?.name ? String(rec.by.name) : "Pi Pocket";
                                    const when = formatTimestamp(rec?.at, pocket);
                                    const fullTime = formatFullTimestamp(rec?.at);
                                    const what = [rec?.kind, rec?.subject]
                                        .filter((part) => typeof part === "string" && part !== "")
                                        .join(" · ");
                                    const exitText =
                                        typeof rec?.exitCode === "number"
                                            ? `exit ${rec.exitCode}`
                                            : "";
                                    const errText = typeof rec?.error === "string" ? rec.error : "";
                                    const detailText =
                                        typeof rec?.detail === "string" ? rec.detail : "";
                                    const folderText =
                                        typeof rec?.folder === "string" ? rec.folder : "";
                                    const hasFoot =
                                        folderText !== "" ||
                                        exitText !== "" ||
                                        errText !== "" ||
                                        detailText !== "";

                                    return html`<li
                                        key=${`${rec?.at ?? 0}-${index}`}
                                        class="rm-audit-row"
                                    >
                                        <div class="rm-audit-meta small muted">
                                            ${
                                                when !== "" &&
                                                html`<span title=${fullTime}>${when}</span>`
                                            }
                                            <span>${who}</span>
                                        </div>
                                        <div class="small rm-wrap">${what || "Event"}</div>
                                        ${
                                            hasFoot &&
                                            html`<div class="rm-audit-foot small">
                                                ${
                                                    folderText !== "" &&
                                                    html`<span class="mono muted rm-wrap">
                                                        ${folderText}
                                                    </span>`
                                                }
                                                ${
                                                    exitText !== "" &&
                                                    html`<span class="mono">${exitText}</span>`
                                                }
                                                ${
                                                    errText !== "" &&
                                                    html`<span class="rm-err rm-wrap">
                                                        ${errText}
                                                    </span>`
                                                }
                                                ${
                                                    detailText !== "" &&
                                                    html`<span class="muted rm-wrap">
                                                        ${detailText}
                                                    </span>`
                                                }
                                            </div>`
                                        }
                                    </li>`;
                                })}
                            </ul>`
            }
            ${
                !loading &&
                !auditUnavailable &&
                auditError === "" &&
                records.length >= limit &&
                html`<div class="rm-actions">
                    <button
                        type="button"
                        class="button"
                        onClick=${() => setLimit((current) => current + 20)}
                    >
                        More
                    </button>
                </div>`
            }
        </div>
        <div class="rm-card">
            <div class="rm-card-title small">Recent connection log</div>
            ${
                logLines.length === 0
                    ? html`<p class="small muted">No recent log lines.</p>`
                    : html`<ul class="rm-log-list">
                          ${logLines.map(
                              (line, index) =>
                                  html`<li key=${index} class="mono small rm-wrap">${line}</li>`,
                          )}
                      </ul>`
            }
        </div>
    </div>`;
}
