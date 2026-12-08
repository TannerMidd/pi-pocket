// Owner-approved, one-shot inert text preview of GET http://127.0.0.1:<port>/ over a pinned SSH
// connection. Never auto-fetches on open, never renders HTML/links/frames, and never persists output.
import { errorMessage, isAbortError } from "./api.js";

const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;
const PREVIEW_SCOPE_NOTE =
    "One-shot inert text preview of GET http://127.0.0.1:<port>/ over this machine's pinned SSH connection. Not live browser hosting, port forwarding, or interactive browsing; redirects, cookies, active HTML/SVG/JS, and binary or compressed responses are refused, and nothing is sent to the model.";
const INERT_RESULT_NOTE =
    "Inert plain text only — not rendered as a web page and not sent to the model.";
const ACTIVE_HOSTING_REMINDER =
    "Loopback preview is an inert text viewer, not live browser hosting or interactive browsing.";
const CONTEXT_CHANGED_NOTICE =
    "Machine settings, host-key trust, or access changed. Review and confirm again before fetching.";
const UNAVAILABLE_PREVIEW_WARNING =
    "This machine is currently unavailable, disabled, or untrusted for loopback preview.";
const WINDOWS_UNAVAILABLE_NOTICE =
    "Loopback preview is unavailable on Windows remotes (POSIX remotes only).";

/** Strictly parse a base-10 loopback port input (`1..65535`, no whitespace/scheme/path/host/signs). */
export function parsePortInput(raw) {
    const trimmed = String(raw ?? "").trim();

    if (trimmed === "") {
        return {
            ok: false,
            error: "Enter a loopback port number between 1 and 65535.",
        };
    }

    if (!PORT_PATTERN.test(trimmed)) {
        return {
            ok: false,
            error: "Enter a plain base-10 port between 1 and 65535 (digits only, no leading zero, scheme, host, or path).",
        };
    }

    const port = Number(trimmed);

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return {
            ok: false,
            error: "Port must be between 1 and 65535.",
        };
    }

    return { ok: true, port };
}

/** Format the fixed one-shot loopback preview request for a valid integer port `1..65535`. */
export function formatFixedPreviewRequest(port) {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        return "";
    }

    return `GET http://127.0.0.1:${port}/`;
}

/** Human-readable plain heading for every `LoopbackPreviewFailureKind`. */
export function previewFailureHeading(kind) {
    switch (kind) {
        case "unavailable":
            return "Loopback preview unavailable";
        case "redirect":
            return "Redirect not followed";
        case "oversized":
            return "Response exceeded size limit";
        case "compressed":
            return "Compressed content refused";
        case "active":
            return "Active web content refused";
        case "non-text":
            return "Non-text content refused";
        case "unsupported":
            return "Unsupported content refused";
        case "malformed":
            return "Malformed HTTP response";
        case "timeout":
            return "Preview timed out";
        case "network":
            return "Could not connect on loopback";
        default:
            return "Loopback preview failed";
    }
}

function fallbackPreviewContextKey(machine, pocket) {
    const fingerprints = Array.isArray(machine?.fingerprints)
        ? machine.fingerprints
              .map((fp) =>
                  fp && typeof fp === "object"
                      ? `${String(fp.type ?? "")}:${String(fp.sha256 ?? "")}`
                      : String(fp ?? ""),
              )
              .sort()
        : [];

    return JSON.stringify({
        id: machine?.id ?? null,
        enabled: machine?.enabled !== false,
        key: machine?.key ?? null,
        unavailable: machine?.unavailable ?? null,
        platform: machine?.platform?.platform ?? null,
        fingerprints,
        userId: pocket?.user?.id ?? null,
        userRole: pocket?.user?.role ?? null,
    });
}

function formatStatusLine(status, statusText) {
    if (typeof status !== "number" || !Number.isFinite(status)) {
        return "";
    }

    const reason =
        typeof statusText === "string" && statusText.trim() !== "" ? ` ${statusText.trim()}` : "";

    return `HTTP ${status}${reason}`;
}

