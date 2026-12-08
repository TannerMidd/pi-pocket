// Owner-only, confirmation-gated inert plain-text SSH terminal over a machine's pinned pi-env PTY.
// Never auto-opens, never sends initial commands, never replays input, and never renders active HTML.
import { errorMessage, isAbortError } from "./api.js";

const INT_PATTERN = /^[1-9][0-9]{0,2}$/;
const MIN_COLS = 20;
const MAX_COLS = 200;
const MIN_ROWS = 5;
const MAX_ROWS = 60;
const DEFAULT_COLS = "80";
const DEFAULT_ROWS = "24";
const POLL_WAIT_MS = 2500;
const MAX_OUTPUT_CHARS = 65_536;

const TERMINAL_SCOPE_NOTE =
    "Short-lived human-owner terminal over this machine's pinned SSH connection (pi-env PTY). Inert plain text only — no browser control sequences, links, or HTML, no clipboard or file writes, and nothing is persisted, audited, or sent to models. Workspace writes on this machine are conservatively paused while open.";
const WINDOWS_UNAVAILABLE_NOTICE =
    "Human terminal is unavailable on Windows remotes (POSIX remotes only).";
const UNAVAILABLE_TERMINAL_WARNING =
    "This machine is currently unavailable, disabled, or untrusted for human terminal access.";
const CONTEXT_CHANGED_NOTICE =
    "Machine settings, host-key trust, or access changed. The terminal session was closed.";

/** Strictly validate base-10 integer terminal dimensions (`cols` 20–200, `rows` 5–60). */
export function validateTerminalSize(colsRaw, rowsRaw) {
    const colsText = String(colsRaw ?? "").trim();
    const rowsText = String(rowsRaw ?? "").trim();

    if (colsText === "" || rowsText === "") {
        return {
            ok: false,
            error: `Enter whole numbers for columns (${MIN_COLS}–${MAX_COLS}) and rows (${MIN_ROWS}–${MAX_ROWS}).`,
        };
    }

    if (!INT_PATTERN.test(colsText)) {
        return {
            ok: false,
            error: `Columns must be a plain base-10 integer between ${MIN_COLS} and ${MAX_COLS}.`,
        };
    }

    const cols = Number(colsText);

    if (!Number.isInteger(cols) || cols < MIN_COLS || cols > MAX_COLS) {
        return {
            ok: false,
            error: `Columns must be between ${MIN_COLS} and ${MAX_COLS}.`,
        };
    }

    if (!INT_PATTERN.test(rowsText)) {
        return {
            ok: false,
            error: `Rows must be a plain base-10 integer between ${MIN_ROWS} and ${MAX_ROWS}.`,
        };
    }

    const rows = Number(rowsText);

    if (!Number.isInteger(rows) || rows < MIN_ROWS || rows > MAX_ROWS) {
        return {
            ok: false,
            error: `Rows must be between ${MIN_ROWS} and ${MAX_ROWS}.`,
        };
    }

    return { ok: true, cols, rows };
}

