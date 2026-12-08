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

export const MAX_DRAIN_READS = 32;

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

function redactCapability(text, capability) {
    const str = String(text ?? "");

    if (typeof capability !== "string" || capability === "") {
        return str;
    }

    return str.split(capability).join("[redacted]");
}

function isCloseConfirmed(answer) {
    if (!answer || typeof answer !== "object") {
        return false;
    }

    if (answer.ok === false || answer.closed === false) {
        return false;
    }

    return answer.ok === true || answer.closed === true;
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

function formatTerminalStatus(opening, closing, session) {
    if (opening) {
        return "Opening…";
    }

    if (closing) {
        return "Closing…";
    }

    if (session === null) {
        return "Closed";
    }

    if (session.draining) {
        return "Draining final output…";
    }

    if (session.closed) {
        if (session.closeConfirmed === false) {
            return "Polling stopped · remote close unconfirmed";
        }

        if (session.closeConfirmed === true && !session.remoteExited) {
            return session.closeReason !== "" ? `Closed (${session.closeReason})` : "Closed";
        }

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
    const sessionHandleRef = useRef(null);
    const handleCounterRef = useRef(0);
    const openingRef = useRef(false);
    const closingRef = useRef(false);
    const afterSeqRef = useRef(0);
    const sessionEpochRef = useRef(0);
    const outputRef = useRef(null);

    const machineName = String(machine?.name ?? machine?.id ?? "Machine");
    const machineId = String(machine?.id ?? "");
    const isWindows = machine?.platform?.platform === "win32";
    const isOwner = pocket?.user === undefined || pocket?.user?.role === "owner";
    const isEligible = Boolean(canOpen) && !isWindows && isOwner;
    const eligibleRef = useRef(isEligible);

    eligibleRef.current = isEligible;

    const effectiveContextKey = JSON.stringify({
        context:
            typeof contextKey === "string"
                ? contextKey
                : fallbackTerminalContextKey(machine, pocket),
        eligible: isEligible,
        userId: pocket?.user?.id ?? null,
        userRole: pocket?.user?.role ?? null,
    });
    const lastContextKeyRef = useRef(effectiveContextKey);

    const isLive = session !== null && !session.closed;
    const isDraining = session !== null && session.draining === true;
    const isPolling = isLive || isDraining;
    const canInteract = isLive && !closing;
    const activeHandleId = session?.handleId ?? 0;

    function closeHandleOnce(handle) {
        if (handle === null || handle === undefined) {
            return Promise.resolve({ confirmed: true, error: "" });
        }

        if (handle.closePromise !== null) {
            return handle.closePromise;
        }

        handle.closePromise = (async () => {
            try {
                const answer = await api.closeTerminal(handle.machineId, {
                    sessionId: handle.sessionId,
                    capability: handle.capability,
                });

                if (isCloseConfirmed(answer)) {
                    return { confirmed: true, error: "" };
                }

                return {
                    confirmed: false,
                    error: responseFailureText(answer, "Remote terminal close was not confirmed."),
                };
            } catch (error) {
                return {
                    confirmed: false,
                    error: errorMessage(error),
                };
            }
        })();

        return handle.closePromise;
    }

    function closeLiveSessionBestEffort() {
        const live = liveSessionRef.current;

        if (live === null) {
            return;
        }

        liveSessionRef.current = null;
        void closeHandleOnce(live);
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

        void closeHandleOnce({
            id: 0,
            machineId,
            sessionId: answer.sessionId,
            capability: answer.capability,
            closePromise: null,
        });
    }

    useUnmountEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
            sessionEpochRef.current += 1;
            openingRef.current = false;
            closingRef.current = false;
            openAbortRef.current?.abort();
            openAbortRef.current = null;
            pollAbortRef.current?.abort();
            pollAbortRef.current = null;
            sessionHandleRef.current = null;
            closeLiveSessionBestEffort();
        };
    }, []);

    useEffect(() => {
        if (lastContextKeyRef.current === effectiveContextKey) {
            return;
        }

        lastContextKeyRef.current = effectiveContextKey;
        sessionEpochRef.current += 1;
        openingRef.current = false;
        closingRef.current = false;
        openAbortRef.current?.abort();
        openAbortRef.current = null;
        pollAbortRef.current?.abort();
        pollAbortRef.current = null;
        sessionHandleRef.current = null;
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
        const handle = sessionHandleRef.current;

        if (!isPolling || handle === null || handle.id !== activeHandleId) {
            return undefined;
        }

        const controller = new AbortController();
        const epoch = sessionEpochRef.current;
        const handleId = handle.id;
        let cancelled = false;
        let draining = session?.draining === true;
        let drainReads = 0;
        let latestExitCode = session?.exitCode ?? null;
        let latestCloseReason = session?.closeReason ?? "";
        let latestCwd = session?.cwd;

        pollAbortRef.current = controller;

        function isStale() {
            return (
                cancelled ||
                !mountedRef.current ||
                controller.signal.aborted ||
                sessionEpochRef.current !== epoch ||
                !eligibleRef.current
            );
        }

        function finishDrain() {
            if (liveSessionRef.current === handle) {
                liveSessionRef.current = null;
            }

            if (isStale()) {
                return;
            }

            setSession((current) =>
                current !== null && current.handleId === handleId
                    ? {
                          ...current,
                          closed: true,
                          draining: false,
                          remoteExited: true,
                          exitCode: latestExitCode,
                          closeReason: latestCloseReason,
                          cwd: latestCwd ?? current.cwd,
                      }
                    : current,
            );
        }

        async function teardownAfterReadError(rawReason) {
            const safeReason = redactCapability(rawReason, handle.capability);

            if (draining) {
                void closeHandleOnce(handle);

                if (liveSessionRef.current === handle) {
                    liveSessionRef.current = null;
                }

                if (isStale()) {
                    return;
                }

                setErrorText(safeReason);
                setSession((current) =>
                    current !== null && current.handleId === handleId
                        ? {
                              ...current,
                              closed: true,
                              draining: false,
                              remoteExited: true,
                              exitCode: latestExitCode,
                              closeReason: latestCloseReason,
                              cwd: latestCwd ?? current.cwd,
                          }
                        : current,
                );

                return;
            }

            // Attempt best-effort remote close with the exact handle BEFORE dropping live ownership.
            closingRef.current = true;
            const closePromise = closeHandleOnce(handle);

            setClosing(true);

            const closeResult = await closePromise;

            if (liveSessionRef.current === handle) {
                liveSessionRef.current = null;
            }

            if (isStale()) {
                if (sessionEpochRef.current === epoch) {
                    closingRef.current = false;
                }

                return;
            }

            closingRef.current = false;
            setClosing(false);
            setSending(false);
            setResizing(false);

            if (closeResult.confirmed) {
                setErrorText(safeReason);
                setSession((current) =>
                    current !== null && current.handleId === handleId
                        ? {
                              ...current,
                              closed: true,
                              draining: false,
                              remoteExited: false,
                              closeConfirmed: true,
                              closeReason: safeReason,
                          }
                        : current,
                );

                return;
            }

            const safeCloseError = redactCapability(closeResult.error, handle.capability);

            setErrorText(
                `Terminal read failed (${safeReason}). Polling stopped, but closing the remote terminal was not confirmed (${safeCloseError}).`,
            );
            setSession((current) =>
                current !== null && current.handleId === handleId
                    ? {
                          ...current,
                          closed: true,
                          draining: false,
                          remoteExited: false,
                          closeConfirmed: false,
                          closeReason: safeReason,
                      }
                    : current,
            );
        }

        async function pollLoop() {
            while (!isStale()) {
                if (draining) {
                    if (drainReads >= MAX_DRAIN_READS) {
                        finishDrain();

                        return;
                    }

                    drainReads += 1;
                }

                const prevSeq = afterSeqRef.current;
                let answer;

                try {
                    answer = await api.readTerminal(
                        handle.machineId,
                        {
                            sessionId: handle.sessionId,
                            capability: handle.capability,
                            afterSeq: prevSeq,
                            waitMs: draining ? 0 : POLL_WAIT_MS,
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (isStale() || isAbortError(error)) {
                        return;
                    }

                    await teardownAfterReadError(errorMessage(error));

                    return;
                }

                if (isStale()) {
                    return;
                }

                if (!answer || typeof answer !== "object") {
                    await teardownAfterReadError("Unexpected empty response from terminal read.");

                    return;
                }

                if (answer.ok === false) {
                    await teardownAfterReadError(
                        responseFailureText(answer, "Terminal read failed."),
                    );

                    return;
                }

                const update = extractReadUpdate(answer, prevSeq);
                const advanced = update.nextSeq > prevSeq;

                if (advanced) {
                    afterSeqRef.current = update.nextSeq;
                }

                if (update.text !== "") {
                    setOutputText((prev) => appendOutput(prev, update.text));
                }

                if (update.exitCode !== null) {
                    latestExitCode = update.exitCode;
                }

                if (update.closeReason !== "") {
                    latestCloseReason = redactCapability(update.closeReason, handle.capability);
                }

                if (update.cwd !== undefined) {
                    latestCwd = update.cwd;
                }

                if (draining) {
                    if (update.text === "" || !advanced) {
                        finishDrain();

                        return;
                    }

                    continue;
                }

                if (update.closed) {
                    if (update.text === "" || !advanced) {
                        finishDrain();

                        return;
                    }

                    draining = true;
                    setSession((current) =>
                        current !== null && current.handleId === handleId
                            ? {
                                  ...current,
                                  closed: true,
                                  draining: true,
                                  remoteExited: true,
                                  exitCode: latestExitCode,
                                  closeReason: latestCloseReason,
                                  cwd: latestCwd ?? current.cwd,
                              }
                            : current,
                    );
                    continue;
                }

                if (update.cwd !== undefined) {
                    setSession((current) =>
                        current !== null &&
                        current.handleId === handleId &&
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
    }, [machineId, activeHandleId, isPolling]);

    useEffect(() => {
        const el = outputRef.current;

        if (el && typeof el.scrollTop === "number" && typeof el.scrollHeight === "number") {
            el.scrollTop = el.scrollHeight;
        }
    }, [outputText]);

    const confirmDisabled = !isEligible || opening || closing || isPolling;
    const openDisabled = !isEligible || !confirmed || opening || closing || isPolling;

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
        openingRef.current = false;
        openAbortRef.current?.abort();
        openAbortRef.current = null;
        setOpening(false);
    }

    async function handleOpen() {
        if (openDisabled || openingRef.current || closingRef.current) {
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
        openingRef.current = true;
        openAbortRef.current = controller;
        sessionHandleRef.current = null;
        liveSessionRef.current = null;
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
                sessionEpochRef.current !== epoch ||
                !eligibleRef.current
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
                const rawError = responseFailureText(answer, "Could not open terminal.");
                const cap = typeof answer.capability === "string" ? answer.capability : "";

                setErrorText(redactCapability(rawError, cap));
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
            const handle = {
                id: handleCounterRef.current + 1,
                machineId,
                sessionId: answer.sessionId,
                capability: answer.capability,
                closePromise: null,
            };

            handleCounterRef.current = handle.id;
            sessionHandleRef.current = handle;
            liveSessionRef.current = handle;

            const safeCloseReason = redactCapability(initialUpdate.closeReason, handle.capability);
            const openedSession = {
                handleId: handle.id,
                sessionId: handle.sessionId,
                cols: typeof answer.cols === "number" ? answer.cols : size.cols,
                rows: typeof answer.rows === "number" ? answer.rows : size.rows,
                cwd: typeof answer.cwd === "string" ? answer.cwd : "",
                closed: initialUpdate.closed,
                draining: initialUpdate.closed,
                remoteExited: initialUpdate.closed,
                closeConfirmed: null,
                exitCode: initialUpdate.exitCode,
                closeReason: safeCloseReason,
            };

            afterSeqRef.current = Math.max(0, initialUpdate.nextSeq);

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

            if (sessionEpochRef.current === epoch) {
                openingRef.current = false;
            }
        }
    }

    async function sendRawInput(data) {
        const handle = sessionHandleRef.current;

        if (
            !canInteract ||
            sending ||
            session === null ||
            handle === null ||
            handle.id !== session.handleId
        ) {
            return;
        }

        const epoch = sessionEpochRef.current;

        setSending(true);
        setErrorText("");

        try {
            const answer = await api.sendTerminalInput(handle.machineId, {
                sessionId: handle.sessionId,
                capability: handle.capability,
                data,
            });

            if (!mountedRef.current || sessionEpochRef.current !== epoch) {
                return;
            }

            if (answer && typeof answer === "object" && answer.ok === false) {
                setErrorText(
                    redactCapability(
                        responseFailureText(answer, "Could not send terminal input."),
                        handle.capability,
                    ),
                );
            }
        } catch (error) {
            if (!mountedRef.current || sessionEpochRef.current !== epoch || isAbortError(error)) {
                return;
            }

            setErrorText(redactCapability(errorMessage(error), handle.capability));
        } finally {
            if (mountedRef.current && sessionEpochRef.current === epoch) {
                setSending(false);
            }
        }
    }

    async function handleSendInput(event) {
        event?.preventDefault?.();

        if (!canInteract || sending || inputValue === "" || session === null) {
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
        const handle = sessionHandleRef.current;

        if (
            !canInteract ||
            resizing ||
            session === null ||
            handle === null ||
            handle.id !== session.handleId
        ) {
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
            const answer = await api.resizeTerminal(handle.machineId, {
                sessionId: handle.sessionId,
                capability: handle.capability,
                cols: size.cols,
                rows: size.rows,
            });

            if (!mountedRef.current || sessionEpochRef.current !== epoch) {
                return;
            }

            if (answer && typeof answer === "object" && answer.ok === false) {
                setErrorText(
                    redactCapability(
                        responseFailureText(answer, "Could not resize terminal."),
                        handle.capability,
                    ),
                );

                return;
            }

            const nextCols = typeof answer?.cols === "number" ? answer.cols : size.cols;
            const nextRows = typeof answer?.rows === "number" ? answer.rows : size.rows;

            setSession((current) =>
                current !== null && current.handleId === handle.id
                    ? { ...current, cols: nextCols, rows: nextRows }
                    : current,
            );
        } catch (error) {
            if (!mountedRef.current || sessionEpochRef.current !== epoch || isAbortError(error)) {
                return;
            }

            setErrorText(redactCapability(errorMessage(error), handle.capability));
        } finally {
            if (mountedRef.current && sessionEpochRef.current === epoch) {
                setResizing(false);
            }
        }
    }

    async function handleClose() {
        const handle = sessionHandleRef.current;

        if (session === null || closing || closingRef.current) {
            return;
        }

        const closingSession = session;
        const epoch = sessionEpochRef.current + 1;

        sessionEpochRef.current = epoch;
        pollAbortRef.current?.abort();
        pollAbortRef.current = null;
        afterSeqRef.current = 0;

        if (closingSession.remoteExited && !closingSession.draining) {
            if (liveSessionRef.current === handle) {
                liveSessionRef.current = null;
            }

            sessionHandleRef.current = null;
            setConfirmed(false);
            setErrorText("");
            setSession(null);
            setSending(false);
            setResizing(false);
            setInputValue("");

            return;
        }

        closingRef.current = true;
        const closePromise = closeHandleOnce(handle);

        setClosing(true);
        setConfirmed(false);
        setErrorText("");

        const closeResult = await closePromise;

        if (liveSessionRef.current === handle) {
            liveSessionRef.current = null;
        }

        if (!mountedRef.current || sessionEpochRef.current !== epoch) {
            if (sessionEpochRef.current === epoch) {
                closingRef.current = false;
            }

            return;
        }

        closingRef.current = false;
        setClosing(false);
        setSending(false);
        setResizing(false);
        setInputValue("");

        if (closeResult.confirmed || closingSession.remoteExited) {
            sessionHandleRef.current = null;
            setSession(null);

            return;
        }

        const safeCloseError = redactCapability(closeResult.error, handle?.capability ?? "");

        setErrorText(
            `Terminal polling stopped, but closing the remote terminal was not confirmed (${safeCloseError}).`,
        );
        setSession((current) =>
            current !== null && current.handleId === closingSession.handleId
                ? {
                      ...current,
                      closed: true,
                      draining: false,
                      closeConfirmed: false,
                  }
                : current,
        );
    }

    const statusLine = formatTerminalStatus(opening, closing, session);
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
            (!canOpen || !isOwner) &&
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
                        disabled=${!canInteract}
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
                        disabled=${!canInteract || sending || inputValue === ""}
                    >
                        ${sending ? "Sending…" : "Send"}
                    </button>
                    <button
                        type="button"
                        class="button"
                        disabled=${!canInteract || sending}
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
                    disabled=${!canInteract || resizing}
                    onClick=${() => void handleResize()}
                >
                    ${resizing ? "Resizing…" : "Resize"}
                </button>
            </div>
            ${sizeError !== "" && html`<span class="small rm-err">${sizeError}</span>`}
        </section>
    </div>`;
}