/** Owner sheet subview for explicit, one-shot inert SSH loopback port preview. */
export function LoopbackPreviewView({
    pocket,
    api,
    machine,
    contextKey,
    canPreview = true,
    onBack,
}) {
    const { html, useEffect, useLayoutEffect, useRef, useState } = pocket;
    const useUnmountEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

    const [portInput, setPortInput] = useState("");
    const [confirmed, setConfirmed] = useState(false);
    const [running, setRunning] = useState(false);
    const [result, setResult] = useState(null);
    const [errorText, setErrorText] = useState("");
    const [contextNotice, setContextNotice] = useState("");

    const abortRef = useRef(null);
    const mountedRef = useRef(true);
    const requestSeqRef = useRef(0);

    const effectiveContextKey =
        typeof contextKey === "string" ? contextKey : fallbackPreviewContextKey(machine, pocket);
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
        if (lastContextKeyRef.current === effectiveContextKey) {
            return;
        }

        lastContextKeyRef.current = effectiveContextKey;
        requestSeqRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        setRunning(false);
        setConfirmed(false);
        setResult(null);
        setErrorText("");
        setContextNotice(CONTEXT_CHANGED_NOTICE);
    }, [effectiveContextKey]);

    const machineName = String(machine?.name ?? machine?.id ?? "Machine");
    const machineId = String(machine?.id ?? "");
    const isWindows = machine?.platform?.platform === "win32";
    const previewAvailable = Boolean(canPreview) && !isWindows;
    const parsedPort = parsePortInput(portInput);
    const fixedRequest = parsedPort.ok ? formatFixedPreviewRequest(parsedPort.port) : "";
    const confirmDisabled = !previewAvailable || !parsedPort.ok || running;
    const submitDisabled = !previewAvailable || !parsedPort.ok || !confirmed || running;

    function handlePortInput(event) {
        const nextValue = String(event?.currentTarget?.value ?? event?.target?.value ?? "");

        if (abortRef.current !== null) {
            requestSeqRef.current += 1;
            abortRef.current.abort();
            abortRef.current = null;
        }

        setPortInput(nextValue);
        setConfirmed(false);
        setRunning(false);
        setResult(null);
        setErrorText("");
        setContextNotice("");
    }

    function handleConfirmChange(event) {
        if (confirmDisabled) {
            setConfirmed(false);

            return;
        }

        const checked = Boolean(event?.currentTarget?.checked ?? event?.target?.checked);

        setConfirmed(checked);
    }

    function handleCancel() {
        requestSeqRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        setRunning(false);
    }

    async function handleSubmit(event) {
        event?.preventDefault?.();

        if (!previewAvailable || !parsedPort.ok || !confirmed || running) {
            return;
        }

        const exactRequest = formatFixedPreviewRequest(parsedPort.port);

        if (exactRequest === "") {
            return;
        }

        abortRef.current?.abort();
        const controller = new AbortController();
        const seq = requestSeqRef.current + 1;

        requestSeqRef.current = seq;
        abortRef.current = controller;
        setConfirmed(false);
        setRunning(true);
        setResult(null);
        setErrorText("");
        setContextNotice("");

        try {
            const answer = await api.previewLoopbackPort(
                machineId,
                parsedPort.port,
                true,
                exactRequest,
                controller.signal,
            );

            if (!mountedRef.current || controller.signal.aborted || requestSeqRef.current !== seq) {
                return;
            }

            if (answer && typeof answer === "object") {
                setResult(answer);
            } else {
                setErrorText("Unexpected empty response from loopback preview.");
            }

            setRunning(false);
        } catch (error) {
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
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null;
            }
        }
    }

    const confirmLabel = parsedPort.ok
        ? `I confirm sending one-shot ${fixedRequest} on ${machineName}`
        : `I confirm sending one-shot GET http://127.0.0.1:<port>/ on ${machineName}`;

    const successStatusLine =
        result?.ok === true ? formatStatusLine(result.status, result.statusText) : "";
    const successRequest =
        result?.ok === true
            ? typeof result.request === "string" && result.request !== ""
                ? result.request
                : formatFixedPreviewRequest(result.port)
            : "";
    const successContentType =
        result?.ok === true &&
        typeof result.contentType === "string" &&
        result.contentType.trim() !== ""
            ? result.contentType
            : "No content type";
    const successByteSummary =
        result?.ok === true
            ? typeof result.bytes === "number" && typeof result.byteLimit === "number"
                ? `${result.bytes} B (limit ${result.byteLimit} B)`
                : typeof result.bytes === "number"
                  ? `${result.bytes} B`
                  : ""
            : "";

    const failureStatusLine =
        result?.ok === false ? formatStatusLine(result.status, result.statusText) : "";
    const failureContentType =
        result?.ok === false &&
        typeof result.contentType === "string" &&
        result.contentType.trim() !== ""
            ? result.contentType
            : "";
    const failureReason =
        result?.ok === false && typeof result.reason === "string" && result.reason !== ""
            ? result.reason
            : "The loopback preview request did not succeed.";

    return html`<div class="rm-subview" data-testid="loopback-preview-view">
        <div class="rm-sub-head">
            <button type="button" class="button" onClick=${onBack}>Back</button>
            <h4 class="rm-subheading">${`Loopback preview · ${machineName}`}</h4>
        </div>
        <div class="rm-card">
            <p class="small muted">${PREVIEW_SCOPE_NOTE}</p>
        </div>
        ${
            isWindows &&
            html`<div class="rm-warn-box small" role="alert">${WINDOWS_UNAVAILABLE_NOTICE}</div>`
        }
        ${
            !canPreview &&
            html`<div class="rm-warn-box small" role="alert">${UNAVAILABLE_PREVIEW_WARNING}</div>`
        }
        ${
            contextNotice !== "" &&
            html`<div class="rm-warn-box small" role="status">${contextNotice}</div>`
        }
        <form class="rm-form" onSubmit=${handleSubmit} novalidate>
            <label class="rm-field" for="rm-preview-port">
                <span class="small">Loopback port (1–65535)</span>
                <input
                    id="rm-preview-port"
                    class="rm-input mono"
                    type="text"
                    inputmode="numeric"
                    autocapitalize="none"
                    autocorrect="off"
                    autocomplete="off"
                    spellcheck=${false}
                    placeholder="e.g. 3000"
                    value=${portInput}
                    onInput=${handlePortInput}
                />
                ${
                    portInput.trim() !== "" &&
                    !parsedPort.ok &&
                    html`<span class="small rm-err">${parsedPort.error}</span>`
                }
            </label>
            ${
                parsedPort.ok &&
                html`<div class="rm-card" data-testid="loopback-preview-request">
                    <div class="small">
                        <span>Target machine: </span>
                        <span class="rm-wrap">${`${machineName} (${machineId})`}</span>
                    </div>
                    <div class="small">
                        <span>Fixed request: </span>
                        <code class="mono rm-wrap">${fixedRequest}</code>
                    </div>
                </div>`
            }
            <label
                class="small rm-wrap"
                style="display: flex; align-items: flex-start; gap: 10px; min-height: 40px; min-width: 0; max-width: 100%;"
            >
                <input
                    id="rm-preview-confirm"
                    type="checkbox"
                    style="flex: 0 0 auto; width: 20px; height: 20px; margin-top: 2px;"
                    checked=${confirmed}
                    disabled=${confirmDisabled}
                    onChange=${handleConfirmChange}
                />
                <span class="rm-wrap">${confirmLabel}</span>
            </label>
            <div class="rm-actions">
                <button type="submit" class="button primary" disabled=${submitDisabled}>
                    ${running ? "Fetching…" : "Fetch preview once"}
                </button>
                ${
                    running &&
                    html`<button type="button" class="button" onClick=${handleCancel}>
                        Cancel
                    </button>`
                }
            </div>
        </form>
        ${errorText !== "" && html`<div class="error-box">${errorText}</div>`}
        ${
            result?.ok === true &&
            html`<section
                class="rm-card"
                role="region"
                aria-label="Loopback preview response"
                data-testid="loopback-preview-result"
            >
                <div class="rm-card-title">${successStatusLine || "HTTP response"}</div>
                ${
                    successRequest !== "" &&
                    html`<div class="small mono rm-wrap">${successRequest}</div>`
                }
                <div class="small muted rm-wrap">${successContentType}</div>
                ${
                    successByteSummary !== "" &&
                    html`<div class="small muted">${successByteSummary}</div>`
                }
                <p class="small muted">${INERT_RESULT_NOTE}</p>
                ${
                    typeof result.body !== "string" || result.body === ""
                        ? html`<p class="muted small">(Empty response body)</p>`
                        : html`<pre
                              class="rm-code mono rm-preview-body"
                              data-testid="loopback-preview-body"
                              style="max-height: 320px; overflow-y: auto;"
                          >
${result.body}</pre>`
                }
            </section>`
        }
        ${
            result?.ok === false &&
            html`<section
                class="rm-card rm-warn-box"
                role="region"
                aria-label="Loopback preview refused"
                data-testid="loopback-preview-failure"
            >
                <div class="rm-card-title">${previewFailureHeading(result.kind)}</div>
                ${
                    failureStatusLine !== "" &&
                    html`<div class="small mono rm-wrap">${failureStatusLine}</div>`
                }
                ${
                    failureContentType !== "" &&
                    html`<div class="small muted rm-wrap">${failureContentType}</div>`
                }
                <p class="small rm-wrap">${failureReason}</p>
                ${
                    result.kind === "active" &&
                    html`<p class="small muted">${ACTIVE_HOSTING_REMINDER}</p>`
                }
            </section>`
        }
    </div>`;
}