function fallbackTerminalContextKey(machine, pocket) {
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

function appendOutput(prev, chunk) {
    if (typeof chunk !== "string" || chunk === "") {
        return prev;
    }

    const combined = prev + chunk;

    if (combined.length <= MAX_OUTPUT_CHARS) {
        return combined;
    }

    return combined.slice(combined.length - MAX_OUTPUT_CHARS);
}

function responseFailureText(answer, fallback) {
    if (answer && typeof answer === "object") {
        if (typeof answer.reason === "string" && answer.reason !== "") {
            return answer.reason;
        }

        if (typeof answer.error === "string" && answer.error !== "") {
            return answer.error;
        }
    }

    return fallback;
}

function extractReadUpdate(answer, prevSeq) {
    let text = "";

    if (typeof answer.text === "string") {
        text = answer.text;
    } else if (typeof answer.output === "string") {
        text = answer.output;
    } else if (typeof answer.data === "string") {
        text = answer.data;
    } else if (Array.isArray(answer.chunks)) {
        text = answer.chunks
            .map((chunk) => {
                if (typeof chunk === "string") {
                    return chunk;
                }

                if (chunk && typeof chunk === "object") {
                    return String(chunk.text ?? chunk.data ?? chunk.output ?? "");
                }

                return "";
            })
            .join("");
    }

    let nextSeq = prevSeq;

    if (typeof answer.nextSeq === "number" && Number.isFinite(answer.nextSeq)) {
        nextSeq = answer.nextSeq;
    } else if (typeof answer.seq === "number" && Number.isFinite(answer.seq)) {
        nextSeq = answer.seq;
    } else if (typeof answer.lastSeq === "number" && Number.isFinite(answer.lastSeq)) {
        nextSeq = answer.lastSeq;
    } else if (Array.isArray(answer.chunks) && answer.chunks.length > 0) {
        const last = answer.chunks[answer.chunks.length - 1];

        if (last && typeof last === "object" && typeof last.seq === "number") {
            nextSeq = last.seq;
        }
    }

    const closed = Boolean(answer.closed || answer.exited || answer.ended);
    const exitCode = typeof answer.exitCode === "number" ? answer.exitCode : null;
    const closeReason =
        typeof answer.closeReason === "string"
            ? answer.closeReason
            : typeof answer.reason === "string"
              ? answer.reason
              : "";
    const cwd = typeof answer.cwd === "string" ? answer.cwd : undefined;

    return { text, nextSeq, closed, exitCode, closeReason, cwd };
}

function formatTerminalStatus(opening, session) {
    if (opening) {
        return "Opening…";
    }

    if (session === null) {
        return "Closed";
    }

    if (session.closed) {
        const details = [];

        if (session.exitCode !== null) {
            details.push(`exit ${session.exitCode}`);
        }

        if (session.closeReason !== "") {
            details.push(session.closeReason);
        }

        return details.length > 0 ? `Ended (${details.join(" · ")})` : "Ended";
    }

    return `Open · ${session.cols}×${session.rows}`;
}

/** Owner sheet subview for a minimal, explicit, inert SSH terminal over `pi-env` `openTerminal`. */
export function TerminalView({ pocket, api, machine, contextKey, canOpen = true, onBack }) {
    const { html, useEffect, useLayoutEffect, useRef, useState } = pocket;
    const useUnmountEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

    const [confirmed, setConfirmed] = useState(false);
    const [opening, setOpening] = useState(false);
    const [closing, setClosing] = useState(false);
    const [sending, setSending] = useState(false);
    const [resizing, setResizing] = useState(false);
    const [session, setSession] = useState(null);
    const [outputText, setOutputText] = useState("");
    const [inputValue, setInputValue] = useState("");
    const [colsInput, setColsInput] = useState(DEFAULT_COLS);
    const [rowsInput, setRowsInput] = useState(DEFAULT_ROWS);
    const [sizeError, setSizeError] = useState("");
    const [errorText, setErrorText] = useState("");
    const [contextNotice, setContextNotice] = useState("");

    const mountedRef = useRef(true);
    const openAbortRef = useRef(null);
    const pollAbortRef = useRef(null);
    const liveSessionRef = useRef(null);
    const afterSeqRef = useRef(0);
    const sessionEpochRef = useRef(0);
    const outputRef = useRef(null);

    const effectiveContextKey =
        typeof contextKey === "string" ? contextKey : fallbackTerminalContextKey(machine, pocket);
    const lastContextKeyRef = useRef(effectiveContextKey);

    const machineName = String(machine?.name ?? machine?.id ?? "Machine");
    const machineId = String(machine?.id ?? "");
    const isWindows = machine?.platform?.platform === "win32";
    const isEligible = Boolean(canOpen) && !isWindows;
    const isLive = session !== null && !session.closed;
    const activeSessionId = session?.sessionId ?? "";
    const activeCapability = session?.capability ?? "";

    function closeLiveSessionBestEffort() {
        const live = liveSessionRef.current;

        if (live === null) {
            return;
        }

        liveSessionRef.current = null;

        try {
            const pending = api.closeTerminal(live.machineId, {
                sessionId: live.sessionId,
                capability: live.capability,
            });

            if (pending && typeof pending.catch === "function") {
                pending.catch(() => {});
            }
        } catch {
            // Best-effort teardown never throws on unmount or context change.
        }
    }

    function closeLateSession(answer) {
        if (
            !answer ||
            typeof answer !== "object" ||
            typeof answer.sessionId !== "string" ||
            answer.sessionId === "" ||
            typeof answer.capability !== "string" ||
            answer.capability === ""
        ) {
            return;
        }

        try {
            const pending = api.closeTerminal(machineId, {
                sessionId: answer.sessionId,
                capability: answer.capability,
            });

            if (pending && typeof pending.catch === "function") {
                pending.catch(() => {});
            }
        } catch {
            // Best-effort cleanup of a late open response after cancel or unmount.
        }
    }

    useUnmountEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
            sessionEpochRef.current += 1;
            openAbortRef.current?.abort();
            openAbortRef.current = null;
            pollAbortRef.current?.abort();
            pollAbortRef.current = null;
            closeLiveSessionBestEffort();
        };
    }, []);

    useEffect(() => {
        if (lastContextKeyRef.current === effectiveContextKey) {
            return;
        }

        lastContextKeyRef.current = effectiveContextKey;
        sessionEpochRef.current += 1;
        openAbortRef.current?.abort();
        openAbortRef.current = null;
        pollAbortRef.current?.abort();
        pollAbortRef.current = null;
        closeLiveSessionBestEffort();
        afterSeqRef.current = 0;

        setOpening(false);
        setClosing(false);
        setSending(false);
        setResizing(false);
        setConfirmed(false);
        setSession(null);
        setInputValue("");
        setErrorText("");
        setSizeError("");
        setContextNotice(CONTEXT_CHANGED_NOTICE);
    }, [effectiveContextKey]);

    useEffect(() => {
        if (!isLive || activeSessionId === "" || activeCapability === "") {
            return undefined;
        }

        const controller = new AbortController();
        const epoch = sessionEpochRef.current;
        let cancelled = false;

        pollAbortRef.current = controller;

        async function pollLoop() {
            while (
                !cancelled &&
                mountedRef.current &&
                !controller.signal.aborted &&
                sessionEpochRef.current === epoch
            ) {
                let answer;

                try {
                    answer = await api.readTerminal(
                        machineId,
                        {
                            sessionId: activeSessionId,
                            capability: activeCapability,
                            afterSeq: afterSeqRef.current,
                            waitMs: POLL_WAIT_MS,
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (
                        cancelled ||
                        !mountedRef.current ||
                        controller.signal.aborted ||
                        sessionEpochRef.current !== epoch ||
                        isAbortError(error)
                    ) {
                        return;
                    }

                    const reason = errorMessage(error);

                    if (liveSessionRef.current?.sessionId === activeSessionId) {
                        liveSessionRef.current = null;
                    }

                    setErrorText(reason);
                    setSession((current) =>
                        current !== null && current.sessionId === activeSessionId
                            ? { ...current, closed: true, closeReason: reason }
                            : current,
                    );

                    return;
                }

                if (
                    cancelled ||
                    !mountedRef.current ||
                    controller.signal.aborted ||
                    sessionEpochRef.current !== epoch
                ) {
                    return;
                }

                if (!answer || typeof answer !== "object") {
                    setErrorText("Unexpected empty response from terminal read.");

                    return;
                }

                if (answer.ok === false) {
                    const reason = responseFailureText(answer, "Terminal read failed.");

                    if (liveSessionRef.current?.sessionId === activeSessionId) {
                        liveSessionRef.current = null;
                    }

                    setErrorText(reason);
                    setSession((current) =>
                        current !== null && current.sessionId === activeSessionId
                            ? { ...current, closed: true, closeReason: reason }
                            : current,
                    );

                    return;
                }

                const update = extractReadUpdate(answer, afterSeqRef.current);

                afterSeqRef.current = update.nextSeq;

                if (update.text !== "") {
                    setOutputText((prev) => appendOutput(prev, update.text));
                }

                if (update.closed) {
                    if (liveSessionRef.current?.sessionId === activeSessionId) {
                        liveSessionRef.current = null;
                    }

                    setSession((current) =>
                        current !== null && current.sessionId === activeSessionId
                            ? {
                                  ...current,
                                  closed: true,
                                  exitCode: update.exitCode,
                                  closeReason: update.closeReason,
                                  cwd: update.cwd ?? current.cwd,
                              }
                            : current,
                    );

                    return;
                }

                if (update.cwd !== undefined) {
                    setSession((current) =>
                        current !== null &&
                        current.sessionId === activeSessionId &&
                        current.cwd !== update.cwd
                            ? { ...current, cwd: update.cwd }
                            : current,
                    );
                }
            }
        }

        void pollLoop();

        return () => {
            cancelled = true;
            controller.abort();

            if (pollAbortRef.current === controller) {
                pollAbortRef.current = null;
            }
        };
    }, [machineId, activeSessionId, activeCapability, isLive]);

    useEffect(() => {
        const el = outputRef.current;

        if (el && typeof el.scrollTop === "number" && typeof el.scrollHeight === "number") {
            el.scrollTop = el.scrollHeight;
        }
    }, [outputText]);

    const confirmDisabled = !isEligible || opening || isLive;
    const openDisabled = !isEligible || !confirmed || opening || isLive;

    function handleConfirmChange(event) {
        if (confirmDisabled) {
            setConfirmed(false);

            return;
        }

        const checked = Boolean(event?.currentTarget?.checked ?? event?.target?.checked);

        setConfirmed(checked);
    }

    function handleCancelOpen() {
        sessionEpochRef.current += 1;
        openAbortRef.current?.abort();
        openAbortRef.current = null;
        setOpening(false);
    }

    async function handleOpen() {
        if (openDisabled) {
            return;
        }

        const size = validateTerminalSize(colsInput, rowsInput);

        if (!size.ok) {
            setSizeError(size.error);

            return;
        }

        openAbortRef.current?.abort();
        pollAbortRef.current?.abort();
        pollAbortRef.current = null;

        const controller = new AbortController();
        const epoch = sessionEpochRef.current + 1;

        sessionEpochRef.current = epoch;
        openAbortRef.current = controller;
        afterSeqRef.current = 0;

        setConfirmed(false);
        setOpening(true);
        setErrorText("");
        setSizeError("");
        setContextNotice("");
        setOutputText("");
        setSession(null);

        try {
            const answer = await api.openTerminal(
                machineId,
                { confirmed: true, cols: size.cols, rows: size.rows },
                controller.signal,
            );

            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                sessionEpochRef.current !== epoch
            ) {
                closeLateSession(answer);

                return;
            }

            if (!answer || typeof answer !== "object") {
                setErrorText("Unexpected empty response from terminal open.");
                setOpening(false);

                return;
            }

            if (answer.ok === false) {
                setErrorText(responseFailureText(answer, "Could not open terminal."));
                setOpening(false);

                return;
            }

            if (
                typeof answer.sessionId !== "string" ||
                answer.sessionId === "" ||
                typeof answer.capability !== "string" ||
                answer.capability === ""
            ) {
                setErrorText("Terminal open response did not include a session capability.");
                setOpening(false);

                return;
            }

            const initialUpdate = extractReadUpdate(answer, 0);
            const openedSession = {
                sessionId: answer.sessionId,
                capability: answer.capability,
                cols: typeof answer.cols === "number" ? answer.cols : size.cols,
                rows: typeof answer.rows === "number" ? answer.rows : size.rows,
                cwd: typeof answer.cwd === "string" ? answer.cwd : "",
                closed: initialUpdate.closed,
                exitCode: initialUpdate.exitCode,
                closeReason: initialUpdate.closeReason,
            };

            afterSeqRef.current = initialUpdate.nextSeq;

            if (!openedSession.closed) {
                liveSessionRef.current = {
                    machineId,
                    sessionId: openedSession.sessionId,
                    capability: openedSession.capability,
                };
            }

            if (initialUpdate.text !== "") {
                setOutputText(appendOutput("", initialUpdate.text));
            }

            setSession(openedSession);
            setOpening(false);
        } catch (error) {
            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                sessionEpochRef.current !== epoch ||
                isAbortError(error)
            ) {
                return;
            }

            setErrorText(errorMessage(error));
            setOpening(false);
        } finally {
            if (openAbortRef.current === controller) {
                openAbortRef.current = null;
            }
        }
    }

    async function sendRawInput(data) {
        if (!isLive || sending || session === null) {
            return;
        }

        const epoch = sessionEpochRef.current;

        setSending(true);
        setErrorText("");

        try {
            const answer = await api.sendTerminalInput(machineId, {
                sessionId: session.sessionId,
                capability: session.capability,
                data,
            });

            if (!mountedRef.current || sessionEpochRef.current !== epoch) {
                return;
            }

            if (answer && typeof answer === "object" && answer.ok === false) {
                setErrorText(responseFailureText(answer, "Could not send terminal input."));
            }
        } catch (error) {
            if (!mountedRef.current || sessionEpochRef.current !== epoch || isAbortError(error)) {
                return;
            }

            setErrorText(errorMessage(error));
        } finally {
            if (mountedRef.current && sessionEpochRef.current === epoch) {
                setSending(false);
            }
        }
    }

    async function handleSendInput(event) {
        event?.preventDefault?.();

        if (!isLive || sending || inputValue === "" || session === null) {
            return;
        }

        const line = inputValue;

        setInputValue("");
        await sendRawInput(`${line}\n`);
    }

    async function handleCtrlC() {
        await sendRawInput("\x03");
    }

    async function handleResize() {
        if (!isLive || resizing || session === null) {
            return;
        }

        const size = validateTerminalSize(colsInput, rowsInput);

        if (!size.ok) {
            setSizeError(size.error);

            return;
        }

        const epoch = sessionEpochRef.current;

        setSizeError("");
        setErrorText("");
        setResizing(true);

        try {
            const answer = await api.resizeTerminal(machineId, {
                sessionId: session.sessionId,
                capability: session.capability,
                cols: size.cols,
                rows: size.rows,
            });

            if (!mountedRef.current || sessionEpochRef.current !== epoch) {
                return;
            }

            if (answer && typeof answer === "object" && answer.ok === false) {
                setErrorText(responseFailureText(answer, "Could not resize terminal."));

                return;
            }

            const nextCols = typeof answer?.cols === "number" ? answer.cols : size.cols;
            const nextRows = typeof answer?.rows === "number" ? answer.rows : size.rows;

            setSession((current) =>
                current !== null && current.sessionId === session.sessionId
                    ? { ...current, cols: nextCols, rows: nextRows }
                    : current,
            );
        } catch (error) {
            if (!mountedRef.current || sessionEpochRef.current !== epoch || isAbortError(error)) {
                return;
            }

            setErrorText(errorMessage(error));
        } finally {
            if (mountedRef.current && sessionEpochRef.current === epoch) {
                setResizing(false);
            }
        }
    }

    async function handleClose() {
        if (session === null || closing) {
            return;
        }

        const closingSession = session;
        const epoch = sessionEpochRef.current + 1;

        sessionEpochRef.current = epoch;
        pollAbortRef.current?.abort();
        pollAbortRef.current = null;
        liveSessionRef.current = null;
        afterSeqRef.current = 0;

        setClosing(true);
        setConfirmed(false);
        setErrorText("");

        try {
            await api.closeTerminal(machineId, {
                sessionId: closingSession.sessionId,
                capability: closingSession.capability,
            });
        } catch (error) {
            if (mountedRef.current && sessionEpochRef.current === epoch && !isAbortError(error)) {
                setErrorText(errorMessage(error));
            }
        } finally {
            if (mountedRef.current && sessionEpochRef.current === epoch) {
                setSession(null);
                setClosing(false);
                setSending(false);
                setResizing(false);
                setInputValue("");
            }
        }
    }

    const statusLine = formatTerminalStatus(opening, session);
    const confirmLabel = `I confirm opening a short-lived human terminal on ${machineName}`;

    return html`<div class="rm-subview" data-testid="terminal-view">
        <div class="rm-sub-head">
            <button type="button" class="button" onClick=${onBack}>Back</button>
            <h4 class="rm-subheading">${`Terminal · ${machineName}`}</h4>
        </div>
        <div class="rm-card">
            <div class="small">
                <span>Target machine: </span>
                <span class="rm-wrap">${`${machineName} (${machineId})`}</span>
            </div>
            <p class="small muted">${TERMINAL_SCOPE_NOTE}</p>
        </div>
        ${
            isWindows &&
            html`<div class="rm-warn-box small" role="alert">${WINDOWS_UNAVAILABLE_NOTICE}</div>`
        }
        ${
            !canOpen &&
            html`<div class="rm-warn-box small" role="alert">${UNAVAILABLE_TERMINAL_WARNING}</div>`
        }
        ${
            contextNotice !== "" &&
            html`<div class="rm-warn-box small" role="status">${contextNotice}</div>`
        }
        <div class="rm-form">
            <label
                class="small rm-wrap"
                style="display: flex; align-items: flex-start; gap: 10px; min-height: 40px; min-width: 0; max-width: 100%;"
            >
                <input
                    id="rm-terminal-confirm"
                    type="checkbox"
                    style="flex: 0 0 auto; width: 20px; height: 20px; margin-top: 2px;"
                    checked=${confirmed}
                    disabled=${confirmDisabled}
                    onChange=${handleConfirmChange}
                />
                <span class="rm-wrap">${confirmLabel}</span>
            </label>
            <div class="rm-actions">
                <button
                    type="button"
                    class="button primary"
                    disabled=${openDisabled}
                    onClick=${() => void handleOpen()}
                >
                    ${opening ? "Opening…" : "Open terminal"}
                </button>
                ${
                    opening &&
                    html`<button type="button" class="button" onClick=${handleCancelOpen}>
                        Cancel
                    </button>`
                }
                <button
                    type="button"
                    class="button"
                    disabled=${!session || closing}
                    onClick=${() => void handleClose()}
                >
                    ${closing ? "Closing…" : "Close terminal"}
                </button>
            </div>
        </div>
        ${errorText !== "" && html`<div class="error-box">${errorText}</div>`}
        <section class="rm-card" role="region" aria-label="Remote terminal">
            <div class="small" data-testid="terminal-status">
                <span>Status: </span>
                <strong class="rm-wrap">${statusLine}</strong>
            </div>
            ${
                isLive &&
                session.cwd !== "" &&
                html`<div class="small muted mono rm-wrap" data-testid="terminal-cwd">
                    ${`cwd: ${session.cwd}`}
                </div>`
            }
            <pre
                class="rm-preview-body rm-terminal-output mono"
                data-testid="terminal-output"
                ref=${outputRef}
                style="min-height: 140px;"
            >
${outputText}</pre>
            <form
                class="rm-form"
                data-testid="terminal-input-form"
                onSubmit=${(event) => void handleSendInput(event)}
                novalidate
            >
                <label class="rm-field" for="rm-terminal-input">
                    <span class="small">Terminal input</span>
                    <input
                        id="rm-terminal-input"
                        class="rm-input mono"
                        type="text"
                        autocapitalize="none"
                        autocorrect="off"
                        autocomplete="off"
                        spellcheck=${false}
                        placeholder="Type a line and press Send"
                        value=${inputValue}
                        disabled=${!isLive}
                        onInput=${(event) =>
                            setInputValue(
                                String(event?.currentTarget?.value ?? event?.target?.value ?? ""),
                            )}
                    />
                </label>
                <div class="rm-actions">
                    <button
                        type="submit"
                        class="button primary"
                        disabled=${!isLive || sending || inputValue === ""}
                    >
                        ${sending ? "Sending…" : "Send"}
                    </button>
                    <button
                        type="button"
                        class="button"
                        disabled=${!isLive || sending}
                        onClick=${() => void handleCtrlC()}
                    >
                        Ctrl+C
                    </button>
                </div>
            </form>
            <div class="rm-inline-row">
                <label class="rm-field rm-port-field" for="rm-terminal-cols">
                    <span class="small">Cols (20–200)</span>
                    <input
                        id="rm-terminal-cols"
                        class="rm-input mono"
                        type="text"
                        inputmode="numeric"
                        autocapitalize="none"
                        autocorrect="off"
                        autocomplete="off"
                        spellcheck=${false}
                        value=${colsInput}
                        onInput=${(event) => {
                            setColsInput(
                                String(event?.currentTarget?.value ?? event?.target?.value ?? ""),
                            );
                            setSizeError("");
                        }}
                    />
                </label>
                <label class="rm-field rm-port-field" for="rm-terminal-rows">
                    <span class="small">Rows (5–60)</span>
                    <input
                        id="rm-terminal-rows"
                        class="rm-input mono"
                        type="text"
                        inputmode="numeric"
                        autocapitalize="none"
                        autocorrect="off"
                        autocomplete="off"
                        spellcheck=${false}
                        value=${rowsInput}
                        onInput=${(event) => {
                            setRowsInput(
                                String(event?.currentTarget?.value ?? event?.target?.value ?? ""),
                            );
                            setSizeError("");
                        }}
                    />
                </label>
                <button
                    type="button"
                    class="button"
                    disabled=${!isLive || resizing}
                    onClick=${() => void handleResize()}
                >
                    ${resizing ? "Resizing…" : "Resize"}
                </button>
            </div>
            ${sizeError !== "" && html`<span class="small rm-err">${sizeError}</span>`}
        </section>
    </div>`;
}
